/**
 * How a semantic search is recorded once it has answered.
 */

import type { SqliteStateManager } from '../clients/sqlite-state-manager.js';
import type { SearchResult } from './search-types.js';

/** Hits kept in the row as evidence of what the search returned. */
const TOP_REFS = 5;

/**
 * Close the `search_events` row of a search with what it found, before the byte
 * budget trims the answer.
 *
 * Only the orchestrator calls this, once, on every exit of a semantic search. One
 * search may run the ranked pipeline several times (translated leg, all-branches
 * retry, the probe for what a path filter hid); were each run to write the row,
 * the last one to finish would decide it. An exact search closes its own row,
 * unless it throws.
 *
 * `outcome` takes the values the daemon's sampler counts as a miss
 * (`memexd_mcp_search_unresolved_recent`); a search that answered has none.
 */
export function recordSearchOutcome(
  stateManager: SqliteStateManager,
  eventId: string,
  startedAt: number,
  results: SearchResult[],
  outcome?: 'unresolved_tenant' | 'error'
): void {
  const topRefs = results.slice(0, TOP_REFS).map((r) => ({
    id: r.id,
    score: Math.round(r.score * 1000) / 1000,
    collection: r.collection,
  }));
  stateManager.updateSearchEvent(eventId, {
    resultCount: results.length,
    latencyMs: Date.now() - startedAt,
    topResultRefs: JSON.stringify(topRefs),
    outcome,
  });
}
