// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InlineTranscriptState, ModelId } from '@whatsapp-transcribe/core';
import {
  InlineNote,
  isDarkPage,
  isGreenish,
  isLongTranscript,
  occupiesHeight,
  resizesHeight,
  sameState,
  type InlineNoteOptions,
} from './note';

function done(text: string, language: 'pt' | 'en' | null = 'pt'): InlineTranscriptState {
  return {
    status: 'done',
    text,
    language,
    modelId: 'cohere-transcribe-2.0-nano' as ModelId,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function setup(options: Partial<InlineNoteOptions> = {}): {
  parent: HTMLElement;
  note: InlineNote;
} {
  const parent = document.createElement('div');
  document.body.append(parent);
  const note = new InlineNote({ ...options, document, messageId: 'ABC' });
  note.mount(parent);
  return { parent, note };
}

function shadow(note: InlineNote): ShadowRoot {
  const root = note.host.shadowRoot;
  if (root === null) throw new Error('note has no shadow root');
  return root;
}

function button(note: InlineNote, label: string): HTMLButtonElement {
  const found = [...shadow(note).querySelectorAll('button')].find(
    (candidate) => candidate.textContent === label,
  );
  if (found === undefined) throw new Error(`button ${label} not found`);
  return found;
}

afterEach(() => {
  document.body.innerHTML = '';
  document.body.className = '';
  vi.useRealTimers();
});

describe('isLongTranscript', () => {
  it('collapses above five visual lines', () => {
    expect(isLongTranscript('')).toBe(false);
    expect(isLongTranscript('oi')).toBe(false);
    expect(isLongTranscript('a\nb\nc\nd\ne')).toBe(false);
    expect(isLongTranscript('a\nb\nc\nd\ne\nf')).toBe(true);
    expect(isLongTranscript('x'.repeat(44 * 5))).toBe(false);
    expect(isLongTranscript('x'.repeat(44 * 5 + 1))).toBe(true);
  });
});

describe('isGreenish', () => {
  it('recognises the outgoing bubble in both themes', () => {
    expect(isGreenish('rgb(217, 253, 211)')).toBe(true);
    expect(isGreenish('rgba(20, 77, 55, 1)')).toBe(true);
    expect(isGreenish('rgb(255, 255, 255)')).toBe(false);
    expect(isGreenish('rgba(0, 0, 0, 0)')).toBe(false);
    expect(isGreenish(null)).toBe(false);
  });
});

describe('sameState', () => {
  it('compares what the box paints', () => {
    expect(sameState(null, null)).toBe(true);
    expect(sameState(null, done('a'))).toBe(false);
    expect(sameState(done('a'), done('a'))).toBe(true);
    expect(sameState(done('a'), done('b'))).toBe(false);
    // The language is no longer painted inline: it must not force a repaint.
    expect(sameState(done('a', 'pt'), done('a', 'en'))).toBe(true);
    expect(sameState({ status: 'pending' }, { status: 'pending' })).toBe(true);
    expect(
      sameState({ status: 'error', message: 'x' }, { status: 'error', message: 'x' }),
    ).toBe(true);
    expect(
      sameState({ status: 'error', message: 'x' }, { status: 'error', message: 'y' }),
    ).toBe(false);
  });
});

describe('occupiesHeight', () => {
  it('costs zero height while idle or pending, and grows for text or errors', () => {
    expect(occupiesHeight(null)).toBe(false);
    expect(occupiesHeight({ status: 'pending' })).toBe(false);
    expect(occupiesHeight(done('a'))).toBe(true);
    expect(occupiesHeight({ status: 'error', message: 'x' })).toBe(true);
  });

  it('predicts which state moves can resize a row', () => {
    expect(resizesHeight(null, { status: 'pending' })).toBe(false);
    expect(resizesHeight({ status: 'pending' }, { status: 'pending' })).toBe(false);
    expect(resizesHeight({ status: 'pending' }, done('a'))).toBe(true);
    expect(resizesHeight(null, done('a'))).toBe(true);
    expect(resizesHeight(done('a'), done('a'))).toBe(false);
    expect(resizesHeight(done('a'), { status: 'error', message: 'x' })).toBe(true);
    expect(resizesHeight({ status: 'error', message: 'x' }, null)).toBe(true);
  });
});

describe('InlineNote', () => {
  it('renders idle and pending with no in-flow content, and grows only for text', () => {
    const { note } = setup();
    // render() reports whether the layer must sample the scroll position.
    expect(note.render(null, false)).toBe(false);
    expect(note.render({ status: 'pending' }, false)).toBe(false);
    expect(note.occupiesHeight).toBe(false);

    const shadowRoot = shadow(note);
    // The only visible block while pending is the absolutely positioned dock.
    const dock = shadowRoot.querySelector<HTMLElement>('.dock');
    expect(dock?.hidden).toBe(false);
    expect(dock?.querySelector('.status')?.textContent).toContain('Transcrevendo…');
    for (const block of ['.body', '.footer', '.error', '.confirmWrap']) {
      expect(shadowRoot.querySelector<HTMLElement>(block)?.hidden).toBe(true);
    }

    expect(note.render(done('chegou'), false)).toBe(true);
    expect(note.occupiesHeight).toBe(true);
    expect(shadowRoot.querySelector<HTMLElement>('.dock')?.hidden).toBe(true);
    expect(shadowRoot.querySelector<HTMLElement>('.body')?.hidden).toBe(false);
  });

  it('keeps the idle chip accessible and discoverable', () => {
    const { note } = setup();
    note.render(null, false);
    const trigger = button(note, 'Transcrever');
    expect(trigger.getAttribute('aria-label')).toBe('Transcrever mensagem de voz');
    // The chip is icon-only: on a real bubble the ~40px band around it is too
    // narrow for a visible label, so the name is a native tooltip.
    expect(trigger.title).toBe('Transcrever');
    expect(shadow(note).querySelector('.label')).toBeNull();
    expect(trigger.hidden).toBe(false);
  });

  it('shows the trigger and reports a request without leaking the click to WhatsApp', () => {
    const { parent, note } = setup();
    const onRequest = vi.fn();
    const bubbled = vi.fn();
    parent.addEventListener('click', bubbled);
    note.render(null, false);

    const trigger = button(note, 'Transcrever');
    trigger.click();

    expect(onRequest).not.toHaveBeenCalled();
    expect((note as unknown as { options: InlineNoteOptions }).options.onRequest).toBeUndefined();
    expect(bubbled).not.toHaveBeenCalled();
  });

  it('calls onRequest exactly once per click', () => {
    const onRequest = vi.fn();
    const { note } = setup({ onRequest });
    note.render(null, false);
    button(note, 'Transcrever').click();
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(onRequest).toHaveBeenCalledWith('ABC');
  });

  it('asks for confirmation before the fallback plays the note', () => {
    const onRequest = vi.fn();
    const onFallbackConfirmed = vi.fn();
    const { note } = setup({ fallback: true, onRequest, onFallbackConfirmed });
    note.render(null, false);

    button(note, 'Transcrever').click();
    expect(onRequest).not.toHaveBeenCalled();
    // The warning only exists after the click, never under every note.
    const confirm = shadow(note).querySelector<HTMLElement>('.confirmWrap');
    expect(confirm?.hidden).toBe(false);
    expect(confirm?.querySelector('.hint')?.textContent).toContain('marca como ouvida');

    button(note, 'Cancelar').click();
    expect(confirm?.hidden).toBe(true);

    button(note, 'Transcrever').click();
    button(note, 'Transcrever mesmo assim').click();
    expect(onFallbackConfirmed).toHaveBeenCalledWith('ABC');
  });

  it('renders the pending state', () => {
    const { note } = setup();
    note.render({ status: 'pending' }, false);
    const status = shadow(note).querySelector('[role="status"]');
    expect(status?.textContent).toContain('Transcrevendo…');
  });

  it('renders the transcript as text, without a language label', () => {
    const { note } = setup();
    note.render(done('oi <b>mundo</b>', 'pt'), false);
    const text = shadow(note).querySelector('.text');
    expect(text?.textContent).toBe('oi <b>mundo</b>');
    expect(text?.querySelector('b')).toBeNull();
    // The language is stored but never painted: the footer would have landed on
    // WhatsApp's timestamp, and the label is not useful there.
    const root = shadow(note);
    expect(root.querySelector('.meta__language')).toBeNull();
    expect(root.textContent).not.toContain('Português');
    // Only "Copiar" is left in the footer, on the inline start.
    const footer = root.querySelector('.footer');
    expect(footer?.textContent).toContain('Copiar');
  });

  it('paints the same footer for a done state with an unknown language', () => {
    const { note } = setup();
    note.render(done('oi', null), false);
    expect(shadow(note).querySelector('.meta__language')).toBeNull();
    expect(shadow(note).querySelector('.footer')?.textContent).toContain('Copiar');
  });

  it('copies and confirms for two seconds', () => {
    vi.useFakeTimers();
    const onCopy = vi.fn();
    const { note } = setup({ onCopy });
    note.render(done('texto'), false);
    const copy = button(note, 'Copiar');
    copy.click();
    expect(onCopy).toHaveBeenCalledWith('texto');
    // Same element, same width: no row reflow to say "Copiado".
    expect(copy.dataset['copied']).toBe('true');
    expect(copy.textContent).toContain('Copiado');
    expect(shadow(note).querySelector('[role="status"]:not(.status)')?.textContent).toBe(
      'Transcrição copiada',
    );
    vi.advanceTimersByTime(2_000);
    expect(copy.dataset['copied']).toBeUndefined();
    expect(copy.textContent).toBe('Copiar');
  });

  it('collapses long transcripts and remembers the toggle', () => {
    const onExpandedChange = vi.fn();
    const { note } = setup({ onExpandedChange });
    const long = 'linha '.repeat(200);
    note.render(done(long), false);

    const text = shadow(note).querySelector('.text');
    expect(text?.classList.contains('text--collapsed')).toBe(true);
    expect(shadow(note).querySelector<HTMLElement>('.more')?.hidden).toBe(false);

    button(note, 'Mostrar mais').click();
    expect(text?.classList.contains('text--collapsed')).toBe(false);
    expect(shadow(note).querySelector<HTMLElement>('.more')?.textContent).toBe('Mostrar menos');
    expect(onExpandedChange).toHaveBeenLastCalledWith(true, long);

    button(note, 'Mostrar menos').click();
    expect(text?.classList.contains('text--collapsed')).toBe(true);
    expect(onExpandedChange).toHaveBeenLastCalledWith(false, long);
  });

  it('fades the collapsed preview with a mask instead of an overlay', () => {
    const { note } = setup();
    note.render(done('linha '.repeat(200)), false);
    const text = shadow(note).querySelector<HTMLElement>('.text');
    expect(text?.classList.contains('text--collapsed')).toBe(true);
    // No element painted in the bubble colour: the fade is CSS on the text.
    expect(shadow(note).querySelector('[class*="fade"]')).toBeNull();
  });

  it('is idempotent: re-rendering the same state touches nothing', () => {
    const { note } = setup();
    const state = done('texto');
    note.render(state, false);
    const text = shadow(note).querySelector('.text');
    const copy = shadow(note).querySelector('.copy');
    note.render(state, false);
    note.render(state, false);
    expect(shadow(note).querySelector('.text')).toBe(text);
    expect(shadow(note).querySelector('.copy')).toBe(copy);
    expect(shadow(note).querySelectorAll('.copy')).toHaveLength(1);
  });

  it('rebuilds when the status changes and updates text in place when it does not', () => {
    const { note } = setup();
    note.render(null, false);
    note.render({ status: 'pending' }, false);
    expect(shadow(note).querySelector('[role="status"]')).not.toBeNull();

    note.render(done('um'), false);
    const text = shadow(note).querySelector('.text');
    note.render(done('um, dois'), false);
    expect(shadow(note).querySelector('.text')).toBe(text);
    expect(text?.textContent).toBe('um, dois');
  });

  it('renders the error with a retry', () => {
    const onRequest = vi.fn();
    const { note } = setup({ onRequest });
    note.render({ status: 'error', message: 'falhou' }, false);
    const error = shadow(note).querySelector('[role="alert"]');
    expect(error?.textContent).toContain('Não foi possível transcrever: falhou');
    button(note, 'Tentar novamente').click();
    expect(onRequest).toHaveBeenCalledWith('ABC');
  });

  it('follows WhatsApp theme, and an explicit override', () => {
    const { note } = setup();
    expect(note.host.dataset.theme).toBe('light');
    document.body.classList.add('dark');
    note.refreshTheme();
    expect(note.host.dataset.theme).toBe('dark');
    expect(isDarkPage(document)).toBe(true);

    const forced = new InlineNote({ document, messageId: 'ABC', theme: 'dark' });
    forced.mount(document.body);
    expect(forced.host.dataset.theme).toBe('dark');
  });

  it('marks outgoing notes from the bubble colour, with no bubble-colour fade variable', () => {
    const parent = document.createElement('div');
    parent.setAttribute('style', 'background-color: rgb(217, 253, 211); border-radius: 8px');
    document.body.append(parent);
    const note = new InlineNote({ document, messageId: 'ABC' });
    note.mount(parent);
    expect(note.host.dataset.direction).toBe('outgoing');
    // The collapsed preview fades with a mask (no colour read, no --wa-bubble).
    expect(note.host.style.getPropertyValue('--wa-bubble')).toBe('');
  });

  it('knows the direction and theme before insertion', () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    const note = new InlineNote({ document, messageId: 'ABC', outgoing: true, theme: 'dark' });
    // Set in the constructor, before mount() and before the first paint.
    expect(note.host.dataset.direction).toBe('outgoing');
    expect(note.host.dataset.theme).toBe('dark');
    note.mount(parent);
    expect(note.host.dataset.direction).toBe('outgoing');
  });

  it('removes its host on destroy', () => {
    const { note } = setup();
    note.render(done('x'), false);
    expect(document.querySelector('wa-transcribe-inline')).not.toBeNull();
    note.destroy();
    expect(document.querySelector('wa-transcribe-inline')).toBeNull();
  });
});