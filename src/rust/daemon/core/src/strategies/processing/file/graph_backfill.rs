//! Idle backfill of graph generations the index holds but the graph lacks.
//!
//! Graph rows are per content generation (`base_point`). An ordinary ingest
//! writes its generation's graph, but nothing rewrites an unchanged file — so
//! after the graph.db v7 rebuild, and for any generation whose extraction
//! failed, the graph would stay empty for every file nobody edits. While the
//! queue is idle this walks the tracked generations, finds the ones with no
//! extraction record, and rebuilds each from a checkout that has exactly that
//! version on disk: the main folder for its HEAD branch, a linked worktree for
//! a worktree branch. A generation whose bytes no checkout holds is read from
//! git instead — the tip of a live branch that holds it (see
//! `stage_from_git`); one no live tip holds either (a branch that moved on,
//! or only deleted branches) waits, and its graph is built by the dedup heal or
//! by this pass on a later refresh. Between full audits the refresh visits only
//! new tracked rows and the rows that still need a retry.

use std::collections::{HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use sqlx::{Row, SqlitePool};
use tracing::{debug, info, warn};

use crate::context::ProcessingContext;
use crate::git::BranchCheckouts;
use crate::graph::GRAPH_EXTRACTOR_VERSION;
use crate::queue_operations::has_ready_work;
use crate::tracked_files_schema::compute_file_hash;

/// Delay between completed sweeps before any no-op backoff is applied.
const DEFAULT_REFRESH_INTERVAL_SECS: u64 = 300;
/// Upper bound for repeated no-op sweeps. A converged graph should not consume a
/// core every five minutes forever, but it must still heal generations that
/// become reachable later.
const DEFAULT_MAX_NOOP_REFRESH_INTERVAL_SECS: u64 = 6 * 3600;
const PAGE_SIZE: i64 = 512;
/// Wall-clock budget of one idle step: the queue may fill meanwhile, so the
/// step yields well before a user-visible delay.
pub(crate) const STEP_BUDGET: Duration = Duration::from_millis(1500);

/// One generation to rebuild.
#[derive(Debug, Clone)]
struct Pending {
    file_id: i64,
    tenant_id: String,
    collection: String,
    watch_root: PathBuf,
    relative_path: String,
    generation: String,
    file_hash: String,
    branches: Vec<String>,
}

/// State of the backfill across idle steps.
#[derive(Debug)]
pub(crate) struct GraphBackfill {
    pending: VecDeque<Pending>,
    sweep: Option<Sweep>,
    finished_at: Option<Instant>,
    base_refresh_interval: Duration,
    max_noop_refresh_interval: Duration,
    consecutive_noop_sweeps: u32,
    retry_incomplete_sweep: bool,
    last_full_audit: Option<Instant>,
    checked_through: i64,
    retry_ids: Vec<i64>,
    scanned: u64,
    rebuilt: u64,
    failed: u64,
    from_git: u64,
    unreachable: u64,
}

impl Default for GraphBackfill {
    fn default() -> Self {
        Self::with_intervals(
            Duration::from_secs(DEFAULT_REFRESH_INTERVAL_SECS),
            Duration::from_secs(DEFAULT_MAX_NOOP_REFRESH_INTERVAL_SECS),
        )
    }
}

impl GraphBackfill {
    pub(crate) fn from_env() -> Self {
        let base = env_duration(
            "WQM_GRAPH_BACKFILL_REFRESH_SECS",
            DEFAULT_REFRESH_INTERVAL_SECS,
        );
        let max = env_duration(
            "WQM_GRAPH_BACKFILL_MAX_NOOP_REFRESH_SECS",
            DEFAULT_MAX_NOOP_REFRESH_INTERVAL_SECS,
        );
        Self::with_intervals(base, max)
    }

    fn with_intervals(base: Duration, max: Duration) -> Self {
        Self {
            pending: VecDeque::new(),
            sweep: None,
            finished_at: None,
            base_refresh_interval: base,
            max_noop_refresh_interval: max.max(base),
            consecutive_noop_sweeps: 0,
            retry_incomplete_sweep: false,
            last_full_audit: None,
            checked_through: 0,
            retry_ids: Vec::new(),
            scanned: 0,
            rebuilt: 0,
            failed: 0,
            from_git: 0,
            unreachable: 0,
        }
    }

    fn refresh_interval(&self, repair_requested: bool) -> Duration {
        if repair_requested || self.retry_incomplete_sweep {
            self.base_refresh_interval
        } else {
            no_op_backoff(
                self.base_refresh_interval,
                self.max_noop_refresh_interval,
                self.consecutive_noop_sweeps,
            )
        }
    }

    fn refresh_due(&self, now: Instant, repair_requested: bool) -> bool {
        self.finished_at.is_none_or(|at| {
            let elapsed = now.saturating_duration_since(at);
            elapsed >= self.refresh_interval(repair_requested)
                || (elapsed >= self.base_refresh_interval
                    && self.last_full_audit.is_some_and(|audit| {
                        now.saturating_duration_since(audit) >= self.max_noop_refresh_interval
                    }))
        })
    }
}

fn env_duration(name: &str, default_secs: u64) -> Duration {
    let secs = std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default_secs);
    Duration::from_secs(secs)
}

