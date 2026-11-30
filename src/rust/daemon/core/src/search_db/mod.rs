//! Search Database Manager
//!
//! Manages a separate SQLite database (`search.db`) for FTS5 code search index.
//! This is separated from `state.db` to eliminate lock contention between state
//! operations and FTS5 batch writes (which can take 2+ seconds).
//!
//! Schema versioning is independent from `state.db` -- search.db starts at version 1.
//! WAL mode is enabled for concurrent read access during writes.

mod batch_finalize;
pub mod batch_writer;
pub mod branch_mirror;
mod code_lines;
mod fts;
mod migrations;
pub mod orphan_gc;
pub mod types;

#[cfg(test)]
mod tests_code_lines;
#[cfg(test)]
mod tests_fts;
#[cfg(test)]
mod tests_metadata;
#[cfg(test)]
mod tests_rebalance;
#[cfg(test)]
mod tests_rebalance_stress;
#[cfg(test)]
mod tests_schema;

pub use batch_writer::{Fts5Sender, Fts5WorkItem};
pub use types::{
    search_db_path_from_state, InsertedLine, RebalanceResult, SearchDbError, SearchDbResult,
    SEARCH_DB_FILENAME, SEARCH_SCHEMA_VERSION,
};

use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    ConnectOptions, Executor, Sqlite, SqliteConnection, SqlitePool,
};
use std::path::{Path, PathBuf};
use tracing::{debug, info, warn};

use types::SearchDbResult as Result;

/// Search database manager for FTS5 code search index.
///
/// Manages a separate SQLite database alongside `state.db` with:
/// - Independent schema versioning (starts at v1)
/// - WAL mode for concurrent reads during FTS5 writes
/// - Foreign keys enabled
pub struct SearchDbManager {
    pool: SqlitePool,
    path: PathBuf,
}

/// One row of `file_metadata_stats_by_tenant_branch`.
#[derive(Debug, Clone)]
pub struct FileMetadataStats {
    pub tenant_id: String,
    pub branch: String,
    pub file_count: i64,
    pub total_bytes: i64,
    pub skipped_count: i64,
}

/// Change-aware reader for periodic file metadata metrics.
pub struct FileMetadataStatsReader {
    connection: SqliteConnection,
    last_version: Option<i64>,
}

impl FileMetadataStatsReader {
    pub async fn open(path: &Path) -> Result<Self> {
        let connection = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .connect()
            .await?;
        Ok(Self {
            connection,
            last_version: None,
        })
    }

    /// Returns the initial snapshot and refreshes it after external commits.
    /// SQLite only defines comparisons between reads on the same connection.
    pub async fn refresh_if_changed(&mut self) -> Result<Option<Vec<FileMetadataStats>>> {
        let version = sqlx::query_scalar("PRAGMA data_version")
            .fetch_one(&mut self.connection)
            .await?;
        if self.last_version == Some(version) {
            return Ok(None);
        }

        let rows = file_metadata_stats(&mut self.connection).await?;
        // Remember the version from before the query. A commit racing this
        // refresh will still invalidate the snapshot at the next tick.
        self.last_version = Some(version);
        Ok(Some(rows))
    }
}

async fn file_metadata_stats<'e>(
    executor: impl Executor<'e, Database = Sqlite>,
) -> Result<Vec<FileMetadataStats>> {
    // Layer 2 stage 2: `branches` is a JSON set, so a file shared by N
    // branches counts once per branch (same per-(tenant,branch) semantics as
    // the old per-branch rows). `json_each` expands the set; a LEFT JOIN keeps
    // rows with an EMPTY set (e.g. libraries, or a NULL-branch upsert) so they
    // still contribute to the gauge under the literal "(none)" branch label —
    // dropping them would silently undercount indexed files.
    let rows: Vec<(String, String, i64, i64, i64)> = sqlx::query_as(
        "WITH branch_sets AS (
             SELECT tenant_id, branches, COUNT(*) AS file_count,
                    COALESCE(SUM(size_bytes), 0) AS total_bytes,
                    SUM(CASE WHEN fts5_skipped = 1 THEN 1 ELSE 0 END) AS skipped_count
             FROM file_metadata
             GROUP BY tenant_id, branches
         )
         SELECT \
             s.tenant_id, \
             COALESCE(je.value, '(none)') AS branch, \
             SUM(s.file_count), SUM(s.total_bytes), SUM(s.skipped_count)
         FROM branch_sets s \
         LEFT JOIN json_each(s.branches) je \
         GROUP BY s.tenant_id, COALESCE(je.value, '(none)')",
    )
    .fetch_all(executor)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(tenant_id, branch, file_count, total_bytes, skipped_count)| FileMetadataStats {
                tenant_id,
                branch,
                file_count,
                total_bytes,
                skipped_count,
            },
        )
        .collect())
}

