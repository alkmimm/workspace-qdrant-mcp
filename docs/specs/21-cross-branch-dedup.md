# Cross-Branch File Dedup

**Status**: **Layer 1 (skip the embed) — SHIPPED.** Layer 2 (share one point
across branches) — designed, not implemented.

> **Update 2026-05-31.** Layer 1 below is implemented and wired into the
> ingestion path; the per-file embed is skipped on cross-branch duplicates by
> copying the existing Qdrant vectors under a new `base_point`. A second,
> related mechanism — in-place `tracked_files` re-keying on `git checkout` — also
> shipped. Both are described in [What shipped](#what-shipped). Layer 2 (drop
> `branch` from `base_point` and share a single point via a `branches[]` payload
> array) remains the open follow-up. The original design text is preserved below
> for rationale.

> **Update 2026-06-24.** **Layer 2 SHIPPED** (PR #124): `base_point` is now
> branch-agnostic (`SHA256(tenant | relative_path | file_hash)`), one physical
> Qdrant point is shared across branches, and `branch` lives as a JSON **set** in
> the point payload, in `tracked_files.branches`, and in `file_metadata.branches`
> (search.db) — branch-scoped search/grep filter on set membership. The dedup
> fast-path (`strategies/processing/file/branch_dedup.rs::try_branch_dedup`)
> appends the branch to the shared point via `StorageClient::add_branch_to_base_point`
> instead of copying vectors. **Bulk branch-membership (PR #167):** a `git
> checkout` no longer enqueues one `File/Add` per unchanged file — the
> branch-switch handler enqueues a few `(Tenant, Scan)` ops carrying a
> `BranchMembershipBulk` marker (the verified, git-identical path list), and the
> tenant processor batches the three-store append (Qdrant `add_branch_to_base_point`
> per base_point, then idempotent `branches`-set merges). Only branch-SWITCH is
> bulked (the no-diff files are byte-identical → safe to re-key by path); the
> event-independent reconcile stays per-file so its hash gate runs.

## Problem

When a user switches branches (`git checkout main` → `git checkout fork/fixes`),
the daemon re-indexes the working tree under the new branch label. Concretely:

- `tracked_files` gets a new row per file with `branch=fork/fixes`.
- `compute_base_point` includes `branch` in its hash, so the new tracked_files
  row gets a different `base_point` than the `main` row for the same physical
  content.
- Qdrant gets a fresh set of points (one per chunk) with new point_ids.
- The expensive **embed** step (FastEmbed ONNX inference per chunk) runs again
  for every chunk.

Measured on workspace-qdrant-mcp: **13 out of 15 sample cross-branch pairs have
IDENTICAL file_hash** between `main` and `fork/fixes` (87% are wasted
re-ingestion). Only 2/15 are real edits.

## Why the architecture mandates this today

1. `base_point = SHA256(tenant_id | branch | relative_path | file_hash)[:32]`
   — branch is in the hash, so identical content on different branches gets
   different base_points.
2. Qdrant payload stores `branch` as a single scalar; search filters by
   `payload.branch == "X"` for branch-scoped queries.
3. `file_metadata.branch` (search.db) plays the same role for FTS5 search.
4. Branch deletion is implemented as `DELETE WHERE branch = ?` — depends on
   each branch owning its own rows.

So the cost of branch isolation is the cost of branch re-ingestion.

## Schema infrastructure already present

- `tracked_files.base_point` (nullable) — exists, populated at insert.
- `idx_tracked_files_base_point` — index on base_point.
- `idx_tracked_files_refcount` on `(base_point, watch_folder_id)` — hints
  that ref-counted sharing was anticipated.
- `idx_tracked_files_dedup` on `(watch_folder_id, relative_path, file_hash)`
  — added 2026-05-27 for fast pre-ingestion lookup.
- `watch_folders.is_active` is already a counter (`SET is_active = is_active + 1`),
  so the codebase has precedent for refcount-style sharing.

## What shipped

Two complementary mechanisms, both of which reuse the dense+sparse vectors
verbatim and skip the dominant per-file cost (FastEmbed ONNX inference):

### A. Ingestion fast-path — `branch_dedup.rs` (this spec's Layer 1)

[`strategies/processing/file/branch_dedup.rs`](../../src/rust/daemon/core/src/strategies/processing/file/branch_dedup.rs),
called from [`ingest.rs`](../../src/rust/daemon/core/src/strategies/processing/file/ingest.rs)
before parse/embed. When a `file/add` or `file/update` arrives and another branch
already has the same `(watch_folder_id, relative_path, file_hash)`:

1. One SQL probe on `idx_tracked_files_dedup` finds the existing `base_point`.
2. `scroll_with_filter_and_vectors` pulls the old points **with vectors**.
3. `rekey_point` re-keys each point to the new `base_point` + branch (reusing the
   dense/sparse vectors and payload verbatim; only `point_id`, `base_point`,
   `branch`, `absolute_path` change) and re-upserts them.
4. A new `tracked_files` row is inserted for the branch with `source="dedup_clone"`
   and the same `chunk_count`.
5. Parse + embed are **skipped**. FTS5 (`search.db`) IS re-indexed for the new
   branch — search filters by `fm.branch = ?`, so FTS rows can't be shared.

On a 0-point scroll (stale row / partial cleanup) it falls back to a full ingest.

### B. Branch-switch re-key — `branch_switch/handlers.rs`

On `git checkout`, the switch handler diffs the two trees. Files **in** the diff
are enqueued for full ingest. Files **not** in the diff (byte-identical to the
old branch) are enqueued as `Add` ops on the new branch via
[`branch_switch/db.rs`](../../src/rust/daemon/core/src/branch_switch/db.rs)
(`fetch_unchanged_relative_paths`) + `enqueue_unchanged_file` — they then hit
mechanism **A** above, which copies the existing Qdrant points + FTS5 rows under
the new branch's `base_point` (no parse, no embed).

> **History / fix 2026-06-18.** The original mechanism B `UPDATE`d
> `tracked_files` in place (`SET branch, base_point`) via a temp-table join — SQL
> only. That relabelled the bookkeeping but never re-keyed the actual Qdrant
> points or `search.db` rows, which stayed under the *old* branch's `base_point`
> / `branch`. Since both `search` (Qdrant `payload.branch`) and `grep`
> (`file_metadata.branch`) filter by branch, every unchanged file came up
> **empty** on the new branch. The fix routes unchanged files through
> mechanism A instead (enqueue as `Add`, not `Update` — the Update pre-flight's
> non-branch-scoped defensive delete would wipe the source branch's points
> before dedup could scroll them). Net effect: the *embed* is still skipped, but
> the points/rows are physically copied so the new branch is searchable.

Net effect: switching or branching skips the (dominant) embed cost; only
genuinely changed files pay the full pipeline. Storage still duplicates per
branch — that is what Layer 2 removes.

**Who follows a branch.** The main folder's HEAD is followed by the git watcher
(B above), a linked worktree by worktree discovery (`branch_switch::worktree_discovery`),
and a local branch with **no** checkout by the branch tip follower
(`branch_switch::branch_tips`, every `WQM_BRANCH_TIP_FOLLOW_SECS`). Such a branch
moves too — a pull in a worktree since removed, `git fetch origin b:b`, a reset —
and until 2026-10-05 nothing followed it: bws-engineer's `master` kept 508
tagged rows at versions its tip no longer had. The follower checks each such
branch once per tip. A tagged path is current when any generation carrying the
tag is the tip's content (per PATH). A path whose content moved, or that the move
touched, is re-ingested from the tip's blob: it is staged under
`<db dir>/branch-tips/` and read through `read_root`, so the ordinary update
path moves the tag (dedup when another branch holds that content), with no
language server for those bytes. A path the tip no longer has drops the tag
through the prune's per-branch delete (C). A tip whose re-ingest could not enter
the queue (an older tip's item for the same path still pending) is planned again
on the next pass, so an intermediate version is never where the branch rests.

**The trunk is followed from git.** Unless the main folder has it checked out
(the watcher follows that disk), the trunk is held by the tip follower wherever
it lives — no checkout, or a linked worktree — at the tip `git::followed_trunk`
names: `origin/<trunk>` when that fast-forwards the local trunk (what
`git pull --ff-only` would check out), else the local trunk (local commits are
never overridden). Agents branch off `origin/<trunk>`, and nothing pulled the
local copy: on 2026-11-11 tecsul's `release/platform` worktree sat 1,406 commits
(2,329 files) behind origin, bws-engineer `master` 52 and backend-api `main` 27.
The same answer is used everywhere the trunk is read: worktree discovery leaves
a worktree on it alone, `git::BranchCheckouts` gives it no checkout (its paths
are never judged against that worktree's possibly older disk), and the fill-in
diffs — `git::paths_changed_between` and the MCP server's `git-branch-diff.ts`
— compare branches against that tip. The first time the follower sees a trunk
that origin is ahead of, it diffs from the local tip, so what origin added
joins in. And once per process the trunk's whole tip is compared with the paths
it is tagged on (`branch_switch::tip_fill`): an eligible file the trunk was never
tagged on is ingested from the tip, recorded tip or not. The last seen tip lived
in memory until state.db v52, so what a restart found already pulled into the
local trunk was in no diff and stayed out for good (2026-12-16: 109 files of
tecsul's `release/platform`, 3,452 of bws-engineer's `master`) — missing from
every branch that fills in from the trunk, and tagged again by every new
worktree. Only the trunk: another branch is meant to hold less than its tip,
since it inherits what it shares. The daemon never fetches: origin's ref is as fresh as the last fetch
anyone ran in the repository. A trunk the main folder has checked out stays
the disk's — pull there.

### C. Branch pruning — orphaned-branch tag removal (delete side)

The inverse of dedup-append. [`startup/reconciliation/branch_prune.rs`](../../src/rust/daemon/core/src/startup/reconciliation/branch_prune.rs)
(`prune_orphaned_branches`, run from the startup/admin reconciliation entrypoint
and then every `WQM_BRANCH_PRUNE_INTERVAL_SECS`, default 900 — one capped cycle
per boot never drained the deleted worktree branches) compares the branches present in `tracked_files` against the repo's **live** git
branches and enqueues `file|delete` for every tracked file on a branch that no
longer exists — otherwise a deleted branch's tags linger in the index forever.
Each delete carries the dead branch and flows through the **branch-scoped,
reference-counted** removal in [`file/delete.rs`](../../src/rust/daemon/core/src/strategies/processing/file/delete.rs)
(`delete_tracked_file`): it drops the branch from the shared `base_point`'s
`branches[]` (Qdrant `remove_branch_from_base_point`) and the row's JSON set, and
deletes the physical point **only** when that empties the set AND no other clone
references the `base_point`. branch_prune's own guards never prune the corpus
branch, a `main`/`master` label, or any project whose HEAD isn't in the live set.
The corpus is the largest tracked branch only when HEAD's own branch holds less
than half as many files (a mislabeled corpus); otherwise HEAD is the corpus, and
a larger dead branch — a deleted worktree carries the trunk's files plus its
own — is pruned like any other (`branch_prune_policy::elect_primary`).

> **Fix 2026-06-30 (PR #181) — branch-prune deletes vs. the on-disk skip.**
> `process_file_delete` skips any delete whose target **still exists on disk**
> (`"Skipping stale delete for existing file on disk"`) — correct for stale
> *watcher* events (a file re-created after a transient remove). But a deleted
> feature branch shares almost all of its files with the live branch, so those
> files *do* still exist on disk: every branch-prune delete was skipped, the
> orphaned tags never cleared, and each startup re-enqueued the same thousands of
> no-op deletes (clogging the queue, starving file indexing). Fix: branch_prune
> stamps its deletes with `metadata = {"reason":"branch_prune"}`
> (`BRANCH_PRUNE_DELETE_METADATA`); `process_file_delete` (`is_branch_prune_delete`)
> recognizes the marker and bypasses the on-disk skip, falling through to the
> reference-counted removal above. Watcher/folder deletes carry no marker and keep
> the skip. The marker is **not** part of the idempotency key, so deletes already
> queued before the fix drain as skips and the tags clear on the next prune pass.
>
> **Safety net (same PR).** Bypassing the skip is safe only when dropping the
> branch leaves *other* branches (a tag trim — the shared point survives). A file
> tagged **exclusively** with the dead branch yet still on disk is a
> present-but-*mislabeled* file, not a deleted one: dropping its last tag would
> delete the whole index entry of a file that is in the working tree (the
> corpus-wipe these guards exist to prevent). `delete_tracked_file` therefore
> **preserves** the entry when `would_remove_last_tag(branches, item.branch)` AND
> the file still exists on disk — it logs `"Preserving index …"` and returns
> without touching Qdrant/SQLite, leaving reconciliation to re-tag the file under
> the live branch on a later pass. (Verified live: across the branch-prune sweep
> every processed delete reported `delete_points=false`; the preserve guard fired
> on the genuinely exclusive-on-disk files; no point was deleted.)
>
> **Sibling fixes from the vicinity audit (same PR).** Two adjacent defects in
> the same neighbourhood of `file|delete` producers:
>
> 1. **`ignore_sync` had the identical bug.** When a `.wqmignore` rule starts
>    excluding an *already-indexed* file that is still on disk, `ignore_sync`
>    enqueues a `file|delete` (with `reason:"ignore_rule_change"` in the **payload**,
>    `IGNORE_RULE_CHANGE_REASON`) — and the on-disk skip silently dropped it, so the
>    now-ignored file stayed searchable (the reconciler that is supposed to keep the
>    index consistent when ignore rules change did nothing for on-disk files). It
>    now bypasses the skip via `is_ignore_excluded_delete` / `bypasses_on_disk_skip`,
>    but — UNLIKE branch pruning — it does NOT preserve: an ignored file must leave
>    the index entirely, so the preserve guard is gated on `is_branch_prune_delete`
>    only. (Of all `file|delete` producers, only branch-prune and ignore-exclusion
>    enqueue deletes for files still on disk; watcher / folder / branch-switch
>    deletes fire only once the file is already gone.)
> 2. **The `"default"` mislabel source.** `branch_switch::{handle_branch_switch,
>    handle_new_commit}` fell back to a literal `"default"` branch when a git event
>    carried no branch name — labelling re-keyed files under a non-existent branch
>    that branch-scoped search misses and `branch_prune` then churns on every
>    startup. Both now fall back to `get_current_branch(root)` (the repo's real
>    HEAD), matching the sibling `old_branch` resolution.

## Original design (Layer 1 as proposed, plus the open Layer 2)

### Layer 1: Skip the embed step (cheap) — SHIPPED, see [What shipped](#what-shipped)

Before `parse_document` in [`strategies/processing/file/ingest.rs`](../src/rust/daemon/core/src/strategies/processing/file/ingest.rs):

```rust
let existing = sqlx::query_as::<_, (String, i64)>(
    "SELECT base_point, file_id FROM tracked_files \
     WHERE watch_folder_id = ?1 AND relative_path = ?2 AND file_hash = ?3 \
       AND branch != ?4 AND base_point IS NOT NULL \
     ORDER BY updated_at DESC LIMIT 1",
)
.bind(watch_folder_id).bind(relative_path).bind(&file_hash).bind(&item.branch)
.fetch_optional(pool).await?;
```

If found:
1. Compute the **new** base_point (current branch).
2. Call `storage_client.scroll_points(filter_by_base_point=existing.0)` → get
   vectors + content + payload.
3. Re-upsert under new base_point with payload updated (`branch =
   current_branch`, `base_point = new`).
4. Insert tracked_files row with new base_point + current branch +
   `chunk_count` copied from existing.
5. Skip parse + embed entirely.
6. Run FTS5 indexing as usual (new file_id, current branch).

Cost reduction: ~80% per duplicate file (embed dominates the per-file cost).

### Layer 2: Share base_point across branches (architectural)

Bigger lift; requires schema migration.

- Drop `branch` from `compute_base_point` formula (breaking change for
  existing base_points — migration script needed).
- Move `branch` out of Qdrant payload's single-value field; add
  `branches: Vec<String>` array. Search filter becomes
  `branch IN payload.branches`.
- `file_metadata.branches` likewise.
- On ingestion of identical content for a new branch: scroll points, append
  branch to `branches` array (`set_payload`).
- On branch deletion: remove branch from each point's `branches` array;
  delete the point only when `branches` becomes empty.
- Refcount on `tracked_files.base_point` already supports the SQLite side.

This eliminates storage duplication entirely. ~500 lines + migration.

## Layer 2 — concrete implementation plan (drafted 2026-06-18)

**Status: Stage 1 SHIPPED + deployed + reembed-verified (2026-06-18); Stage 2
planned.** This is a single coherent breaking change: `base_point` becomes
branch-agnostic, so identical content on N branches maps to ONE physical Qdrant
point and ONE DB row, with the branch set carried alongside. Because the
identity hash changes, **a full reembed is inherent** (every existing point_id
changes) — acceptable here (pre-release, no users; "NO MIGRATION EFFORT").

- **Stage 1 (vector dedup core) — DONE** (commit `42fe7c9c78`): branch-agnostic
  `base_point`, Qdrant payload `branch` is now an ARRAY, dedup appends a branch
  to the shared points via `set_payload` (no vector copy), `has_other_references`
  ref-counts by `file_id`, delete/update drop a branch from the array instead of
  wiping shared points. `tracked_files`/`file_metadata` rows stay PER-BRANCH (all
  sharing one `base_point`). Verified live: reembed → points carry `branch=['main']`.
- **Stage 2 (one-row collapse + FTS5 dedup) — planned**, see blueprint below.

### Data model

- `compute_base_point` → `SHA256(tenant_id | relative_path | file_hash)` (drop
  `branch`). Mirror in TS `utils/base-point.ts`. Golden vectors:
  `compute_base_point("test_tenant","src/example.rs","abc123hash")` =
  `d08103c2d8f553544dabeb4737fd32b4`; `compute_point_id(bp,0)` =
  `72deff25f27560ca51dcab1c6b373b8b`.
- **Qdrant payload**: scalar `branch` → `branches: [string]` array. Search filter
  `payload.branch == X` → `Condition::matches("branches", X)` (Qdrant keyword
  match against an array is "contains").
- **SQLite (`tracked_files`, `file_metadata`)**: one row per *content version* of
  a path, with a JSON `branches` array column mirroring the Qdrant payload.
  `UNIQUE(watch_folder_id, relative_path, file_hash)` (was `…, branch`). Drop the
  scalar `branch` column + `idx_*_branch`. Branch-scoped reads use
  `EXISTS(SELECT 1 FROM json_each(branches) WHERE value = ?)`.
- **Ingest of identical content on a new branch** = append the branch to the
  existing point's `branches[]` (`set_payload`) + add it to the row's `branches`
  JSON. No vector copy (replaces the Layer-1 scroll-and-copy in `branch_dedup`).
- **Branch delete** = remove the branch from every `branches[]`/JSON set; GC the
  point + row only when the set becomes empty.

### Cross-language impact map (file:line — verified 2026-06-18)

`compute_base_point` callers (drop `branch` arg): `common/src/hashing.rs:155`
(def + tests), `daemon/core/.../file/ingest.rs:449`, `update_preamble.rs:39`,
`zero_byte.rs:52`, `branch_dedup.rs:154`, `ingestion.rs:86`,
`schema_version/v19.rs:62`, `tests/base_point_property_tests.rs:33`,
`branch_switch/tests.rs:73`. TS: `utils/base-point.ts` (+ its golden test).

Qdrant payload `branch` writers → `branches[]`: `file/chunk_embed/payload.rs:41`,
`shared/payload_builder.rs:53`, `branch_dedup.rs:445` (rekey),
`strategies/processing/text.rs:{101,224,236,309,324}`, `url.rs:269`,
`tenant/library.rs:202`.

SQLite `tracked_files.branch`: schema `tracked_files_schema/schema.rs:{177,200,212}`
(v37 DDL + UNIQUE + idx); `operations.rs` (`lookup_tracked_file:111`,
`insert_tracked_file:161`, `get_tracked_file_paths:423`,
`get_tracked_files_by_prefix:467`, row decoder:42); `transactions.rs:{16,47}`;
`reconcile.rs:{35,78}`; `branch_dedup.rs:{88,204}`; `delete.rs:{47,368,453}`;
`store_track.rs:{71,375}`; `file/mod.rs:{453,527}`; `zero_byte.rs:{96,130}`;
`types.rs:123` (`TrackedFile.branch`). Migration: add v41 (rebuild table to new
shape + `branches` JSON; register in `schema_version`).

search.db `file_metadata.branch`: `code_lines_schema.rs:{158,203,223,313}`
(schema, idx, UPSERT, `FTS5_SEARCH_BY_PROJECT_BRANCH_SQL`); query builders
`text_search/exact_search/query_builder.rs:73`, `text_search/regex_search/query.rs:67`;
FTS writer in `branch_dedup.rs:247` + the batch writer; metrics
`monitoring/metrics_core.rs:215` + `file_metadata_stats_by_tenant_branch`. Bump
search.db schema version + migration.

Branch lifecycle / delete: `startup/reconciliation/branch_prune.rs:{157,223,252}`
(per-branch enqueue-delete → "remove branch from set + GC when empty"); ref-count
`file/delete.rs:{105,174}` (`has_other_references` by base_point already exists —
extend to count branch-set membership). proto `workspace_daemon.proto:1496`
(`ProjectPayload.branch` → `repeated branches`) + TextSearch branch field.

TS MCP server: `tools/branch-scope.ts`, `tools/search-filters.ts`,
`tools/search-qdrant.ts` (filter `branch` → `branches` contains), payload reads,
`utils/base-point.ts`.

### Ordered, compile-green stages (each ends validate-green)

1. **Vector-dedup core (deployable on its own):** `base_point` branch-agnostic +
   Qdrant `branches[]` payload + dedup-by-append (`set_payload`, no copy) +
   search filter `branches∈X` (TS) + delete removes-from-array + proto. Keeps
   per-branch `tracked_files`/`file_metadata` rows (all now sharing one
   `base_point`). This alone stops the **vector** storage doubling.
2. **One-row collapse:** `tracked_files` + `file_metadata` keyed by content with
   `branches` JSON; lookups/inserts/prune/metrics via `json_each`; v41 + search.db
   migration. This delivers the literal "one row, many branches" model and stops
   FTS5 text duplication.

### Verification

- Rust: `docker build --target validate -f docker/Dockerfile.memexd` (clippy
  `--lib --bins --tests -D warnings`) + targeted `cargo test` for hashing /
  tracked_files / branch_switch / search_db.
- TS: `npm run typecheck` + the base-point + search-filter vitest suites.
- Live: `make redeploy`, then a forced reembed, then assert (a) `points_count`
  no longer grows when checking out a second branch with identical content, and
  (b) `search`/`grep` on each branch return that branch's files and **not** files
  that exist only on the other branch (branch isolation preserved).

### Stage 2 — execution blueprint (one validate-green commit, then deploy + 2nd reembed)

All-or-nothing: the daemon won't compile/run until every item lands. **Churn-reducer:**
keep every caller's `branch` argument; absorb the branch-set entirely in the
operations layer, so the ~18 ingest call-sites are untouched.

**Schema (state.db, migration v41 — rebuild + clear; reembed repopulates):**
- `tracked_files`: drop scalar `branch`; add `branches TEXT NOT NULL DEFAULT '[]'`
  (JSON array). `UNIQUE(watch_folder_id, relative_path, file_hash)` (was `…, branch`).
  Drop `idx_tracked_files_branch`. One row per content version of a path.
- v41 `up()`: mirror `v37::rebuild_tracked_files` (FK OFF → rename→create new DDL→
  drop old→recreate indexes) + `DELETE FROM qdrant_chunks`. Bump
  `CURRENT_SCHEMA_VERSION=41`, `mod v41;` + `registry.register(Box::new(v41::V41Migration))`.

**Schema (search.db, its own migration runner — `search_db/migrations.rs`):**
- `file_metadata`: drop scalar `branch`; add `branches TEXT NOT NULL DEFAULT '[]'`.
  Keyed by `file_id` (= content-row). `code_lines` already shared by `file_id`.
- `UPSERT_FILE_METADATA_SQL`: merge the branch into `branches`
  (`json_insert`/`json_group_array(DISTINCT …)`), don't overwrite.
- FTS5 search constants (`FTS5_SEARCH_BY_PROJECT_BRANCH_SQL`) + query builders
  (`text_search/{exact,regex}_search`): `AND EXISTS(SELECT 1 FROM json_each(fm.branches) WHERE value=?)`.

**Operations layer (the only Rust logic that changes):**
- `operations.rs`/`transactions.rs`:
  - decoder → `TrackedFile.branches: Vec<String>` (parse JSON; was `branch: Option<String>`).
  - `lookup_tracked_file(watch, rel, branch)` (sig unchanged): `… AND EXISTS(SELECT 1 FROM json_each(branches) WHERE value=?3)`.
  - `insert_tracked_file_tx(… branch …)` (sig unchanged): `INSERT … branches=json_array(?branch)
    ON CONFLICT(watch_folder_id, relative_path, file_hash) DO UPDATE SET
    branches=(SELECT json_group_array(DISTINCT value) FROM (SELECT value FROM json_each(tracked_files.branches) UNION SELECT ?branch)) RETURNING file_id`.
  - `get_tracked_file_paths`/`get_tracked_files_by_prefix`: return `branches` (or the joined set).
- `types.rs`: `TrackedFile.branch → branches: Vec<String>` (grep readers — currently
  near-zero; callers use `item.branch`, not `existing.branch`).

**Delete / GC / dedup (adapt the Stage-1 logic):**
- Remove-branch-from-content now means: `UPDATE … SET branches = (json minus ?branch)`
  for the row; if `json_array_length(branches)=0` → delete the row (CASCADE
  qdrant_chunks) → then Stage-1 `has_other_references(base_point, file_id)` decides the
  Qdrant point (other watch-folder clone keeps it; else delete). Still also
  `remove_branch_from_base_point` on the Qdrant array.
- `update_preamble`: on content change, remove `item.branch` from the OLD content-row's
  `branches`; GC if empty.
- `branch_dedup`: with the upsert-merge insert, the SQL append is automatic; keep the
  Qdrant `add_branch_to_base_point` + drop the per-branch `tracked_files` insert (now
  an upsert). Likely simplifies.
- `branch_prune`: `… WHERE EXISTS(json_each(branches) … = ?branch)` → strip branch from
  each row's set, GC empties.

**Metrics:** `indexed_files_count{tenant,branch}` exporter → `json_each(branches)` so a
shared row counts once per branch it holds.

**Verify:** validate gate; targeted tests (tracked_files upsert-merge, lookup-by-branch,
prune-strips-set, FTS5 branch∈branches). Then deploy → v41 + search.db migration clear
the tables → **2nd full reembed** repopulates one row per content with its branch set
(run only after the Stage-1 reembed drains).

## Recommendation

~~Implement **Layer 1** first.~~ **Done** — see [What shipped](#what-shipped).
Layer 1 addressed the dominant cost (embed) without schema changes and is
backward-compatible.

**Open decision — Layer 2.** Layer 1 still **duplicates storage**: each branch
keeps its own copy of every point (same vectors, different `point_id`), so
`points_count` grows with `branches × unique-content`, not just unique content.
Layer 2 (share one point via a `branches[]` payload array) removes that
duplication but needs the `base_point` formula change + a migration. Pursue it
only if Qdrant storage from many long-lived branches becomes a real cost — the
compute waste (the expensive part) is already gone.

## Acceptance signals (post-Layer-1) — expected (criteria, not yet re-measured)

- Switching `main` → `fork/fixes` on workspace-qdrant-mcp re-ingests the
  ~28 modified files at full cost, but the ~1935 unchanged files complete
  in <100ms each (vs. ~2-3s for embed today).
- `wqm_unified_queue_processing_time_seconds` for `file/add` op drops by ~80%
  on branch-switch bursts.
- `tracked_files` still grows linearly with branch count (no schema change),
  but Qdrant `points_count` grows only with unique content (since we
  scroll-and-copy from existing).

## The code graph follows the same generations (graph.db v7, 2026-10-04)

Layer 2 gave each content generation of a path one physical Qdrant point set
and one `tracked_files` row whose `branches` set says who holds it. Until
graph.db v7 the code graph did not follow: a node was keyed by
`(tenant, file, symbol, type)` alone, so it kept ONE version of each file —
whichever branch was extracted last — and a dedup hit (which skips the graph
phase) left whatever version was there. Measured on emnify-sms-sender
(2026-10-03): `endpoint.ts` and `Message.ts`, deleted on the phase-5 branch,
still carried 14 nodes in that branch's answers, and `page.tsx` answered with
the trunk's calls.

**Rows.** Every `graph_nodes` / `graph_edges` row carries the `generation` that
produced it — the tracked row's `base_point` — and both primary keys include it.
A node's id stays version-independent (`hash(tenant|file|symbol|type)`), so a
cross-file edge targets "this symbol of that file" and resolves on each branch
to whichever version of the target file that branch holds. File-less stub rows
(and nodes an extraction only referred to) carry the empty generation and are
visible everywhere. `graph_generations` records each extraction, including
empty ones, so "no symbols" is not mistaken for "never extracted".

**Writes.** An extraction replaces exactly its generation's rows
(`replace_generation`); another version of the same path — another branch —
is never touched. The delete path drops a generation's rows when its tracked
row disappears and no clone still references the `base_point` (the same
predicate that deletes the Qdrant points). The idle generation sweep
(`graph::maintenance`) catches generations the delete path never saw, after a
10-minute grace (the graph is written before the tracked row) and never for a
tenant whose authority reads empty.

**Dedup hits are free.** A branch that dedups onto an existing generation gets
its graph without any graph write: membership is read, not copied. The dedup
path only builds the graph when the generation was never extracted
(`heal_generation_after_dedup`, tree-sitter only).

**Reads.** Branch membership is NOT mirrored into graph.db. Every graph read
resolves the asking branch to the generations it sees (`graph::branch_scope`;
absent branch = the main folder's checkout, `*` = unscoped) and admits only
those rows — traversal, impact, stats and every algorithm load. A feature
branch is tagged only on the files it CHANGED, so its view is composed exactly
like the MCP read surfaces' trunk fill-in (#408/#409): its own generations,
plus the trunk's generation of every path it holds none of and did not change
between the two tips (`git::paths_changed_between`, no rename detection — a
path renamed or deleted on the branch is changed). The trunk is git's default
branch when the index holds files under it, else the most-tagged branch. A
branch git does not resolve and the index never tagged (a typo) inherits
nothing. Nothing can drift, because every branch create, switch, share and
prune already maintains the authority. The by-name stub resolver uses the same
membership, with the trunk's generations visible to every branch: a candidate
definition only counts for an edge when some branch sees both, so a name
defined once per branch resolves uniquely on each branch instead of as an
ambiguous fan-out across all of them.

**Rebuild.** v7 drops the old rows (nothing recorded which version produced
them). While the queue is idle, the backfill lists tracked generations without
an extraction record and rebuilds each from a checkout that has exactly that
version on disk (the branch's own checkouts first, then any other checkout —
hash-verified either way). A version no checkout holds is read from git — the
tip of a live (local) branch that holds it, hash-verified the same way — and
extracted with tree-sitter only: the project's language server sees another
branch's files, so its call resolution would answer for the wrong code. Only a
version no checkout and no live tip holds waits. Responses report coverage
(`scope.graphed_files` of `scope.indexed_files`) so a partial graph is never
read as a complete one.

**Known limit.** Resolution confidence is decided once per edge row. An edge
from a generation that several branches share is resolved against the union of
those branches' candidates, so a name that moved between files on only some of
them can still score as a fan-out there.

## Worktree branches inherit from the trunk (2026-12-14)

**Why.** A worktree reconcile tagged its branch on every file of the worktree.
On tecsul (2026-12-14), 84% of the tags non-trunk branches held (988,715 of
1,177,391) sat on the trunk's own generation: a typical agent worktree tagged
~6,300 files (~110k Qdrant points) to record "same as the trunk". Qdrant 1.20
copies a point out of its indexed segment on every `set_payload`, so each tag
was a copy, and the branch prune copied the points again when the worktree
went. 127 worktrees kept qdrant writing 45–71 GB/h while the collection
barely grew.

**The rule.** The read surfaces already compose a branch's view from its own
generations plus the trunk's generation of each path it neither holds nor
changed (above). A worktree branch B therefore **inherits** the trunk's
generation of path P, with no tag, when:

1. P does not differ between the trunk tip the index holds and B's tip (git);
2. P is clean in the worktree (`git status`; uncommitted content is B's own);
3. B holds no generation of P;
4. the trunk holds exactly one, and it is the content of P's blob at that
   indexed tip. `indexed_tip` only says the queue drained: an item that
   failed, or one that ran before the tip was promoted, leaves the trunk
   holding other content;
5. the trunk is not moving P: no queue item of the trunk is pending or in
   progress on it, and P does not differ between the indexed tip and the
   trunk's ref. A move's plan names its heirs when it is made; a branch that
   began to inherit after that would be left out, and read nothing once the
   trunk's tag went.

A path any rule holds back is tagged as before: a wrong guess costs a copy,
never a branch reading the wrong content.

The worktree reconcile (`branch_switch::worktree_inherit`) takes those paths
out of all four of its sets (bulk by hash, baseline, new on branch, divergent)
before hashing anything. Tags that already exist stay: they go with the prune.
A trunk the main folder has checked out is indexed from that disk, not from
git, so a worktree there tags as before.

**Inherit before the move.** The trunk moves a path in one place: the branch
tip follower re-ingests it or untags it. Its plan (`branch_switch::tip_heirs`)
lists, per path, the branches that inherit the generation the trunk leaves
(served branches git still has, holding no generation of the path, whose tip
blob hashes to that generation), and puts them in the item's metadata
(`"inherit": {"hash", "branches"}`, outside the idempotency key). The delete
side (`strategies::processing::file::inherit`, `delete_row`) revalidates them
(same generation, still holding none of the path) and moves the tag in the
SAME write that takes the trunk's off: one `set_payload` of
(set − trunk) ∪ heirs on the generation's points
(`edit_branches_on_base_point`), one statement on `tracked_files`
(`edit_tracked_file_branches`, one `BEGIN IMMEDIATE` transaction), and the FTS
mirror. A generation with heirs is never deleted. With no heirs it is deleted,
which costs less than a copy. When heirs were due and the SQLite edit fails
after the Qdrant one, the item is retried (the edit is idempotent) rather than
left with Qdrant and the authority disagreeing. An untag carries no tip, so a
later move's untag of the same path is the same queue item: while it is
pending, it takes the heirs the later plan names.

**The trunk tip the index holds** (`branch_tips`, state.db v52). The autopull
moves `origin/<trunk>` before the queue has re-indexed what changed. Diffed
against the ref, a path the move changed would leave every inheriting
branch's reads until its item ran (minutes, up to the queue's latency),
although the index still served that branch's content. The follower records
per (watch folder, trunk) the tip it enqueued and promotes it to
`indexed_tip` once no item of the trunk is pending. Every fill-in diff (the
MCP's `git-branch-diff.ts` through the fallback guard and branch coverage,
`graph::branch_scope`, and the inherit set itself) compares against
`indexed_tip`, and against the ref when none is recorded or the commit is gone.
The follower drops the row of a branch it no longer holds (a checkout follows
it, git lost it), so no read stays pinned to it; and a recorded tip git no
longer has is planned from as on a first sighting.

**The way back.** A branch that held its own generation of P and returned to
the trunk's content (a revert) kept its tag on the old generation: every set
skips a path the branch holds, and a revert is no change since the fork. When
the trunk's one generation is B's content under rules 1, 2, 4 and 5, the
reconcile releases such a tag (the prune's per-branch delete, covered by the
trunk's generation) and B inherits P again. Only under
`WQM_BRANCH_PRUNE_COVERED_DELETE=on`: under `dry` the
delete side would keep the generation and log, and the next reconcile would
enqueue the same no-op.

**Counting.** Branch coverage counts inherited paths: effective = held +
(trunk paths − changed − held); when the index cannot say what each branch
shares with the trunk, nothing inherited is counted (plain ratios, never every
trunk path). The `memexd_indexed_files_count{branch}`
metric counts tags, so it drops for inheriting worktrees.

**Not covered.** `TextSearchService` (gRPC) has no fill-in: its callers are
the MCP, whose six read surfaces apply it, and `wqm project search`, which
searches every branch. A branch the index never tagged and no worktree checks
out is not an heir; only the fill-in serves it, as before. Reverting the behaviour is safe: inheriting
worktrees keep reading through the fill-in, and their next reconcile tags as
before. The schema is not: memexd refuses a state.db newer than its code, so a
revert also removes the v52 row from `schema_version` (memexd stopped);
`branch_tips` can stay.
