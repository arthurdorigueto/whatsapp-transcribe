/**
 * Wire protocol between the isolated content script and the MAIN-world page
 * bridge.
 *
 * The page is untrusted from the extension's point of view: a script running on
 * WhatsApp Web can post anything to this window. Every envelope, method and
 * parameter is therefore validated here before it reaches a handler, and
 * responses are only accepted for requests this side actually sent. Results
 * are data (ArrayBuffers, strings), never markup: the adapter renders them with
 * `textContent`.
 *
 * The protocol is deliberately dependency-free (no `@whatsapp-transcribe/core`)
 * because the page bundle must stay small and cannot assume extension APIs.
 */

import { errorMessage } from '../realm';

export const BRIDGE_SOURCE = 'whatsapp-transcribe:wa-bridge' as const;
export const BRIDGE_VERSION = 1;

export type BridgeWorld = 'page' | 'content';

export const BRIDGE_METHODS = [
  'ping',
  'chat.current',
  'messages.list',
  'chats.list',
  'audio.read',
  'blob.get',
  'blob.capture',
] as const;

export type BridgeMethod = (typeof BRIDGE_METHODS)[number];

export type BridgeErrorCode =
  | 'invalid_request'
  | 'not_ready'
  | 'view_once'
  | 'media_not_found'
  | 'message_not_found'
  | 'chat_unknown'
  | 'capture_failed'
  | 'unsupported_audio'
  | 'timeout'
  | 'cancelled'
  | 'internal';

export interface BridgeFailure {
  readonly code: BridgeErrorCode;
  readonly message: string;
}

export interface RequestEnvelope {
  readonly s: typeof BRIDGE_SOURCE;
  readonly v: number;
  readonly from: BridgeWorld;
  readonly kind: 'req';
  readonly id: string;
  readonly method: BridgeMethod;
  readonly params: unknown;
}

export interface SuccessEnvelope {
  readonly s: typeof BRIDGE_SOURCE;
  readonly v: number;
  readonly from: BridgeWorld;
  readonly kind: 'res';
  readonly id: string;
  readonly ok: true;
  readonly result: unknown;
}

export interface FailureEnvelope {
  readonly s: typeof BRIDGE_SOURCE;
  readonly v: number;
  readonly from: BridgeWorld;
  readonly kind: 'res';
  readonly id: string;
  readonly ok: false;
  readonly error: BridgeFailure;
}

export type ResponseEnvelope = SuccessEnvelope | FailureEnvelope;

export interface EventEnvelope {
  readonly s: typeof BRIDGE_SOURCE;
  readonly v: number;
  readonly from: BridgeWorld;
  readonly kind: 'evt';
  readonly id: string;
  readonly event: 'ready' | 'degraded';
  readonly data: unknown;
}

export type BridgeEnvelope = RequestEnvelope | ResponseEnvelope | EventEnvelope;

