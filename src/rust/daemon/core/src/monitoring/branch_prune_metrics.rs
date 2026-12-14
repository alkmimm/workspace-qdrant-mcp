//! Branch-prune backlog per tenant, as of the last prune cycle.
//!
//! * `memexd_branch_prune_deferred_rows` — covered row deletes the per-cycle
//!   cap (`WQM_BRANCH_PRUNE_COVERED_CAP`) left for later cycles: the backlog.
//! * `memexd_branch_prune_enqueued_rows` — row deletes the cycle enqueued (one
//!   Qdrant write each).
//! * `memexd_branch_prune_enqueued_tags` — dead-branch tags those deletes
//!   strip. Above `enqueued_rows`, each extra tag is a point copy the per-row
//!   coalescing saved.
//!
//! Until 2026-12-14 the backlog only existed in a log line
//! (`deferred_to_next_cycle`); tecsul sat on ~89k deferred deletes for days
//! while qdrant rewrote GBs per cycle, with nothing to alert on.

use std::collections::BTreeMap;

use once_cell::sync::Lazy;
use prometheus::{IntGaugeVec, Opts};

use super::METRICS;

fn gauge(name: &str, help: &str) -> IntGaugeVec {
    let gauge = IntGaugeVec::new(Opts::new(name, help), &["tenant_id"]).expect("valid metric");
    if let Err(e) = METRICS.registry.register(Box::new(gauge.clone())) {
        tracing::warn!("register {name}: {e}");
    }
    gauge
}

static DEFERRED_ROWS: Lazy<IntGaugeVec> = Lazy::new(|| {
    gauge(
        "memexd_branch_prune_deferred_rows",
        "Covered branch-prune row deletes deferred to later cycles by the per-cycle cap",
    )
});
static ENQUEUED_ROWS: Lazy<IntGaugeVec> = Lazy::new(|| {
    gauge(
        "memexd_branch_prune_enqueued_rows",
        "Branch-prune row deletes enqueued by the last cycle",
    )
});
static ENQUEUED_TAGS: Lazy<IntGaugeVec> = Lazy::new(|| {
    gauge(
        "memexd_branch_prune_enqueued_tags",
        "Dead-branch tags stripped by the row deletes the last cycle enqueued",
    )
});

/// One watch folder's outcome in a prune cycle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchPruneSample {
    pub tenant_id: String,
    pub enqueued_rows: u64,
    pub enqueued_tags: u64,
    pub deferred_rows: u64,
}

/// Sum the samples per tenant (a tenant may own several watch folders).
fn per_tenant(samples: &[BranchPruneSample]) -> BTreeMap<&str, (u64, u64, u64)> {
    let mut out: BTreeMap<&str, (u64, u64, u64)> = BTreeMap::new();
    for s in samples {
        let e = out.entry(s.tenant_id.as_str()).or_default();
        e.0 += s.enqueued_rows;
        e.1 += s.enqueued_tags;
        e.2 += s.deferred_rows;
    }
    out
}

/// Replace every series with this cycle's samples. A watched tenant always
/// reports a value — 0 when it has nothing to prune — so "no backlog" is a
/// real sample, and an unwatched tenant drops out.
pub fn publish_branch_prune(samples: &[BranchPruneSample]) {
    DEFERRED_ROWS.reset();
    ENQUEUED_ROWS.reset();
    ENQUEUED_TAGS.reset();
    for (tenant, (rows, tags, deferred)) in per_tenant(samples) {
        ENQUEUED_ROWS.with_label_values(&[tenant]).set(rows as i64);
        ENQUEUED_TAGS.with_label_values(&[tenant]).set(tags as i64);
        DEFERRED_ROWS
            .with_label_values(&[tenant])
            .set(deferred as i64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(tenant: &str, rows: u64, tags: u64, deferred: u64) -> BranchPruneSample {
        BranchPruneSample {
            tenant_id: tenant.to_string(),
            enqueued_rows: rows,
            enqueued_tags: tags,
            deferred_rows: deferred,
        }
    }

    #[test]
    fn branch_prune_metrics_sum_watch_folders_of_one_tenant() {
        // tecsul owns two watch folders: both count toward one series.
        let samples = [
            sample("a4557dcc354e", 500, 5200, 8000),
            sample("a4557dcc354e", 0, 0, 3),
            sample("other", 1, 1, 0),
        ];
        let t = per_tenant(&samples);
        assert_eq!(t["a4557dcc354e"], (500, 5200, 8003));
        assert_eq!(t["other"], (1, 1, 0));
    }

    #[test]
    fn branch_prune_metrics_replace_the_previous_cycle() {
        publish_branch_prune(&[sample("gone-tenant", 1, 2, 3)]);
        publish_branch_prune(&[sample("t-now", 4, 5, 6)]);
        assert_eq!(DEFERRED_ROWS.with_label_values(&["t-now"]).get(), 6);
        assert_eq!(ENQUEUED_TAGS.with_label_values(&["t-now"]).get(), 5);
        let out = METRICS.encode().unwrap();
        assert!(
            out.contains(r#"memexd_branch_prune_deferred_rows{tenant_id="t-now"} 6"#),
            "{out}"
        );
        // A tenant absent from the latest cycle no longer exports a series.
        assert!(!out.contains("gone-tenant"), "{out}");
    }
}
