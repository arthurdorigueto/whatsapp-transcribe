/**
 * Transport-agnostic request/response + event protocol.
 *
 * The same class runs on every hop:
 *  - content script  <-> background      (runtime Port, JSON only)
 *  - background      <-> inference host  (runtime Port, JSON only)
 *  - inference host  <-> engine worker   (worker postMessage, structured clone)
 *
 * On JSON hops only JSON-safe values may be sent (see `transport/chunking.ts`
 * for audio). On the worker hop `ArrayBuffer`, `Float32Array` and `File` are
 * allowed because structured clone preserves them.
 */

import {
  AppError,
  type SerializedError,
  deserializeError,
  serializeError,
} from '../errors';

export const RPC_PROTOCOL_VERSION = 1;

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

export interface MethodSpec {
  readonly params: unknown;
  readonly result: unknown;
}

export type MethodMap = Record<string, MethodSpec>;
export type EventMap = Record<string, unknown>;

export interface RpcRequestMessage {
  readonly kind: 'request';
  readonly id: string;
  readonly method: string;
  readonly params: unknown;
}

export interface RpcResponseMessage {
  readonly kind: 'response';
  readonly id: string;
  readonly result?: unknown;
  readonly error?: SerializedError;
}

export interface RpcEventMessage {
  readonly kind: 'event';
  readonly method: string;
  readonly params: unknown;
}

export type RpcMessage = RpcRequestMessage | RpcResponseMessage | RpcEventMessage;

/**
 * Minimal duplex channel. Adapters for `browser.runtime.Port`, `Worker` and
 * `MessagePort` live at the bottom of this file; tests use an in-memory pair.
 */
export interface RpcChannel {
  post(message: unknown): void;
  subscribe(listener: (message: unknown) => void): () => void;
}

export interface RpcRequestOptions {
  /** Milliseconds before rejecting with `timeout`; `0` disables the timeout. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RpcPeerOptions {
  /** Prefix for generated request ids; useful when logging several peers. */
  readonly idPrefix?: string;
  readonly timeoutMs?: number;
}

type AnyHandler = (params: unknown) => unknown | Promise<unknown>;

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly cleanup: () => void;
}

let requestCounter = 0;

export class RpcPeer<M extends MethodMap, E extends EventMap = EventMap> {
  private readonly channel: RpcChannel;
  private readonly handlers = new Map<string, AnyHandler>();
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly defaultTimeoutMs: number;
  private readonly idPrefix: string;
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(channel: RpcChannel, options: RpcPeerOptions = {}) {
    this.channel = channel;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.idPrefix = options.idPrefix ?? 'rpc';
    this.unsubscribe = channel.subscribe((message) => this.receive(message));
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  request<K extends keyof M & string>(
    method: K,
    params: M[K]['params'],
    options: RpcRequestOptions = {},
  ): Promise<M[K]['result']> {
    if (this.disposed) {
      return Promise.reject(new AppError('internal', 'RPC peer is disposed'));
    }

    const id = this.nextId();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<M[K]['result']>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        this.rejectPending(
          id,
          new AppError('cancelled', `Request ${method} was aborted; send an explicit cancel call`),
        );
      };

      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.rejectPending(
            id,
            new AppError('timeout', `Request ${method} timed out after ${timeoutMs} ms`),
          );
        }, timeoutMs);
        // Do not keep Node alive because of a pending RPC.
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
          (timer as { unref: () => void }).unref();
        }
      }

      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          cleanup();
          reject(new AppError('cancelled', `Request ${method} was aborted`));
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cleanup,
      });

      try {
        this.send({ kind: 'request', id, method, params });
      } catch (error) {
        this.rejectPending(id, error);
      }
    });
  }

  /** Registers a server handler. Returns an unregister function. */
  handle<K extends keyof M & string>(
    method: K,
    handler: (params: M[K]['params']) => M[K]['result'] | Promise<M[K]['result']>,
  ): () => void {
    this.handlers.set(method, handler as AnyHandler);
    return () => {
      if (this.handlers.get(method) === (handler as AnyHandler)) this.handlers.delete(method);
    };
  }

  on<K extends keyof E & string>(event: K, listener: (payload: E[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  emit<K extends keyof E & string>(event: K, payload: E[K]): void {
    this.send({ kind: 'event', method: event, params: payload });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Stop dispatching before tearing the channel down. Unsubscribing from a
    // port that is already gone can throw (Firefox throws on a closed port and
    // a dead runtime may too), and an exception here used to leave every
    // handler registered on a peer that no longer accepts replies.
    this.handlers.clear();
    this.listeners.clear();
    try {
      this.unsubscribe();
    } catch {
      // The channel is already detached; there is nothing left to unsubscribe.
    }
    for (const id of [...this.pending.keys()]) {
      this.rejectPending(id, new AppError('cancelled', 'RPC peer was disposed'));
    }
  }

  private nextId(): string {
    requestCounter += 1;
    return `${this.idPrefix}-${requestCounter.toString(36)}`;
  }

  private send(message: RpcMessage): void {
    if (this.disposed) throw new AppError('internal', 'RPC peer is disposed');
    this.channel.post(message);
  }

  private receive(raw: unknown): void {
    // A disposed peer is a dead channel. Unsubscribing is best effort (see
    // `dispose`) and the runtime can still deliver messages that were queued
    // before the port went away, so nothing may be dispatched here.
    if (this.disposed) return;
    if (!isRpcMessage(raw)) return;

    if (raw.kind === 'request') {
      void this.dispatchRequest(raw);
      return;
    }

    if (raw.kind === 'response') {
      this.settle(raw);
      return;
    }

    const listeners = this.listeners.get(raw.method);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) listener(raw.params);
  }

  private async dispatchRequest(message: RpcRequestMessage): Promise<void> {
    const handler = this.handlers.get(message.method);
    if (handler === undefined) {
      this.reply({
        kind: 'response',
        id: message.id,
        error: serializeError(
          new AppError('unhandled_method', `No handler registered for ${message.method}`),
        ),
      });
      return;
    }

    try {
      const result = await handler(message.params);
      this.reply({ kind: 'response', id: message.id, result });
    } catch (error) {
      this.reply({ kind: 'response', id: message.id, error: serializeError(error) });
    }
  }

  /**
   * Answer a request. This promise is fire-and-forget (`void this.dispatch`),
   * so a failure to send must never escape: when the peer is disposed while a
   * handler runs (the page reloaded, the worker went away, the port died) there
   * is no caller left to receive the answer and no one to catch the rejection.
   */
  private reply(message: RpcResponseMessage): void {
    try {
      this.send(message);
    } catch {
      // See above: the channel is gone, the reply has nowhere to go.
    }
  }

  private settle(message: RpcResponseMessage): void {
    const entry = this.pending.get(message.id);
    if (entry === undefined) return;
    this.pending.delete(message.id);
    entry.cleanup();

    if (message.error !== undefined) {
      entry.reject(deserializeError(message.error));
    } else {
      entry.resolve(message.result);
    }
  }

  private rejectPending(id: string, error: unknown): void {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    entry.cleanup();
    entry.reject(error);
  }
}

export function isRpcMessage(value: unknown): value is RpcMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { kind?: unknown };
  return candidate.kind === 'request' || candidate.kind === 'response' || candidate.kind === 'event';
}