fn no_op_backoff(base: Duration, max: Duration, streak: u32) -> Duration {
    let multiplier = 1_u32.checked_shl(streak.min(31)).unwrap_or(u32::MAX);
    base.saturating_mul(multiplier).min(max.max(base))
}

#[derive(Debug)]
struct Sweep {
    folders: VecDeque<String>,
    lower_id: i64,
    last_id: i64,
    upper_id: i64,
    full_audit: bool,
    retries: VecDeque<i64>,
    unresolved: Vec<i64>,
    queued: HashSet<(String, String)>,
}

impl Sweep {
    async fn start(
        pool: &SqlitePool,
        checked_through: Option<i64>,
        retry_ids: &[i64],
    ) -> Result<Self, sqlx::Error> {
        let upper_id = sqlx::query_scalar("SELECT COALESCE(MAX(file_id), 0) FROM tracked_files")
            .fetch_one(pool)
            .await?;
        let full_audit = checked_through.is_none_or(|id| id > upper_id);
        let lower_id = if full_audit {
            0
        } else {
            checked_through.unwrap_or(0)
        };
        let folders = if lower_id < upper_id {
            sqlx::query_scalar(
                "SELECT watch_id FROM watch_folders WHERE enabled = 1
                 ORDER BY is_active DESC, tenant_id, watch_id",
            )
            .fetch_all(pool)
            .await?
            .into()
        } else {
            VecDeque::new()
        };
        Ok(Self {
            folders,
            lower_id,
            last_id: lower_id,
            upper_id,
            full_audit,
            retries: if full_audit {
                VecDeque::new()
            } else {
                retry_ids.iter().copied().collect()
            },
            unresolved: Vec::new(),
            queued: HashSet::new(),
        })
    }

    async fn page(
        &self,
        pool: &SqlitePool,
        watch_id: &str,
    ) -> Result<Vec<sqlx::sqlite::SqliteRow>, sqlx::Error> {
        // Bound the number of tracked rows visited, including rows without a
        // base point. The watch-folder index also orders ties by rowid/file_id.
        sqlx::query(
            "SELECT tf.file_id, w.tenant_id, w.path, tf.relative_path, tf.base_point,
                    tf.file_hash, tf.branches, COALESCE(tf.collection, w.collection) AS collection
             FROM watch_folders w
             JOIN tracked_files tf ON tf.watch_folder_id = w.watch_id
             WHERE w.watch_id = ?1 AND w.enabled = 1
               AND tf.file_id > ?2 AND tf.file_id <= ?3
             ORDER BY tf.file_id LIMIT ?4",
        )
        .bind(watch_id)
        .bind(self.last_id)
        .bind(self.upper_id)
        .bind(PAGE_SIZE)
        .fetch_all(pool)
        .await
    }

    fn advance(&mut self, rows: &[sqlx::sqlite::SqliteRow]) {
        if rows.len() < PAGE_SIZE as usize {
            self.folders.pop_front();
            self.last_id = self.lower_id;
        } else if let Some(last) = rows.last() {
            self.last_id = last.get("file_id");
        }
    }

    async fn retry_page(
        &mut self,
        pool: &SqlitePool,
    ) -> Result<Vec<sqlx::sqlite::SqliteRow>, sqlx::Error> {
        let ids: Vec<_> = self
            .retries
            .drain(..self.retries.len().min(PAGE_SIZE as usize))
            .collect();
        // Re-read the metadata. A branch, watch path or generation may have
        // changed since this row was queued for retry.
        sqlx::query(
            "SELECT tf.file_id, w.tenant_id, w.path, tf.relative_path, tf.base_point,
                    tf.file_hash, tf.branches, COALESCE(tf.collection, w.collection) AS collection
             FROM tracked_files tf JOIN watch_folders w ON w.watch_id = tf.watch_folder_id
             WHERE w.enabled = 1 AND tf.file_id IN (SELECT value FROM json_each(?1))
             ORDER BY w.tenant_id, w.is_active DESC, w.watch_id, tf.file_id",
        )
        .bind(sqlx::types::Json(ids))
        .fetch_all(pool)
        .await
    }
}

