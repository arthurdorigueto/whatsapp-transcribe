import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  AppError,
  PAGE_PORT_NAME,
  SETTINGS_KEY,
  withDefaultSettings,
  type DumpRequest,
  type InlineTranscriptState,
  type ModelId,
  type Settings,
  type TranscriptRecord,
  type VoiceMessageRef,
  type WhatsAppAdapter,
  type WhatsAppAdapterOptions,
} from '@whatsapp-transcribe/core';
import { createWhatsAppAdapter, errorMessage } from '@whatsapp-transcribe/whatsapp';
import { createBrowserQueueChannel } from '../lib/auto-transcribe/browser-channel';
import { catchInvalidation, createContextGuard } from '../lib/extension-context';
import {
  createQueueRunner,
  type ModelAvailability,
  type QueueRunner,
} from '../lib/auto-transcribe/runner';
import { DumpRunner } from '../lib/pipeline/dump-runner';
import { createFakeWhatsAppAdapter } from '../lib/pipeline/fake-adapter';
import { PageClient } from '../lib/pipeline/page-client';
import { saveFile } from '../lib/pipeline/save-file';

const FAKE_ENGINE = Boolean(import.meta.env.WXT_FAKE_ENGINE);
const RECONNECT_DELAYS_MS = [250, 1_000, 3_000, 10_000];
const HEARTBEAT_MS = 5_000;

function messageKey(message: { chatId: string; messageId: string }): string {
  return `${message.chatId}:${message.messageId}`;
}

/** The inline state a stored record is rendered with. */
function doneState(record: TranscriptRecord): InlineTranscriptState {
  return {
    status: 'done',
    text: record.text,
    language: record.language,
    modelId: record.modelId,
    createdAt: record.createdAt,
  };
}

async function readSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(SETTINGS_KEY);
  return withDefaultSettings(stored?.[SETTINGS_KEY] as Partial<Settings> | undefined);
}

/** The whatsapp package adapter, or the dev fake behind `WXT_FAKE_ENGINE`. */
function createAdapter(options: WhatsAppAdapterOptions): WhatsAppAdapter {
  try {
    return createWhatsAppAdapter(options);
  } catch (error) {
    if (FAKE_ENGINE) {
      console.info('[wts] using the dev fake WhatsApp adapter', error);
      return createFakeWhatsAppAdapter(options);
    }
    throw error;
  }
}

