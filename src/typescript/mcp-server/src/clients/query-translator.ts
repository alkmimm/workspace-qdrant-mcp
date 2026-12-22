/**
 * Query translation client (PT->EN) for the search path.
 *
 * WHY — docs/plans/2026-08-11-query-translation-plan.md. A Portuguese query
 * against this English code corpus loses to language homophily: Portuguese
 * docs are 14.5x over-represented in its top-10. Measured ceiling of feeding
 * the search an ideal English translation: the `pt-` bucket goes 72.7% -> 90.9%
 * top-10, and an additive fusion of both legs reaches 93.9%.
 *
 * That last number is why this returns a translation to be searched ALONGSIDE
 * the original rather than instead of it: substituting outright regressed 5
 * queries, one of which lost its gold hit entirely (`pt-chunking-arvore`,
 * rank 4 -> miss). The original leg is what protects those.
 *
 * Speaks the OpenAI-compatible `/v1/chat/completions` of the `llm-gpu` sidecar,
 * mirroring the transport conventions of the daemon's RemoteReranker:
 * non-blocking construction, `{base_url}/v1/<route>` derivation, bounded
 * timeout, no Authorization header (this targets the unauthenticated in-stack
 * sidecar, not a public SaaS).
 *
 * FAIL-OPEN IS THE CONTRACT. Every failure path — unset config, HTTP error,
 * timeout, malformed body, empty or implausible output — returns `null`, and
 * the caller searches with the original query alone, exactly as today. Search
 * must never block on, or fail because of, translation. This runs at QUERY
 * TIME, so the timeout is deliberately short.
 */

import { logDebug } from '../utils/logger.js';
import { classifyQueryLanguage } from '../utils/query-language.js';

/** Env var that activates translation (endpoint base URL, no path). */
export const TRANSLATE_BASE_URL_ENV = 'WQM_TRANSLATE_BASE_URL';

/** Env var selecting the served model id. */
export const TRANSLATE_MODEL_ENV = 'WQM_TRANSLATE_MODEL';

/**
 * Request timeout. A 1.5B model emitting ~15 tokens answers in well under a
 * second on GPU; this only guards against a wedged endpoint. Kept short
 * because every millisecond here is added to a p50 ~90ms search.
 */
const DEFAULT_TIMEOUT_MS = 3000;

/**
 * Upper bound on an accepted translation, relative to the input. A model that
 * starts explaining itself, or echoes the prompt, produces something far
 * longer than a translated query — cheaper to reject than to embed.
 */
const MAX_LENGTH_RATIO = 3;

/** Absolute ceiling regardless of input length. */
const MAX_TRANSLATION_CHARS = 400;

/**
 * Domain glossary.
 *
 * Measured 2026-08-12: swapping the sidecar from a 1.5B to a 7B fixed both
 * INSTRUCTION-FOLLOWING failures (one echoed the input, one answered the
 * question in Portuguese) but neither model got the DOMAIN VOCABULARY right —
 * "vazão da fila" became "queue size" on the 1.5B and "the flow of the queue"
 * on the 7B, where this codebase says throughput. That class is the dangerous
 * one: it comes back fluent English, passes every validator, and only shows up
 * as a worse rank.
 *
 * The entries are not guesses — each comes from an observed mistranslation or
 * from a benchmark pair where wording alone decided the hit. The clearest is
 * upsert: "Where are points ... SENT to Qdrant" misses, while the dataset's
 * English twin "Where does the daemon UPSERT embedded points" hits the same
 * gold. One word of the codebase's own vocabulary is the whole difference.
 *
 * Kept short on purpose. It rides in the system prompt, which llama.cpp
 * prefix-caches across calls when it stays byte-stable, so the cost is paid
 * once rather than per query — but only while it stays stable and small.
 */
const DOMAIN_GLOSSARY = [
  'vazão -> throughput (never "flow" or "size")',
  'fila -> queue',
  'chave de idempotência -> idempotency key',
  'enviar/gravar pontos no Qdrant -> upsert points into Qdrant',
  'busca híbrida -> hybrid search',
  'busca densa/esparsa -> dense/sparse search',
  'ramo -> branch',
  'trecho/pedaço -> chunk',
  'indexação -> indexing',
  'arquivo ignorado -> ignored file',
].join('; ');

const SYSTEM_PROMPT =
  'You translate software-engineering search queries from Portuguese into English. ' +
  'Output MUST be English. ' +
  'Reply with the translation ONLY — no quotes, no explanation, no preamble. ' +
  'Never paraphrase in Portuguese, even when the input discusses translation or language. ' +
  'Keep code identifiers, file paths, and technical terms exactly as written. ' +
  'Use this codebase glossary when the source term appears: ' +
  DOMAIN_GLOSSARY +
  '. Translate the question as a question; never answer it. ' +
  'Example: Onde a tradução de consultas é aplicada? -> Where is query translation applied?';