impl GraphBackfill {
    /// Discover at most one page and rebuild within the idle work budget.
    /// Returns true when the queue should be polled before more maintenance.
    pub(crate) async fn step(&mut self, ctx: &ProcessingContext, budget: Duration) -> bool {
        let Some(ref graph) = ctx.graph_store else {
            return false;
        };
        let started = Instant::now();
        if self.pending.is_empty() {
            if self.sweep.is_none() {
                if !self.refresh_due(started, graph.backfill_requested()) {
                    return false;
                }
                let repair_requested = graph.take_backfill_request();
                if repair_requested {
                    // Retry a newly discovered gap on its own backoff, starting
                    // with the base interval even after a long idle streak.
                    self.consecutive_noop_sweeps = 0;
                }
                let full_audit = repair_requested
                    || self.retry_incomplete_sweep
                    || self.last_full_audit.is_none_or(|audit| {
                        started.saturating_duration_since(audit) >= self.max_noop_refresh_interval
                    });
                let checked_through = (!full_audit).then_some(self.checked_through);
                match Sweep::start(&ctx.pool, checked_through, &self.retry_ids).await {
                    Ok(sweep) => self.sweep = Some(sweep),
                    Err(e) => {
                        warn!(error = %e, "graph backfill: could not start sweep");
                        self.finish(false);
                        return false;
                    }
                }
            }
            match self.discover_page(ctx).await {
                Ok(true) => {}
                Ok(false) => {
                    self.finish(true);
                    return false;
                }
                Err(e) => {
                    warn!(error = %e, "graph backfill: page discovery failed");
                    self.finish(false);
                    return false;
                }
            }
        }
        while !self.pending.is_empty() && started.elapsed() < budget {
            // Work can arrive while discovering a page or rebuilding a file.
            // A delayed retry is not claimable and must not stall backfill.
            match has_ready_work(&ctx.pool).await {
                Ok(true) => return true,
                Ok(false) => {}
                Err(e) => {
                    debug!(error = %e, "graph backfill: queue probe failed");
                    return true;
                }
            }
            let Some(p) = self.pending.pop_front() else {
                break;
            };
            match graph
                .generation_extracted(&p.tenant_id, &p.generation)
                .await
            {
                Ok(true) => continue, // an ingest got there first
                Ok(false) => {}
                Err(e) => {
                    warn!(error = %e, "graph backfill: generation probe failed");
                    self.finish(false);
                    return false;
                }
            }
            let (abs, staged) = match locate_version(&p) {
                Some(abs) => (abs, None),
                None => match stage_from_git(&p) {
                    Some(staged) => (staged.path.clone(), Some(staged)),
                    None => {
                        self.unreachable += 1;
                        self.remember_retry(p.file_id);
                        continue;
                    }
                },
            };
            let abs_str = abs.to_string_lossy().to_string();
            let persisted = super::graph_ingest::rebuild_generation(
                ctx,
                &p.tenant_id,
                &p.collection,
                &abs,
                &p.relative_path,
                &abs_str,
                &p.watch_root.to_string_lossy(),
                &p.generation,
                // Bytes read from git are in no checkout the project's language
                // server sees; resolving their calls there would answer for
                // another branch's code.
                staged.is_none(),
            )
            .await;
            if persisted {
                self.rebuilt += 1;
                self.from_git += u64::from(staged.is_some());
            } else {
                self.failed += 1;
                self.remember_retry(p.file_id);
            }
        }
        false
    }

    fn remember_retry(&mut self, file_id: i64) {
        if let Some(sweep) = self.sweep.as_mut() {
            sweep.unresolved.push(file_id);
        }
    }