export default defineContentScript({
  matches: ['https://web.whatsapp.com/*'],
  runAt: 'document_idle',
  async main(ctx) {
    const records = new Map<string, TranscriptRecord>();
    /** Same records, keyed by message id: the inline UI's synchronous lookup. */
    const recordsByMessage = new Map<string, TranscriptRecord>();
    const jobMessages = new Map<string, VoiceMessageRef>();

    let adapter: WhatsAppAdapter | null = null;
    let client: PageClient | null = null;
    let queue: QueueRunner | null = null;
    let runner: DumpRunner | null = null;
    let modelId: ModelId | null = null;
    let disposed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    /**
     * Stops everything the page holds. Runs exactly once, either because the
     * extension was reloaded/updated/disabled (`guard`) or because WXT handed
     * the page to a newer content script (`ctx.onInvalidated`).
     */
    const teardown = (): void => {
      if (disposed) return;
      disposed = true;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      try {
        // The namespace may already be dead; a dead listener is gone anyway.
        browser.storage.onChanged.removeListener(onSettingsChanged);
      } catch {
        // Nothing left to unregister.
      }
      try {
        queue?.dispose();
        adapter?.stop();
        client?.dispose();
      } catch (error) {
        // A dead port can throw on disconnect; the context is gone anyway.
        console.debug('[wts] teardown hit a dead channel', error);
      }
    };

    /**
     * One switch for "the extension is gone": the guard turns every later
     * `browser.*` call into a no-op and the error net swallows the invalidation
     * errors thrown by code we cannot wrap (port callbacks, observers). Both
     * are installed before the first extension call, and teardown is the same
     * path WXT's own invalidation uses.
     */
    const guard = createContextGuard({
      api: browser,
      onInvalidated: teardown,
      debug: (message) => console.debug(message),
    });
    const stopInvalidationNet = catchInvalidation(guard);
    ctx.onInvalidated(() => {
      stopInvalidationNet();
      guard.invalidate('wxt context invalidated');
    });

    const initial = await guard.run(() => readSettings());
    // A dead context during the first await: nothing to inject, nothing to log.
    if (initial === undefined) return;
    let settings: Settings = initial;
    modelId = settings.modelId;

    /**
     * Resolves once the stored transcripts are loaded (or loading failed), so the
     * queue never re-transcribes a note done in an earlier session.
     */
    let markHistoryLoaded: () => void = () => undefined;
    const historyLoaded = new Promise<void>((resolve) => {
      markHistoryLoaded = resolve;
    });

    const requireAdapter = (): WhatsAppAdapter => {
      if (adapter === null) throw new Error('adapter not initialised');
      return adapter;
    };

    const safeRender = (message: VoiceMessageRef, state: InlineTranscriptState): void => {
      try {
        requireAdapter().renderTranscript(message, state);
      } catch (error) {
        console.info('[wts] adapter could not render the transcript', error);
      }
    };

    /**
     * Renders a stored transcript under the bubble it belongs to.
     *
     * WhatsApp re-renders rows on scroll and chat switches, so the inline UI is
     * rebuilt from scratch constantly: without this, a reopened conversation
     * would look untranscribed even though `keepHistory` stored everything.
     */
    function renderStored(message: VoiceMessageRef): void {
      const stored = records.get(messageKey(message));
      if (stored === undefined) return;
      safeRender(message, doneState(stored));
    }

    function renderStoredInCurrentChat(): void {
      if (adapter === null) return;
      for (const message of adapter.listVoiceMessages()) renderStored(message);
    }

    function remember(record: TranscriptRecord): void {
      records.set(messageKey(record), record);
      recordsByMessage.set(record.messageId, record);
    }

    /**
     * One fetch for every chat. The inline UI looks transcripts up by message id
     * synchronously, so it never waits for a per-chat round trip again.
     */
    async function loadStoredTranscripts(): Promise<void> {
      const active = client;
      if (active === null) return;
      try {
        const stored = await active.listTranscripts();
        for (const record of stored) remember(record);
        // Rows mounted before the table arrived were painted as untranscribed.
        renderStoredInCurrentChat();
      } catch (error) {
        console.warn('[wts] could not load stored transcripts', error);
      }
    }

    /**
     * Hands one note's audio to the background; the queue runner decides *when*
     * each note is transcribed, this only does the work.
     */
    async function transcribeRef(
      message: VoiceMessageRef,
      audio: Blob,
      onJobStarted?: (jobId: string) => void,
    ): Promise<TranscriptRecord> {
      const active = client;
      // Transient: the queue tries again once the background is back.
      if (active === null) throw new AppError('network_error', 'a extensão ainda está acordando');
      return active.transcribe({
        audio,
        message,
        ...(modelId === null ? {} : { modelId }),
        ...(settings.sourceLanguage === 'auto' ? {} : { language: settings.sourceLanguage }),
        ...(onJobStarted === undefined
          ? {}
          : {
              onJobStarted: (jobId: string) => {
                jobMessages.set(jobId, message);
                onJobStarted(jobId);
              },
            }),
      });
    }

    /**
     * Whether a model can transcribe now. An unreachable background (service
     * worker restarting) is `offline`, never "no model": the queue just waits.
     */
    async function modelAvailable(): Promise<ModelAvailability> {
      const active = client;
      if (active === null) return 'offline';
      try {
        const installed = await active.modelsInstalled();
        if (installed.length === 0) return 'missing';
        const stillInstalled = installed.some((entry) => entry.descriptor.id === modelId);
        if (!stillInstalled) modelId = installed[0]?.descriptor.id ?? null;
        return modelId === null ? 'missing' : 'ready';
      } catch {
        return 'offline';
      }
    }

    adapter = createAdapter({
      onTranscribeRequested: (message) => {
        // The adapter's inline button is the only in-page affordance: nothing
        // else is injected into WhatsApp Web.
        if (client === null) {
          safeRender(message, {
            status: 'error',
            message: 'A extensão não está conectada. Recarregue a página.',
          });
          return;
        }
        void queue?.requestManual(message);
      },
      // The adapter paints stored transcripts itself, on the frame a row
      // mounts: nothing here has to react to new rows any more.
      storedTranscript: (messageId) => {
        const record = recordsByMessage.get(messageId);
        return record === undefined ? null : doneState(record);
      },
      onChatChanged: (chat) => {
        void queue?.chatChanged(chat?.chatId ?? null);
      },
      onVoiceMessages: (messages) => {
        void queue?.offerVisible(messages);
      },
      onVoiceMessageVisible: (message) => {
        void queue?.offerVisible([message]);
      },
    });

    queue = createQueueRunner({
      adapter: requireAdapter(),
      channel: createBrowserQueueChannel(),
      settings: () => settings,
      isTranscribed: (key) => records.has(key),
      ready: () => historyLoaded,
      modelAvailable,
      currentChat: () => adapter?.currentChat()?.chatId ?? null,
      transcribe: transcribeRef,
      onRunning: (entry) => {
        if (entry === null) return;
        const ref = requireAdapter().findMessage(entry.chatId, entry.messageId);
        if (ref !== null) safeRender(ref, { status: 'pending' });
      },
      onRecord: (record) => {
        remember(record);
        const ref = requireAdapter().findMessage(record.chatId, record.messageId);
        if (ref !== null) safeRender(ref, doneState(record));
      },
      onSkipped: (entry, error) => {
        // A note nobody asked for must not wear an error box: only an explicit
        // click shows the failure under the bubble.
        if (entry.reason !== 'manual') return;
        const ref = requireAdapter().findMessage(entry.chatId, entry.messageId);
        if (ref === null) return;
        safeRender(ref, {
          status: 'error',
          message: errorMessage(error, 'Falha ao transcrever o áudio'),
        });
      },
    });
    void queue.start();

    async function runDump(request: DumpRequest): Promise<void> {
      const active = client;
      if (active === null || adapter === null) return;
      runner = new DumpRunner({
        adapter,
        client: active,
        isTranscribed: (message) => records.has(messageKey(message)),
        onTranscript: (record) => {
          remember(record);
          const ref = adapter?.findMessage(record.chatId, record.messageId) ?? null;
          if (ref === null) return;
          safeRender(ref, doneState(record));
        },
      });
      try {
        const report = await runner.run(request);
        await active.reportDumpFinished(report);
      } catch (error) {
        console.warn('[wts] dump could not run', error);
      } finally {
        runner = null;
      }
    }

    function bind(nextClient: PageClient): void {
      client = nextClient;
      void nextClient
        .modelsInstalled()
        .then((models) => {
          const selected = modelId ?? models[0]?.descriptor.id ?? null;
          modelId = selected;
        })
        .catch(() => undefined);
      void loadStoredTranscripts().finally(() => {
        markHistoryLoaded();
        queue?.resume();
      });

      nextClient.on('transcribe.progress', ({ jobId, stage }) => {
        if (stage !== 'transcribing') return;
        const message = jobMessages.get(jobId);
        if (message === undefined) return;
        // Re-assert the pending box: WhatsApp may have re-rendered the row.
        safeRender(message, { status: 'pending' });
      });
      nextClient.on('transcribe.completed', ({ record }) => {
        const ref = adapter?.findMessage(record.chatId, record.messageId) ?? null;
        remember(record);
        if (ref === null) return;
        safeRender(ref, doneState(record));
      });
      nextClient.on('transcribe.failed', ({ jobId, error }) => {
        if (error.code === 'cancelled') return;
        console.warn('[wts] transcription failed', jobId, error.code);
      });
      nextClient.on('dump.request', (request) => void runDump(request));
      nextClient.on('dump.cancel', ({ dumpId }) => runner?.cancel(dumpId));
      nextClient.on('dump.file', ({ file }) => saveFile(file));
    }

    function scheduleReconnect(attempt: number): void {
      if (disposed) return;
      const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 10_000;
      setTimeout(() => connect(attempt + 1), delay);
    }

    function connect(attempt = 0): void {
      if (disposed) return;
      const port = guard.call(() => browser.runtime.connect({ name: PAGE_PORT_NAME }));
      // The extension died between the timer and this call: stop quietly.
      if (port === undefined) return;
      const nextClient = new PageClient(port);
      nextClient
        .ping()
        .then(() => {
          bind(nextClient);
          heartbeat(nextClient);
        })
        .catch((error: unknown) => {
          nextClient.dispose();
          console.warn('[wts] background is not ready, retrying', error);
          scheduleReconnect(attempt);
        });
    }

    function heartbeat(active: PageClient): void {
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      const timer = setInterval(() => {
        if (disposed) {
          clearInterval(timer);
          return;
        }
        void active.ping().catch(() => {
          clearInterval(timer);
          active.dispose();
          if (client === active) client = null;
          scheduleReconnect(0);
        });
      }, HEARTBEAT_MS);
      heartbeatTimer = timer;
    }

    /** Settings changed in the popup/options: the queue must follow. */
    function onSettingsChanged(changes: Record<string, { newValue?: unknown }>, area: string): void {
      if (area !== 'local') return;
      const next = changes[SETTINGS_KEY]?.newValue;
      if (next === undefined) return;
      settings = withDefaultSettings(next as Partial<Settings>);
      modelId = settings.modelId ?? modelId;
      // Mode, window, all-conversations or a freshly installed model: let the
      // queue re-scope, rescan the open chat and retry a blocked model.
      void queue?.settingsChanged();
    }
    guard.call(() => {
      browser.storage.onChanged.addListener(onSettingsChanged);
    });

    if (disposed) return;
    adapter.start();
    connect();
  },
});
