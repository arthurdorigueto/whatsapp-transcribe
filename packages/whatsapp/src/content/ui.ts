/**
 * Inline transcript UI, rendered inside a shadow root so WhatsApp's stylesheet
 * cannot touch it and vice versa.
 *
 * The UI is purely structural: transcript text is always assigned with
 * `textContent`, never parsed as HTML. Colours are inherited from WhatsApp's
 * bubble: the host detects whether it sits inside an outgoing or an incoming
 * message and swaps its palette accordingly, so the transcript looks like it
 * belongs to the bubble instead of floating in a box. Light/dark follow
 * WhatsApp's own theme (`body.dark`), not the operating system's, with an
 * explicit override for tests and screenshots.
 */

import type { InlineTranscriptState } from '@whatsapp-transcribe/core';

export type InlineUiTheme = 'auto' | 'light' | 'dark';

export interface InlineUiOptions {
  readonly document: Document;
  readonly fallback: boolean;
  readonly onRequest: () => void;
  readonly onCopy: (text: string) => void;
  /** Optional override; `auto` (default) follows WhatsApp's `body.dark` class. */
  readonly theme?: InlineUiTheme;
  /** Optional override; when omitted the bubble direction is read from the DOM. */
  readonly outgoing?: boolean;
  /**
   * Whether the user had expanded this exact transcript before the row was
   * rebuilt (WhatsApp drops rows that scroll out of view). Asked on first paint.
   */
  readonly wasExpanded?: (text: string) => boolean;
  /** The user expanded or collapsed the transcript, or its text changed. */
  readonly onExpandedChange?: (expanded: boolean, text: string) => void;
}

/** Lines kept visible before the transcript collapses. */
const COLLAPSED_LINES = 5;
/** Average characters per rendered line at 13px inside a 360px bubble. */
const CHARS_PER_LINE = 44;

