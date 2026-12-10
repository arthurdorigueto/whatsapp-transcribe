// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceMessageRef } from '@whatsapp-transcribe/core';
import { createWhatsAppAdapter } from './adapter';
import { mountPageBridge } from './page/bridge';
import { REAL_HEADER, REAL_MESSAGE_ID, REAL_VOICE_ROW } from './content/fixtures/real-dom';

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

function fakeModules(options: { title?: string; messageId?: string } = {}): {
  chat: Record<string, unknown>;
} {
  // Measured shapes: `id` is a MsgKey without `_serialized`, `id.remote` and
  // `chat.id` are Wid objects, and the byte cache is keyed by filehash.
  const messageId = options.messageId ?? 'ABC';
  const blob = new Blob([new Uint8Array(32)], { type: 'audio/ogg' });
  const model = {
    id: { id: messageId, remote: { user: '123', server: 'c.us' }, fromMe: false },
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
    name: options.title ?? 'Ana',
    lastReceivedKey: { id: messageId, remote: { user: '123', server: 'c.us' }, fromMe: false },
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
  return { chat };
}

/** The row shape captured from the real client: `data-id` below role="row". */
function installRealDom(): void {
  document.body.innerHTML = `<div id="main">${REAL_HEADER}${REAL_VOICE_ROW}</div>`;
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

  it('paints a stored transcript in the same task as start, before any round trip', () => {
    installDom();
    fakeModules();
    installBridge();
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      storedTranscript: (messageId) =>
        messageId === 'ABC'
          ? {
              status: 'done',
              text: 'transcrição guardada',
              language: 'pt',
              modelId: 'cohere-transcribe-2.0-nano' as never,
              createdAt: '2026-01-01T00:00:00.000Z',
            }
          : null,
    });
    disposers.push(() => adapter.stop());

    adapter.start();

    // No `await`: the transcript is on screen before the bridge has answered.
    expect(inlineHost().shadowRoot?.querySelector('.text')?.textContent).toBe('transcrição guardada');
    expect(adapter.currentChat()?.chatId).toMatch(/^dom:/);
  });

  it('holds a manual request made while the chat id is provisional, then fires it with the real id', async () => {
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

    // The row and its chip exist on the first task; the chat id is still
    // provisional for one postMessage round trip.
    const host = inlineHost();
    expect(adapter.currentChat()?.chatId).toMatch(/^dom:/);
    click(host, 'Transcrever');

    // Held, not failed: no request yet, and no error in the note.
    expect(requested).toHaveLength(0);
    expect(host.shadowRoot?.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(true);

    await waitFor(() => requested.length === 1);
    expect(requested[0]).toMatchObject({ chatId: '123@c.us', messageId: 'ABC' });
    expect(host.shadowRoot?.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(true);
  });

  it('turns a held click into the fallback confirmation when the page modules are missing', async () => {
    installDom();
    installBridge();
    const requested: VoiceMessageRef[] = [];
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      onTranscribeRequested: (ref) => requested.push(ref),
    });
    disposers.push(() => adapter.stop());
    adapter.start();

    const host = inlineHost();
    click(host, 'Transcrever');
    // Held: the fallback state is not known yet, so nothing fires.
    expect(requested).toHaveLength(0);

    // Once the attempt fails, the confirmation appears under the note the user
    // clicked, instead of a capture that cannot work.
    await waitFor(() => host.shadowRoot?.querySelector<HTMLElement>('.confirmWrap')?.hidden === false);
    expect(requested).toHaveLength(0);
    expect(host.shadowRoot?.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(true);
  });

  it('fires with the degraded id when the bridge is up but the chat cannot be resolved', async () => {
    installDom();
    fakeModules();
    // Modules are present (so the fallback path is not used), but the chat
    // lookup fails: the identity stays provisional for good.
    const modules = (window as unknown as Record<string, unknown>)['importNamespace'] as (
      name: string,
    ) => unknown;
    (window as unknown as Record<string, unknown>)['importNamespace'] = (name: string): unknown => {
      if (name === 'WAWebChatCollection') {
        return { ChatCollection: { get: () => undefined, getModelsArray: () => [] } };
      }
      if (name === 'WAWebMsgCollection') {
        // No models to vote with: the bridge cannot name the chat.
        return { MsgCollection: { get: () => undefined, getModelsArray: () => [] } };
      }
      return modules(name);
    };
    installBridge();
    const requested: VoiceMessageRef[] = [];
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      onTranscribeRequested: (ref) => requested.push(ref),
    });
    disposers.push(() => adapter.stop());
    adapter.start();

    click(inlineHost(), 'Transcrever');
    await waitFor(() => requested.length === 1, 3_000);
    expect(requested[0]?.messageId).toBe('ABC');
    expect(requested[0]?.chatId.startsWith('dom:')).toBe(true);
    expect(inlineHost().shadowRoot?.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(true);
  });

  it('never announces the provisional chat id when the bridge is available', async () => {
    installDom();
    fakeModules();
    installBridge();
    const announced: string[] = [];
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      onChatChanged: (chat) => {
        if (chat !== null) announced.push(chat.chatId);
      },
    });
    disposers.push(() => adapter.stop());
    adapter.start();

    await waitFor(() => adapter.listVoiceMessages().length === 1);
    await waitFor(() => adapter.currentChat()?.chatId === '123@c.us');
    expect(announced).toEqual(['123@c.us']);
  });

  it('resolves the chat once when the bridge title carries an emoji the header drops', async () => {
    installRealDom();
    // The header renders the emoji as an <img>, so the DOM title is "Ana" while
    // the bridge knows the full "Ana ❤️‍🔥".
    const { chat } = fakeModules({ title: 'Ana ❤️‍🔥', messageId: REAL_MESSAGE_ID });
    installBridge();
    const announced: Array<string | null> = [];
    const adapter = createWhatsAppAdapter({
      document,
      timing: { scanDebounceMs: 0, scrollSettleMs: 0, bridgeRequestTimeoutMs: 2_000, captureTimeoutMs: 1_000 },
      onChatChanged: (current) => announced.push(current?.title ?? null),
    });
    disposers.push(() => adapter.stop());
    adapter.start();

    await waitFor(() => adapter.listVoiceMessages().length === 1);
    await waitFor(() => adapter.currentChat()?.chatId === '123@c.us');
    expect(adapter.currentChat()).toMatchObject({ chatId: '123@c.us', title: 'Ana ❤️‍🔥' });

    // Re-renders of the open chat. Before the fix each one saw "Ana ❤️‍🔥" ≠
    // "Ana", degraded the chat (chatResolved = false) and resolved again.
    const main = document.getElementById('main') as HTMLElement;
    const noise = document.createElement('div');
    for (let i = 0; i < 10; i += 1) {
      noise.textContent = String(i);
      main.append(noise);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(adapter.currentChat()).toMatchObject({ chatId: '123@c.us', title: 'Ana ❤️‍🔥' });
    expect(adapter.listVoiceMessages()).toHaveLength(1);
    expect(announced).toEqual(['Ana ❤️‍🔥']);

    // A real switch still has to re-resolve: the observed DOM title changes.
    chat.name = 'Bob';
    const headerTitle = document.querySelector('[data-testid="conversation-info-header-chat-title"]');
    if (headerTitle !== null) headerTitle.textContent = 'Bob';
    await waitFor(() => adapter.currentChat()?.title === 'Bob');
    expect(announced).toEqual(['Ana ❤️‍🔥', 'Bob']);
  });
});
