/**
 * Recognise an explicit `projectId` that names no registered project.
 *
 * `projectId` is the tenant id (12 hex chars), but agents pass what they know:
 * the repository's NAME. Nothing checked it, so `search {projectId:"acme-shop"}`
 * filtered on a tenant that does not exist and answered `status:"ok"` with zero
 * hits, and `grep` added that the pattern "may be genuinely absent" — a false
 * fact about the code, indistinguishable from a real one (14 searches in one
 * week, 2026-12-21). On the write side the same slip filed a note under a
 * tenant no read surface ever looks at, and reported success.
 *
 * The id is never rewritten to the project it resembles: a basename can match
 * several clones, and a guess that lands on the wrong one is the same silent
 * defect again. The caller gets the id to pass instead.
 */

import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import { TENANT_FEEDBACK, TENANT_GLOBAL } from '../constants/tenants.js';

/** Tenants that are valid without a registered project behind them. */
const SYNTHETIC_TENANTS: ReadonlySet<string> = new Set([TENANT_GLOBAL, TENANT_FEEDBACK]);

/** Longest list of same-named projects spelled out in the message. */
const MAX_CANDIDATES = 3;

/** The part of a registry entry the suggestion needs. */
export interface ProjectCandidate {
  projectId: string;
  projectPath: string;
}

export interface ProjectIdCheck {
  /** Registered path of the project, when the id is known. */
  projectPath?: string;
  /** Set when the registry was readable and holds no such id: what to pass instead. */
  problem?: string;
}

const trimSlashes = (path: string): string => path.replace(/[/\\]+$/, '');
const baseName = (path: string): string => trimSlashes(path).split(/[/\\]/).at(-1) ?? path;

/**
 * Projects the caller may have meant: same folder name or same path. One per id,
 * the shortest path standing for it (a nested worktree or a stale second
 * registration of the same repo must not be the one shown).
 */
function matchCandidates(given: string, candidates: ProjectCandidate[]): ProjectCandidate[] {
  const wanted = trimSlashes(given.trim()).toLowerCase();
  const byId = new Map<string, ProjectCandidate>();
  for (const candidate of candidates) {
    const path = trimSlashes(candidate.projectPath);
    if (path.toLowerCase() !== wanted && baseName(path).toLowerCase() !== wanted) continue;
    const known = byId.get(candidate.projectId);
    if (!known || path.length < known.projectPath.length) byId.set(candidate.projectId, candidate);
  }
  return [...byId.values()];
}

/** The refusal for an unregistered `projectId`, naming the id to pass when one fits. */
export function unknownProjectIdMessage(given: string, candidates: ProjectCandidate[]): string {
  const matches = matchCandidates(given, candidates);
  const shown = matches
    .slice(0, MAX_CANDIDATES)
    .map((m) => `"${m.projectId}" (${m.projectPath})`)
    .join(' or ');
  const remedy =
    matches.length > 0
      ? `Pass projectId ${shown}, or pass \`cwd\` (an absolute path inside the repo).`
      : 'Pass `cwd` (an absolute path inside the repo), or list the registered ids with ' +
        'workspace_index {action:"list_projects"}.';
  return (
    `projectId "${given}" is not a registered project, so nothing was read or written for it. ` +
    `\`projectId\` is the project's tenant id, not its name. ${remedy}`
  );
}

/**
 * Look an explicit id up in the registry. Never throws.
 *
 * Only a registry that ANSWERED can refuse an id: a missing, degraded or
 * failing state.db says nothing about it, and the caller keeps the id it was
 * given.
 */
export function checkProjectId(
  projectId: string,
  stateManager: SqliteStateManager | undefined
): ProjectIdCheck {
  if (!stateManager) return {};
  try {
    const { data, status } = stateManager.getProjectById(projectId);
    if (data) return { projectPath: data.project_path };
    if (status !== 'ok' || SYNTHETIC_TENANTS.has(projectId)) return {};
    const registered = stateManager.listAllProjects().data;
    return {
      problem: unknownProjectIdMessage(
        projectId,
        registered.map((p) => ({ projectId: p.project_id, projectPath: p.project_path }))
      ),
    };
  } catch {
    return {};
  }
}