    /// Discover missing generations only for the page's watch folder.
    async fn discover_page(&mut self, ctx: &ProcessingContext) -> Result<bool, sqlx::Error> {
        let (Some(sweep), Some(graph)) = (self.sweep.as_mut(), ctx.graph_store.as_ref()) else {
            return Ok(false);
        };
        let rows = if let Some(watch_id) = sweep.folders.front() {
            let rows = sweep.page(&ctx.pool, watch_id).await?;
            sweep.advance(&rows);
            rows
        } else if !sweep.retries.is_empty() {
            sweep.retry_page(&ctx.pool).await?
        } else {
            return Ok(false);
        };
        for tenant_rows in
            rows.chunk_by(|a, b| a.get::<&str, _>("tenant_id") == b.get::<&str, _>("tenant_id"))
        {
            let tenant_id: &str = tenant_rows[0].get("tenant_id");
            let generations: Vec<&str> = tenant_rows
                .iter()
                .filter_map(|row| row.get::<Option<&str>, _>("base_point"))
                .collect();
            let current = {
                let store = graph.read().await;
                current_generations(store.pool(), tenant_id, &generations).await?
            };
            for row in tenant_rows {
                let (Some(generation), Some(relative_path)) = (
                    row.get::<Option<&str>, _>("base_point"),
                    row.get::<Option<&str>, _>("relative_path"),
                ) else {
                    continue;
                };
                if current.contains(generation)
                    || !sweep
                        .queued
                        .insert((tenant_id.to_owned(), generation.to_owned()))
                {
                    continue;
                }
                let raw: Option<&str> = row.get("branches");
                self.pending.push_back(Pending {
                    file_id: row.get("file_id"),
                    tenant_id: tenant_id.to_owned(),
                    collection: row.get("collection"),
                    watch_root: PathBuf::from(row.get::<&str, _>("path")),
                    relative_path: relative_path.to_owned(),
                    generation: generation.to_owned(),
                    file_hash: row.get("file_hash"),
                    branches: raw
                        .and_then(|json| serde_json::from_str(json).ok())
                        .unwrap_or_default(),
                });
            }
        }
        self.scanned += rows.len() as u64;
        Ok(true)
    }

    fn finish(&mut self, completed: bool) {
        let no_op = completed && self.rebuilt == 0;
        let next_noop_streak = if no_op {
            self.consecutive_noop_sweeps.saturating_add(1)
        } else if completed {
            0
        } else {
            self.consecutive_noop_sweeps
        };
        let mut reset =
            Self::with_intervals(self.base_refresh_interval, self.max_noop_refresh_interval);
        reset.finished_at = Some(Instant::now());
        reset.last_full_audit = self.last_full_audit;
        reset.checked_through = self.checked_through;
        reset.retry_ids = std::mem::take(&mut self.retry_ids);
        reset.consecutive_noop_sweeps = next_noop_streak;
        reset.retry_incomplete_sweep = !completed;
        if let Some(sweep) = self.sweep.take() {
            if completed {
                reset.checked_through = sweep.upper_id;
                reset.retry_ids = sweep.unresolved;
                if sweep.full_audit {
                    reset.last_full_audit = reset.finished_at;
                }
            }
            info!(
                scanned = self.scanned,
                page_size = PAGE_SIZE,
                rebuilt = self.rebuilt,
                failed = self.failed,
                from_git = self.from_git,
                unreachable = self.unreachable,
                completed,
                full_audit = sweep.full_audit,
                no_op_streak = next_noop_streak,
                next_refresh_secs = reset.refresh_interval(false).as_secs(),
                "Graph backfill sweep ended"
            );
        }
        *self = reset;
    }
}

#[cfg(test)]
mod backoff_tests {
    use super::*;

    #[test]
    fn no_op_backoff_doubles_and_caps() {
        let base = Duration::from_secs(300);
        let max = Duration::from_secs(3600);

        assert_eq!(no_op_backoff(base, max, 0), Duration::from_secs(300));
        assert_eq!(no_op_backoff(base, max, 1), Duration::from_secs(600));
        assert_eq!(no_op_backoff(base, max, 2), Duration::from_secs(1200));
        assert_eq!(no_op_backoff(base, max, 20), max);
    }

    #[test]
    fn interval_configuration_never_allows_max_below_base() {
        let backfill =
            GraphBackfill::with_intervals(Duration::from_secs(900), Duration::from_secs(60));

        assert_eq!(backfill.base_refresh_interval, Duration::from_secs(900));
        assert_eq!(backfill.max_noop_refresh_interval, Duration::from_secs(900));
    }