/** Raised by a channel when a request fails; `code` is stable. */
export class BridgeError extends Error {
  readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export function toBridgeFailure(error: unknown): BridgeFailure {
  if (error instanceof BridgeError) {
    return { code: error.code, message: error.message };
  }
  // Duck-typed: an error raised by another realm is not `instanceof Error`.
  return { code: 'internal', message: errorMessage(error, 'Bridge handler failed') };
}

const WORLDS: readonly BridgeWorld[] = ['page', 'content'];
const ID_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;
const ERROR_CODES: readonly BridgeErrorCode[] = [
  'invalid_request',
  'not_ready',
  'view_once',
  'media_not_found',
  'message_not_found',
  'chat_unknown',
  'capture_failed',
  'unsupported_audio',
  'timeout',
  'cancelled',
  'internal',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.prototype.toString.call(value) === '[object Object]';
}

function isBridgeMethod(value: unknown): value is BridgeMethod {
  return typeof value === 'string' && (BRIDGE_METHODS as readonly string[]).includes(value);
}

function isErrorCode(value: unknown): value is BridgeErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/**
 * Validates the outer envelope. Returns `null` for anything that is not ours —
 * including messages from the other world, from a different protocol version,
 * or malformed ones. Callers drop `null` silently.
 */
export function parseEnvelope(data: unknown): BridgeEnvelope | null {
  if (!isRecord(data)) return null;
  if (data['s'] !== BRIDGE_SOURCE) return null;
  if (data['v'] !== BRIDGE_VERSION) return null;
  const from = data['from'];
  if (typeof from !== 'string' || !(WORLDS as readonly string[]).includes(from)) return null;
  const id = data['id'];
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  const kind = data['kind'];

  if (kind === 'req') {
    const method = data['method'];
    if (!isBridgeMethod(method)) return null;
    return {
      s: BRIDGE_SOURCE,
      v: BRIDGE_VERSION,
      from: from as BridgeWorld,
      kind,
      id,
      method,
      params: data['params'],
    };
  }

  if (kind === 'res') {
    if (data['ok'] === true) {
      return { s: BRIDGE_SOURCE, v: BRIDGE_VERSION, from: from as BridgeWorld, kind, id, ok: true, result: data['result'] };
    }
    const error = data['error'];
    if (data['ok'] !== false || !isRecord(error) || !isErrorCode(error['code']) || typeof error['message'] !== 'string') {
      return null;
    }
    return {
      s: BRIDGE_SOURCE,
      v: BRIDGE_VERSION,
      from: from as BridgeWorld,
      kind,
      id,
      ok: false,
      error: { code: error['code'], message: error['message'].slice(0, 300) },
    };
  }

  if (kind === 'evt') {
    const event = data['event'];
    if (event !== 'ready' && event !== 'degraded') return null;
    return { s: BRIDGE_SOURCE, v: BRIDGE_VERSION, from: from as BridgeWorld, kind, id, event, data: data['data'] };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Parameter validation. Handlers call these instead of trusting the page.
// ---------------------------------------------------------------------------

export interface ChatQueryParams {
  readonly chatId?: string;
  readonly title?: string;
  readonly visibleIds?: readonly string[];
}

function asString(value: unknown, max: number, pattern?: RegExp): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  if (pattern !== undefined && !pattern.test(trimmed)) return null;
  return trimmed;
}

const CHAT_ID_PATTERN = /^[A-Za-z0-9@._:-]{1,200}$/;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,400}$/;

export function parseChatQuery(params: unknown): ChatQueryParams {
  if (!isRecord(params)) throw new BridgeError('invalid_request', 'params must be an object');
  const chatId = params['chatId'];
  const title = params['title'];
  const visibleIds = params['visibleIds'];
  const result: { chatId?: string; title?: string; visibleIds?: string[] } = {};

  if (chatId !== undefined) {
    const parsed = asString(chatId, 200, CHAT_ID_PATTERN);
    if (parsed === null) throw new BridgeError('invalid_request', 'chatId is invalid');
    result.chatId = parsed;
  }
  if (title !== undefined) {
    const parsed = asString(title, 200);
    if (parsed === null) throw new BridgeError('invalid_request', 'title is invalid');
    result.title = parsed;
  }
  if (visibleIds !== undefined) {
    if (!Array.isArray(visibleIds) || visibleIds.length > 200) {
      throw new BridgeError('invalid_request', 'visibleIds is invalid');
    }
    const ids: string[] = [];
    for (const value of visibleIds) {
      const parsed = asString(value, 400, MESSAGE_ID_PATTERN);
      if (parsed === null) throw new BridgeError('invalid_request', 'visibleIds contains an invalid id');
      ids.push(parsed);
    }
    result.visibleIds = ids;
  }

  return result;
}

export interface MessagesListParams extends ChatQueryParams {
  /** Hard cap on returned entries; the page also caps internally. */
  readonly maxMessages?: number;
  /** Ask the page to trigger one `loadEarlierMsgs` pass before listing. */
  readonly loadOlder?: boolean;
  /** Only messages at or after this epoch (ms); paging stops there. */
  readonly sinceMs?: number;
  /** Read the local database only; never ask the chat to load earlier messages. */
  readonly localOnly?: boolean;
}

export function parseMessagesListParams(params: unknown): MessagesListParams {
  const base = parseChatQuery(params);
  if (!isRecord(params)) return base;
  const result: MessagesListParams = { ...base };
  const maxMessages = params['maxMessages'];
  if (maxMessages !== undefined) {
    if (typeof maxMessages !== 'number' || !Number.isFinite(maxMessages) || maxMessages < 1) {
      throw new BridgeError('invalid_request', 'maxMessages is invalid');
    }
    (result as { maxMessages?: number }).maxMessages = Math.min(Math.floor(maxMessages), 10_000);
  }
  const sinceMs = params['sinceMs'];
  if (sinceMs !== undefined) {
    if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs < 0) {
      throw new BridgeError('invalid_request', 'sinceMs is invalid');
    }
    (result as { sinceMs?: number }).sinceMs = Math.floor(sinceMs);
  }
  const localOnly = params['localOnly'];
  if (localOnly !== undefined) {
    if (typeof localOnly !== 'boolean') throw new BridgeError('invalid_request', 'localOnly is invalid');
    (result as { localOnly?: boolean }).localOnly = localOnly;
  }
  const loadOlder = params['loadOlder'];
  if (loadOlder !== undefined) {
    if (typeof loadOlder !== 'boolean') throw new BridgeError('invalid_request', 'loadOlder is invalid');
    (result as { loadOlder?: boolean }).loadOlder = loadOlder;
  }
  return result;
}

