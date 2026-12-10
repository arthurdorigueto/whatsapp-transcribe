/**
 * Background <-> inference host link.
 *
 * The background always drives the inference host through the same
 * `InferenceMethods` surface; only *how* the peer is attached differs:
 *
 *  - Chrome: the host is an offscreen document. The service worker creates it
 *    on demand and the document connects back over a `wts:inference` port, so
 *    the link is a `PortBoundInferenceLink` that is rebuilt on every reconnect.
 *  - Firefox: the background page *is* the host. The same handler set is
 *    mounted on one end of an in-memory loopback channel, so there is no port,
 *    no reconnect and no eviction.
 *
 * `InferenceLink` hides that difference (and lets tests inject a fake host).
 */

import {
  AppError,
  RpcPeer,
  channelFromRuntimePort,
  createLoopbackChannels,
  type InferenceEvents,
  type InferenceMethods,
  type RpcChannel,
  type RpcRequestOptions,
  type RuntimePortLike,
} from '@whatsapp-transcribe/core';

export interface InferenceLink {
  readonly connected: boolean;
  /** Ensures a peer exists (Chrome: creates the offscreen document). */
  ensure(): Promise<void>;
  request<K extends keyof InferenceMethods & string>(
    method: K,
    params: InferenceMethods[K]['params'],
    options?: RpcRequestOptions,
  ): Promise<InferenceMethods[K]['result']>;
  on<K extends keyof InferenceEvents & string>(
    event: K,
    listener: (payload: InferenceEvents[K]) => void,
  ): () => void;
  dispose(): void;
}

type Listener = (payload: unknown) => void;

/**
 * Link whose peer lives on a `runtime.Port` opened by the host.
 *
 * `createHost` runs before waiting for that port (Chrome: create the offscreen
 * document). Requests made while disconnected wait for the next attach, so the
 * page session never has to know the host was recreated.
 */
export class PortBoundInferenceLink implements InferenceLink {
  private readonly createHost: () => Promise<void>;
  private readonly recycleHost: (() => Promise<void>) | undefined;
  private readonly idPrefix: string;
  private readonly connectTimeoutMs: number;
  private readonly listeners = new Map<string, Set<Listener>>();
  private peer: RpcPeer<InferenceMethods, InferenceEvents> | null = null;
  /** The port `peer` is bound to, so a late duplicate attach cannot steal it. */
  private attachedPort: RuntimePortLike | null = null;
  private connecting: Promise<void> | null = null;
  private attachWaiter: { resolve: () => void; timer: ReturnType<typeof setTimeout> | null } | null =
    null;

  constructor(options: {
    createHost: () => Promise<void>;
    /**
     * Replaces a host document that exists but never attached its port. The
     * runtime cannot tell "the document is still starting" from "the document is
     * a zombie left over from the previous worker", so the only way out of a
     * missing attach is to close it and create a fresh one — once per `ensure`,
     * then give up and surface the timeout.
     */
    recycleHost?: () => Promise<void>;
    idPrefix?: string;
    connectTimeoutMs?: number;
  }) {
    this.createHost = options.createHost;
    this.recycleHost = options.recycleHost;
    this.idPrefix = options.idPrefix ?? 'infer';
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  }

  get connected(): boolean {
    return this.peer !== null;
  }

  /** Called by the background router when the host opens its port. */
  attachPort(port: RuntimePortLike): void {
    // The runtime can report the same port twice (a worker restart that replays
    // the connection). Disposing a live peer to rebuild an identical one would
    // reject every inference in flight, so attaching is idempotent.
    if (this.attachedPort === port && this.peer !== null) return;
    this.peer?.dispose();
    this.attachedPort = port;
    const peer = new RpcPeer<InferenceMethods, InferenceEvents>(channelFromRuntimePort(port), {
      idPrefix: this.idPrefix,
      // Downloads and inference can take minutes; deadlines are explicit.
      timeoutMs: 0,
    });

    for (const [event, listeners] of this.listeners) {
      for (const listener of listeners) {
        peer.on(
          event as keyof InferenceEvents & string,
          listener as (payload: InferenceEvents[keyof InferenceEvents & string]) => void,
        );
      }
    }

    const waiter = this.attachWaiter;
    this.attachWaiter = null;
    if (waiter !== null) {
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve();
    }

    this.peer = peer;
  }

