/**
 * The errors are produced by the real client against a local server, because the
 * point is what THAT library throws: "fetch failed", "This operation was aborted"
 * and a bare "Not Found" are its words for a stopped, a hung and a wiped Qdrant.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { QdrantClient } from '@qdrant/js-client-rest';
import { afterEach, describe, expect, it } from 'vitest';

import { describeQdrantError, isCollectionMissing } from '../../src/clients/qdrant-error.js';

let server: http.Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((done) => (server?.listening ? server.close(done) : done(undefined)));
  server = undefined;
});

/** What the client throws when the server treats every request like this. */
async function errorFrom(
  handler: http.RequestListener,
  { closed = false, timeout = 5000 } = {}
): Promise<unknown> {
  const listening = http.createServer(handler);
  server = listening;
  await new Promise<void>((done) => listening.listen(0, '127.0.0.1', done));
  const { port } = listening.address() as AddressInfo;
  if (closed) await new Promise((done) => listening.close(done));
  const client = new QdrantClient({
    url: `http://127.0.0.1:${port}`,
    timeout,
    checkCompatibility: false,
  });
  return client.query('projects', { query: [0.1] }).then(
    () => expect.fail('the call was meant to fail'),
    (error: unknown) => error
  );
}

const answer =
  (status: number, body: string, type = 'application/json'): http.RequestListener =>
  (_request, response) => {
    response.writeHead(status, { 'content-type': type });
    response.end(body);
  };
const refusal = (error: string): string => JSON.stringify({ status: { error }, time: 0 });

describe('describeQdrantError', () => {
  it('names a connection nobody accepts', async () => {
    const error = await errorFrom(() => undefined, { closed: true });

    expect(describeQdrantError(error)).toMatch(/^Qdrant is unreachable \(.*ECONNREFUSED.*\)$/);
    expect(isCollectionMissing(error)).toBe(false);
  });

  it('names a host that refuses on every address it has', () => {
    // Built by hand: whether `localhost` has two addresses depends on the machine.
    const cause = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });

    expect(describeQdrantError(new TypeError('fetch failed', { cause }))).toBe(
      'Qdrant is unreachable (ECONNREFUSED)'
    );
  });

  it('names a connection cut before the answer', async () => {
    const error = await errorFrom((request) => request.socket.destroy());

    expect(describeQdrantError(error)).toMatch(/^Qdrant is unreachable \(.+\)$/);
  });

  it('names a server that never answers', async () => {
    const error = await errorFrom(() => undefined, { timeout: 200 });

    expect(describeQdrantError(error)).toBe('Qdrant did not answer in time');
    expect(isCollectionMissing(error)).toBe(false);
  });

  it("passes on Qdrant's own sentence, and knows a missing collection", async () => {
    const missing = "Not found: Collection `projects` doesn't exist!";
    const error = await errorFrom(answer(404, refusal(missing)));

    expect(describeQdrantError(error)).toBe(`Qdrant answered 404: ${missing}`);
    expect(isCollectionMissing(error)).toBe(true);
  });

  it('passes on a refusal that is plain text', async () => {
    const error = await errorFrom(answer(401, 'Must provide an API key', 'text/plain'));

    expect(describeQdrantError(error)).toBe('Qdrant answered 401: Must provide an API key');
    expect(isCollectionMissing(error)).toBe(false);
  });

  it('falls back to the reason phrase of an answer without a body', async () => {
    const error = await errorFrom(answer(503, '', 'text/plain'));

    expect(describeQdrantError(error)).toBe('Qdrant answered 503: Service Unavailable');
    expect(isCollectionMissing(error)).toBe(false);
  });

  it('cuts a long sentence', async () => {
    const error = await errorFrom(answer(400, refusal('x'.repeat(5000))));

    expect(describeQdrantError(error).length).toBeLessThan(250);
  });

  it('keeps the message of an error that did not come from Qdrant', () => {
    expect(describeQdrantError(new Error('database is locked'))).toBe('database is locked');
    expect(describeQdrantError('boom')).toBe('unknown error');
  });
});