const STYLE = `
  :host {
    display: block;
    box-sizing: border-box;
    /* Fill the bubble without widening it: a long transcript must not make
       WhatsApp's shrink-to-fit bubble grow past the audio controls. */
    width: 0;
    min-width: 100%;
    margin: 0;
    /* Same text metrics as WhatsApp's own bubbles; the font stack is inherited. */
    font-family: inherit;
    font-size: 14.2px;
    line-height: 19px;
    text-align: start;
    color: inherit;
    /* incoming bubble, light */
    --wa-muted: #667781;
    --wa-accent: #008069;
    --wa-error: #b3261e;
    --wa-divider: rgba(17, 27, 33, 0.12);
    --wa-chip: rgba(17, 27, 33, 0.06);
    --wa-bubble: #ffffff;
  }
  :host([data-theme='dark']) {
    --wa-muted: #a5a8a8;
    --wa-accent: #00a884;
    --wa-error: #f2b8b5;
    --wa-divider: rgba(250, 250, 250, 0.16);
    --wa-chip: rgba(250, 250, 250, 0.08);
    --wa-bubble: #242626;
  }
  /* outgoing bubble */
  :host([data-direction='outgoing']) {
    --wa-accent: #027eb5;
    --wa-bubble: #d9fdd3;
    --wa-error: #a3201a;
    --wa-divider: rgba(17, 27, 33, 0.14);
    --wa-chip: rgba(17, 27, 33, 0.07);
  }
  :host([data-theme='dark'][data-direction='outgoing']) {
    --wa-accent: #53bdeb;
    --wa-muted: #b7c9c1;
    --wa-bubble: #144d37;
    --wa-error: #f2b8b5;
    --wa-divider: rgba(250, 250, 250, 0.2);
    --wa-chip: rgba(250, 250, 250, 0.1);
  }
  * {
    box-sizing: border-box;
  }
  [hidden] {
    display: none !important;
  }
  .root {
    width: 100%;
    max-width: 100%;
    /* Same inner gutter WhatsApp uses for text bubbles. */
    padding: 0 9px 5px;
    color: inherit;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-height: 24px;
  }
  button {
    font: inherit;
    border: 0;
    background: none;
    color: var(--wa-accent);
    padding: 2px 0;
    margin: 0;
    cursor: pointer;
    border-radius: 14px;
    text-align: inherit;
  }
  button:hover {
    background: var(--wa-chip);
  }
  button:focus-visible {
    outline: 2px solid var(--wa-accent);
    outline-offset: 1px;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .trigger {
    font-size: 13.5px;
    font-weight: 500;
    padding: 3px 9px 3px 7px;
    margin-left: -7px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  /* Transcript glyph: three text lines, drawn with gradients (no image fetch). */
  .trigger::before {
    content: "";
    width: 14px;
    height: 12px;
    flex: 0 0 14px;
    background:
      linear-gradient(currentColor, currentColor) 0 0 / 14px 1.6px no-repeat,
      linear-gradient(currentColor, currentColor) 0 5.2px / 14px 1.6px no-repeat,
      linear-gradient(currentColor, currentColor) 0 10.4px / 9px 1.6px no-repeat;
    border-radius: 1px;
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--wa-muted);
    font-size: 13px;
    padding: 2px 0;
  }
  .spinner {
    width: 12px;
    height: 12px;
    flex: 0 0 12px;
    border-radius: 50%;
    border: 1.5px solid var(--wa-divider);
    border-top-color: var(--wa-accent);
    animation: spin 900ms linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 2px;
  }
  .confirm button {
    font-size: 13px;
    font-weight: 500;
    padding: 3px 8px;
  }
  .confirm button:first-child {
    margin-left: -8px;
  }
  .confirm button:last-child {
    color: var(--wa-muted);
    font-weight: 400;
  }
  .hint {
    color: var(--wa-muted);
    font-size: 12px;
    line-height: 16px;
    margin: 2px 0 0;
    padding-right: 40px;
  }
  .error {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    color: var(--wa-error);
    font-size: 13px;
    line-height: 18px;
    margin-top: 2px;
    /* Keep clear of WhatsApp's own timestamp in the bubble's last line. */
    padding-right: 40px;
  }
  .error__message {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .error button {
    color: var(--wa-error);
    font-size: 13px;
    font-weight: 500;
    padding: 2px 8px;
    margin-left: -8px;
  }
  .body {
    position: relative;
    margin-top: 2px;
  }
  .meta {
    display: flex;
    align-items: baseline;
    gap: 6px;
    color: var(--wa-muted);
    font-size: 12px;
    font-weight: 500;
    line-height: 16px;
    margin-bottom: 1px;
  }
  .meta__language::before {
    content: "·";
    margin-right: 6px;
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    font-size: 14.2px;
    line-height: 19px;
    color: inherit;
  }
  .text--collapsed {
    max-height: calc(19px * 5);
    overflow: hidden;
  }
  .fade {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 26px;
    pointer-events: none;
    background: linear-gradient(to bottom, transparent, var(--wa-bubble));
  }
  .more {
    font-size: 13px;
    font-weight: 500;
    padding: 2px 8px;
    margin: 1px 0 0 -8px;
  }
  /* Last row: leaves the bottom-right corner to WhatsApp's timestamp. */
  .footer {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
    margin-top: 1px;
    min-height: 20px;
    padding-right: 44px;
  }
  .copy {
    color: var(--wa-muted);
    font-size: 12.5px;
    font-weight: 500;
    padding: 1px 8px;
    margin: 0 0 0 -8px;
  }
  .copy:hover {
    color: var(--wa-accent);
  }
  .copied {
    color: var(--wa-accent);
    font-size: 12.5px;
    font-weight: 500;
  }
  .copied::before {
    content: "✓ ";
  }
`;

const FALLBACK_HINT =
  'No modo alternativo, transcrever reproduz a mensagem sem som e a marca como ouvida no WhatsApp.';

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  pt: 'Português',
  en: 'Inglês',
  es: 'Espanhol',
  fr: 'Francês',
  de: 'Alemão',
  it: 'Italiano',
  ja: 'Japonês',
  zh: 'Chinês',
};

function languageLabel(language: string | null): string | null {
  if (language === null || language.trim() === '') return null;
  const code = language.toLowerCase().split('-')[0] ?? '';
  return LANGUAGE_LABELS[code] ?? language.toUpperCase();
}

/** True when the text is long enough to need a "show more" toggle. */
export function isLongTranscript(text: string): boolean {
  if (text.trim() === '') return false;
  let lines = 0;
  for (const paragraph of text.split('\n')) {
    lines += Math.max(1, Math.ceil(paragraph.length / CHARS_PER_LINE));
    if (lines > COLLAPSED_LINES) return true;
  }
  return false;
}

