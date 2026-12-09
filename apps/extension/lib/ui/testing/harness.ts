/** Browser harness: the real app mounted against `FakeUi`, no extension needed. */

import '../styles.css';
import { createQueueChannel, type QueueChannel } from '../../auto-transcribe/channel';
import type { QueueSnapshot } from '../../auto-transcribe/queue';
import type { Settings } from '@whatsapp-transcribe/core';
import { mountApp } from '../app';
import { isThemePreference, saveThemePreference } from '../theme';
import { createFakeUi, type FakeUi } from './fake-ui';

declare global {
  interface Window {
    __selftestFake?: FakeUi;
  }
}

const params = new URLSearchParams(window.location.search);
const requestedTheme = params.get('theme');
const requestedOrder = params.get('order');
const requestedGroup = params.get('group');
// The self-test walks the first-run flow, so it always starts empty.
const scenario = params.get('selftest') === '1' || params.get('scenario') === 'fresh' ? 'fresh' : 'mixed';
const seeded: Partial<Settings> = {
  ...(requestedOrder === 'newest' || requestedOrder === 'oldest'
    ? { transcriptsOrder: requestedOrder }
    : {}),
  ...(requestedGroup === 'chat' || requestedGroup === 'sender'
    ? { transcriptsGroupBy: requestedGroup }
    : {}),
};
if (isThemePreference(requestedTheme)) saveThemePreference(requestedTheme);
const root = document.getElementById('app');

/** Persisted-queue stand-in: same channel the popup uses, backed by a Map. */
function createHarnessQueue(): QueueChannel {
  const area = new Map<string, unknown>();
  const listeners = new Set<(key: string) => void>();
  const channel = createQueueChannel({
    area: {
      get: async (key) => area.get(key),
      set: async (key, value) => {
        area.set(key, value);
        for (const listener of listeners) listener(key);
      },
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    now: () => Date.parse('2026-12-08T18:00:00.000Z'),
  });

  // A chat that was opened a minute ago: one note running, two in the backlog.
  const snapshot: QueueSnapshot = {
    version: 1,
    running: {
      key: '5511999999999@c.us:msg-9',
      chatId: '5511999999999@c.us',
      messageId: 'msg-9',
      chatTitle: 'Marina Lopes',
      senderName: 'Marina Lopes',
      sentAt: '2026-12-08T17:52:00.000Z',
      durationMs: 42_000,
      outgoing: false,
      reason: 'new',
      queuedAt: '2026-12-08T17:59:00.000Z',
    },
    items: [
      {
        key: '5511999999999@c.us:msg-7',
        chatId: '5511999999999@c.us',
        messageId: 'msg-7',
        chatTitle: 'Marina Lopes',
        senderName: 'Marina Lopes',
        sentAt: '2026-12-08T17:20:00.000Z',
        durationMs: 31_000,
        outgoing: false,
        reason: 'backlog',
        queuedAt: '2026-12-08T17:58:00.000Z',
      },
      {
        key: '5511999999999@c.us:msg-8',
        chatId: '5511999999999@c.us',
        messageId: 'msg-8',
        chatTitle: 'Marina Lopes',
        senderName: 'Marina Lopes',
        sentAt: '2026-12-08T17:40:00.000Z',
        durationMs: 12_000,
        outgoing: false,
        reason: 'backlog',
        queuedAt: '2026-12-08T17:58:00.000Z',
      },
    ],
    blocked: null,
    scan: null,
    failed: [],
    updatedAt: '2026-12-08T17:59:00.000Z',
  };
  void channel.writeSnapshot(snapshot);
  return channel;
}

function buttonByText(text: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll('button')].find((button) => button.textContent?.includes(text));
}

async function waitFor(condition: () => boolean, timeoutMs = 6_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return false;
}

async function waitForAsync(condition: () => Promise<boolean>, timeoutMs = 6_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return false;
}

