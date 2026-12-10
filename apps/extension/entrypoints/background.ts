/**
 * Background entrypoint.
 *
 * Routes ports by name and owns the pipeline service:
 *
 *  - `wts:page`      — content scripts (one session per WhatsApp Web tab);
 *  - `wts:ui`        — popup/options, relayed to the service as `models.*`,
 *                      `engine.*`, `settings.*`, `transcripts.*` and `dump.*`;
 *  - `wts:inference` — the inference host. On Chrome that host is an offscreen
 *                      document created on demand; on Firefox the service worker
 *                      is a background page, so the host runs in-process over a
 *                      loopback channel.
 */

import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import {
  INFERENCE_PORT_NAME,
  PAGE_PORT_NAME,
  UI_PORT_NAME,
  type DumpStartOptions,
  type ExportFormat,
  type LanguageCode,
} from '@whatsapp-transcribe/core';
import { PipelineService } from '../lib/pipeline/background-service';
import { serveInferenceHost } from '../lib/pipeline/inference-host';
import {
  PortBoundInferenceLink,
  createLocalInferenceLink,
  type InferenceLink,
} from '../lib/pipeline/inference-link';
import {
  createBrowserKeyValueStore,
  createSettingsStore,
  createTranscriptStore,
  type StorageAreaLike,
} from '../lib/pipeline/storage';

const IS_FIREFOX = import.meta.env.BROWSER === 'firefox';

interface OffscreenApi {
  hasDocument?: () => Promise<boolean>;
  closeDocument?: () => Promise<void>;
  createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
}

interface PanelDumpStartMessage {
  type: 'wts:dump.start';
  chatId?: string;
  modelId?: string;
  language?: string;
  exportFormat?: ExportFormat;
  maxVoiceMessages?: number;
}

interface PanelDumpCancelMessage {
  type: 'wts:dump.cancel';
  dumpId: string;
}

function createInferenceLink(): InferenceLink {
  if (IS_FIREFOX) {
    return createLocalInferenceLink((channel) => {
      serveInferenceHost(channel);
    });
  }
  const api = (browser as unknown as { offscreen?: OffscreenApi }).offscreen;
  const createDocument = async (): Promise<void> => {
    if (api === undefined) throw new Error('chrome.offscreen is not available');
    await api.createDocument({
      url: browser.runtime.getURL('/offscreen.html'),
      reasons: ['WORKERS'],
      justification: 'Transcrever áudio localmente precisa de um DOM para o worker do modelo.',
    });
  };
  return new PortBoundInferenceLink({
    createHost: async () => {
      if (api === undefined) throw new Error('chrome.offscreen is not available');
      if (api.hasDocument !== undefined && (await api.hasDocument())) return;
      await createDocument();
    },
    // An offscreen document that exists but never attaches its port is a
    // zombie: its old worker was replaced and its reconnect never landed. Close
    // it and let the fresh document connect to *this* worker instead of waiting
    // for a host that cannot arrive.
    recycleHost: async () => {
      await api?.closeDocument?.();
      await createDocument();
    },
  });
}

export default defineBackground({
  // Firefox ships MV2 with a persistent page (see docs/research/firefox-engine-hosting.md).
  persistent: true,
  main() {
    const kv = createBrowserKeyValueStore(browser.storage.local as unknown as StorageAreaLike);
    const link = createInferenceLink();
    // Browser-driven end-to-end runs cannot open `moz-extension://` pages by URL,
    // so a test build (`WXT_E2E_POPUP_TAB=1`) opens the popup as a tab itself.
    if (import.meta.env.WXT_E2E_POPUP_TAB) {
      void browser.tabs.create({
        url: browser.runtime.getURL('/popup.html'),
        active: false,
      });
    }
    const service = new PipelineService({
      link,
      settings: createSettingsStore(kv),
      transcripts: createTranscriptStore(kv),
      version: browser.runtime.getManifest().version,
    });

    browser.runtime.onConnect.addListener((port) => {
      if (port.name === PAGE_PORT_NAME) {
        const session = service.attachPage(port);
        port.onDisconnect.addListener(() => service.detachPage(session.id));
        return;
      }
      if (port.name === UI_PORT_NAME) {
        service.attachUi(port);
        return;
      }
      if (port.name === INFERENCE_PORT_NAME && link instanceof PortBoundInferenceLink) {
        link.attachPort(port);
        // The host document can be torn down (or replaced) at any time. Dropping
        // the peer means the next `infer.*` call waits for a fresh host instead
        // of talking to a port nobody listens on.
        port.onDisconnect.addListener(() => link.detach(port));
      }
    });

    browser.runtime.onMessage.addListener((message: unknown) => {
      if (typeof message !== 'object' || message === null) return undefined;
      const typed = message as Partial<PanelDumpStartMessage> | Partial<PanelDumpCancelMessage>;
      if (typed.type === 'wts:dump.start') {
        const start = typed as Partial<PanelDumpStartMessage>;
        const request: DumpStartOptions = {
          ...(start.chatId === undefined ? {} : { chatId: start.chatId }),
          ...(start.modelId === undefined ? {} : { modelId: start.modelId }),
          ...(start.language === undefined
            ? {}
            : { language: start.language as LanguageCode | 'auto' }),
          ...(start.exportFormat === undefined ? {} : { exportFormat: start.exportFormat }),
          ...(start.maxVoiceMessages === undefined
            ? {}
            : { maxVoiceMessages: start.maxVoiceMessages }),
        };
        return service
          .startDump(request)
          .then((status) => ({ ok: true, dumpId: status.dumpId }))
          .catch((error: unknown) => ({
            ok: false,
            error: error instanceof Error ? error.message : 'Falha ao iniciar a transcrição',
          }));
      }
      if (typed.type === 'wts:dump.cancel') {
        try {
          const status = service.cancelDump((typed as PanelDumpCancelMessage).dumpId);
          return Promise.resolve({ ok: true, dumpId: status.dumpId });
        } catch (error) {
          return Promise.resolve({
            ok: false,
            error: error instanceof Error ? error.message : 'Falha ao cancelar a transcrição',
          });
        }
      }
      return undefined;
    });
  },
});