/** WhatsApp paints outgoing bubbles green in both themes; incoming ones are grey/white. */
function isGreenish(color: string | null): boolean {
  if (color === null) return false;
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(color);
  if (match === null) return false;
  const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return g > r + 15 && g >= b;
}

/** WhatsApp toggles `body.dark`; fall back to the OS setting when it is absent. */
function isDarkPage(doc: Document): boolean {
  const body = doc.body;
  if (body !== null) {
    if (body.classList.contains('dark')) return true;
    if (body.classList.contains('light')) return false;
  }
  const view = doc.defaultView;
  return view !== null && typeof view.matchMedia === 'function' && view.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Whether two states paint the same thing (status, text, language, error message). */
function sameState(a: InlineTranscriptState | null, b: InlineTranscriptState | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.status !== b.status) return false;
  if (a.status === 'error' && b.status === 'error') return a.message === b.message;
  if (a.status === 'done' && b.status === 'done') return a.text === b.text && a.language === b.language;
  return true;
}

export class InlineTranscriptUi {
  readonly host: HTMLElement;
  private readonly root: ShadowRoot;
  private readonly container: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly confirmRow: HTMLElement;
  private readonly confirm: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly error: HTMLElement;
  private readonly errorMessage: HTMLElement;
  private readonly errorRetry: HTMLButtonElement;
  private readonly body: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly metaLanguage: HTMLElement;
  private readonly text: HTMLElement;
  private readonly fade: HTMLElement;
  private readonly more: HTMLButtonElement;
  private readonly footer: HTMLElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly copied: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly options: InlineUiOptions;
  private state: InlineTranscriptState | null = null;
  /** `false` until the first `setState`, which must always paint. */
  private rendered = false;
  private fallback: boolean;
  private expanded = false;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: InlineUiOptions) {
    this.options = options;
    this.fallback = options.fallback;
    const doc = options.document;
    this.host = doc.createElement('wa-transcribe-inline');
    this.host.setAttribute('data-wa-transcribe', 'inline');
    if (options.outgoing !== undefined) {
      this.host.dataset.direction = options.outgoing ? 'outgoing' : 'incoming';
    }
    if (options.theme !== undefined && options.theme !== 'auto') {
      this.host.dataset.theme = options.theme;
    }
    this.root = this.host.attachShadow({ mode: 'open' });

    const style = doc.createElement('style');
    style.textContent = STYLE;

    this.container = doc.createElement('div');
    this.container.className = 'root';

    this.bar = doc.createElement('div');
    this.bar.className = 'bar';

    this.button = doc.createElement('button');
    this.button.type = 'button';
    this.button.className = 'trigger';
    this.button.textContent = 'Transcrever';
    this.button.setAttribute('aria-label', 'Transcrever mensagem de voz');
    this.button.addEventListener('click', (event) => this.onButtonClick(event));

    this.status = doc.createElement('div');
    this.status.className = 'status';
    this.status.hidden = true;
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    const spinner = doc.createElement('span');
    spinner.className = 'spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const statusText = doc.createElement('span');
    statusText.textContent = 'Transcrevendo…';
    this.status.append(spinner, statusText);

    this.confirmRow = doc.createElement('div');
    this.confirmRow.className = 'confirm';
    this.confirmRow.hidden = true;
    this.confirm = doc.createElement('button');
    this.confirm.type = 'button';
    this.confirm.textContent = 'Transcrever mesmo assim';
    this.cancel = doc.createElement('button');
    this.cancel.type = 'button';
    this.cancel.textContent = 'Cancelar';
    this.confirmRow.append(this.confirm, this.cancel);

    this.hint = doc.createElement('p');
    this.hint.className = 'hint';
    this.hint.hidden = true;
    this.hint.textContent = options.fallback ? FALLBACK_HINT : '';

    this.error = doc.createElement('div');
    this.error.className = 'error';
    this.error.hidden = true;
    this.error.setAttribute('role', 'alert');

    this.errorMessage = doc.createElement('span');
    this.errorMessage.className = 'error__message';

    this.errorRetry = doc.createElement('button');
    this.errorRetry.type = 'button';
    this.errorRetry.textContent = 'Tentar novamente';
    this.errorRetry.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.options.onRequest();
    });

    this.error.append(this.errorMessage, this.errorRetry);

    this.body = doc.createElement('div');
    this.body.className = 'body';
    this.body.hidden = true;

    this.meta = doc.createElement('div');
    this.meta.className = 'meta';
    const metaLabel = doc.createElement('span');
    metaLabel.textContent = 'Transcrição';
    this.metaLanguage = doc.createElement('span');
    this.metaLanguage.className = 'meta__language';
    this.meta.append(metaLabel, this.metaLanguage);

    this.text = doc.createElement('div');
    this.text.className = 'text';

    this.fade = doc.createElement('div');
    this.fade.className = 'fade';
    this.fade.hidden = true;
    this.fade.setAttribute('aria-hidden', 'true');

    this.more = doc.createElement('button');
    this.more.type = 'button';
    this.more.className = 'more';
    this.more.hidden = true;
    this.more.textContent = 'Mostrar mais';
    this.more.setAttribute('aria-expanded', 'false');
    this.more.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.setExpanded(!this.expanded);
      const current = this.state;
      if (current !== null && current.status === 'done') this.options.onExpandedChange?.(this.expanded, current.text);
    });

    this.body.append(this.meta, this.text, this.fade);

    this.copied = doc.createElement('span');
    this.copied.className = 'copied';
    this.copied.hidden = true;
    this.copied.textContent = 'Copiado';

    this.copyButton = doc.createElement('button');
    this.copyButton.type = 'button';
    this.copyButton.className = 'copy';
    this.copyButton.textContent = 'Copiar';
    this.copyButton.hidden = true;
    this.copyButton.setAttribute('aria-label', 'Copiar transcrição');
    this.copyButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = this.state;
      if (current === null || current.status !== 'done') return;
      this.options.onCopy(current.text);
      this.showCopied();
    });

    this.footer = doc.createElement('div');
    this.footer.className = 'footer';
    this.footer.append(this.copyButton, this.copied);

    this.bar.append(this.button, this.status);
    this.container.append(
      style,
      this.bar,
      this.confirmRow,
      this.hint,
      this.error,
      this.body,
      this.more,
      this.footer,
    );
    this.root.append(this.container);

    for (const control of [this.button, this.confirm, this.cancel, this.errorRetry, this.copyButton, this.more]) {
      control.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    }

    // The host is usually attached right after construction; read the bubble
    // direction once it is in the document.
    this.scheduleDirectionSync();
  }

  private scheduleDirectionSync(): void {
    const view = this.options.document.defaultView;
    const sync = () => this.syncDirection();
    if (view !== null && typeof view.queueMicrotask === 'function') view.queueMicrotask(sync);
  }

  /** Copies direction, theme and the real bubble colour into the host. */
  syncDirection(): void {
    this.syncAppearance();
  }

  syncAppearance(): void {
    const host = this.host;
    const doc = this.options.document;
    const bubble = host.parentElement;
    const bubbleColor = bubble === null ? null : doc.defaultView?.getComputedStyle(bubble).backgroundColor ?? null;

    if (this.options.outgoing === undefined) {
      const outgoing =
        host.closest('.message-out, [data-outgoing="true"]') !== null || isGreenish(bubbleColor);
      const direction = outgoing ? 'outgoing' : 'incoming';
      if (host.dataset.direction !== direction) host.dataset.direction = direction;
    }

    if (this.options.theme === undefined || this.options.theme === 'auto') {
      const dark = isDarkPage(doc);
      const theme = dark ? 'dark' : 'light';
      if (host.dataset.theme !== theme) host.dataset.theme = theme;
    }

    // The fade must end on the exact bubble colour, whatever WhatsApp ships.
    if (bubbleColor !== null && bubbleColor !== '' && bubbleColor !== 'rgba(0, 0, 0, 0)') {
      host.style.setProperty('--wa-bubble', bubbleColor);
    }
  }

  private onButtonClick(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.state !== null && this.state.status === 'pending') return;
    if (this.fallback) {
      this.button.hidden = true;
      this.confirmRow.hidden = false;
      this.hint.hidden = false;
      this.syncDirection();
      return;
    }
    this.options.onRequest();
  }

  /** Wires the fallback confirmation buttons; called once by the adapter. */
  bindConfirmation(onConfirm: () => void, onCancel: () => void): void {
    this.confirm.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.confirmRow.hidden = true;
      this.hint.hidden = true;
      onConfirm();
    });
    this.cancel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.confirmRow.hidden = true;
      this.hint.hidden = true;
      this.button.hidden = false;
      onCancel();
    });
  }

  setState(state: InlineTranscriptState | null): void {
    const previous = this.state;
    const firstPaint = !this.rendered;
    this.rendered = true;

    // The content script repeats the same state on every rescan and queue
    // update. Repainting would collapse an expanded transcript and reset the
    // text selection, the scroll position and the "Copiado" feedback.
    if (!firstPaint && sameState(previous, state)) {
      this.state = state;
      return;
    }
    // Same words, different metadata (language, model): update the label only.
    if (
      !firstPaint &&
      previous !== null &&
      previous.status === 'done' &&
      state !== null &&
      state.status === 'done' &&
      previous.text === state.text
    ) {
      this.state = state;
      this.metaLanguage.textContent = languageLabel(state.language) ?? '';
      this.metaLanguage.hidden = this.metaLanguage.textContent === '';
      return;
    }

    const wasExpandedBefore = this.expanded;
    this.state = state;
    this.syncDirection();
    this.expanded = false;
    this.clearCopiedTimer();
    this.copied.hidden = true;
    this.copyButton.hidden = state === null || state.status !== 'done';

    const pending = state !== null && state.status === 'pending';
    const done = state !== null && state.status === 'done';
    const failed = state !== null && state.status === 'error';

    this.status.hidden = !pending;
    this.error.hidden = !failed;
    this.body.hidden = !done;
    // Done and error states show their whole message below; an empty bar would
    // only add dead height inside the bubble.
    this.bar.hidden = done || failed;
    this.button.hidden = true;
    this.footer.hidden = !done;
    this.confirmRow.hidden = true;
    this.hint.hidden = true;
    this.more.hidden = true;
    this.fade.hidden = true;
    this.text.classList.remove('text--collapsed');
    this.text.textContent = '';
    this.errorMessage.textContent = '';
    this.metaLanguage.textContent = '';

    if (wasExpandedBefore && previous !== null && previous.status === 'done') {
      this.options.onExpandedChange?.(false, previous.text);
    }

    if (state !== null && state.status === 'done') {
      this.text.textContent = state.text;
      this.metaLanguage.textContent = languageLabel(state.language) ?? '';
      this.metaLanguage.hidden = this.metaLanguage.textContent === '';
      if (isLongTranscript(state.text)) {
        this.more.hidden = false;
        // A rebuilt row gets back what the user had opened; a different text starts collapsed.
        this.setExpanded(firstPaint && this.options.wasExpanded?.(state.text) === true);
      }
      return;
    }

    if (state !== null && state.status === 'error') {
      this.errorMessage.textContent = `Não foi possível transcrever: ${state.message}`;
      return;
    }

    if (state !== null) {
      if (this.fallback) {
        this.hint.textContent = FALLBACK_HINT;
      }
      return;
    }

    this.button.hidden = false;
    if (this.fallback) {
      this.hint.textContent = FALLBACK_HINT;
    }
  }

  private setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.text.classList.toggle('text--collapsed', !expanded);
    this.fade.hidden = expanded || this.more.hidden;
    this.more.textContent = expanded ? 'Mostrar menos' : 'Mostrar mais';
    this.more.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  }

  private showCopied(): void {
    this.clearCopiedTimer();
    this.copied.hidden = false;
    this.copiedTimer = setTimeout(() => {
      this.copied.hidden = true;
      this.copiedTimer = null;
    }, 2_000);
  }

  private clearCopiedTimer(): void {
    if (this.copiedTimer !== null) {
      clearTimeout(this.copiedTimer);
      this.copiedTimer = null;
    }
  }

  setFallback(fallback: boolean): void {
    this.fallback = fallback;
    this.hint.textContent = fallback ? FALLBACK_HINT : '';
    this.hint.hidden = !fallback || this.state !== null;
  }

  destroy(): void {
    this.clearCopiedTimer();
    this.host.remove();
  }
}