    async fn repair_fixture() -> (ProcessingContext, SqlitePool, tempfile::TempDir) {
        use crate::graph::{GraphDbManager, SharedGraphStore, SqliteGraphStore};
        let dir = tempfile::tempdir().unwrap();
        let graph_db = GraphDbManager::new(dir.path().join("graph.db"))
            .await
            .unwrap();
        let graph_pool = graph_db.pool().clone();
        let graph = SharedGraphStore::new(SqliteGraphStore::new(graph_pool.clone()));
        let state_pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(crate::unified_queue_schema::CREATE_UNIFIED_QUEUE_SQL)
            .execute(&state_pool)
            .await
            .unwrap();
        sqlx::query(crate::watch_folders_schema::CREATE_WATCH_FOLDERS_SQL)
            .execute(&state_pool)
            .await
            .unwrap();
        sqlx::query(crate::tracked_files_schema::schema::CREATE_TRACKED_FILES_V41_SQL)
            .execute(&state_pool)
            .await
            .unwrap();

        let file = dir.path().join("empty.rs");
        std::fs::write(&file, "").unwrap();
        sqlx::query(
            "INSERT INTO watch_folders (watch_id, path, collection, tenant_id, enabled, created_at, updated_at) \
             VALUES ('watch', ?1, 'projects', 'tenant', 1, '', '')",
        )
        .bind(dir.path().to_str().unwrap())
        .execute(&state_pool)
        .await.unwrap();
        sqlx::query(
            "INSERT INTO tracked_files (watch_folder_id, relative_path, file_hash, file_mtime, base_point, created_at, updated_at) \
             VALUES ('watch', 'empty.rs', ?1, '', 'generation', '', '')",
        )
        .bind(compute_file_hash(&file).unwrap())
        .execute(&state_pool)
        .await.unwrap();
        sqlx::query(
            "CREATE TRIGGER fail_graph_write BEFORE INSERT ON graph_generations \
             BEGIN SELECT RAISE(ABORT, 'graph write failed'); END",
        )
        .execute(&graph_pool)
        .await
        .unwrap();

        let ctx = super::super::tests::build_test_context(state_pool).with_graph_store(graph);
        (ctx, graph_pool, dir)
    }

