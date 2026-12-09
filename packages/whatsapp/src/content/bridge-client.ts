/**
 * Content-script side of the page bridge.
 *
 * The page is untrusted: every response is re-validated here (shapes, types,
 * sizes) before it becomes a `VoiceMessageRef` or a `Blob`. Requests are only
 * accepted by the page for known methods, and the channel drops foreign or
 * malformed envelopes.
 */

import type { ChatListEntry, ChatSummary, VoiceMessageRef } from '@whatsapp-transcribe/core';
import { AppError, base64ToBytes, isSupportedAudioMimeType } from '@whatsapp-transcribe/core';
import { errorMessage } from '../realm';
import {
  BridgeError,
  createBridgeChannel,
  type BridgeChannel,
  type BridgeFailure,
  type BridgeMethod,
} from '../bridge/protocol';

export interface BridgeModules {
  readonly collections: boolean;
  readonly findLocal: boolean;
  readonly loadMessages: boolean;
  readonly blobCache: boolean;
  readonly lruStore: boolean;
  readonly downloader: boolean;
}

export interface PageBridgeClient {
  ready(timeoutMs?: number): Promise<BridgeModules>;
  currentChat(query: { chatId?: string; title?: string; visibleIds?: readonly string[] }): Promise<ChatSummary>;
  listMessages(params: {
    chatId?: string;
    title?: string;
    visibleIds?: readonly string[];
    maxMessages?: number;
    loadOlder?: boolean;
    sinceMs?: number;
    localOnly?: boolean;
  }): Promise<{
    chatId: string;
    chatTitle: string | null;
    messages: VoiceMessageRef[];
    scanned: number;
    truncated: boolean;
  }>;
  listChats(params?: { sinceMs?: number; limit?: number }): Promise<ChatListEntry[]>;
  readAudio(params: {
    messageId: string;
    chatId?: string;
    title?: string;
    visibleIds?: readonly string[];
    timeoutMs?: number;
  }): Promise<{ blob: Blob; durationMs: number | null; mimeType: string }>;
  captureBlob(dataId: string, timeoutMs?: number): Promise<{ blob: Blob; mimeType: string }>;
  dispose(): void;
}

const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.prototype.toString.call(value) === '[object Object]';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asStringOrNull(value: unknown, max = 400): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function asRef(value: unknown): VoiceMessageRef | null {
  if (!isRecord(value)) return null;
  const chatId = asStringOrNull(value['chatId'], 200);
  const messageId = asStringOrNull(value['messageId'], 400);
  if (chatId === null || messageId === null) return null;
  const chatTitle = value['chatTitle'] === null ? null : asStringOrNull(value['chatTitle'], 300);
  const senderName = value['senderName'] === null ? null : asStringOrNull(value['senderName'], 300);
  const sentAt = value['sentAt'] === null ? null : asStringOrNull(value['sentAt'], 60);
  const durationMs = value['durationMs'] === null ? null : isFiniteNumber(value['durationMs']) ? value['durationMs'] : null;
  const outgoing = value['outgoing'] === true;
  return { chatId, messageId, chatTitle, senderName, sentAt, durationMs, outgoing };
}

function failureFrom(error: unknown): AppError {
  if (error instanceof BridgeError) {
    const code =
      error.code === 'view_once'
        ? 'unsupported_audio'
        : error.code === 'media_not_found' || error.code === 'message_not_found' || error.code === 'capture_failed'
          ? 'unsupported_audio'
          : error.code === 'timeout'
            ? 'timeout'
            : error.code === 'cancelled'
              ? 'cancelled'
              : error.code === 'invalid_request'
                ? 'invalid_request'
                : 'internal';
    return new AppError(code, error.message, { cause: error });
  }
  if (error instanceof AppError) return error;
  return new AppError('internal', errorMessage(error, 'Bridge request failed'), {
    cause: error,
  });
}

function bridgeErrorFrom(error: unknown): BridgeFailure | null {
  return error instanceof BridgeError ? { code: error.code, message: error.message } : null;
}

