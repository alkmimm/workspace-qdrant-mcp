/**
 * What went wrong with a Qdrant call, in words a caller can act on.
 *
 * The js client's own messages hide it: a refused connection is "fetch failed"
 * with the reason in `cause`, a timeout is "This operation was aborted", and an
 * HTTP error says only "Not Found" while Qdrant's own sentence sits in the body.
 */

import { truncateChars } from '../utils/truncate.js';

/** Room for Qdrant's sentence; some of them quote the whole filter back. */
const MAX_DETAIL_CHARS = 200;

/** An answer Qdrant did give, and it was not a success. */
interface HttpError extends Error {
  status: number;
  /** `{ status: { error } }` from Qdrant; plain text when it refuses the API key. */
  data?: unknown;
}

function isHttpError(error: unknown): error is HttpError {
  return error instanceof Error && typeof (error as Partial<HttpError>).status === 'number';
}

function httpDetail({ data, message }: HttpError): string {
  if (typeof data === 'string' && data !== '') return data;
  return (data as { status?: { error?: string } } | undefined)?.status?.error ?? message;
}

/** Qdrant is up and says the collection is not there. */
export function isCollectionMissing(error: unknown): boolean {
  return isHttpError(error) && error.status === 404;
}

/** One sentence naming what failed: no connection, no answer in time, or a refusal. */
export function describeQdrantError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  if (isHttpError(error)) {
    return `Qdrant answered ${error.status}: ${truncateChars(httpDetail(error), MAX_DETAIL_CHARS)}`;
  }
  // By name: the class is not exported by the doubles that stand in for the client.
  if (error.name === 'QdrantClientTimeoutError') return 'Qdrant did not answer in time';
  if (error.cause instanceof Error) {
    // A host with several addresses fails with an AggregateError: no message, only a code.
    const { message, code } = error.cause as NodeJS.ErrnoException;
    return `Qdrant is unreachable (${message || code || error.message})`;
  }
  return error.message;
}
