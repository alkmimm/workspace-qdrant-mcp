## File Watching and Ingestion

### Watch Sources

| Source  | Target Collection | Trigger                                                          |
| ------- | ----------------- | ---------------------------------------------------------------- |
| **MCP** | `projects`        | `RegisterProject` → re-activates existing watch entry, auto-registers unknown projects/worktrees on session start |
| **CLI** | `projects`        | `wqm project add` → explicit new project registration            |
| **CLI** | `libraries`       | `wqm library add` → explicit library registration                |

**Note:** The MCP server first re-activates projects that already exist in `watch_folders`. If the current path is unknown, it now falls back to `register_if_new=true` during session start, so fresh projects and worktrees are registered automatically and become searchable right away. CLI remains useful for explicit pre-registration and library management.

### Watch Table Schema

See [Watch Folders Table (Unified)](02-collection-architecture.md#watch-folders-table-unified) in the Collection Architecture section for the complete schema.

**Library modes (libraries only):**

- `sync`: Full synchronization - additions, updates, AND deletions
- `incremental`: Additions and updates only, no deletions

**Always recursive:** No depth limit configuration needed.

### Two-Layer Watching Architecture

The system uses a two-layer watching approach based on whether the project is git-tracked.

#### Layer 1: File Watcher (all projects)

- Uses `notify-debouncer-full` with platform-native watchers (inotify/FSEvents/ReadDirectoryChangesW)
- Watches project directory for file changes: create, modify, delete, rename
- For non-tracked projects: this is the sole watcher, branch = `"default"`
- For git-tracked projects: handles real-time dirty-state changes between git operations (modified files that haven't been committed)
- Exclusion patterns apply: `.git/`, `target/`, `node_modules/`, etc. (`.git/` directory is excluded from Layer 1)
- **Watch registration (`watching_queue::dir_watches`):** the watcher registers one *non-recursive* watch per directory the project walk keeps, never a recursive watch on the root.
  - The walk honours the same sources as the ignore gate: the project walker, `.wqmignore` and `global.wqmignore`.
  - `.git/` and linked worktree checkouts (a `.git` gitlink file into `.git/worktrees/`) are skipped. The worktree discovery follows those by git state. Submodules stay watched.
  - A directory created or renamed inside the tree is followed. A `.gitignore`/`.wqmignore` change re-syncs the whole set.
  - **Why:** a recursive watch spends one inotify watch on every directory, ignored ones included. On 2026-10-30 memexd held 348,580 watches for ten projects, while a project with 400k directories, 388k of them in agent worktrees, could never start its watcher ("OS file watch limit reached").
- See [Folder Move Detection Strategy](#folder-move-detection-strategy) for rename handling
- **Queue-depth throttle defers, never drops** (`watching_queue/throttle.rs`): above 1 000 pending items every other event is held back, above 5 000 three in four; held events wait in a per-path buffer (last event for a path wins) and the 500 ms watcher tick releases them — all of them once the load is Normal again, a bounded trickle (25 / 5 per tick) while it is High / Critical. Only an overflow of the 250 000-path cap loses an event, and that raises the F-045 flag and a warning. Before 2026-09-19 the held events were discarded and the flag had no consumer: every restart (the worktree re-enqueue) and every tenant re-embed silently lost half to three quarters of the live edits made in any project until the next startup reconciliation

#### Layer 2: Git Watcher (git-tracked projects only)

- Specifically watches: `.git/HEAD` and `.git/refs/heads/` (these are excluded from Layer 1 but explicitly monitored by Layer 2)
- On change: parses last line of `.git/logs/HEAD` (reflog) to identify operation type
- Reflog format: `<old-SHA> <new-SHA> <author> <timestamp> <operation description>`
- Uses `git diff-tree <old-SHA> <new-SHA>` for exact file change detection (no recursive directory scan needed)

**Event Detection Matrix:**

| Reflog Operation | Detection Signal | Action |
|------------------|-----------------|--------|
| `checkout: moving from X to Y` | `.git/HEAD` changes | Branch switch -> diff-tree |
| `commit: <msg>` | `.git/refs/heads/X` changes | New commit -> diff-tree vs parent |
| `merge <branch>: <msg>` | `.git/refs/heads/X` changes | Merge -> diff-tree |
| `pull: Fast-forward` | `.git/refs/heads/X` changes | Pull -> diff-tree |
| `rebase (finish)` | `.git/refs/heads/X` changes | Rebase -> diff-tree |
| `reset: moving to <ref>` | `.git/HEAD` or `.git/refs/` change | Reset -> diff-tree |

**Supplementary `.git/` paths** (for enriched event detection):

| Path | Changes On | Signal |
|------|-----------|--------|
| `.git/MERGE_HEAD` | Merge (non-FF) start/finish | Merge in progress |
| `.git/rebase-merge/` | Rebase start/finish | Rebase in progress |
| `.git/rebase-apply/` | Rebase start/finish | Rebase in progress |
| `.git/refs/stash` | Stash push/pop | Stash operation |
| `.git/FETCH_HEAD` | Fetch, pull | Remote data arrived |

**Branch switch protocol** (triggered by Layer 2 detecting `.git/HEAD` change):

```
1. Parse reflog -> old_sha, new_sha
2. git diff-tree --name-status old_sha new_sha -> file changes
3. For each changed file:
   a. M (modified): reference-count old base_point -> create new
   b. A (added on new branch): create new
   c. D (removed on new branch): reference-count old base_point
4. For all unchanged files: update branch in tracked_files (no re-ingest)
5. Update watch_folder.last_commit_hash = new_sha
```

**First branch switch optimization:** On the FIRST time a project switches to a branch that is truly new (no existing `tracked_files` for that branch), batch-copy `tracked_files` entries from the old branch to the new branch (updating branch and file_hash where files differ). This avoids full re-ingestion.

**Reduced recursive watching optimization:** For git-tracked projects, the git watcher handles structural events (branch switches, commits, merges). The file watcher only needs to detect dirty-state changes (modified files between git operations). This may allow reducing the scope of recursive watching since git events cover branch switches, commits, and merges.

**Layer 2 activation:** Set automatically on project registration by checking for `.git/` directory. Stored as `is_git_tracked = 1` in `watch_folders`. Layer 2 is never activated for non-git projects or libraries.

### Ingestion Filtering

Ingestion filtering operates at three levels:

- **System-wide (YAML)**: the file-type allowlist and mandatory exclusions defined in the YAML configuration file — applies to every watched project/library.
- **System-wide (`global.wqmignore`)**: daemon-wide gitignore-syntax exclusions loaded from `dirname(WQM_DATABASE_PATH)/global.wqmignore`. Applied by all three enqueue paths — the file watcher (`is_globally_ignored()` in `watching_queue/file_watcher_ops.rs`), the folder-scan walk (`strategies/processing/folder/scan.rs`), and the ignore reconciler (`startup/reconciliation/ignore_sync.rs`). Use this for cross-project exclusions (e.g. the daemon's own `state/qdrant/`, vendored SDKs, generated code).
- **Per-project**: defined in `.gitignore` and/or `.wqmignore` files inside the project tree — allows project-specific exclusions without touching the global config.

> Re-inclusion (`!pattern`) gotcha: to re-include files under an otherwise-excluded directory, negate the **directory itself** (`!path/cfg/`) in addition to its contents (`!path/cfg/**`). A directory-pruning walk drops a still-ignored directory before descending into it, so a contents-only negation never fires. See `patterns/global_ignore.rs` tests.

> A directory `global.wqmignore` re-includes also overrides the compiled exclusion engine (gate 2). The engine's build-output tokens (`out`, `build`, `dist`, `target`, …) match whole path segments; a segment whose directory the global file re-includes — e.g. `!**/src/**/out/` for a hexagonal `ports/out` package — does not count (`ExclusionEngine::should_exclude_with`, fed by `global_ignore::is_globally_whitelisted`). The re-inclusion is judged on the directory's path RELATIVE to the project root (`should_exclude_file_in` / `is_reincluded_dir`, shared by the scan, the library walk and the watcher): the global matcher is anchored at `/`, so on an absolute path a `src` segment above the project (clones under `~/src/`) would re-include real build output. Only that directory-segment rule yields: hidden components and exact / prefix / suffix file-name rules never do. Until 2026-10-04 the engine ignored the negation, so ~440 bws-engineer `ports/out` / `adapters/out` sources were indexed by the reconciler but skipped by the scan and the watcher (edits never reached the index), and startup recovery flagged them "excluded" on every restart.

The system uses a multi-layered approach with the **file type allowlist** as the primary gate.

See [File Type Allowlist](#file-type-allowlist) and [Per-Project Ignore Files](#per-project-ignore-files) below for the complete specification including:
- Ingestion gate layering (ignore files → allowlist → exclusions → size limits). A file name the allowlist admits exactly (`.gitignore`, `.editorconfig`, `.env.example`, …) beats the exclusion engine's hidden-path rule — the three enqueue paths (folder scan, file watcher, startup reconciler) must agree, and until 2026-09-19 only the reconciler admitted those dotfiles (`patterns/exclusion/engine.rs::check_hidden_components`)
- Allowed extensions by category (400+ extensions across 21 categories)
- Allowed extension-less filenames (30+ exact names)
- Per-extension ingestion size limits (configurable via `ingestion_limits.extension_size_limits_kb`)
- Mandatory excluded directories (50+ build/cache directories)

### File Type Allowlist

The allowlist is the **primary ingestion gate** — files not on the allowlist are silently skipped (never queued, never tracked). This prevents the system from ingesting binary files, media, build artifacts, and other non-textual content.

#### Design

- **Two-tier allowlist**: Project extensions (source code, configs, text) and library extensions (superset: project + reference formats)
- **Library allowlist** = project_extensions UNION library_only_extensions (`.pdf`, `.epub`, `.djvu`, `.docx`, `.mobi`, `.odt`, `.rtf`, `.doc`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.csv`, `.tsv`, `.parquet`)
- **Format-based routing**: Files with library-only extensions found in project folders are routed to the `libraries` collection with `source_project_id` metadata (see [Project vs. Library Boundary](14-future-development.md#project-vs-library-boundary))
- **Source of truth is the compiled list** in `src/rust/daemon/core/src/allowed_extensions/extensions.rs` (`PROJECT_EXTENSION_LIST`, `PROJECT_FILENAME_LIST`, `PROJECT_FILENAME_GLOB_LIST`); every ingest path uses `AllowedExtensions::default()`
- `watching.allowed_extensions` / `watching.allowed_filenames` in `assets/default_configuration.yaml` are a **generated mirror** (`scripts/gen-allowlist-yaml.py`), not an input: the daemon does not read them. Two validate-stage tests keep the three lists in step — `registry_extensions_are_all_allowlisted` (every `language_registry.yaml` extension passes the gate; on 2026-09-19 24 bundled languages did not) and `default_configuration_yaml_mirrors_the_compiled_allowlist` (the YAML had drifted to 355 promised vs 91 compiled)
- **Credential redaction** (`document_processor/redaction.rs`): one policy, `redact_for_path`, applied at both places text leaves the disk — the chunker (`process_file_sync_inner`, feeding vectors + Qdrant payload) and the FTS5 line index, whose writers in `strategies/processing/file/` read the disk on their own and must use `redaction::read_for_index` (static check `scripts/ci/forbid_bare_index_reads.sh`; the first deploy shipped the chunker hook alone and `grep` served a token the vectors had masked). Configuration-shaped files (`.properties .conf .cfg .ini .cnf .toml .yaml .json .xml .plist .tf …`) get the key/value layer — a key ending in `password`, `secret`, `api_key`, `token`, `private_key`, … has its value replaced by `<redacted>`, quotes kept, placeholders (`${VAR}`, `{{ x }}`, booleans, numbers, `var.x`, calls) left alone; every file gets the known-token layer (AWS/GitHub/GitLab/Slack/OpenAI/Stripe/Google/SendGrid/npm/HF tokens, JWTs, `scheme://user:pass@` URLs, PEM private-key bodies). The file's metadata carries `redacted_lines`. This is why `.conf .properties .cfg .ini .cnf` are on the allowlist (measured: one in six carried credentials) and why `.env*` still is not — a file that is nothing but secrets is not worth a regex's residual risk; only `.env.example` / `.sample` / `.template` / `.dist` are admitted by name. Files indexed before this landed keep their old chunks until they change or a `make reembed` visits them (the chunker fingerprint was not bumped on purpose)
- **Text decoding** (`document_processor/extraction/text.rs::decode_text`): the chunker and `redaction::read_for_index` decode a file's bytes the same way — UTF-8, else the charset chardet detects (ISO-8859-1, Windows-1252, UTF-16 with a BOM, …), else lossy UTF-8; a NUL byte in the first 8 KiB without a UTF BOM means binary, and the file stays out. Until 2026-10-08 the FTS5 reader required UTF-8, so a Latin-1 or UTF-16 file was in semantic search but missing from `grep` (5 such files across 4 tenants)
- `make coverage-audit` (`scripts/index-coverage-audit.py`) reports, per project, every git-tracked file the index lacks and the gate that dropped it

#### Ingestion Gate Layering

Every file event passes through five gates in order:

```
0. IGNORE FILES:     Must not match .gitignore, .wqmignore, OR global.wqmignore → YES = skip
1. ALLOWLIST:        Extension or exact filename must be on the list    → NO  = skip
2. EXCLUSION:        Must not match directory or pattern exclusions     → YES = skip
3. SIZE LIMIT:       Must be under the global 100MB hard limit          → OVER = skip
   3a. EXT LIMIT:   If extension has an ingestion_limits entry, must be under that limit → OVER = skip
4. Queue for processing
```

The allowlist supersedes the old `media_files` exclusion for `.pdf` — PDF is explicitly on the allowlist. The exclusion rules remain as defense-in-depth for directories and patterns.

#### Per-Project Ignore Files

The folder scanner reads two optional ignore files from the project root (and recursively from subdirectories, following standard gitignore semantics):

| File | Purpose |
|------|---------|
| `.gitignore` | Standard git ignore rules — already present in most projects. The daemon respects these to avoid indexing files that git itself does not track. |
| `.wqmignore` | workspace-qdrant-specific ignore rules — same syntax as `.gitignore`. Use this to exclude paths from indexing without affecting git tracking (e.g. large datasets, scratch folders, generated caches). |

**Syntax:** Both files use standard gitignore pattern syntax (globs, negation with `!`, directory anchoring with `/`).

**Precedence:** Gate 0 is evaluated before the allowlist. A path matched by either file is skipped regardless of its extension.

**Lookup order within a folder scan:** The matcher is built once per watch-folder root before the scan begins, incorporating all `.gitignore` and `.wqmignore` files found in the tree (standard gitignore hierarchy: root → subdirectories, inner rules take precedence).

**Why two files?**

`.gitignore` already excludes files that should not be in version control. Respecting it prevents the daemon from indexing build artifacts, secrets, and large binary datasets that the project author has already excluded.

`.wqmignore` addresses cases where a file _should_ remain in git but _should not_ be indexed — for example, a large reference dataset committed for reproducibility but irrelevant to semantic search. Keeping these concerns separate means neither file needs to serve double duty.

**Implementation:** Uses the `ignore` crate (same library as ripgrep) which correctly handles nested files, negation, and directory anchoring.

> **Index-blindness gotcha (allowlist rot):** the eligibility walk applies
> gitignore *patterns* without consulting the git index — a git-TRACKED file
> matching an un-negated pattern is invisible to the index even though git
> versioning is unaffected (tracked wins over ignore only inside git). An
> allowlist-style ignore (`*.ext` + per-file negations) therefore rots
> silently: every new file needs a manual negation or it is both invisible to
> `git status` (silent commit drops) and to the index (coverage blindness),
> while `indexing_status` still reports "complete" — its denominator is only
> what the walk saw. Guardrail: `scripts/tracked_but_unindexed.sh <repo>
> [prefix/]` diffs `git ls-files` against `tracked_files` (exit 2 on gaps).
> Observed 2026-07-16: 16 tracked protos invisible, 8 with no indexed copy
> anywhere (#279 context).

#### Ignore reconciliation invariants (#278 / #280 / #284 / #402)

The ignore reconciler (`startup/reconciliation/ignore_sync.rs`, also fired at
runtime by `watching_queue/ignore_watch.rs`) obeys six invariants, each one a
live incident (the first five from 2026-07-16):

1. **Staleness is per `(path, branch)`, never per path.** The stale remedy
   (`file|delete`) drops ONE branch tag from the Layer-2 content row, so a
   per-path diff can never converge for multi-branch rows — the path survives
   and is re-enqueued forever (measured: 49 identical reconciles in 50 min).
   `missing` stays per-path deliberately: its remedy (Uplift + branch merge)
   has no per-branch asymmetry, and a per-branch `missing` would turn every
   branch checkout into a full-repo Uplift storm (#278 D1).
2. **The branch comes from the tree that was walked** (`resolve_branch` reads
   HEAD of `project_root`), never from a second DB lookup (#278).
3. **An empty walk over a non-empty index is a walk FAILURE, not truth.**
   Zero eligible + N indexed → warn and skip; deletes are withheld (#278 D4).
4. **The watch folder is single-sourced.** `reconcile_ignore_rules` takes
   `watch_id` from the caller; startup passes each enumerated row's own id,
   the watcher resolves by the folder's *path* (its identity). Registered
   worktree folders are never reconciled — they own no `tracked_files` rows
   (content is served by the main folder via branch tags). Pre-fix, an
   unordered tenant-scoped `LIMIT 1` diffed the main clone's rows against a
   worktree's empty walk: 15 whole-index stale storms in one evening (#280).
5. **Walk-excluded ignore files never trigger reconciliation.** An ignore
   file inside an ignored subtree (agent worktrees under `.claude/worktrees/`)
   cannot change the walk's output; `handle_ignore_file_change` checks the
   file against the same `IgnoreGate` the walk post-filters with
   (ancestor-aware) and skips. Pre-fix, one new agent worktree fired 54
   tenant-wide reconciles in 15 minutes (#284). Note: the mtime cache is keyed
   by the ignore file's path *relative to the project root* — a basename key
   collapses all of a project's ignore files into one slot (#278 D3).
6. **The walk and the ingest agree on every file (#402, 2026-10-07).** The
   reconciler diffs its walk against what the ingest keeps, so any file one
   keeps and the other drops comes back at every start. The walk
   (`eligible_walk::walk_eligible_files`, built on
   `patterns::project_walk::project_walk_builder`) honours exactly the
   ignore gate's sources — project `.gitignore`/`.wqmignore` from the project
   root down, plus `global.wqmignore`: no `.ignore` files (ripgrep's
   convention) and nothing above the project root. A tracked `.ignore` listing
   `storage/` and `backup/` made the walk call 22 live source files stale and
   strip `main` from them at every boot. And a directory is never matched by
   its OWN ignore file (git semantics): the dequeue gate's ancestor replay
   used to read Laravel's placeholder `storage/logs/.gitignore` (`*` +
   `!.gitignore`) as ignoring `storage/logs/` itself, dropping a file git
   tracks and the walk keeps. `the_walk_and_the_dequeue_gate_agree_on_every_file`
   pins the agreement; the reconciler logs the stale/missing paths at debug.

Deletion-side guards live in `strategies/processing/file/`: the fallback
filter-delete (and the Update path's defensive sweep, #281) require that NO
generation still holds the path before deleting by bare `(file_path,
tenant_id)` — see `docs/specs/21-cross-branch-dedup.md` for the Layer-2 model
these protect.

#### "Missing on disk" is judged in the branch's own checkout (2026-10-03)

A linked worktree's content is stored MAIN-anchored (its rows live under the
main watch folder, tagged with the worktree's branch — see
`branch_switch/worktree_membership.rs`). So "is this file still on disk?" has
no answer at the main root for a worktree branch: a worktree-only file is
never there, and a file the worktree branch deleted may still be. Every
on-disk staleness decision per `(path, branch)` resolves the branch's checkout
through `git::BranchCheckouts` — the main folder for its HEAD, the leaf
worktree for a worktree branch, nothing for a branch no checkout has (left to
branch pruning) and nothing for the trunk outside the main folder (followed
from git, `git::followed_trunk`: a worktree on it may be behind what the index
holds). The trunk checked out IN the main folder is the opposite case: its
disk is the truth and the daemon never moves it, so a checkout nobody pulls
holds the trunk's index at an old commit. `git::main_checkout_lag` measures
it: `memexd_main_checkout_behind_commits` (alert `MainCheckoutBehindOrigin`),
`GetProjectStatus.checkout_behind_commits`, and the MCP's `checkout_stale`
warning on project-scoped search and grep (`WQM_CHECKOUT_BEHIND_WARN_COMMITS`,
default 20). The `wqm-trunk-autopull` timer fast-forwards a clean checkout:

| Path | Decision |
|---|---|
| `idle/tasks/filesystem_reconcile.rs` | enqueue a Delete only for branches whose checkout lost the file |
| `startup/reconciliation/missing_files.rs` (F-036 steps 4b/5) | same; a row is dropped only when every branch it carries lost the file |
| `startup/recovery` (`detect_deleted_files`, flagged rows) | judge only rows tagged with the main folder's HEAD |
| `file/delete_target.rs` (delete handler's stale check) | probe the item branch's checkout, not the main folder |
| `queue_operations/delete_completion.rs` (F-036 post-completion) | probe the branch's checkout, and remove only rows whose set ⊆ {item branch} |

Before this, all five joined the main root. Measured over 27 h of logs: 492 of
the idle reconcile's 533 deletes were files that still existed in a worktree
(emnify-sms-sender 421/421, bws-engineer 40/40, Finance 16/16, DOC-V2 15/20) —
a worktree-only file was indexed at each tenant scan and gone ~8 minutes
later. The post-completion cleanup then removed EVERY generation of the path,
so the next delete for another branch found no row and fell through to the
path-keyed Qdrant filter delete, leaving search.db rows orphaned (135 in one
tenant). Gated in `make validate` (38 tests).

#### Allowed Extensions by Category

**1. Systems Languages**

| Extension | Language |
|-----------|----------|
| `.c`, `.h` | C |
| `.cpp`, `.cxx`, `.cc`, `.c++`, `.hpp`, `.hxx`, `.hh`, `.h++`, `.ipp`, `.tpp` | C++ |
| `.rs` | Rust |
| `.go` | Go |
| `.zig` | Zig |
| `.nim`, `.nims`, `.nimble` | Nim |
| `.d`, `.di` | D |
| `.v` | V |
| `.odin` | Odin |
| `.s`, `.S`, `.asm` | Assembly |

**2. JVM Languages**

| Extension | Language |
|-----------|----------|
| `.java` | Java |
| `.kt`, `.kts` | Kotlin |
| `.scala`, `.sc`, `.sbt` | Scala |
| `.clj`, `.cljs`, `.cljc`, `.edn` | Clojure |
| `.groovy`, `.gvy`, `.gy`, `.gsh` | Groovy |

**3. .NET Languages**

| Extension | Language |
|-----------|----------|
| `.cs`, `.csx` | C# |
| `.fs`, `.fsi`, `.fsx`, `.fsscript` | F# |
| `.vb` | VB.NET |
| `.csproj`, `.fsproj`, `.vbproj`, `.sln`, `.props`, `.targets` | Project files |
| `.xaml` | XAML |
| `.razor`, `.cshtml` | Razor |
| `.nuspec` | NuGet spec |

**4. Scripting Languages**

| Extension | Language |
|-----------|----------|
| `.py`, `.pyi`, `.pyw`, `.pyx`, `.pxd` | Python |
| `.rb`, `.rbw`, `.rake`, `.gemspec` | Ruby |
| `.pl`, `.pm`, `.pod`, `.t`, `.psgi` | Perl |
| `.lua` | Lua |
| `.php`, `.phtml`, `.php3`, `.php4`, `.php5`, `.php7`, `.phps` | PHP |
| `.tcl`, `.tk` | Tcl/Tk |
| `.r`, `.R`, `.Rmd`, `.Rnw` | R |
| `.dart` | Dart |
| `.raku`, `.rakumod`, `.rakutest`, `.p6`, `.pm6` | Raku |

**5. Functional Languages**

| Extension | Language |
|-----------|----------|
| `.hs`, `.lhs` | Haskell |
| `.ml`, `.mli`, `.mll`, `.mly` | OCaml |
| `.erl`, `.hrl` | Erlang |
| `.ex`, `.exs` | Elixir |
| `.lsp`, `.lisp`, `.cl`, `.fasl` | Common Lisp |
| `.scm`, `.ss` | Scheme |
| `.rkt` | Racket |
| `.elm` | Elm |
| `.purs` | PureScript |
| `.nix` | Nix |
| `.lean`, `.olean` | Lean |
| `.agda` | Agda |
| `.idr`, `.ipkg` | Idris |
| `.sml`, `.sig`, `.fun` | Standard ML |

**6. Web Technologies**

| Extension | Language |
|-----------|----------|
| `.js`, `.mjs`, `.cjs`, `.jsx` | JavaScript |
| `.ts`, `.mts`, `.cts`, `.tsx` | TypeScript |
| `.html`, `.htm`, `.xhtml` | HTML |
| `.css` | CSS |
| `.scss`, `.sass` | SCSS/Sass |
| `.less` | Less |
| `.styl`, `.stylus` | Stylus |
| `.vue` | Vue |
| `.svelte` | Svelte |
| `.astro` | Astro |
| `.mdx` | MDX |
| `.coffee`, `.litcoffee` | CoffeeScript |
| `.wasm`, `.wat` | WebAssembly |

**7. Shell and Scripting**

| Extension | Language |
|-----------|----------|
| `.sh`, `.bash`, `.zsh`, `.fish` | Shell |
| `.ps1`, `.psm1`, `.psd1` | PowerShell |
| `.bat`, `.cmd` | Batch |
| `.mk` | Make |
| `.awk` | AWK |
| `.sed` | sed |

**8. Legacy Languages**

| Extension | Language |
|-----------|----------|
| `.cob`, `.cbl`, `.cpy` | COBOL |
| `.f`, `.f90`, `.f95`, `.f03`, `.f08`, `.for`, `.fpp` | Fortran |
| `.pas`, `.pp`, `.dpr`, `.dpk`, `.dfm`, `.lfm` | Pascal/Delphi |
| `.adb`, `.ads` | Ada |
| `.bas`, `.vbs`, `.vba`, `.cls`, `.frm` | BASIC/VBA |
| `.rpg`, `.rpgle`, `.sqlrpgle` | RPG |
| `.abap` | ABAP |

**9. Apple Ecosystem**

| Extension | Language |
|-----------|----------|
| `.swift` | Swift |
| `.m`, `.mm` | Objective-C |
| `.applescript`, `.scpt` | AppleScript |
| `.plist` | Property list |
| `.pbxproj` | Xcode project |
| `.storyboard`, `.xib` | Interface Builder |
| `.entitlements` | Entitlements |
| `.xcconfig` | Xcode config |
| `.xcscheme` | Xcode scheme |
| `.metal` | Metal shader |
| `.strings`, `.stringsdict` | Localization |
| `.xcdatamodeld` | Core Data model |

**10. Data Science and Scientific Computing**

| Extension | Language |
|-----------|----------|
| `.jl` | Julia |
| `.m` | MATLAB |
| `.wl`, `.wls`, `.nb` | Mathematica/Wolfram |
| `.mpl`, `.mw` | Maple |
| `.oct` | Octave |
| `.ipynb` | Jupyter |
| `.qmd` | Quarto |
| `.sas` | SAS |
| `.do`, `.ado` | Stata |
| `.stan` | Stan |
| `.sage`, `.spyx` | SageMath |

**11. DevOps and Configuration**

| Extension | Language |
|-----------|----------|
| `.yaml`, `.yml` | YAML |
| `.toml` | TOML |
| `.json`, `.jsonc`, `.json5` | JSON |
| `.xml` | XML |
| `.ini`, `.cfg` | INI |
| `.tf`, `.tfvars` | Terraform |
| `.hcl` | HCL |
| `.env.example`, `.env.template` | Env templates |
| `.properties` | Java properties |
| `.conf` | Config |
| `.desktop` | Desktop entry |
| `.service`, `.timer`, `.socket` | systemd |

**12. Build Systems**

| Extension | Language |
|-----------|----------|
| `.cmake` | CMake |
| `.bzl`, `.bazel` | Bazel |
| `.gradle` | Gradle |
| `.ninja` | Ninja |
| `.meson` | Meson |
| `.gn`, `.gni` | GN |
| `.spec` | RPM spec |

**13. Documents and Text**

| Extension | Language |
|-----------|----------|
| `.md`, `.markdown` | Markdown |
| `.rst` | reStructuredText |
| `.adoc`, `.asciidoc` | AsciiDoc |
| `.org` | Org-mode |
| `.tex`, `.latex`, `.sty`, `.cls`, `.bib`, `.bst` | LaTeX |
| `.pdf` | PDF |
| `.epub` | EPUB |
| `.docx` | Word |
| `.odt` | OpenDocument |
| `.rtf` | Rich Text |
| `.csv`, `.tsv`, `.tab` | Delimited data |
| `.svg` | SVG |
| `.txt`, `.text` | Plain text |
| `.man`, `.1`, `.2`, `.3`, `.4`, `.5`, `.6`, `.7`, `.8`, `.9` | Man pages |
| `.diff`, `.patch` | Patches |

**14. Templates**

| Extension | Language |
|-----------|----------|
| `.j2`, `.jinja`, `.jinja2` | Jinja2 |
| `.hbs`, `.handlebars` | Handlebars |
| `.mustache` | Mustache |
| `.ejs` | EJS |
| `.pug`, `.jade` | Pug |
| `.slim` | Slim |
| `.haml` | Haml |
| `.liquid` | Liquid |
| `.twig` | Twig |
| `.blade.php` | Blade |
| `.erb` | ERB |
| `.njk`, `.nunjucks` | Nunjucks |

**15. Protocol and Schema Definitions**

| Extension | Language |
|-----------|----------|
| `.proto` | Protocol Buffers |
| `.graphql`, `.gql` | GraphQL |
| `.thrift` | Thrift |
| `.fbs` | FlatBuffers |
| `.capnp` | Cap'n Proto |
| `.xsd`, `.xsl`, `.xslt` | XML Schema/XSLT |
| `.cue` | CUE |
| `.avsc`, `.avdl` | Avro |

**16. Database**

| Extension | Language |
|-----------|----------|
| `.sql` | SQL |
| `.plsql`, `.pls`, `.plb` | PL/SQL |
| `.tsql` | T-SQL |
| `.pgsql` | PostgreSQL |
| `.mysql` | MySQL |
| `.prisma` | Prisma |
| `.edgeql`, `.esdl` | EdgeDB |

**17. Graph Languages**

| Extension | Language |
|-----------|----------|
| `.cypher`, `.cql` | Cypher (Neo4j) |
| `.rq`, `.sparql` | SPARQL |
| `.dot`, `.gv` | Graphviz |

**18. Shaders**

| Extension | Language |
|-----------|----------|
| `.glsl`, `.vert`, `.frag`, `.geom`, `.tesc`, `.tese`, `.comp` | GLSL |
| `.hlsl`, `.fx`, `.fxh` | HLSL |
| `.metal` | Metal |
| `.wgsl` | WGSL |
| `.cg`, `.cgfx` | Cg |
| `.shader`, `.compute` | Unity |

**19. Hardware and Embedded**

| Extension | Language |
|-----------|----------|
| `.v`, `.sv`, `.svh`, `.vh` | Verilog/SystemVerilog |
| `.vhd`, `.vhdl` | VHDL |
| `.ino` | Arduino |
| `.dts`, `.dtsi` | Device Tree |
| `.ld`, `.lds` | Linker scripts |

**20. Blockchain**

| Extension | Language |
|-----------|----------|
| `.sol` | Solidity |
| `.vy` | Vyper |
| `.cairo` | Cairo |
| `.move` | Move |
| `.clar` | Clarity |

**21. Diagram and Visual**

| Extension | Language |
|-----------|----------|
| `.dot`, `.gv` | Graphviz |
| `.mmd` | Mermaid |
| `.puml`, `.plantuml` | PlantUML |
| `.d2` | D2 |

#### Allowed Extension-less Filenames

These files are recognized by exact name (case-sensitive):

| Filename | Category |
|----------|----------|
| `Makefile`, `GNUmakefile` | Build |
| `Dockerfile`, `Containerfile` | Container |
| `Jenkinsfile` | CI/CD |
| `Vagrantfile` | Virtualization |
| `Rakefile` | Ruby build |
| `Gemfile` | Ruby deps |
| `Podfile` | CocoaPods |
| `Fastfile`, `Appfile`, `Matchfile`, `Snapfile` | Fastlane |
| `Brewfile` | Homebrew |
| `Procfile` | Process |
| `Justfile`, `justfile` | Just |
| `BUILD`, `WORKSPACE` | Bazel |
| `CODEOWNERS` | GitHub |
| `LICENSE`, `LICENCE`, `COPYING` | Legal |
| `README`, `CHANGELOG`, `AUTHORS`, `CONTRIBUTORS` | Project docs |
| `CMakeLists.txt` | CMake |
| `.gitignore`, `.gitattributes`, `.gitmodules` | Git config |
| `.dockerignore` | Docker |
| `.editorconfig` | Editor config |
| `.clang-format`, `.clang-tidy` | C/C++ tools |
| `.eslintrc`, `.prettierrc`, `.stylelintrc` | JS/TS tools |
| `.rubocop.yml` | Ruby tools |
| `.flake8`, `.pylintrc`, `.mypy.ini` | Python tools |
| `.rustfmt.toml`, `.clippy.toml` | Rust tools |
| `.swiftlint.yml` | Swift tools |

#### Per-Extension Ingestion Size Limits

Some extensions can contain either small config/schema files or massive datasets. A **per-extension KB limit map** under `ingestion_limits.extension_size_limits_kb` controls this independently of the global 100MB hard limit.

**Default limits (500 KB each):**

| Extension | Rationale |
|-----------|-----------|
| `json`, `jsonc`, `json5` | Config/schema files; large files are training data or API dumps |
| `jsonl`, `ndjson` | Streaming data; can be unbounded log/event streams |
| `yaml`, `yml` | Config files; large files are likely generated data |
| `toml` | Config files; rarely large |
| `xml`, `xsl`, `xslt` | Config/schema files; large files are data exports or SOAP payloads |
| `csv`, `tsv` | Tabular data; can be multi-GB dataset dumps |

**Semantics:**
- **Key**: lowercase extension without leading dot (e.g. `json`, `yaml`, `csv`)
- **Value**: size limit in KB. Absent entry = no limit (code files are unconstrained by default). Value `0` = skip all files of that extension.
- The check is applied at processing time (queue item is silently discarded, not marked failed) and optionally at enqueue time.
- Users can add, remove, or adjust any entry in `ingestion_limits.extension_size_limits_kb` in their local config. Setting `extension_size_limits_kb: {}` removes all per-extension limits.

#### Mandatory Excluded Directories

These directories are always excluded regardless of configuration. They are checked by path component (any directory segment matching is excluded):

| Directory | Reason |
|-----------|--------|
| `node_modules` | NPM packages |
| `target` | Rust/Maven build output |
| `build` | General build output |
| `dist` | Distribution output |
| `out` | Compiler output |
| `.git` | Git internals |
| `__pycache__` | Python bytecode |
| `.venv`, `venv`, `.env` | Python virtual environments |
| `.tox` | Python tox |
| `.mypy_cache` | Mypy cache |
| `.pytest_cache` | Pytest cache |
| `.ruff_cache` | Ruff cache |
| `.gradle` | Gradle cache |
| `.next` | Next.js build |
| `.nuxt` | Nuxt.js build |
| `.svelte-kit` | SvelteKit build |
| `.astro` | Astro build |
| `Pods` | CocoaPods |
| `DerivedData` | Xcode build |
| `.build` | Swift PM build |
| `.swiftpm` | Swift PM cache |
| `.fastembed_cache` | FastEmbed model cache |
| `.terraform` | Terraform state |
| `.terragrunt-cache` | Terragrunt cache |
| `coverage` | Test coverage |
| `.nyc_output` | NYC coverage |
| `.cargo` | Cargo cache |
| `.rustup` | Rustup toolchains |
| `vendor` | Vendored deps |
| `.bundle` | Ruby bundle |
| `.cache` | General cache |
| `.tmp`, `tmp` | Temporary files |
| `.DS_Store` | macOS metadata |
| `.idea`, `.vscode` | IDE settings |
| `.settings`, `.project`, `.classpath` | Eclipse |
| `bin`, `obj` | .NET build output |
| `.zig-cache` | Zig cache |
| `zig-out` | Zig output |
| `elm-stuff` | Elm packages |
| `.stack-work` | Haskell Stack |
| `_build` | Elixir/Phoenix build |
| `deps` | Elixir deps |
| `.dart_tool` | Dart tool cache |
| `.pub-cache` | Pub cache |

### Git Submodules

When a subfolder contains a `.git` directory (submodule):

1. **Detect:** Daemon detects `.git` in subfolder during scanning
2. **Separate entry:** Submodule is registered in `watch_folders` with its own `tenant_id` (project_id)
3. **Link via junction table:** Submodule relationships are stored in the `watch_folder_submodules` junction table (many-to-many). A submodule can have multiple parents, and a project can have multiple submodules.
4. **Activity inheritance:** Submodules share `is_active` and `last_activity_at` with parent via the junction table (see [Activity Inheritance](02-collection-architecture.md#watch-folders-table-unified))

#### Submodule Junction Table

The `watch_folder_submodules` junction table replaces the previous single-FK `parent_watch_id` column on `watch_folders`:

```sql
CREATE TABLE IF NOT EXISTS watch_folder_submodules (
    parent_watch_id TEXT NOT NULL,
    child_watch_id TEXT NOT NULL,
    submodule_path TEXT NOT NULL,   -- relative path within parent
    created_at TEXT NOT NULL,
    PRIMARY KEY (parent_watch_id, child_watch_id),
    FOREIGN KEY (parent_watch_id) REFERENCES watch_folders(watch_id)
        ON DELETE CASCADE,
    FOREIGN KEY (child_watch_id) REFERENCES watch_folders(watch_id)
        ON DELETE CASCADE
);
CREATE INDEX idx_submodule_parent ON watch_folder_submodules(parent_watch_id);
CREATE INDEX idx_submodule_child ON watch_folder_submodules(child_watch_id);
```

**Rationale for many-to-many:** A submodule can be used by multiple parent projects (e.g., a shared utility library referenced by several repos). The previous single-FK model (`parent_watch_id`) only captured one parent, which was insufficient for multi-project environments.

#### Submodule Commit Pin Detection

For git-tracked projects, the parent's tree entry stores the pinned commit for each submodule:

```bash
# Read submodule pinned commit from parent tree
git ls-tree HEAD path/to/submodule
# Output: 160000 commit <SHA> path/to/submodule

# Detect submodule pin changes between commits
git diff-tree old-sha new-sha -- path/to/submodule
```

The mode `160000` indicates a submodule (gitlink) entry. Changes to this entry detected via `git diff-tree` signal that the parent project has updated the submodule pin.

#### Activation Cascade

Activating a project cascades through the junction table to activate ALL submodule children:

```sql
-- Activate parent and all its submodules
UPDATE watch_folders SET is_active = 1, last_activity_at = datetime('now')
WHERE watch_id = :watch_id
   OR watch_id IN (SELECT child_watch_id FROM watch_folder_submodules WHERE parent_watch_id = :watch_id)
   OR watch_id IN (
       SELECT parent_watch_id FROM watch_folder_submodules WHERE child_watch_id = :watch_id
   )
   OR watch_id IN (
       SELECT ws2.child_watch_id FROM watch_folder_submodules ws1
       JOIN watch_folder_submodules ws2 ON ws1.parent_watch_id = ws2.parent_watch_id
       WHERE ws1.child_watch_id = :watch_id
   );
```

**What `is_active` means and gates.** `is_active` is a *projection* of live
Claude Code / MCP sessions — `COUNT(*)` of rows in `project_sessions`
(migration v42), not a free-running counter. Sessions are added on SessionStart
(or an admin/CLI activate) and removed on a clean SessionEnd
(`unregister_session`). The MCP server registers/heartbeats only the session's
*own* repo, so cross-project MCP reads never activate the queried project.
(The heartbeat-timeout auto-reaper `SessionMonitor::cleanup_orphaned_sessions`
runs in the daemon — spawned by `start_session_monitor` — deleting
`project_sessions` rows whose `last_heartbeat_at` is older than
`WQM_SESSION_HEARTBEAT_TIMEOUT_SECS` (default 90s) and re-projecting `is_active`.
So a session that ends without a clean unregister — including a one-shot admin
`RegisterProject` priority `high` with no follow-up heartbeat — is demoted
within ~one check interval, not left active indefinitely. See
[Write Path → Session liveness](04-write-path.md#session-management-direct-grpc).)
`is_active` gates exactly two things: **dequeue priority** (active projects
drain first) and **LSP server startup** (per active project, via
`activate_project_side_effects` on `RegisterProject`). It does **not** gate
watching or search — those run for every `enabled = 1 AND is_paused = 0`
folder — so inactive projects stay indexed and fully searchable. An inactive
project's `last_activity_at` is still refreshed whenever it is *read* across
projects (see
[Search Instrumentation → Read-path activity touch](09-search-instrumentation.md#architecture)).

> **Note:** LSP lifecycle is driven solely by `RegisterProject` side effects
> (`activate_project_side_effects` → `start_project_lsp_servers`), not by any
> in-memory "active projects" set, and per-file enrichment runs regardless of a
> project's `is_active` state (so activation gates only *whether* a server is
> started, not enrichment behaviour once one is running).

**Submodule archive safety:**

When archiving a project that has submodules, the system must check cross-references via the junction table before archiving submodule data:

1. Set `is_archived = 1` on the parent project's `watch_folders` entry
2. For each submodule (linked via `watch_folder_submodules`):
   a. Check if the submodule `child_watch_id` appears in any other **active** (non-archived) parent's junction table entry
   b. If yes: the submodule data stays fully active — another project still references it
   c. If no: set `is_archived = 1` on the submodule entry (data remains searchable, watching stops)
3. Junction table entries are **preserved as-is** — they are historical fact. No detaching on archive.
4. Qdrant data is **never deleted** on archive. Archived content remains fully searchable.

**Un-archiving:** Set `is_archived = 0` on the project and its submodule entries (via junction table lookup). Daemon resumes watching/ingesting.

### Daemon Polling

The daemon:

1. Refreshes from the `watch_folders` table every 5 minutes (300 s), plus
   signal-driven refresh whenever a folder operation lands (gRPC / queue
   processor notify the watch manager)
2. Detects changes via `updated_at` timestamp
3. Updates file watchers dynamically
4. Processes file events through ingestion queue

**Refresh filters:** the startup loaders and the periodic refresh apply the
same `enabled = 1 AND is_archived = 0` predicate. Archiving a folder therefore
both prevents new watcher starts and stops an already-running watcher on the
next refresh cycle.

**Orphaned watch paths (auto-disable):** if a watch folder's path no longer
exists when a watcher start is attempted (startup or refresh), the attempt
counts as a strike instead of being retried forever. After 3 consecutive
strikes (~10-15 minutes at the 5-minute refresh interval) the daemon sets
`enabled = 0` on the row and logs the reason at ERROR level. A path that
reappears before the threshold clears the strike count and the watcher starts
normally. This covers worktrees deleted after registration and projects
removed or moved outside the daemon's view. A worktree created again at the same
path is turned back on (`enabled = 1`, `is_archived = 0`) by its next
`RegisterProject`; any other folder needs an explicit command.

### Ingestion Pipeline

Different operations have different pipelines:

| Event                        | Pipeline                                                  |
| ---------------------------- | --------------------------------------------------------- |
| **New file (project)**       | Debounce → Read → Parse/Chunk → Embed → Upsert            |
| **File changed (project)**   | Debounce → Read → Parse/Chunk → Embed → Upsert (replace)  |
| **File deleted (project)**   | Delete from Qdrant (filter by `file_path` + `project_id`) |
| **File renamed (project)**   | Delete old + Upsert new (simple approach)                 |
| **Library document (new)**   | Extract → Title Extraction → Token Chunk → Embed → Upsert (parent + children) |
| **Library document (changed)** | Extract → Check fingerprint → Skip if unchanged OR Upsert (replace parent + children) |

**Project File Processing Steps:**

```
Read Content → Parse/Chunk → Generate Embeddings → Upsert to Qdrant
                   │
                   ├── Tree-sitter parsing (always, for code files)
                   ├── LSP enrichment (active projects only)
                   ├── Metadata extraction (file_type, language)
                   └── Content hashing (deduplication)
```

**Library Document Processing Steps:**

```
Read File → Classify Format → Extract Text → Title Extraction → Token-Based Chunking → Generate Embeddings → Upsert
    │           │                 │              │                    │
    │           │                 │              │                    ├── Parent record (no vectors)
    │           │                 │              │                    └── Child chunks (with vectors)
    │           │                 │              │
    │           │                 │              └── Priority cascade: metadata → content → filename
    │           │                 │
    │           │                 └── Page-based: PDF, DOCX, PPTX, ODT, RTF
    │           │                     Stream-based: EPUB, HTML, Markdown, Text
    │           │
    │           └── Determines extractor and chunking strategy
    │
    └── Computes SHA256 fingerprint for change detection
```

**Library Document Idempotency:**

- `doc_fingerprint` (SHA256 of file bytes) stored in parent record
- On re-ingestion: If fingerprint matches, skip processing
- If fingerprint differs: Delete existing parent + children, create new records

---

