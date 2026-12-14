/**
 * Tracked files query operations for SqliteStateManager.
 *
 * Reads from the daemon-owned tracked_files and watch_folders tables
 * to provide file listing data for the list MCP tool.
 *
 * All functions accept the db handle as first parameter for delegation.
 */

export type {
  TrackedFileEntry,
  ListTrackedFilesOptions,
  TrackedFileAnnotation,
} from './tracked-files.js';
export {
  listTrackedFiles,
  countTrackedFiles,
  getBaseBranch,
  getIsTestByFilePaths,
  getFileAnnotationsByFilePaths,
} from './tracked-files.js';

export type { BranchFileCount } from './branch-paths.js';
export {
  getIndexedBranchTip,
  getPathsTrackedOnBranch,
  getTrackedFileCountsByBranch,
  getTrackedPathsOnBranch,
  getTrunkOverlapByBranch,
} from './branch-paths.js';

export type { ChunkCandidateEntry, ListChunkCandidatesOptions } from './chunks.js';
export { listChunkCandidates } from './chunks.js';


export type { SubmoduleEntry } from './submodules.js';
export { listSubmodules, extractRepoName } from './submodules.js';

export type { ComponentEntry } from './components.js';
export { listProjectComponents } from './components.js';
