import { describe, expect, it, vi } from 'vitest';
import type { TranscriptRecord, VoiceMessageRef, WhatsAppAdapter } from '@whatsapp-transcribe/core';
import { DumpRunner } from './dump-runner';
import type { PageClient } from './page-client';

const ref = (id: string): VoiceMessageRef => ({
  chatId: 'chat-1',
  messageId: id,
  chatTitle: null,
  senderName: null,
  sentAt: '2026-01-01T10:00:00.000Z',
  durationMs: 1_000,
  outgoing: false,
});

function setup(messages: VoiceMessageRef[], failing: string[] = []) {
  const transcribed: string[] = [];
  const reports: Array<{ processed: number; transcribed: number; failed: number }> = [];
  const adapter = {
    currentChat: () => ({ chatId: 'chat-1', title: null, isGroup: false }),
    enumerateVoiceMessages: async () => ({
      chatId: 'chat-1',
      chatTitle: null,
      messages,
      truncated: false,
      reachedStart: true,
    }),
    readAudio: async (message: VoiceMessageRef) => {
      if (failing.includes(message.messageId)) throw new Error('sem áudio');
      return new Blob([new Uint8Array([1])], { type: 'audio/ogg' });
    },
    renderTranscript: vi.fn(),
  } as unknown as WhatsAppAdapter;
  const client = {
    transcribe: async ({ message }: { message: VoiceMessageRef }) => {
      transcribed.push(message.messageId);
      return { id: message.messageId } as unknown as TranscriptRecord;
    },
    reportDumpProgress: (report: { processed: number; transcribed: number; failed: number }) => {
      reports.push(report);
    },
    cancel: vi.fn(),
  } as unknown as PageClient;
  return { adapter, client, transcribed, reports };
}

const request = { dumpId: 'd1', chatId: 'chat-1', modelId: 'm', language: 'auto' as const, maxVoiceMessages: 50 };

describe('chat dump runner', () => {
  it('transcribes every voice note one at a time and reports the totals', async () => {
    const world = setup([ref('a'), ref('b'), ref('c')], ['b']);
    const report = await new DumpRunner({ adapter: world.adapter, client: world.client }).run(request);
    expect(world.transcribed).toEqual(['a', 'c']);
    expect(report).toMatchObject({ voiceMessagesFound: 3, processed: 3, transcribed: 2, failed: 1, cancelled: false });
    expect(world.reports.at(-1)).toMatchObject({ processed: 3 });
  });

  it('does not transcribe again what already has a transcript', async () => {
    const world = setup([ref('a'), ref('b')]);
    const report = await new DumpRunner({
      adapter: world.adapter,
      client: world.client,
      isTranscribed: (message) => message.messageId === 'a',
    }).run(request);
    expect(world.transcribed).toEqual(['b']);
    expect(report).toMatchObject({ processed: 2, transcribed: 2, failed: 0 });
  });

  it('refuses a chat that is not the one open in the tab', async () => {
    const world = setup([ref('a')]);
    await expect(
      new DumpRunner({ adapter: world.adapter, client: world.client }).run({ ...request, chatId: 'other' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
