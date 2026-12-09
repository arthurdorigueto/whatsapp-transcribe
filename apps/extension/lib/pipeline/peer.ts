/**
 * Helpers that wrap a `wts:*` port in an `RpcPeer`.
 *
 * `browser.runtime.Port` is close enough to `RuntimePortLike`, but the types in
 * the DOM lib differ slightly (the listener signature), so every entrypoint
 * funnels through here instead of casting at each call site.
 */

import { RpcPeer, channelFromRuntimePort } from '@whatsapp-transcribe/core';
import type { EventMap, MethodMap } from '@whatsapp-transcribe/core';
import type { RpcChannel, RuntimePortLike } from '@whatsapp-transcribe/core';

export interface PeerOptions {
  readonly idPrefix?: string;
  readonly timeoutMs?: number;
}

export function createRpcPeerFromPort<M extends MethodMap, E extends EventMap>(
  port: RuntimePortLike,
  options: PeerOptions = {},
): RpcPeer<M, E> {
  return new RpcPeer<M, E>(channelFromRuntimePort(port), {
    ...(options.idPrefix === undefined ? {} : { idPrefix: options.idPrefix }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

/** The channel side of a port, for contexts that need raw channel access. */
export function channelFromPort(port: RuntimePortLike): RpcChannel {
  return channelFromRuntimePort(port);
}