async function selfTest(fake: FakeUi, queue: QueueChannel): Promise<void> {
  const checks: { name: string; ok: boolean }[] = [];
  const check = (name: string, ok: boolean) => checks.push({ name, ok });
  const report = document.createElement('pre');
  report.id = 'selftest';
  report.style.cssText = 'position:fixed;inset:0;z-index:200;background:#fff;color:#000;margin:0;padding:8px;font:11px monospace;overflow:auto';

  const transcriptsTab = document.querySelector<HTMLButtonElement>('.tab[data-tab="transcripts"]');
  check('first run lands on Transcrições', await waitFor(() => transcriptsTab?.classList.contains('tab--active') ?? false));
  check(
    'first-run card offers the recommended model',
    await waitFor(() => document.querySelector('.quick__card--model .quick__value')?.textContent?.includes('Cohere') ?? false),
  );
  check('no "Não instalado" badge', !(document.body.textContent ?? '').includes('Não instalado'));

  const download = [...document.querySelectorAll<HTMLButtonElement>('.quick__card--model button')].find(
    (entry) => entry.textContent === 'Baixar',
  );
  check('card has one Baixar button', download !== undefined);
  download?.click();
  check(
    'card shows the progress bar',
    await waitFor(() => document.querySelector('.quick__card--model .progress') !== null),
  );
  check(
    'download completes and the card goes away',
    await waitFor(() => document.querySelector('.quick__card--model') === null),
  );
  const installedId = fake.snapshot().installed[0];
  check('one model installed', installedId !== undefined);
  check(
    'it became the active model',
    await waitFor(() => installedId !== undefined && fake.snapshot().settings.modelId === installedId),
  );
  check('still on Transcrições', transcriptsTab?.classList.contains('tab--active') ?? false);
  document.querySelector<HTMLButtonElement>('.tab[data-tab="models"]')?.click();
  check('catalog rendered', await waitFor(() => document.querySelectorAll('.model:not(.model--skeleton)').length >= 5));
  check('single model has no "Usar este modelo"', buttonByText('Usar este modelo') === undefined);

  const queueLine = await waitFor(() => document.querySelector('.quick')?.textContent?.includes('Transcrevendo: Marina') ?? false);
  check('queue card shows the running note', queueLine);
  buttonByText('Pausar')?.click();
  check('pause reaches the persisted queue', await waitForAsync(async () => (await queue.readControl()).paused));

  document.querySelector<HTMLButtonElement>('.tab[data-tab="transcripts"]')?.click();
  check('transcript groups rendered', await waitFor(() => document.querySelectorAll('.chat-group').length === 2));
  const firstCount = document.querySelectorAll('.transcript').length;

  const search = document.querySelector<HTMLInputElement>('.input--search');
  if (search !== null) {
    search.value = 'almoço';
    search.dispatchEvent(new Event('input'));
  }
  check('search narrows to one chat', await waitFor(() => document.querySelectorAll('.chat-group').length === 1));
  if (search !== null) {
    search.value = '';
    search.dispatchEvent(new Event('input'));
  }

  const dumpButton = buttonByText('Baixar todos os áudios desta conversa');
  check('dump button enabled', dumpButton !== undefined && !dumpButton.disabled);
  dumpButton?.click();
  check(
    'dump completes',
    await waitFor(() =>
      [...document.querySelectorAll('.dump-status')].some((entry) => entry.textContent?.includes('Concluído') ?? false),
    ),
  );
  check(
    'dump added transcripts',
    await waitFor(() => document.querySelectorAll('.transcript').length > firstCount),
  );
  check('dump count grew', fake.snapshot().transcripts > 4);

  document.querySelector<HTMLButtonElement>('.tab[data-tab="settings"]')?.click();
  const modeSelect = [...document.querySelectorAll<HTMLSelectElement>('.view--settings select')].find((select) =>
    [...select.options].some((option) => option.value === 'manual'),
  );
  if (modeSelect !== undefined) {
    modeSelect.value = 'manual';
    modeSelect.dispatchEvent(new Event('change'));
  }
  check(
    'setting toggled',
    modeSelect === undefined
      ? true
      : await waitFor(() => fake.snapshot().settings.autoTranscribe === 'manual'),
  );

  const themeButton = document.querySelector<HTMLButtonElement>('.app__tools button') ?? undefined;
  const themeBefore = document.documentElement.dataset.theme;
  themeButton?.click();
  check(
    'theme applied to <html>',
    await waitFor(() => document.documentElement.dataset.theme !== themeBefore),
  );

  const failures = checks.filter((entry) => !entry.ok);
  report.textContent = `${failures.length === 0 ? 'SELFTEST PASS' : 'SELFTEST FAIL'}\n${checks
    .map((entry) => `${entry.ok ? 'ok  ' : 'FAIL'} ${entry.name}`)
    .join('\n')}`;
  document.body.append(report);
}

if (root !== null) {
  const fake = createFakeUi({ tickMs: 60, settings: seeded, scenario });
  window.__selftestFake = fake;
  const queue = createHarnessQueue();
  const mounted = mountApp(root, { transport: fake, queue, cache: params.get('cache') === '1' ? window.localStorage : null });

  // Screenshots ask for the product UI only.
  const devbar = params.get('devbar') === '0' ? null : document.getElementById('devbar');
  if (devbar !== null) {
    const offline = document.createElement('button');
    offline.type = 'button';
    offline.textContent = 'Simular queda de conexão';
    offline.addEventListener('click', () => {
      fake.disconnect();
      offline.disabled = true;
    });

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = 'Recarregar';
    reset.addEventListener('click', () => window.location.reload());

    devbar.append(offline, reset);
  }

  // Screenshots and manual checks can open a given tab.
  const requestedTab = params.get('tab');
  if (requestedTab !== null) document.querySelector<HTMLButtonElement>(`.tab[data-tab="${requestedTab}"]`)?.click();

  if (params.get('selftest') === '1') void selfTest(fake, queue);

  window.addEventListener('pagehide', () => mounted.dispose());
}
