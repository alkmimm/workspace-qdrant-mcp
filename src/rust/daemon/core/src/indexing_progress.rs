//! Shared per-tenant indexing-progress helpers.
//!
//! The gRPC `GetProjectStatus` handler and the Prometheus exporter both
//! need the same rate / ETA math. This module owns:
//!   - the rolling-window rate query against `tracked_files.updated_at`
//!   - the ETA computation with cold-start guard and cap
//!
//! Keeping it here (rather than in the gRPC crate) lets the
//! `start_queue_depth_exporter` background task call it without a circular
//! crate dependency.

use sqlx::SqlitePool;

/// Rolling window for ETA rate computation. Five minutes balances
/// burst noise (LSP startup, rename storms) against responsiveness.
pub const RATE_WINDOW_SECONDS: i64 = 300;

/// Minimum window of activity required before publishing an ETA.
/// Below this we return `None` so callers show "warming up" instead
/// of a wildly skewed estimate.
pub const MIN_RATE_WINDOW_SECONDS: i64 = 60;

/// Hard cap on the ETA we publish — anything beyond 24h is more
/// confusing than useful.
pub const ETA_CAP_SECONDS: i64 = 24 * 60 * 60;

/// SQLite can index ISO timestamps, including legacy values with offsets.
/// Ignore malformed values and special values like "now" that would make
/// the index expression non-deterministic.
pub(crate) const TRACKED_UPDATE_EPOCH_SQL: &str =
    "CASE WHEN updated_at GLOB '[0-9][0-9][0-9][0-9]-*' THEN unixepoch(updated_at) END";

/// Estimate the recent indexing rate for one tenant.
pub async fn rate_files_per_sec(pool: &SqlitePool, tenant_id: &str) -> Option<f64> {
    recent_rate(pool, Some(tenant_id), chrono::Utc::now().timestamp()).await
}

/// Fall back to progress across all tenants when a tenant is waiting its turn.
pub async fn global_rate_files_per_sec(pool: &SqlitePool) -> Option<f64> {
    recent_rate(pool, None, chrono::Utc::now().timestamp()).await
}

fn recent_rate_sql(for_tenant: bool) -> String {
    let filter = if for_tenant {
        "AND EXISTS (
             SELECT 1 FROM watch_folders wf
             WHERE wf.watch_id = tf.watch_folder_id AND wf.tenant_id = ?2
         )"
    } else {
        ""
    };
    format!(
        "SELECT COUNT(*), MIN({TRACKED_UPDATE_EPOCH_SQL})
         FROM tracked_files tf
         WHERE ({TRACKED_UPDATE_EPOCH_SQL}) >= ?1 {filter}"
    )
}

async fn recent_rate(pool: &SqlitePool, tenant_id: Option<&str>, now: i64) -> Option<f64> {
    let sql = recent_rate_sql(tenant_id.is_some());
    let query = sqlx::query_as::<_, (i64, Option<i64>)>(&sql).bind(now - RATE_WINDOW_SECONDS);
    let query = match tenant_id {
        Some(tenant) => query.bind(tenant),
        None => query,
    };
    let (recent, oldest) = query.fetch_one(pool).await.ok()?;
    rate_from_window(recent, now - oldest?)
}

/// Turn a `(recent_count, window_seconds)` pair into a files/sec rate, applying
/// the cold-start guard: `None` until at least [`MIN_RATE_WINDOW_SECONDS`] of
/// activity with a positive count, so callers show "warming up" rather than a
/// wildly skewed estimate. The window is clamped to [`RATE_WINDOW_SECONDS`].
fn rate_from_window(recent: i64, window: i64) -> Option<f64> {
    if window < MIN_RATE_WINDOW_SECONDS || recent <= 0 {
        return None;
    }
    let effective_window = window.min(RATE_WINDOW_SECONDS).max(1) as f64;
    Some((recent as f64) / effective_window)
}

/// Estimate seconds remaining to drain `(pending + in_progress)` items
/// at the given rate. Returns `None` when the rate is unknown or zero
/// with work remaining. Returns `Some(0)` when nothing is in flight.
/// Capped at [`ETA_CAP_SECONDS`].
pub fn estimate_eta_seconds(pending: i64, in_progress: i64, rate: Option<f64>) -> Option<i64> {
    let remaining = pending + in_progress;
    if remaining <= 0 {
        return Some(0);
    }
    let rate = rate?;
    if rate <= 0.0 {
        return None;
    }
    let raw = (remaining as f64) / rate;
    let capped = raw.min(ETA_CAP_SECONDS as f64).max(0.0) as i64;
    Some(capped)
}

/// Observe the indexing rate only when the queue has work to estimate.
pub async fn estimate_eta_with_rate(
    pending: i64,
    in_progress: i64,
    rate: impl std::future::Future<Output = Option<f64>>,
) -> Option<i64> {
    if pending + in_progress <= 0 {
        return Some(0);
    }
    estimate_eta_seconds(pending, in_progress, rate.await)
}

