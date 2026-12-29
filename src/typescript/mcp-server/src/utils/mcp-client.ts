/**
 * Which MCP client a tool call came from, as it named itself on `initialize`.
 *
 * Kept OUT of `RequestContext` on purpose: there, a bound context means "HTTP
 * request" (`scratchpad-origin.ts` and `project-echo.ts` read its absence as
 * stdio, where the process cwd is the client's). Binding one just to carry a
 * name would make every stdio call look like an HTTP call without a cwd.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { truncateChars } from './truncate.js';

/** The name is client-supplied text: bound it before it reaches telemetry. */
const MAX_CLIENT_NAME_CHARS = 64;

const storage = new AsyncLocalStorage<string>();

/** Run `fn` attributed to the client `name`; unattributed when it gave none. */
export function runAsMcpClient<T>(name: string | undefined, fn: () => T): T {
  const client = truncateChars(name?.trim() ?? '', MAX_CLIENT_NAME_CHARS);
  return client ? storage.run(client, fn) : fn();
}

/** The client of the current tool call, or `undefined` when unknown. */
export function currentMcpClient(): string | undefined {
  return storage.getStore();
}