impl SearchDbManager {
    /// Create a new search database manager.
    ///
    /// Opens (or creates) the database at the given path, enables WAL mode
    /// and foreign keys, then runs any pending schema migrations.
    pub async fn new<P: AsRef<Path>>(database_path: P) -> Result<Self> {
        let path = database_path.as_ref().to_path_buf();
        info!("Initializing search database: {}", path.display());

        // busy_timeout and synchronous are connection-level PRAGMAs, so they
        // must be set on `SqliteConnectOptions` — sqlx re-applies those on EVERY
        // connection the pool opens. Setting busy_timeout via a one-shot
        // `PRAGMA busy_timeout` on the built pool only lands on whichever single
        // connection served that query; the other `max_connections - 1` stay at
        // busy_timeout=0 and hit `database is locked` the instant an FTS5 batch
        // write holds the write lock (observed in the field). This mirrors the
        // canonical state.db pool in `queue_config.rs`.
        let connect_options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
            // NORMAL is safe under WAL and skips the per-commit full fsync.
            // search.db is a rebuildable derived index, so the only cost of the
            // WAL/NORMAL trade-off (losing the last commit on an OS-level crash)
            // is a re-index, and it shortens how long a batch write holds the
            // write lock — directly easing the contention this pool sees.
            .synchronous(sqlx::sqlite::SqliteSynchronous::Normal)
            // 30s matches state.db: a contending writer waits out the FTS5 batch
            // write lock instead of erroring immediately with SQLITE_BUSY.
            .busy_timeout(std::time::Duration::from_secs(30))
            .foreign_keys(true);

        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(connect_options)
            .await?;

        // Verify WAL mode is active
        let journal_mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&pool)
            .await?;
        if journal_mode.to_lowercase() != "wal" {
            warn!(
                "Expected WAL journal mode, got '{}'. Performance may be degraded.",
                journal_mode
            );
        } else {
            debug!("WAL mode confirmed for search.db (busy_timeout=30000ms)");
        }

        let manager = Self { pool, path };
        manager.run_migrations().await?;

