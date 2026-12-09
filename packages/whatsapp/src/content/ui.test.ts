// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InlineTranscriptState } from '@whatsapp-transcribe/core';
import { InlineTranscriptUi, isLongTranscript } from './ui';

const LONG_TEXT = Array.from({ length: 12 }, (_, index) => `Frase longa número ${index + 1} da conversa.`).join(' ');

function mount(options: Partial<ConstructorParameters<typeof InlineTranscriptUi>[0]> = {}) {
  const ui = new InlineTranscriptUi({
    document,
    fallback: false,
    onRequest: vi.fn(),
    onCopy: vi.fn(),
    ...options,
  });
  document.body.append(ui.host);
  return ui;
}

function button(root: ShadowRoot, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].find((entry) => entry.textContent === text);
  if (found === undefined) throw new Error(`button "${text}" not found`);
  return found as HTMLButtonElement;
}

function done(text: string, language: string | null = 'pt'): InlineTranscriptState {
  return { status: 'done', text, language, modelId: 'whisper-small-pt', createdAt: new Date(0).toISOString() };
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isLongTranscript', () => {
  it('keeps short transcripts expanded', () => {
    expect(isLongTranscript('')).toBe(false);
    expect(isLongTranscript('Bom dia, tudo bem?')).toBe(false);
    expect(isLongTranscript('a'.repeat(200))).toBe(false);
  });

  it('detects wrapped lines and many paragraphs', () => {
    expect(isLongTranscript('a'.repeat(260))).toBe(true);
    expect(isLongTranscript(Array.from({ length: 7 }, () => 'linha').join('\n'))).toBe(true);
  });
});