  /** Called when the host's port disconnects; the next request reconnects. */
  /**
   * Called when the host's port disconnects (`detach()` in older code was never
   * wired, so a dead peer was reused for the rest of the worker's life). Without
   * an argument every peer is dropped; with a port only that port's peer is, so
   * a stale disconnect cannot kill a freshly attached host.
   */
  detach(port?: RuntimePortLike): void {
    if (port !== undefined && port !== this.attachedPort) return;
    this.peer?.dispose();
    this.peer = null;
    this.attachedPort = null;
  }

  async ensure(): Promise<void> {
    if (this.peer !== null) return;
    if (this.connecting !== null) return this.connecting;

    const connecting = (async () => {
      const attached = this.waitForAttach();
      try {
        await this.createHost();
      } catch (error) {
        this.cancelWaiter();
        throw new AppError('internal', 'Could not start the inference host', { cause: error });
      }
      try {
        await attached;
      } catch (error) {
        if (this.recycleHost === undefined) throw error;
        // The document claims to exist but no host port arrived: recreate it.
        const retry = this.waitForAttach();
        try {
          await this.recycleHost();
        } catch (recycleError) {
          this.cancelWaiter();
          throw new AppError('internal', 'Could not restart the inference host', {
            cause: recycleError,
          });
        }
        await retry;
      }
    })();

    this.connecting = connecting;
    try {
      await connecting;
    } finally {
      this.connecting = null;
    }
  }

  async request<K extends keyof InferenceMethods & string>(
    method: K,
    params: InferenceMethods[K]['params'],
    options: RpcRequestOptions = {},
  ): Promise<InferenceMethods[K]['result']> {
    await this.ensure();
    const peer = this.peer;
    if (peer === null) {
      throw new AppError('internal', 'Inference host is not connected');
    }
    return peer.request(method, params, options);
  }

  on<K extends keyof InferenceEvents & string>(
    event: K,
    listener: (payload: InferenceEvents[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as Listener;
    set.add(wrapped);
    const peerUnsubscribe = this.peer?.on(
      event,
      wrapped as (payload: InferenceEvents[K]) => void,
    );
    return () => {
      set?.delete(wrapped);
      peerUnsubscribe?.();
    };
  }

  dispose(): void {
    this.cancelWaiter();
    this.peer?.dispose();
    this.peer = null;
    this.listeners.clear();
  }

  private waitForAttach(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.attachWaiter = null;
        reject(new AppError('timeout', 'The inference host did not connect in time'));
      }, this.connectTimeoutMs);
      this.attachWaiter = { resolve, timer };
    });
  }

  private cancelWaiter(): void {
    const current = this.attachWaiter;
    this.attachWaiter = null;
    if (current !== null && current.timer !== null) clearTimeout(current.timer);
  }
}

/**
 * Link to a host running in the same context (Firefox background page).
 * `mount` receives the host side of the channel.
 */
export function createLocalInferenceLink(
  mount: (channel: RpcChannel) => void,
  options: { idPrefix?: string } = {},
): InferenceLink {
  const [hostChannel, clientChannel] = createLoopbackChannels();
  mount(hostChannel);

  const peer = new RpcPeer<InferenceMethods, InferenceEvents>(clientChannel, {
    idPrefix: options.idPrefix ?? 'infer-local',
    timeoutMs: 0,
  });

  return {
    connected: true,
    ensure: async () => {},
    request: (method, params, requestOptions) => peer.request(method, params, requestOptions),
    on: (event, listener) => peer.on(event, listener),
    dispose: () => peer.dispose(),
  };
}