        Ok(manager)
    }

    /// Create a search database manager from an existing pool.
    ///
    /// Use when you already have a connection pool (e.g., in tests).
    /// Caller is responsible for running migrations.
    pub fn with_pool(pool: SqlitePool, path: PathBuf) -> Self {
        Self { pool, path }
    }

    /// Get a reference to the connection pool.
    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Get the database file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Close the database connection pool.
    pub async fn close(&self) {
        info!("Closing search database: {}", self.path.display());
        self.pool.close().await;
    }

    /// Aggregate `file_metadata` stats grouped by `(tenant_id, branch)`.
    ///
    /// Returns one row per pair with `(file_count, total_bytes, skipped_count)`
    /// where `skipped_count` is the number of rows with `fts5_skipped = 1`
    /// (search.db v8). Used by the Prometheus exporter in
    /// `memexd::background::start_file_metadata_exporter` to populate the
    /// `indexed_files_*` and `fts5_skipped_files_count` gauges every ~30s.
    ///
    /// `NULL` branch is normalized to the literal string `"(none)"` so the
    /// gauge label is non-empty (Prometheus dislikes empty label values in
    /// aggregations) and matches the convention used elsewhere in the daemon.
    pub async fn file_metadata_stats_by_tenant_branch(&self) -> Result<Vec<FileMetadataStats>> {
        file_metadata_stats(&self.pool).await
    }

    /// Drop a single branch from a file's `file_metadata` `branches` set without
    /// deleting its `code_lines` (Layer 2 stage 2 — other branches still hold the
    /// content). No-op if the branch is absent.
    pub async fn remove_branch_from_file_metadata(&self, file_id: i64, branch: &str) -> Result<()> {
        sqlx::query(
            "UPDATE file_metadata
             SET branches = (SELECT json_group_array(value) FROM json_each(branches) WHERE value != ?2)
             WHERE file_id = ?1",
        )
        .bind(file_id)
        .bind(branch)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Append `branch` to the `branches` set of every `file_metadata` row in
    /// `file_ids` that does not already carry it.
    ///
    /// The BULK counterpart of the per-file FTS5 re-key the cross-branch dedup
    /// fast-path enqueues: the branch-switch bulk-membership op uses it so a
    /// `git checkout` updates search.db in one statement instead of one row at a
    /// time. Idempotent (the `NOT EXISTS` guard); `code_lines` are untouched
    /// (they are keyed by `file_id` and shared across branches). No-op on an
    /// empty list.
    ///
    /// Keyed by `file_id` — NOT `base_point`. A `base_point`
    /// (`SHA256(tenant|relative_path|file_hash)`) is shared by every clone /
    /// worktree of a project holding that exact content, but each has its own
    /// `tracked_files`/`file_metadata` row (its own `file_id`). Tagging by
    /// `base_point` therefore stamped this branch onto SIBLING worktrees'
    /// generations, whose authority never carried it — the `file_metadata`
    /// branch-set drifted WIDER than `tracked_files` and a branch-scoped `grep`
    /// returned those stale generations as duplicate hits. The caller resolves
    /// the exact `file_id`s from the authority (watch-folder scoped) so the
    /// mirror stays in lockstep with `tracked_files`.
    pub async fn add_branch_to_file_metadata_by_file_ids(
        &self,
        file_ids: &[i64],
        branch: &str,
    ) -> Result<()> {
        if file_ids.is_empty() {
            return Ok(());
        }
        let placeholders = vec!["?"; file_ids.len()].join(", ");
        let sql = format!(
            "UPDATE file_metadata
             SET branches = json_insert(branches, '$[#]', ?)
             WHERE file_id IN ({placeholders})
               AND NOT EXISTS (SELECT 1 FROM json_each(file_metadata.branches) WHERE value = ?)"
        );
        let mut q = sqlx::query(&sql).bind(branch);
        for id in file_ids {
            q = q.bind(id);
        }
        q.bind(branch).execute(&self.pool).await?;
        Ok(())
    }

    // ========================================================================
    // Schema management
    // ========================================================================

    /// Get the current schema version. Returns None for a fresh database.
    pub async fn get_schema_version(&self) -> Result<Option<i32>> {
        let table_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_schema_version')",
        )
        .fetch_one(&self.pool)
        .await?;

        if !table_exists {
            return Ok(None);
        }

        let version: Option<i32> =
            sqlx::query_scalar("SELECT MAX(version) FROM search_schema_version")
                .fetch_optional(&self.pool)
                .await?
                .flatten();

        Ok(version)
    }

    /// Run all pending migrations up to SEARCH_SCHEMA_VERSION.
    async fn run_migrations(&self) -> Result<()> {
        // Create the schema version table if it doesn't exist
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS search_schema_version (
                version INTEGER PRIMARY KEY,
                applied_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            )
            "#,
        )
        .execute(&self.pool)
        .await?;

        let current = self.get_schema_version().await?.unwrap_or(0);
        info!(
            "Search DB schema version: {}, target: {}",
            current, SEARCH_SCHEMA_VERSION
        );

        if current > SEARCH_SCHEMA_VERSION {
            return Err(SearchDbError::DowngradeNotSupported {
                db_version: current,
                code_version: SEARCH_SCHEMA_VERSION,
            });
        }

        if current == SEARCH_SCHEMA_VERSION {
            debug!("Search DB schema is up to date");
            return Ok(());
        }

        for version in (current + 1)..=SEARCH_SCHEMA_VERSION {
            info!("Running search DB migration to version {}", version);
            migrations::run_migration(&self.pool, version).await?;
            sqlx::query("INSERT INTO search_schema_version (version) VALUES (?1)")
                .bind(version)
                .execute(&self.pool)
                .await?;
        }

        info!(
            "Search DB migrations complete. Now at version {}",
            SEARCH_SCHEMA_VERSION
        );
        Ok(())
    }
}
