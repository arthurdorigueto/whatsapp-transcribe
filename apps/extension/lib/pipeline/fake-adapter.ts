/**
 * Dev-only fake WhatsApp adapter (`WXT_FAKE_ENGINE=1` builds).
 *
 * The real adapter comes from `@whatsapp-transcribe/whatsapp`; while that
 * package is a stub (or when WhatsApp Web is not logged in) this adapter lets
 * the whole pipeline be exercised in a browser: two synthetic voice notes, real
 * OGG-less audio bytes decoded by WebAudio, no network and no personal data.
 *
 * The bytes are a WAV file labelled as OGG on purpose: the label only has to
 * pass `isSupportedAudioMimeType`, `decodeAudioData` sniffs the container.
 */

import type {
  ChatSummary,
  InlineTranscriptState,
  VoiceMessageRef,
  WhatsAppAdapter,
  WhatsAppAdapterOptions,
} from '@whatsapp-transcribe/core';

function sineWaveWav(durationMs: number, frequency: number): Uint8Array {
  const sampleRate = 8_000;
  const frames = Math.round((sampleRate * durationMs) / 1000);
  const buffer = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + frames * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, frames * 2, true);
  for (let frame = 0; frame < frames; frame += 1) {
    const value = Math.sin((2 * Math.PI * frequency * frame) / sampleRate) * 0.3;
    view.setInt16(44 + frame * 2, Math.round(value * 32767), true);
  }
  return new Uint8Array(buffer);
}

export function createFakeWhatsAppAdapter(
  options: WhatsAppAdapterOptions = {},
): WhatsAppAdapter {
  const CHAT: ChatSummary = { chatId: 'wts-fake-chat', title: 'Conversa de teste', isGroup: false };

  const MESSAGES: readonly VoiceMessageRef[] = [
    {
      chatId: CHAT.chatId,
      messageId: 'wts-fake-1',
      chatTitle: CHAT.title,
      senderName: 'Ana',
      sentAt: '2026-01-01T10:00:00.000Z',
      durationMs: 1_000,
      outgoing: false,
    },
    {
      chatId: CHAT.chatId,
      messageId: 'wts-fake-2',
      chatTitle: CHAT.title,
      senderName: null,
      sentAt: '2026-01-01T10:01:00.000Z',
      durationMs: 1_000,
      outgoing: true,
    },
  ];


  return {
    start: () => {
      options.onChatChanged?.(CHAT);
      options.onVoiceMessages?.(MESSAGES);
      options.onVoiceMessageVisible?.(MESSAGES[0] as VoiceMessageRef);
    },
    stop: () => options.onChatChanged?.(null),
    currentChat: () => CHAT,
    listVoiceMessages: () => MESSAGES,
    enumerateVoiceMessages: async (options = {}) => {
      const limited =
        options.maxVoiceMessages === undefined
          ? MESSAGES
          : MESSAGES.slice(0, options.maxVoiceMessages);
      options.onProgress?.({
        chatId: CHAT.chatId,
        messagesScanned: limited.length,
        voiceMessagesFound: limited.length,
        reachedStart: true,
      });
      return {
        chatId: CHAT.chatId,
        chatTitle: CHAT.title,
        messages: [...limited],
        truncated: limited.length !== MESSAGES.length,
        reachedStart: true,
      };
    },
    listChats: async () => [
      { chatId: CHAT.chatId, title: CHAT.title, isGroup: false, lastActivityMs: Date.parse('2026-01-01T10:01:00.000Z') },
    ],
    scanChat: async (chat, scan) =>
      MESSAGES.filter((m) => m.chatId === chat.chatId && Date.parse(m.sentAt ?? '') >= scan.sinceMs),
    readAudio: async (message) => {
      const bytes = sineWaveWav(message.durationMs ?? 1_000, 440);
      return new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/ogg' });
    },
    renderTranscript: (message: VoiceMessageRef, state: InlineTranscriptState) => {
      console.info('[wts] fake transcript', message.messageId, state.status);
    },
    clearTranscript: () => undefined,
    findMessage: (chatId: string, messageId: string) =>
      MESSAGES.find((m) => m.chatId === chatId && m.messageId === messageId) ?? null,
  };
}