describe('InlineTranscriptUi', () => {
  it('offers a single discreet trigger and asks for a transcription', () => {
    const onRequest = vi.fn();
    const ui = mount({ onRequest });
    const shadow = ui.host.shadowRoot;
    expect(shadow).not.toBeNull();
    if (shadow === null) return;

    const trigger = button(shadow, 'Transcrever');
    expect(trigger.classList.contains('trigger')).toBe(true);
    expect(shadow.querySelector('.text')).not.toBeNull();
    expect((shadow.querySelector('.body') as HTMLElement).hidden).toBe(true);
    expect((shadow.querySelector('.bar') as HTMLElement).hidden).toBe(false);
    trigger.click();
    expect(onRequest).toHaveBeenCalledTimes(1);
    // The host itself never navigates or plays the audio.
    expect(ui.host.getAttribute('data-wa-transcribe')).toBe('inline');
  });

  it('shows a calm pending state and hides the trigger', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState({ status: 'pending' });

    const status = shadow.querySelector('[role="status"]') as HTMLElement;
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Transcrevendo…');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(button(shadow, 'Transcrever').hidden).toBe(true);
    expect((shadow.querySelector('.body') as HTMLElement).hidden).toBe(true);
    expect((shadow.querySelector('.bar') as HTMLElement).hidden).toBe(false);
  });

  it('renders the transcript as text, never as markup, with language and copy', () => {
    vi.useFakeTimers();
    const onCopy = vi.fn();
    const ui = mount({ onCopy });
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done('<img src=x onerror=alert(1)>'));

    const text = shadow.querySelector('.text') as HTMLElement;
    expect(text.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(shadow.querySelector('.text img')).toBeNull();
    expect(shadow.querySelector('.meta__language')?.textContent).toBe('Português');
    expect((shadow.querySelector('.bar') as HTMLElement).hidden).toBe(true);

    const copy = button(shadow, 'Copiar');
    expect(copy.hidden).toBe(false);
    copy.click();
    expect(onCopy).toHaveBeenCalledWith('<img src=x onerror=alert(1)>');
    const copied = shadow.querySelector('.copied') as HTMLElement;
    expect(copied.hidden).toBe(false);
    vi.advanceTimersByTime(2_100);
    expect(copied.hidden).toBe(true);
  });

  it('collapses long transcripts and expands on demand', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done(LONG_TEXT));

    const text = shadow.querySelector('.text') as HTMLElement;
    const more = button(shadow, 'Mostrar mais');
    expect(text.classList.contains('text--collapsed')).toBe(true);
    expect(more.hidden).toBe(false);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect((shadow.querySelector('.fade') as HTMLElement).hidden).toBe(false);

    more.click();
    expect(text.classList.contains('text--collapsed')).toBe(false);
    expect(button(shadow, 'Mostrar menos').getAttribute('aria-expanded')).toBe('true');
    expect((shadow.querySelector('.fade') as HTMLElement).hidden).toBe(true);

    button(shadow, 'Mostrar menos').click();
    expect(text.classList.contains('text--collapsed')).toBe(true);
  });

  it('stays expanded when the same done state is applied again', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done(LONG_TEXT));
    const text = shadow.querySelector('.text') as HTMLElement;
    const firstTextNode = text.firstChild;
    button(shadow, 'Mostrar mais').click();

    // The content script repeats the state on every rescan and queue update.
    ui.setState(done(LONG_TEXT));
    ui.setState(done(LONG_TEXT));
    ui.setState(done(LONG_TEXT));

    expect(text.classList.contains('text--collapsed')).toBe(false);
    expect(button(shadow, 'Mostrar menos').getAttribute('aria-expanded')).toBe('true');
    // The text node is untouched, so a selection or the scroll position survive.
    expect(text.firstChild).toBe(firstTextNode);
  });

  it('keeps the "Copiado" feedback and the expansion when only the metadata changes', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done(LONG_TEXT, 'pt'));
    button(shadow, 'Mostrar mais').click();
    (shadow.querySelector('.copy') as HTMLElement | null)?.click();

    ui.setState(done(LONG_TEXT, 'en'));
    expect((shadow.querySelector('.text') as HTMLElement).classList.contains('text--collapsed')).toBe(false);
  });

  it('collapses again when the transcript text is different', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done(LONG_TEXT));
    button(shadow, 'Mostrar mais').click();

    ui.setState(done(`${LONG_TEXT} E mais uma frase no final.`));
    expect((shadow.querySelector('.text') as HTMLElement).classList.contains('text--collapsed')).toBe(true);
    expect(button(shadow, 'Mostrar mais').getAttribute('aria-expanded')).toBe('false');
  });

  it('does not repaint an identical pending or error state', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState({ status: 'error', message: 'modelo não carregado' });
    const message = shadow.querySelector('.error__message') as HTMLElement;
    const node = message.firstChild;
    expect(node).not.toBeNull();
    ui.setState({ status: 'error', message: 'modelo não carregado' });
    expect(message.firstChild).toBe(node);
    expect(message.textContent).toContain('modelo não carregado');
  });

  it('does not collapse short transcripts', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done('Oi! Chego em dez minutos.'));
    expect((shadow.querySelector('.text') as HTMLElement).classList.contains('text--collapsed')).toBe(false);
    expect(button(shadow, 'Mostrar mais').hidden).toBe(true);
  });

  it('reports failures with a retry that asks again', () => {
    const onRequest = vi.fn();
    const ui = mount({ onRequest });
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState({ status: 'error', message: 'modelo não carregado' });

    const alert = shadow.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.hidden).toBe(false);
    expect(alert.textContent).toContain('Não foi possível transcrever: modelo não carregado');
    expect((shadow.querySelector('.body') as HTMLElement).hidden).toBe(true);
    expect((shadow.querySelector('.bar') as HTMLElement).hidden).toBe(true);
    button(shadow, 'Tentar novamente').click();
    expect(onRequest).toHaveBeenCalledTimes(1);
  });

  it('resets to the trigger when the state is cleared', () => {
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done(LONG_TEXT));
    ui.setState(null);
    expect(button(shadow, 'Transcrever').hidden).toBe(false);
    expect((shadow.querySelector('.text') as HTMLElement).textContent).toBe('');
    expect((shadow.querySelector('.body') as HTMLElement).hidden).toBe(true);
    expect((shadow.querySelector('.footer') as HTMLElement).hidden).toBe(true);
  });

  it('asks for confirmation in fallback mode before playing anything', () => {
    const onRequest = vi.fn();
    const onConfirm = vi.fn();
    const ui = mount({ fallback: true, onRequest });
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.bindConfirmation(onConfirm, vi.fn());

    button(shadow, 'Transcrever').click();
    expect(onRequest).not.toHaveBeenCalled();
    const hint = shadow.querySelector('.hint') as HTMLElement;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain('marca como ouvida');
    button(shadow, 'Transcrever mesmo assim').click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('cancels the fallback confirmation without starting a transcription', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const ui = mount({ fallback: true });
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.bindConfirmation(onConfirm, onCancel);

    button(shadow, 'Transcrever').click();
    button(shadow, 'Cancelar').click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(button(shadow, 'Transcrever').hidden).toBe(false);
  });

  it('follows the bubble direction so sent and received transcripts match', async () => {
    const bubble = document.createElement('div');
    bubble.className = 'message-out';
    const row = document.createElement('div');
    row.setAttribute('role', 'row');
    bubble.append(row);
    document.body.append(bubble);

    const ui = new InlineTranscriptUi({
      document,
      fallback: false,
      onRequest: vi.fn(),
      onCopy: vi.fn(),
    });
    row.append(ui.host);
    ui.setState(done('Combinado.'));
    await Promise.resolve();
    expect(ui.host.dataset.direction).toBe('outgoing');
    expect(ui.host.shadowRoot?.querySelector('style')?.textContent).toContain('[data-direction=\'outgoing\']');

    const received = mount();
    received.setState(done('Chego já.'));
    await Promise.resolve();
    expect(received.host.dataset.direction).toBe('incoming');
  });

  it('keeps "Copiar" on the same side in sent and received bubbles', () => {
    const ui = mount();
    const style = ui.host.shadowRoot?.querySelector('style')?.textContent ?? '';
    expect(style).toContain('.footer');
    // Left-aligned: the bottom-right corner belongs to WhatsApp's timestamp.
    expect(style).toContain('justify-content: flex-start');
    expect(style).not.toContain(":host([data-direction='outgoing']) .footer");
  });

  it('honours an explicit theme override for screenshots', () => {
    const ui = mount({ theme: 'dark' });
    expect(ui.host.dataset.theme).toBe('dark');
    const style = ui.host.shadowRoot?.querySelector('style')?.textContent ?? '';
    expect(style).toContain(":host([data-theme='dark'])");
    // Muted text needs more contrast than WhatsApp's #8696a0, on both the dark
    // grey and the dark green bubble.
    expect(style).toContain('--wa-muted: #a5a8a8');
    expect(style).toContain('--wa-muted: #b7c9c1');
  });

  it('follows WhatsApp\'s own theme class instead of the operating system', () => {
    document.body.classList.add('dark');
    try {
      const ui = mount();
      document.body.append(ui.host);
      ui.syncAppearance();
      expect(ui.host.dataset.theme).toBe('dark');
      document.body.classList.remove('dark');
      document.body.classList.add('light');
      ui.syncAppearance();
      expect(ui.host.dataset.theme).toBe('light');
    } finally {
      document.body.classList.remove('dark', 'light');
    }
  });

  it('detects outgoing bubbles by their green background', () => {
    const bubble = document.createElement('div');
    bubble.style.backgroundColor = 'rgb(20, 77, 55)';
    document.body.append(bubble);
    const ui = mount();
    bubble.append(ui.host);
    ui.syncAppearance();
    expect(ui.host.dataset.direction).toBe('outgoing');
    bubble.style.backgroundColor = 'rgb(36, 38, 38)';
    ui.syncAppearance();
    expect(ui.host.dataset.direction).toBe('incoming');
    expect(ui.host.style.getPropertyValue('--wa-bubble')).toBe('rgb(36, 38, 38)');
    bubble.remove();
  });

  it('removes itself and its timer on destroy', () => {
    vi.useFakeTimers();
    const ui = mount();
    const shadow = ui.host.shadowRoot as ShadowRoot;
    ui.setState(done('Tchau.'));
    button(shadow, 'Copiar').click();
    ui.destroy();
    expect(document.querySelector('wa-transcribe-inline')).toBeNull();
    // No pending timer throws after destroy.
    expect(() => vi.advanceTimersByTime(5_000)).not.toThrow();
  });
});