/// Sentinel value used in the Prometheus gauge to indicate "unknown".
/// Prometheus has no native null; PromQL can filter via `>= 0` to
/// hide rows where the daemon can't estimate yet.
pub const UNKNOWN_ETA_SENTINEL: i64 = -1;

/// Encode an `Option<i64>` ETA into the gauge sentinel form.
pub fn eta_for_gauge(eta_seconds: Option<i64>) -> i64 {
    eta_seconds.unwrap_or(UNKNOWN_ETA_SENTINEL)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_eta_does_not_observe_rate() {
        let rate = async { panic!("an empty queue does not need a rate") };
        assert_eq!(estimate_eta_with_rate(0, 0, rate).await, Some(0));
        assert_eq!(
            estimate_eta_with_rate(3, 1, std::future::ready(Some(2.0))).await,
            Some(2)
        );
    }

    #[tokio::test]
    async fn recent_rate_uses_migrated_index_and_respects_tenant_and_time_zone() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let manager = crate::SchemaManager::new(pool.clone());
        manager.run_migrations().await.unwrap();
        sqlx::query(
            "INSERT INTO watch_folders (watch_id, tenant_id, path, collection, created_at, updated_at)
             VALUES ('a', 'project-a', '/a', 'projects', '', ''),
                    ('b', 'project-b', '/b', 'projects', '', '')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let now = 1_800_000_000;
        for (n, watch, updated_at) in [
            (1, "a", "2027-01-15T07:57:00Z"),
            (2, "a", "2027-01-15T04:58:00-03:00"),
            (3, "a", "2027-01-15 07:50:00"),
            (4, "a", "now"),
            (5, "b", "2027-01-15T07:56:00Z"),
        ] {
            sqlx::query(
                "INSERT INTO tracked_files
                 (watch_folder_id, relative_path, file_mtime, file_hash, created_at, updated_at)
                 VALUES (?1, ?2, '', 'hash', '', ?3)",
            )
            .bind(watch)
            .bind(format!("{n}.rs"))
            .bind(updated_at)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert_eq!(
            recent_rate(&pool, Some("project-a"), now).await,
            Some(2.0 / 180.0)
        );
        assert_eq!(recent_rate(&pool, None, now).await, Some(3.0 / 240.0));
        assert_eq!(recent_rate(&pool, Some("absent"), now).await, None);
        for tenant in [None, Some("project-a")] {
            let sql = format!("EXPLAIN QUERY PLAN {}", recent_rate_sql(tenant.is_some()));
            let query = sqlx::query(&sql).bind(now - RATE_WINDOW_SECONDS);
            let query = match tenant {
                Some(tenant) => query.bind(tenant),
                None => query,
            };
            let plan = query.fetch_all(&pool).await.unwrap();
            use sqlx::Row;
            assert!(plan.iter().any(|row| {
                let detail: &str = row.get(3);
                detail.contains("idx_tracked_files_indexing_epoch") && detail.contains(">?")
            }));
        }
    }

    #[test]
    fn rate_from_window_warming_up_below_min_window() {
        // Active but only 30s of history -> still warming up.
        assert_eq!(rate_from_window(100, 30), None);
    }

    #[test]
    fn rate_from_window_warming_up_when_no_recent_rows() {
        // A full window but nothing processed recently -> no rate.
        assert_eq!(rate_from_window(0, 300), None);
    }

    #[test]
    fn rate_from_window_computes_rate_once_warm() {
        // 150 files over a 300s window -> 0.5 files/sec.
        assert_eq!(rate_from_window(150, 300), Some(0.5));
    }

    #[test]
    fn rate_from_window_clamps_window_to_max() {
        // window longer than RATE_WINDOW_SECONDS is clamped to it.
        assert_eq!(rate_from_window(300, 600), Some(1.0));
    }

    #[test]
    fn eta_is_zero_when_nothing_in_flight() {
        assert_eq!(estimate_eta_seconds(0, 0, None), Some(0));
        assert_eq!(estimate_eta_seconds(0, 0, Some(5.0)), Some(0));
    }

    #[test]
    fn eta_warming_up_when_rate_unknown_with_work() {
        assert_eq!(estimate_eta_seconds(100, 0, None), None);
    }

    #[test]
    fn eta_computes_from_rate() {
        // 100 remaining at 5 files/sec -> 20s.
        assert_eq!(estimate_eta_seconds(80, 20, Some(5.0)), Some(20));
    }

    #[test]
    fn eta_capped_at_24h() {
        // 1 item at a glacial rate would exceed the cap -> clamped.
        assert_eq!(
            estimate_eta_seconds(1, 0, Some(0.0000001)),
            Some(ETA_CAP_SECONDS)
        );
    }
}