export interface ChatsListParams {
  readonly sinceMs?: number;
  readonly limit?: number;
}

export function parseChatsListParams(params: unknown): ChatsListParams {
  if (params === undefined || params === null) return {};
  if (!isRecord(params)) throw new BridgeError('invalid_request', 'params must be an object');
  const result: { sinceMs?: number; limit?: number } = {};
  const sinceMs = params['sinceMs'];
  if (sinceMs !== undefined) {
    if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs < 0) {
      throw new BridgeError('invalid_request', 'sinceMs is invalid');
    }
    result.sinceMs = Math.floor(sinceMs);
  }
  const limit = params['limit'];
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
      throw new BridgeError('invalid_request', 'limit is invalid');
    }
    result.limit = Math.min(Math.floor(limit), 2_000);
  }
  return result;
}

export interface AudioReadParams extends ChatQueryParams {
  readonly messageId: string;
  readonly timeoutMs?: number;
}

export function parseAudioReadParams(params: unknown): AudioReadParams {
  const base = parseChatQuery(params);
  if (!isRecord(params)) throw new BridgeError('invalid_request', 'params must be an object');
  const messageId = asString(params['messageId'], 400, MESSAGE_ID_PATTERN);
  if (messageId === null) throw new BridgeError('invalid_request', 'messageId is invalid');
  const timeoutMs = params['timeoutMs'];
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
    throw new BridgeError('invalid_request', 'timeoutMs is invalid');
  }
  return timeoutMs === undefined
    ? { ...base, messageId }
    : { ...base, messageId, timeoutMs: Math.min(Math.max(Math.floor(timeoutMs), 1_000), 30_000) };
}

export interface BlobGetParams {
  readonly url: string;
}

export function parseBlobGetParams(params: unknown): BlobGetParams {
  if (!isRecord(params)) throw new BridgeError('invalid_request', 'params must be an object');
  const url = asString(params['url'], 2_000);
  if (url === null || !url.startsWith('blob:')) throw new BridgeError('invalid_request', 'url is invalid');
  return { url };
}

export interface BlobCaptureParams {
  readonly dataId: string;
  readonly timeoutMs?: number;
}

export function parseBlobCaptureParams(params: unknown): BlobCaptureParams {
  if (!isRecord(params)) throw new BridgeError('invalid_request', 'params must be an object');
  const dataId = asString(params['dataId'], 400);
  if (dataId === null) throw new BridgeError('invalid_request', 'dataId is invalid');
  const timeoutMs = params['timeoutMs'];
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
    throw new BridgeError('invalid_request', 'timeoutMs is invalid');
  }
  return timeoutMs === undefined
    ? { dataId }
    : { dataId, timeoutMs: Math.min(Math.max(Math.floor(timeoutMs), 1_000), 30_000) };
}

/** Shape of the audio payload the page returns; validated on both sides. */
export function isAudioPayload(value: unknown): value is { bytes: ArrayBuffer; mimeType: string } {
  if (!isRecord(value)) return false;
  const bytes = value['bytes'];
  const mimeType = value['mimeType'];
  if (typeof mimeType !== 'string' || mimeType.length > 100) return false;
  if (Object.prototype.toString.call(bytes) !== '[object ArrayBuffer]') return false;
  return (bytes as ArrayBuffer).byteLength > 0;
}

// ---------------------------------------------------------------------------
// Channel
// ---------------------------------------------------------------------------

export type BridgeHandler = (params: unknown) => unknown | Promise<unknown>;

export interface RequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface BridgeChannel {
  readonly world: BridgeWorld;
  request(method: BridgeMethod, params?: unknown, options?: RequestOptions): Promise<unknown>;
  emit(event: 'ready' | 'degraded', data: unknown): void;
  handle(method: BridgeMethod, handler: BridgeHandler): () => void;
  onEvent(handler: (event: 'ready' | 'degraded', data: unknown) => void): () => void;
  dispose(): void;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: BridgeError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanup: () => void;
}

const DEFAULT_ORIGIN = 'https://web.whatsapp.com';
const MAX_TIMEOUT_MS = 5 * 60_000;

let requestCounter = 0;

function createRequestId(world: BridgeWorld): string {
  requestCounter = (requestCounter + 1) % 1_000_000;
  const random = Math.random().toString(36).slice(2, 8);
  return `${world}-${Date.now().toString(36)}-${requestCounter.toString(36)}-${random}`;
}