/** Minimal shape consumed from an OpenAI-compatible chat completion. */
interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

/** Injectable for tests; defaults to global fetch. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface QueryTranslatorOptions {
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export class QueryTranslator {
  private readonly endpoint: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: QueryTranslatorOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? ((url, init): Promise<Response> => fetch(url, init));
  }

  /** Full endpoint URL (for logs/labels). */
  get endpointUrl(): string {
    return this.endpoint;
  }

  /**
   * Translate `query` to English, or return `null` when translation is
   * unavailable or its output is not usable. Never throws.
   */
  async translateToEnglish(query: string): Promise<string | null> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          // Greedy: the same query must translate the same way every time, or
          // an A/B measurement compares two moving targets.
          temperature: 0,
          max_tokens: 128,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: trimmed },
          ],
        }),
      });

      if (!response.ok) {
        logDebug(`Query translation failed: HTTP ${response.status}`);
        return null;
      }

      const parsed = (await response.json()) as ChatCompletionResponse;
      const raw = parsed.choices?.[0]?.message?.content;
      if (typeof raw !== 'string') {
        logDebug('Query translation failed: no string content in response');
        return null;
      }

      return sanitizeTranslation(raw, trimmed);
    } catch (error) {
      // Includes the AbortError from the timeout — all equally "no translation".
      logDebug(`Query translation error: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Reduce a model reply to a usable query, or `null`.
 *
 * Small instruct models wrap answers in quotes, prepend "Translation:", or
 * append a rationale on later lines. Taking the first non-empty line and
 * stripping those affixes recovers the query; anything still implausible is
 * rejected rather than embedded, since a bad translated leg costs a search.
 */
export function sanitizeTranslation(raw: string, original: string): string | null {
  const firstLine = raw
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  let cleaned = firstLine
    .replace(/^(translation|english|translated)\s*:\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();

  if (cleaned.length === 0) return null;
  if (cleaned.length > MAX_TRANSLATION_CHARS) return null;
  if (cleaned.length > original.length * MAX_LENGTH_RATIO) return null;

  // An echo of the input is not a translation — searching it twice would just
  // double the cost of the identical leg.
  if (cleaned.toLowerCase() === original.toLowerCase()) return null;

  // Still in the source language? Then it is not a translation, whatever else
  // it is. Measured against the live 1.5B sidecar (2026-08-12): of 8 failing
  // benchmark queries it echoed one verbatim (caught above) and ANSWERED
  // another in Portuguese — "Os pontos com embeddings são enviados para o
  // Qdrant através de uma API..." — which is not an echo and sits well under
  // the length cap, so every earlier check passes it. Searching that as the
  // "translated" leg would spend a query re-running the language the original
  // leg already covers. Reusing the phase-1 gate keeps one definition of
  // "looks non-English" for both routing and validation.
  if (classifyQueryLanguage(cleaned).isLikelyNonEnglish) return null;

  return cleaned;
}

/**
 * Build a translator from the environment, or `null` when
 * {@link TRANSLATE_BASE_URL_ENV} is unset/blank — the default, which leaves the
 * search path byte-identical to today.
 */
export function createQueryTranslatorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: FetchLike
): QueryTranslator | null {
  const baseUrl = (env[TRANSLATE_BASE_URL_ENV] ?? '').trim();
  if (baseUrl.length === 0) return null;

  const model = (env[TRANSLATE_MODEL_ENV] ?? '').trim();
  if (model.length === 0) {
    logDebug(`${TRANSLATE_BASE_URL_ENV} is set but ${TRANSLATE_MODEL_ENV} is empty — translation off`);
    return null;
  }

  // The 3 s default was sized for the 7B on a GPU (~180 ms). The same model on
  // CPU answers in seconds, and fail-open means an over-tight timeout does not
  // error — it silently searches WITHOUT the translation, every time, while
  // the config says translation is on. A deployment that moves the sidecar off
  // the GPU must be able to widen this, or the feature is off without saying so.
  const timeoutMs = parseTimeoutMs(env[TRANSLATE_TIMEOUT_ENV]);

  return new QueryTranslator({
    baseUrl,
    model,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

/** Env var overriding the request timeout in milliseconds (positive integer). */
export const TRANSLATE_TIMEOUT_ENV = 'WQM_TRANSLATE_TIMEOUT_MS';

/**
 * A positive integer, or `undefined` (keep the default) for anything else.
 * A bad value is logged rather than treated as zero: zero would time out every
 * call instantly, which fail-open turns into "translation silently never runs".
 */
function parseTimeoutMs(raw: string | undefined): number | undefined {
  const text = (raw ?? '').trim();
  if (text.length === 0) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0) {
    logDebug(`${TRANSLATE_TIMEOUT_ENV}="${text}" is not a positive integer — keeping the default`);
    return undefined;
  }
  return value;
}