/* -------------------------------------------------------------------------- */
/* Channel adapters                                                           */
/* -------------------------------------------------------------------------- */

/** Structural shape of `browser.runtime.Port` / `chrome.runtime.Port`. */
export interface RuntimePortLike {
  postMessage(message: unknown): void;
  onMessage: {
    addListener(listener: (message: unknown) => void): void;
    removeListener(listener: (message: unknown) => void): void;
  };
  /**
   * Fired when the other side of the port goes away: the page was reloaded or
   * closed, the service worker was replaced, the offscreen document was torn
   * down. A port that disconnected can never reconnect, so whoever owns the
   * peer has to drop it instead of reusing it. Optional because in-memory
   * ports used in tests do not have a lifetime of their own.
   */
  onDisconnect?: {
    addListener(listener: () => void): void;
    removeListener(listener: () => void): void;
  };
}

export function channelFromRuntimePort(port: RuntimePortLike): RpcChannel {
  return {
    post: (message) => port.postMessage(message),
    subscribe: (listener) => {
      const handler = (message: unknown) => listener(message);
      port.onMessage.addListener(handler);
      return () => port.onMessage.removeListener(handler);
    },
  };
}

export function channelFromWorker(worker: Worker): RpcChannel {
  return {
    post: (message) => worker.postMessage(message),
    subscribe: (listener) => {
      const handler = (event: MessageEvent) => listener(event.data);
      worker.addEventListener('message', handler);
      return () => worker.removeEventListener('message', handler);
    },
  };
}

export function channelFromMessagePort(port: MessagePort): RpcChannel {
  return {
    post: (message) => port.postMessage(message),
    subscribe: (listener) => {
      const handler = (event: MessageEvent) => listener(event.data);
      port.addEventListener('message', handler);
      port.start();
      return () => port.removeEventListener('message', handler);
    },
  };
}

/** In-memory channel pair for tests and for `MessageChannel`-less contexts. */
export function createLoopbackChannels(): [RpcChannel, RpcChannel] {
  const left = new Set<(message: unknown) => void>();
  const right = new Set<(message: unknown) => void>();
  const deliver = (targets: Set<(message: unknown) => void>, message: unknown) => {
    queueMicrotask(() => {
      for (const target of [...targets]) target(message);
    });
  };

  return [
    {
      post: (message) => deliver(right, message),
      subscribe: (listener) => {
        left.add(listener);
        return () => left.delete(listener);
      },
    },
    {
      post: (message) => deliver(left, message),
      subscribe: (listener) => {
        right.add(listener);
        return () => right.delete(listener);
      },
    },
  ];
}