export function createPageBridgeClient(win: Window, timeoutMs = 20_000): PageBridgeClient {
  const channel: BridgeChannel = createBridgeChannel(win, 'content');
  let modules: BridgeModules | null = null;

  const request = async (method: BridgeMethod, params: unknown, signal?: AbortSignal): Promise<unknown> => {
    try {
      return await channel.request(method, params, {
        timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      const failure = bridgeErrorFrom(error);
      throw failure === null ? failureFrom(error) : failureFrom(new BridgeError(failure.code, failure.message));
    }
  };

  const client: PageBridgeClient = {
    async ready(waitTimeoutMs = 10_000) {
      const deadline = Date.now() + waitTimeoutMs;
      let lastError: unknown = null;
      while (Date.now() <= deadline) {
        try {
          const result = await request('ping', {});
          if (isRecord(result) && result['pong'] === true) {
            const rawModules = isRecord(result['modules']) ? result['modules'] : {};
            modules = {
              collections: rawModules['collections'] === true,
              findLocal: rawModules['findLocal'] === true,
              loadMessages: rawModules['loadMessages'] === true,
              blobCache: rawModules['blobCache'] === true,
              lruStore: rawModules['lruStore'] === true,
              downloader: rawModules['downloader'] === true,
            };
            return modules;
          }
        } catch (error) {
          lastError = error;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      throw failureFrom(lastError ?? new Error('page bridge did not answer'));
    },

    async currentChat(query) {
      const result = await request('chat.current', query);
      if (!isRecord(result)) throw new AppError('internal', 'Invalid chat response');
      const chatId = asStringOrNull(result['chatId'], 200);
      if (chatId === null) throw new AppError('internal', 'Chat response without chatId');
      return {
        chatId,
        title: result['title'] === null ? null : asStringOrNull(result['title'], 300),
        isGroup: result['isGroup'] === true,
      };
    },

    async listMessages(params) {
      const result = await request('messages.list', params);
      if (!isRecord(result)) throw new AppError('internal', 'Invalid message list response');
      const chatId = asStringOrNull(result['chatId'], 200);
      if (chatId === null) throw new AppError('internal', 'Message list without chatId');
      const rawMessages = Array.isArray(result['messages']) ? result['messages'] : [];
      const messages: VoiceMessageRef[] = [];
      for (const raw of rawMessages.slice(0, 10_000)) {
        const ref = asRef(raw);
        if (ref !== null) messages.push(ref);
      }
      return {
        chatId,
        chatTitle: result['chatTitle'] === null ? null : asStringOrNull(result['chatTitle'], 300),
        messages,
        scanned:
          typeof result['scanned'] === 'number' && result['scanned'] >= 0
            ? result['scanned']
            : messages.length,
        truncated: result['truncated'] === true,
      };
    },

    async listChats(params = {}) {
      const result = await request('chats.list', params);
      if (!isRecord(result)) throw new AppError('internal', 'Invalid chat list response');
      const raw = Array.isArray(result['chats']) ? result['chats'] : [];
      const chats: ChatListEntry[] = [];
      for (const item of raw.slice(0, 2_000)) {
        if (!isRecord(item)) continue;
        const chatId = asStringOrNull(item['chatId'], 200);
        if (chatId === null) continue;
        const last = item['lastActivityMs'];
        chats.push({
          chatId,
          title: item['title'] === null ? null : asStringOrNull(item['title'], 300),
          isGroup: item['isGroup'] === true,
          lastActivityMs: isFiniteNumber(last) && last >= 0 ? last : 0,
        });
      }
      chats.sort((left, right) => right.lastActivityMs - left.lastActivityMs);
      return chats;
    },

    async readAudio(params) {
      const result = await request('audio.read', params);
      if (!isRecord(result)) throw new AppError('internal', 'Invalid audio response');
      const base64 = asStringOrNull(result['bytesBase64'], Math.ceil(MAX_AUDIO_BYTES * 1.4));
      const mimeType = typeof result['mimeType'] === 'string' ? result['mimeType'] : '';
      if (base64 === null || !isSupportedAudioMimeType(mimeType)) {
        throw new AppError('unsupported_audio', 'Page returned an unsupported audio payload');
      }
      const bytes = base64ToBytes(base64);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
        throw new AppError('unsupported_audio', 'Page returned an invalid audio size');
      }
      const durationMs = isFiniteNumber(result['durationMs']) ? result['durationMs'] : null;
      return {
        blob: new Blob([toArrayBuffer(bytes)], { type: mimeType }),
        durationMs,
        mimeType,
      };
    },

    async captureBlob(dataId, captureTimeoutMs = 15_000) {
      const result = await request('blob.capture', { dataId, timeoutMs: captureTimeoutMs });
      if (!isRecord(result)) throw new AppError('internal', 'Invalid capture response');
      const base64 = asStringOrNull(result['bytesBase64'], Math.ceil(MAX_AUDIO_BYTES * 1.4));
      const mimeType = typeof result['mimeType'] === 'string' ? result['mimeType'] : '';
      if (base64 === null || !isSupportedAudioMimeType(mimeType)) {
        throw new AppError('unsupported_audio', 'Fallback capture returned no usable audio');
      }
      const bytes = base64ToBytes(base64);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
        throw new AppError('unsupported_audio', 'Fallback capture returned an invalid size');
      }
      return { blob: new Blob([toArrayBuffer(bytes)], { type: mimeType }), mimeType };
    },

    dispose() {
      channel.dispose();
    },
  };

  return client;
}
