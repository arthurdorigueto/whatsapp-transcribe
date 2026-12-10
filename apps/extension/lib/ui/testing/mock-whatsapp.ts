/**
 * Mock WhatsApp Web page for screenshots of the inline transcript.
 *
 * Mounts the real `InlineNote` inside invented bubbles so the palette, collapse
 * and pending/error states can be judged in context. Synthetic data only;
 * nothing here talks to WhatsApp or to the extension.
 */

import {
  InlineNote,
  type InlineNoteTheme,
} from '../../../../../packages/whatsapp/src/content/note';

const params = new URLSearchParams(window.location.search);
const theme: InlineNoteTheme = params.get('theme') === 'dark' ? 'dark' : 'light';
document.documentElement.dataset.theme = theme;

const WAVE = [0.35, 0.6, 0.45, 0.8, 0.55, 0.9, 0.4, 0.7, 0.5, 0.85, 0.65, 0.3, 0.75, 0.5, 0.6, 0.4, 0.8, 0.55, 0.7];

for (const wave of document.querySelectorAll<HTMLElement>('[data-wave]')) {
  const bars = Number(wave.dataset.wave ?? '10') + 10;
  for (let index = 0; index < bars; index += 1) {
    const bar = document.createElement('i');
    const base = WAVE[index % WAVE.length] ?? 0.5;
    const height = Math.round(6 + base * 20);
    bar.style.height = `${height}px`;
    wave.append(bar);
  }
}

const LONG_TEXT = [
  'Então, sobre o teste da semana passada: o resultado ficou bem melhor do que a gente esperava.',
  'A transcrição rodou inteira no navegador, sem enviar nenhum áudio para fora. A primeira mensagem levou uns quatro segundos, porque o modelo ainda estava carregando; depois disso cada áudio saiu em menos de um segundo.',
  'Dois pontos para discutirmos amanhã: o tamanho do modelo que a gente quer usar como padrão e o que fazer quando a pessoa está sem espaço em disco.',
  'Também queria combinar o texto de ajuda da tela de configurações, porque a versão atual ficou comprida demais.',
].join('\n\n');

interface Slot {
  readonly message: string;
  readonly state: Parameters<InlineNote['render']>[0];
}

function done(text: string): Extract<NonNullable<Parameters<InlineNote['render']>[0]>, { status: 'done' }> {
  return { status: 'done', text, language: 'pt', modelId: 'cohere-transcribe-2.0-nano', createdAt: '2026-12-09T09:12:00.000Z' };
}

const slots: readonly Slot[] = [
  {
    message: 'm1',
    state: done(
      'Oi! A reunião de amanhã mudou para as dez. Consegue chegar uns quinze minutos antes para revisarmos a pauta juntos?',
    ),
  },
  {
    message: 'm2',
    state: done('Consigo sim. Levo o resumo da semana impresso e os números do último teste.'),
  },
  { message: 'm3', state: done(LONG_TEXT) },
  { message: 'm4', state: { status: 'pending' } },
  {
    message: 'm5',
    state: {
      status: 'error',
      message: 'o modelo ainda não terminou de carregar. Tente outra vez em instantes.',
    },
  },
  { message: 'm6', state: null },
];

for (const slot of slots) {
  const container = document.querySelector<HTMLElement>(`[data-message="${slot.message}"] .inline-slot`);
  if (container === null) continue;
  const note = new InlineNote({
    document,
    messageId: slot.message,
    fallback: false,
    theme,
    onRequest: () => undefined,
    onCopy: () => undefined,
  });
  note.mount(container);
  note.render(slot.state, false);
}

document.documentElement.dataset.ready = 'true';