function targetOriginFor(win: Window): string {
  const origin = win.location?.origin;
  // `about:blank` and opaque origins cannot be matched; same-window messaging
  // is already isolated from the network, so fall back to `*` there.
  return origin === undefined || origin === 'null' || origin === 'file://' ? '*' : origin;
}

/**
 * Creates one endpoint of the bridge on `win`. Both worlds run this in the same
 * window; envelopes carry `from` so each side ignores its own messages.
 */
export function createBridgeChannel(win: Window, world: BridgeWorld): BridgeChannel {
  const handlers = new Map<BridgeMethod, BridgeHandler>();
  const pending = new Map<string, PendingRequest>();
  const eventHandlers = new Set<(event: 'ready' | 'degraded', data: unknown) => void>();
  const origin = targetOriginFor(win);
  let disposed = false;

  const post = (message: BridgeEnvelope): void => {
    try {
      win.postMessage(message, origin);
    } catch {
      // A disposed frame or a detached window: nothing to do.
    }
  };

  const settle = (id: string, outcome: { ok: true; result: unknown } | { ok: false; error: BridgeFailure }): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanup();
    if (outcome.ok) entry.resolve(outcome.result);
    else entry.reject(new BridgeError(outcome.error.code, outcome.error.message));
  };

  const onMessage = (event: MessageEvent): void => {
    if (disposed) return;
    // Same window only. `event.source` is null for some same-window messages in
    // jsdom and for opaque origins; the origin check still applies.
    if (event.source !== null && event.source !== win) return;
    if (origin !== '*' && event.origin !== '' && event.origin !== origin) return;
    const envelope = parseEnvelope(event.data);
    if (envelope === null) return;
    if (envelope.from === world) return;

    if (envelope.kind === 'res') {
      settle(envelope.id, envelope.ok ? { ok: true, result: envelope.result } : { ok: false, error: envelope.error });
      return;
    }

    if (envelope.kind === 'evt') {
      for (const handler of eventHandlers) {
        try {
          handler(envelope.event, envelope.data);
        } catch {
          // An event listener must never take the bridge down.
        }
      }
      return;
    }

    const handler = handlers.get(envelope.method);
    if (handler === undefined) {
      post({
        s: BRIDGE_SOURCE,
        v: BRIDGE_VERSION,
        from: world,
        kind: 'res',
        id: envelope.id,
        ok: false,
        error: { code: 'invalid_request', message: `Unhandled bridge method: ${envelope.method}` },
      });
      return;
    }

    void (async () => {
      try {
        const result = await handler(envelope.params);
        post({ s: BRIDGE_SOURCE, v: BRIDGE_VERSION, from: world, kind: 'res', id: envelope.id, ok: true, result });
      } catch (error) {
        post({
          s: BRIDGE_SOURCE,
          v: BRIDGE_VERSION,
          from: world,
          kind: 'res',
          id: envelope.id,
          ok: false,
          error: toBridgeFailure(error),
        });
      }
    })();
  };

  win.addEventListener('message', onMessage);

  const request: BridgeChannel['request'] = (method, params = {}, options = {}) => {
    if (disposed) return Promise.reject(new BridgeError('cancelled', 'Bridge channel is disposed'));
    const id = createRequestId(world);
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 1), MAX_TIMEOUT_MS);

    return new Promise<unknown>((resolve, reject) => {
      let onAbort: (() => void) | null = null;
      const cleanup = (): void => {
        if (onAbort !== null) options.signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        pending.delete(id);
        cleanup();
        reject(new BridgeError('timeout', `Bridge request ${method} timed out`));
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer, cleanup });

      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          settle(id, { ok: false, error: { code: 'cancelled', message: 'Request aborted' } });
          return;
        }
        onAbort = () => settle(id, { ok: false, error: { code: 'cancelled', message: 'Request aborted' } });
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      post({ s: BRIDGE_SOURCE, v: BRIDGE_VERSION, from: world, kind: 'req', id, method, params });
    });
  };

  return {
    world,
    request,
    emit(event, data) {
      if (disposed) return;
      post({ s: BRIDGE_SOURCE, v: BRIDGE_VERSION, from: world, kind: 'evt', event, data, id: createRequestId(world) });
    },
    handle(method, handler) {
      handlers.set(method, handler);
      return () => {
        if (handlers.get(method) === handler) handlers.delete(method);
      };
    },
    onEvent(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      win.removeEventListener('message', onMessage);
      for (const [id] of pending) {
        settle(id, { ok: false, error: { code: 'cancelled', message: 'Bridge channel is disposed' } });
      }
      handlers.clear();
      eventHandlers.clear();
    },
  };
}

/** Default origin used by the page entrypoint; exported for diagnostics. */
export const DEFAULT_BRIDGE_ORIGIN = DEFAULT_ORIGIN;