    #[tokio::test]
    async fn failed_generation_write_backs_off_and_success_resets() {
        let (ctx, graph_pool, _dir) = repair_fixture().await;
        let base = Duration::from_secs(1);
        let mut backfill = GraphBackfill::with_intervals(base, Duration::from_secs(60));
        let graph = ctx.graph_store.as_ref().unwrap();
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.rebuilt, 0);
        assert_eq!(backfill.failed, 1);
        assert!(!graph
            .generation_extracted("tenant", "generation")
            .await
            .unwrap());
        assert!(!graph.backfill_requested());
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.refresh_interval(false), base * 2);

        sqlx::query("DROP TRIGGER fail_graph_write")
            .execute(&graph_pool)
            .await
            .unwrap();
        backfill.finished_at = Some(Instant::now() - base * 2);
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.rebuilt, 1);
        assert!(graph
            .generation_extracted("tenant", "generation")
            .await
            .unwrap());
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.refresh_interval(false), base);
    }

    #[tokio::test]
    async fn idle_delta_retries_seven_versions_without_rescanning_the_index() {
        let (ctx, graph_pool, dir) = repair_fixture().await;
        sqlx::query("DROP TRIGGER fail_graph_write")
            .execute(&graph_pool)
            .await
            .unwrap();
        std::fs::remove_file(dir.path().join("empty.rs")).unwrap();
        let empty_hash = wqm_common::hashing::compute_content_hash("");
        sqlx::query(
            "WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 530)
             INSERT INTO tracked_files
                  (watch_folder_id, relative_path, file_hash, base_point, file_mtime, created_at, updated_at)
             SELECT 'watch', 'file-' || n || '.rs', ?1,
                    CASE WHEN n <= 6 THEN 'missing-' || n END, '', '', '' FROM rows",
        )
        .bind(&empty_hash)
        .execute(&ctx.pool)
        .await
        .unwrap();

        let base = Duration::from_secs(5);
        let cap = Duration::from_secs(60);
        let mut backfill = GraphBackfill::with_intervals(base, cap);
        // Two pages finish the watch folder, then the next step finishes the sweep.
        backfill.step(&ctx, Duration::MAX).await;
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.scanned, 531);
        assert_eq!(backfill.unreachable, 7);
        backfill.step(&ctx, Duration::MAX).await;
        let original_retries = backfill.retry_ids.clone();
        assert_eq!(original_retries.len(), 7);

        backfill.finished_at = Some(Instant::now() - base * 2);
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.scanned, 7);
        assert_eq!(backfill.unreachable, 7);
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.retry_ids, original_retries);

        // The existing version becomes reachable and an added row is picked up
        // by the watermark. The six other versions are still retained.
        std::fs::write(dir.path().join("empty.rs"), "").unwrap();
        std::fs::write(dir.path().join("new.rs"), "").unwrap();
        sqlx::query(
            "INSERT INTO tracked_files
             (watch_folder_id, relative_path, file_hash, base_point, file_mtime, created_at, updated_at)
             VALUES ('watch', 'new.rs', ?1, 'new-generation', '', '', '')",
        )
        .bind(&empty_hash)
        .execute(&ctx.pool)
        .await
        .unwrap();
        backfill.finished_at = Some(Instant::now() - base * 4);
        backfill.step(&ctx, Duration::MAX).await;
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.scanned, 8);
        assert_eq!(backfill.rebuilt, 2);
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.retry_ids.len(), 6);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM tracked_files")
                .fetch_one(&ctx.pool)
                .await
                .unwrap(),
            532
        );

        // A pre-watermark row can acquire a generation in place. The periodic
        // audit finds it without a file_id change or a repair notification.
        std::fs::write(dir.path().join("file-7.rs"), "").unwrap();
        sqlx::query(
            "UPDATE tracked_files SET base_point = 'in-place' WHERE relative_path = 'file-7.rs'",
        )
        .execute(&ctx.pool)
        .await
        .unwrap();
        backfill.last_full_audit = Some(Instant::now() - cap);
        backfill.finished_at = Some(Instant::now() - base);
        backfill.step(&ctx, Duration::MAX).await;
        assert!(backfill.sweep.as_ref().unwrap().full_audit);
        let graph = ctx.graph_store.as_ref().unwrap();
        assert!(graph
            .generation_extracted("tenant", "in-place")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn new_ingest_failure_wakes_backfill_before_idle_cap() {
        let (ctx, graph_pool, dir) = repair_fixture().await;
        let base = Duration::from_secs(1);
        let cap = Duration::from_secs(3600);
        let mut backfill = GraphBackfill::with_intervals(base, cap);
        backfill.consecutive_noop_sweeps = 31;
        let now = Instant::now();
        backfill.finished_at = Some(now - base);
        let graph = ctx.graph_store.as_ref().unwrap();
        assert!(!backfill.refresh_due(now, false));
        backfill.step(&ctx, Duration::MAX).await;
        assert!(backfill.sweep.is_none());

        super::super::graph_ingest::ingest_graph_edges(
            &ctx,
            "tenant",
            "empty.rs",
            dir.path().join("empty.rs").to_str().unwrap(),
            &[],
            "generation",
            false,
        )
        .await;
        assert!(graph.backfill_requested());
        let finished = backfill.finished_at.unwrap();
        assert!(!backfill.refresh_due(finished, true));
        assert!(backfill.refresh_due(finished + base, true));

        sqlx::query("DROP TRIGGER fail_graph_write")
            .execute(&graph_pool)
            .await
            .unwrap();
        backfill.step(&ctx, Duration::MAX).await;
        assert!(!graph.backfill_requested());
        assert!(graph
            .generation_extracted("tenant", "generation")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn failed_requested_sweep_restarts_backoff_from_base() {
        let (ctx, graph_pool, _dir) = repair_fixture().await;
        let base = Duration::from_secs(1);
        let cap = Duration::from_secs(3600);
        let mut backfill = GraphBackfill::with_intervals(base, cap);
        backfill.consecutive_noop_sweeps = 31;
        backfill.finished_at = Some(Instant::now() - base);
        assert_eq!(backfill.refresh_interval(false), cap);

        let graph = ctx.graph_store.as_ref().unwrap();
        graph.request_backfill();
        for wait in [base, base * 2] {
            backfill.finished_at = Some(Instant::now() - wait);
            backfill.step(&ctx, Duration::MAX).await;
            assert_eq!(backfill.failed, 1);
            assert_eq!(backfill.rebuilt, 0);
            assert!(!graph.backfill_requested());
            backfill.step(&ctx, Duration::MAX).await;
            let finished = backfill.finished_at.unwrap();
            assert!(!backfill.refresh_due(finished + wait, false));
            assert!(backfill.refresh_due(finished + wait * 2, false));
        }

        sqlx::query("DROP TRIGGER fail_graph_write")
            .execute(&graph_pool)
            .await
            .unwrap();
        backfill.finished_at = Some(Instant::now() - base * 4);
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.rebuilt, 1);
        assert!(graph
            .generation_extracted("tenant", "generation")
            .await
            .unwrap());
        backfill.step(&ctx, Duration::MAX).await;
        assert_eq!(backfill.refresh_interval(false), base);
    }
}

async fn current_generations(
    pool: &SqlitePool,
    tenant_id: &str,
    generations: &[&str],
) -> Result<HashSet<String>, sqlx::Error> {
    if generations.is_empty() {
        return Ok(HashSet::new());
    }
    let current = sqlx::query_scalar(
        "SELECT generation FROM graph_generations
         WHERE tenant_id = ?1 AND extractor_version >= ?2
           AND generation IN (SELECT value FROM json_each(?3))",
    )
    .bind(tenant_id)
    .bind(GRAPH_EXTRACTOR_VERSION)
    .bind(sqlx::types::Json(generations))
    .fetch_all(pool)
    .await?;
    Ok(current.into_iter().collect())
}

/// The on-disk copy of exactly this version: the file at its path in a
/// checkout whose bytes hash to the generation's. The checkouts of the
/// branches that hold the version are tried first; then every other checkout,
/// because a version is often byte-identical elsewhere (a trunk nobody has
/// checked out shares most files with the main folder's branch). A row with
/// no branch set is a legacy row; its one tree is the watch root.
fn locate_version(p: &Pending) -> Option<PathBuf> {
    let checkouts = BranchCheckouts::discover_cached(&p.watch_root);
    let mut roots: Vec<&Path> = if p.branches.is_empty() {
        vec![p.watch_root.as_path()]
    } else {
        p.branches
            .iter()
            .filter_map(|b| checkouts.root_for(b))
            .collect()
    };
    for root in checkouts.all_roots() {
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots.into_iter().find_map(|root| {
        let abs = root.join(&p.relative_path);
        let matches =
            abs.is_file() && compute_file_hash(&abs).is_ok_and(|hash| hash == p.file_hash);
        matches.then_some(abs)
    })
}

/// A version staged from git; its temp dir lives as long as this does.
struct StagedVersion {
    _dir: tempfile::TempDir,
    path: PathBuf,
}

/// A version no checkout holds, read from git: the tip of a branch that holds
/// it and that nobody has checked out — a trunk beside a main folder on another
/// branch, a merged branch whose local ref survives (1,284 such versions on the
/// live stack, 2026-10-05). Staged in a temp dir at its relative path, because
/// language detection reads the name, and accepted only when it hashes to the
/// generation's own hash: a tip that moved on no longer holds this version.
fn stage_from_git(p: &Pending) -> Option<StagedVersion> {
    // The relative path becomes a path under the temp dir: plain names only.
    let plain = Path::new(&p.relative_path)
        .components()
        .all(|c| matches!(c, Component::Normal(_)));
    if !plain {
        return None;
    }
    p.branches.iter().find_map(|branch| {
        let bytes = crate::git::blob_at_branch_tip(&p.watch_root, branch, &p.relative_path)?;
        if wqm_common::hashing::compute_bytes_hash(&bytes) != p.file_hash {
            return None;
        }
        let dir = tempfile::Builder::new()
            .prefix("wqm-graph-version-")
            .tempdir()
            .ok()?;
        let path = dir.path().join(&p.relative_path);
        std::fs::create_dir_all(path.parent()?).ok()?;
        std::fs::write(&path, bytes).ok()?;
        Some(StagedVersion { _dir: dir, path })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sweep_pages_in_active_order_and_defers_rows_added_mid_sweep() {
        use crate::tracked_files_schema::schema::{
            CREATE_TRACKED_FILES_V41_INDEXES_SQL, CREATE_TRACKED_FILES_V41_SQL,
        };
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(crate::watch_folders_schema::CREATE_WATCH_FOLDERS_SQL)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(CREATE_TRACKED_FILES_V41_SQL)
            .execute(&pool)
            .await
            .unwrap();
        for index in CREATE_TRACKED_FILES_V41_INDEXES_SQL {
            sqlx::query(index).execute(&pool).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO watch_folders (watch_id, path, collection, tenant_id,
                                         is_active, enabled, created_at, updated_at)
             VALUES ('idle', '/idle', 'projects', 'a', 0, 1, '', ''),
                    ('active', '/active', 'projects', 'b', 1, 1, '', ''),
                    ('disabled', '/disabled', 'projects', 'c', 1, 0, '', '')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let insert = "INSERT INTO tracked_files (watch_folder_id, relative_path, file_hash,
                                                 file_mtime, created_at, updated_at)
                      SELECT 'active', CAST(value AS TEXT), 'hash', '', '', ''
                      FROM json_each(?1)";
        sqlx::query(insert)
            .bind(sqlx::types::Json((1..=PAGE_SIZE + 1).collect::<Vec<_>>()))
            .execute(&pool)
            .await
            .unwrap();

        let mut sweep = Sweep::start(&pool, None, &[]).await.unwrap();
        assert_eq!(
            sweep.folders,
            VecDeque::from([String::from("active"), String::from("idle")])
        );
        sqlx::query(insert)
            .bind("[9999]")
            .execute(&pool)
            .await
            .unwrap();

        let first = sweep.page(&pool, "active").await.unwrap();
        assert_eq!(first.len(), PAGE_SIZE as usize);
        assert_eq!(first[0].get::<i64, _>("file_id"), 1);
        sweep.advance(&first);

        let last = sweep.page(&pool, "active").await.unwrap();
        assert_eq!(last.len(), 1);
        assert_eq!(last[0].get::<i64, _>("file_id"), PAGE_SIZE + 1);
        sweep.advance(&last);
        assert_eq!(sweep.folders, VecDeque::from([String::from("idle")]));
        assert!(sweep.page(&pool, "idle").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn page_probe_filters_by_generation_tenant_and_extractor_version() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            "CREATE TABLE graph_generations (
                 tenant_id TEXT, generation TEXT, extractor_version INTEGER,
                 PRIMARY KEY (tenant_id, generation)
             )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO graph_generations VALUES
             ('project', 'current', ?1), ('project', 'stale', ?1 - 1),
             ('project', 'outside-page', ?1), ('other', 'elsewhere', ?1)",
        )
        .bind(GRAPH_EXTRACTOR_VERSION)
        .execute(&pool)
        .await
        .unwrap();

        let page = ["current", "stale", "elsewhere", "missing"];
        assert_eq!(
            current_generations(&pool, "project", &page).await.unwrap(),
            HashSet::from([String::from("current")]),
        );
    }

    fn pending(root: &Path, rel: &str, hash: &str, branches: &[&str]) -> Pending {
        Pending {
            file_id: 1,
            tenant_id: "t".into(),
            collection: "projects".into(),
            watch_root: root.to_path_buf(),
            relative_path: rel.into(),
            generation: "g".into(),
            file_hash: hash.into(),
            branches: branches.iter().map(|b| b.to_string()).collect(),
        }
    }

    #[test]
    fn a_version_is_found_only_where_its_bytes_are() {
        // Not a git repository: one tree, whatever label the rows carry.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.rs");
        std::fs::write(&file, "fn a() {}\n").unwrap();
        let hash = compute_file_hash(&file).unwrap();

        assert_eq!(
            locate_version(&pending(dir.path(), "a.rs", &hash, &["main"])),
            Some(file.clone())
        );
        // Another version of the same path: the disk holds different bytes.
        assert_eq!(
            locate_version(&pending(dir.path(), "a.rs", "not-this-hash", &["main"])),
            None
        );
        // A path no checkout has.
        assert_eq!(
            locate_version(&pending(dir.path(), "gone.rs", &hash, &["main"])),
            None
        );
        // A branch with no checkout of its own: found wherever the bytes are.
        assert_eq!(
            locate_version(&pending(dir.path(), "a.rs", &hash, &["develop"])),
            Some(file.clone())
        );
        // A legacy row (no branch set) is looked up in the watch root.
        assert_eq!(
            locate_version(&pending(dir.path(), "a.rs", &hash, &[])),
            Some(file)
        );
    }

    /// A repository whose branch `feat` holds `src/a.rs` in git only: no
    /// checkout has that version on disk.
    fn repo_with_branch_only_version(content: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        let blob = repo.blob(content.as_bytes()).unwrap();
        let mut src = repo.treebuilder(None).unwrap();
        src.insert("a.rs", blob, 0o100644).unwrap();
        let mut root = repo.treebuilder(None).unwrap();
        root.insert("src", src.write().unwrap(), 0o040000).unwrap();
        let tree = repo.find_tree(root.write().unwrap()).unwrap();
        let sig = git2::Signature::now("t", "t@t").unwrap();
        let commit = repo.commit(None, &sig, &sig, "c", &tree, &[]).unwrap();
        repo.reference("refs/heads/feat", commit, true, "").unwrap();
        dir
    }

    #[test]
    fn a_version_only_git_holds_is_staged_from_its_branch_tip() {
        let content = "fn feat() {}\n";
        let dir = repo_with_branch_only_version(content);
        let hash = wqm_common::hashing::compute_content_hash(content);
        // Held by a deleted branch and by `feat`, which no checkout has.
        let p = pending(dir.path(), "src/a.rs", &hash, &["gone", "feat"]);
        assert_eq!(locate_version(&p), None, "no checkout holds it");

        let staged = stage_from_git(&p).expect("staged from feat's tip");
        assert_eq!(
            compute_file_hash(&staged.path).unwrap(),
            hash,
            "feat's bytes"
        );
        assert!(
            staged.path.ends_with("src/a.rs"),
            "staged under its own name, for language detection"
        );

        // Another version of the path: the tip does not hold it.
        let other = pending(dir.path(), "src/a.rs", "another-hash", &["feat"]);
        assert!(stage_from_git(&other).is_none());
        // Only deleted branches hold it: nothing to read.
        let dead = pending(dir.path(), "src/a.rs", &hash, &["gone"]);
        assert!(stage_from_git(&dead).is_none());
        // A path that would leave the staging dir is never written.
        let escape = pending(dir.path(), "../a.rs", &hash, &["feat"]);
        assert!(stage_from_git(&escape).is_none());
    }
}
