// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceMessageRef } from '@whatsapp-transcribe/core';
import { createWhatsAppAdapter } from './adapter';
import { mountPageBridge } from './page/bridge';

const disposers: Array<() => void> = [];

function installDom(): void {
  document.body.innerHTML = `
    <div id="main">
      <header><span data-testid="conversation-info-header-chat-title" title="Ana">Ana</span></header>
      <div role="row" data-id="ABC">
        <div role="slider" aria-valuemax="3" aria-valuetext="0:00 / 0:03"></div>
        <button aria-label="Reproduzir mensagem de voz" data-icon="audio-play"></button>
        <span data-pre-plain-text="[10:21, 05/02/2025] Ana:">oi</span>
      </div>
    </div>`;
}

function fakeModules(): void {
  // Measured shapes: `id` is a MsgKey without `_serialized`, `id.remote` and
  // `chat.id` are Wid objects, and the byte cache is keyed by filehash.
  const blob = new Blob([new Uint8Array(32)], { type: 'audio/ogg' });
  const model = {
    id: { id: 'ABC', remote: { user: '123', server: 'c.us' }, fromMe: false },
    type: 'ptt',
    t: 1_738_750_000,
    duration: 3,
    mediaData: { isPtt: true, filehash: 'FH', mimetype: 'audio/ogg' },
    mediaObject: {
      filehash: 'FH',
      mediaBlob: { forceToBlob: async () => blob },
    },
  };
  const chat = {
    id: { user: '123', server: 'c.us' },
    name: 'Ana',
    lastReceivedKey: { id: 'ABC', remote: { user: '123', server: 'c.us' }, fromMe: false },
    msgs: { getModelsArray: () => [model], get: () => model },
  };
  (window as unknown as Record<string, unknown>)['importNamespace'] = (name: string): unknown => {
    // The combined bundle is absent on current builds; the individual
    // collection modules are the measured path.
    if (name === 'WAWebChatCollection') {
      return { ChatCollection: { get: () => chat, getModelsArray: () => [chat] } };
    }
    if (name === 'WAWebMsgCollection') {
      return { MsgCollection: { get: () => model, getModelsArray: () => [model] } };
    }
    if (name === 'WAWebDBMessageFindLocal') {
      return { msgFindByDirection: async () => ({ messages: [], status: 404 }) };
    }
    if (name === 'WAWebMediaInMemoryBlobCache') {
      return { InMemoryMediaBlobCache: { has: () => true, get: () => blob } };
    }
    return undefined;
  };
}

function installBridge(): void {
  disposers.push(mountPageBridge(window));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not met in time');
}

function inlineHost(): HTMLElement {
  const host = document.querySelector<HTMLElement>('wa-transcribe-inline');
  if (host === null) throw new Error('inline UI not mounted');
  return host;
}

function click(host: HTMLElement, label: string): void {
  const button = [...(host.shadowRoot?.querySelectorAll('button') ?? [])].find(
    (candidate) => candidate.textContent === label,
  );
  if (button === undefined) throw new Error(`button ${label} not found`);
  button.click();
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  delete (window as unknown as Record<string, unknown>)['importNamespace'];
  document.body.innerHTML = '';
});

describe('WhatsApp adapter', () => {
  it('reads the open chat from the bridge and renders a working button', async () => {
    installDom();
    fakeModules();
    installBridge();
    const requested: VoiceMessageRef[] = [];
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      onTranscribeRequested: (ref) => requested.push(ref),
    });
    disposers.push(() => adapter.stop());
    adapter.start();

    await waitFor(() => adapter.listVoiceMessages().length === 1);
    expect(adapter.currentChat()).toMatchObject({ chatId: '123@c.us', title: 'Ana' });
    expect(adapter.listVoiceMessages()[0]).toMatchObject({ messageId: 'ABC', durationMs: 3_000 });

    await waitFor(() => inlineHost().shadowRoot?.querySelector('button') !== null);
    click(inlineHost(), 'Transcrever');
    await waitFor(() => requested.length === 1);
    expect(requested[0]).toMatchObject({ chatId: '123@c.us', messageId: 'ABC' });
  });

  it('enumerates audio messages through the fake module loader', async () => {
    installDom();
    fakeModules();
    installBridge();
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
    });
    disposers.push(() => adapter.stop());
    adapter.start();
    await waitFor(() => adapter.listVoiceMessages().length === 1);

    const progress: number[] = [];
    const result = await adapter.enumerateVoiceMessages({
      maxVoiceMessages: 10,
      onProgress: (event) => progress.push(event.voiceMessagesFound),
    });
    expect(result.chatId).toBe('123@c.us');
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ messageId: 'ABC', chatTitle: 'Ana', durationMs: 3_000 });
    expect(progress.length).toBeGreaterThan(0);
  });

  it('reads audio bytes through the measured mediaObject path', async () => {
    installDom();
    fakeModules();
    installBridge();
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
    });
    disposers.push(() => adapter.stop());
    adapter.start();
    await waitFor(() => adapter.listVoiceMessages().length === 1);

    const ref = adapter.listVoiceMessages()[0]!;
    const blob = await adapter.readAudio(ref);
    expect(blob.size).toBe(32);
    expect(blob.type).toBe('audio/ogg');
  });

  it('uses the explicit fallback and refuses bulk audio reads', async () => {
    installDom();
    installBridge();
    const onRequest = vi.fn();
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      onTranscribeRequested: onRequest,
    });
    disposers.push(() => adapter.stop());
    adapter.start();
    await waitFor(() => adapter.listVoiceMessages().length === 1);

    const host = inlineHost();
    click(host, 'Transcrever');
    expect(onRequest).not.toHaveBeenCalled();
    expect(host.shadowRoot?.querySelector('.hint')?.textContent).toContain('marca como ouvida');

    const ref = adapter.listVoiceMessages()[0]!;
    await expect(adapter.readAudio(ref)).rejects.toMatchObject({ code: 'unsupported_audio' });
    expect(onRequest).not.toHaveBeenCalled();
  });
});
