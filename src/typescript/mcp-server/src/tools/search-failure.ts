/**
 * What a search was asked to read and could not, and how its answer says so.
 *
 * A stopped Qdrant, a refused query and an embedding that never came all end in
 * zero results, which is also what a real miss looks like. The answer has to tell
 * them apart, or the caller concludes that the code does not exist.
 */

import { PROJECTS_COLLECTION, type SearchMode, type SearchResponse } from './search-types.js';

export interface SearchFailure {
  collection: string;
  /** The only part that failed; without it, nothing was read from the collection. */
  part?: 'semantic' | 'keyword' | 'text' | 'symbol lookup';
  cause: string;
}

/** Of `collections`, those something was read from. */
export function readCollections(
  collections: readonly string[],
  failures: readonly SearchFailure[]
): string[] {
  const unread = new Set(failures.filter((f) => f.part === undefined).map((f) => f.collection));
  return collections.filter((collection) => !unread.has(collection));
}

/**
 * Whether finding nothing is a result, which the retry on all branches and the diagnosis
 * of an empty answer can build on: what was asked for was searched, by meaning unless
 * only keywords were asked for. When that is the project's code, a failed library does
 * not change it, nor does the lost keyword half of a hybrid search or a symbol lookup.
 */
export function missIsEstablished(
  mode: SearchMode,
  collections: readonly string[],
  failures: readonly SearchFailure[]
): boolean {
  const subject = collections.includes(PROJECTS_COLLECTION) ? [PROJECTS_COLLECTION] : collections;
  const essential = mode === 'keyword' ? 'keyword' : 'semantic';
  return !failures.some(
    ({ collection, part }) =>
      subject.includes(collection) && (part === undefined || part === essential)
  );
}

/** One clause per cause: a stopped Qdrant fails every collection for the same reason. */
export function describeFailures(failures: readonly SearchFailure[]): string {
  const placesByCause = new Map<string, Set<string>>();
  for (const { collection, part, cause } of failures) {
    const places = placesByCause.get(cause) ?? new Set();
    placesByCause.set(cause, places.add(part ? `${collection} (${part})` : collection));
  }
  const clauses = [...placesByCause].map(
    ([cause, places]) => `${[...places].join(', ')}: ${cause}`
  );
  return `Not searched — ${clauses.join('; ')}`;
}

/** Mark an answer uncertain, keeping the reasons it already gives. */
export function addUncertainty(response: SearchResponse, reason: string): void {
  response.status = 'uncertain';
  response.status_reason = response.status_reason ? `${response.status_reason}; ${reason}` : reason;
}

const ISOLATION_BYPASSED = 'Worktree/instance isolation degraded';

/** F-014: why an answer may mix the clones of a project. Not a failure, so it is said last. */
export function isolationBypassedReason(activeCount: number | undefined): string {
  return (
    `${ISOLATION_BYPASSED}: project has ${activeCount ?? 'too many'} active base points, ` +
    `exceeding the 500-filter cap; tenant filter still applies but base-point ` +
    `narrowing was bypassed. Narrow further with pathGlob, branch, or component to ` +
    `restore worktree-level isolation.`
  );
}

/** Whether part of a search did not run, and not merely the isolation between clones. */
export function isIncomplete(
  status: SearchResponse['status'],
  reason: string | undefined
): boolean {
  return status === 'uncertain' && !reason?.startsWith(ISOLATION_BYPASSED);
}

/** What to make of an answer that lacks hits from `collections`, and where else to look. */
export function incompleteSearchHint(collections: readonly string[]): string {
  const hint =
    'This search did not complete (see status_reason), so what it did not find may still exist.';
  return collections.includes(PROJECTS_COLLECTION)
    ? `${hint} For project code use \`grep\`, which needs the daemon but not Qdrant, or search the files on disk.`
    : hint;
}
