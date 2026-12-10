/**
 * One inline note: the box that lives under a voice note bubble.
 *
 * Design notes (see `content/layer.ts` for the reconciliation model):
 *  - the host is a single custom element with an open shadow root, so WhatsApp's
 *    stylesheet cannot reach in and ours cannot leak out;
 *  - every note in the document shares one constructed stylesheet, so mounting a
 *    row never costs a style parse;
 *  - **an untranscribed or in-progress note costs zero height.** The trigger and
 *    the "Transcrevendo…" pill live in an out-of-flow dock pinned to the
 *    bubble's last line, so mounting a row, starting a transcription or
 *    re-rendering never reflows the message list. The bubble grows exactly once,
 *    when real text (or an error) arrives;
 *  - `render(state, expanded)` is idempotent and cheap: it compares the previous
 *    state and returns whether the box may have changed height, so the layer can
 *    skip scroll sampling for writes that cannot resize a row;
 *  - theme and direction are known *before* insertion (row metadata +
 *    `body.dark`), so the first frame is already correct and nothing reads
 *    `getComputedStyle` on the hot path. Colour is only read as a last resort
 *    when the row did not say whether it is outgoing;
 *  - the collapsed transcript fades with a CSS `mask-image`, not with an
 *    overlay painted in the bubble's colour: no style read, no wrong-colour
 *    frame;
 *  - nothing animates layout. Only `opacity`/`transform` transition, and they
 *    are dropped under `prefers-reduced-motion`.
 */

import type { InlineTranscriptState } from '@whatsapp-transcribe/core';

export type InlineNoteTheme = 'auto' | 'light' | 'dark';

/** Lines kept visible before the transcript collapses. */
const COLLAPSED_LINES = 5;
/** Average characters per rendered line at 13px inside a 360px bubble. */
const CHARS_PER_LINE = 44;

export const HOST_TAG = 'wa-transcribe-inline';

const FALLBACK_HINT =
  'No modo alternativo, transcrever reproduz a mensagem sem som e a marca como ouvida no WhatsApp.';

const STYLE = `
  :host {
    display: block;
    box-sizing: border-box;
    /*
     * Placement knobs. The dock is out of flow, so these only move our own
     * chrome; changing them never reflows WhatsApp's list. Measured on a real
     * 336x67 voice-note bubble:
     *  - --wa-chip-block: top of the dock relative to the box's flow position
     *    (the box sits at the end of the bubble, so a negative value lifts the
     *    dock onto the bubble's last line); -21px + a 20px chip centres it on
     *    the time label's band;
     *  - --wa-chip-inline-shift: 0 keeps the dock centred in the bubble. That
     *    middle band is the only free one in both directions: the duration ends
     *    at x81 (incoming) / x143 (outgoing) and the time label starts at x221 /
     *    x280, so a 20px chip at x158..178 covers neither. Positive values nudge
     *    it towards the inline end;
     *  - --wa-chip-size: hit target; 20px is the largest chip that stays inside
     *    the bubble's bottom edge once the knobs above are applied.
     */
    --wa-chip-block: -21px;
    --wa-chip-inline-shift: 0px;
    --wa-chip-size: 20px;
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
    /* The box must never become the browser's scroll anchor. */
    overflow-anchor: none;
    /* incoming bubble, light */
    --wa-muted: #667781;
    --wa-accent: #008069;
    --wa-error: #b3261e;
    --wa-divider: rgba(17, 27, 33, 0.12);
    --wa-chip: rgba(17, 27, 33, 0.06);
  }
  :host([data-theme='dark']) {
    --wa-muted: #a5a8a8;
    --wa-accent: #00a884;
    --wa-error: #f2b8b5;
    --wa-divider: rgba(250, 250, 250, 0.16);
    --wa-chip: rgba(250, 250, 250, 0.08);
  }
  /* outgoing bubble */
  :host([data-direction='outgoing']) {
    --wa-accent: #027eb5;
    --wa-error: #a3201a;
    --wa-divider: rgba(17, 27, 33, 0.14);
    --wa-chip: rgba(17, 27, 33, 0.07);
  }
  :host([data-theme='dark'][data-direction='outgoing']) {
    --wa-accent: #53bdeb;
    --wa-muted: #b7c9c1;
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
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
  /*
   * The root has no padding and no in-flow children while idle/pending, so an
   * untranscribed note measures exactly 0px tall.
   */
  .root {
    position: relative;
    width: 100%;
    max-width: 100%;
    color: inherit;
  }
  /*
   * Out-of-flow affordance on the bubble's last line. The duration sits at the
   * inline-start end of that line, the time + ticks at the inline-end end, and
   * the band in the middle is free on both incoming (avatar on the right) and
   * outgoing (avatar on the left) bubbles — so the dock spans the bubble and
   * centres the chip there. The dock itself is click-through: it covers the
   * seek bar's line, and only our own controls accept pointer events.
   */
  .dock {
    position: absolute;
    z-index: 1;
    top: var(--wa-chip-block);
    inset-inline: 0;
    padding-inline-start: var(--wa-chip-inline-shift);
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: var(--wa-chip-size);
    pointer-events: none;
  }
  .dock > * {
    pointer-events: auto;
  }
  button {
    font: inherit;
    border: 0;
    background: none;
    color: var(--wa-accent);
    padding: 2px 0;
    margin: 0;
    cursor: pointer;
    text-align: inherit;
  }
  button:focus-visible {
    outline: 2px solid var(--wa-accent);
    outline-offset: 2px;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .trigger {
    width: var(--wa-chip-size);
    height: var(--wa-chip-size);
    flex: 0 0 var(--wa-chip-size);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 999px;
    /* Icon-only; the accessible name comes from aria-label. */
    font-size: 0;
    line-height: 0;
    /* currentColor keeps the chip readable on every bubble colour and theme,
       with no dependency on WhatsApp's palette and no flash of the wrong one. */
    background: var(--wa-chip);
    color: inherit;
    opacity: 0.72;
    transition: opacity 120ms ease;
  }
  .trigger:hover,
  .trigger:focus-visible {
    opacity: 1;
    background: rgba(127, 127, 127, 0.2);
    background: color-mix(in srgb, currentColor 22%, transparent);
  }
  /* Transcript glyph: three text lines, drawn with gradients (no image fetch). */
  .trigger::before {
    content: "";
    width: 14px;
    height: 11px;
    background:
      linear-gradient(currentColor, currentColor) 0 0 / 14px 1.6px no-repeat,
      linear-gradient(currentColor, currentColor) 0 4.7px / 14px 1.6px no-repeat,
      linear-gradient(currentColor, currentColor) 0 9.4px / 9px 1.6px no-repeat;
    border-radius: 1px;
  }
  /*
   * In progress: same dock, same height, still outside the flow. The pill is
   * wider than the chip, and the free band between the duration and the time is
   * not centred in the bubble (its centre is x151 on an incoming note and x211
   * on an outgoing one, versus the bubble's x168), so the pill alone is nudged
   * by half that difference; without it a 124px pill would cover the timestamp
   * on incoming notes and the duration on outgoing ones.
   */
  :host {
    --wa-status-nudge: -17px;
  }
  :host([data-direction='outgoing']) {
    --wa-status-nudge: 45px;
  }
  .status {
    translate: var(--wa-status-nudge) 0;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: var(--wa-chip-size);
    padding: 0 8px 0 6px;
    border-radius: 999px;
    background: var(--wa-chip);
    color: inherit;
    opacity: 0.78;
    /* Kept small: the pill shares the chip's centred anchor, and the free band
       between the duration and the time is only ~140px wide. */
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
  }
  .spinner {
    width: 11px;
    height: 11px;
    flex: 0 0 11px;
    border-radius: 50%;
    border: 1.5px solid currentColor;
    border-top-color: transparent;
    animation: spin 900ms linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  /* In-flow blocks below: only these change the bubble's height. */
  .confirmWrap {
    padding: 2px 9px 5px;
  }
  .hint {
    color: var(--wa-muted);
    font-size: 12px;
    line-height: 16px;
    margin: 0 0 2px;
    padding-right: 40px;
  }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
  }
  .confirm button {
    font-size: 13px;
    font-weight: 500;
    padding: 4px 8px;
  }
  .confirm button:first-child {
    margin-inline-start: -8px;
  }
  .confirm button:last-child {
    color: var(--wa-muted);
    font-weight: 400;
  }
  .error {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    color: var(--wa-error);
    font-size: 13px;
    line-height: 18px;
    padding: 2px 9px 5px;
  }
  .error__message {
    min-width: 0;
    overflow-wrap: anywhere;
    /* Keep clear of WhatsApp's own timestamp in the bubble's last line. */
    padding-right: 40px;
  }
  .error button {
    color: var(--wa-error);
    font-size: 13px;
    font-weight: 500;
    padding: 2px 8px;
    margin-inline-start: -8px;
  }
  .body {
    padding: 2px 9px 0;
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    font-size: 14.2px;
    line-height: 19px;
    color: inherit;
  }
  /*
   * Collapsed preview: the fifth line fades out with a mask instead of an
   * overlay. A mask has no colour, so there is no bubble-colour read (forced
   * style recalculation) and no wrong-colour frame on first paint.
   */
  .text--collapsed {
    max-height: calc(19px * 5);
    overflow: hidden;
    -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 24px), transparent 100%);
    mask-image: linear-gradient(to bottom, #000 calc(100% - 24px), transparent 100%);
  }
  .more {
    display: block;
    font-size: 13px;
    font-weight: 500;
    padding: 2px 0;
    margin: 1px 0 0 9px;
  }
  /*
   * Last row: "Copiar" starts at the inline-start edge and is capped at 64px, so
   * it ends ~73px from the bubble's start — far from WhatsApp's timestamp, which
   * starts at x221 on an incoming bubble. Nothing is pushed to the inline end.
   */
  .footer {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 20px;
    padding: 0 9px 4px;
  }
  .copy {
    color: var(--wa-muted);
    font-size: 12.5px;
    font-weight: 500;
    padding: 1px 0;
    /* "Copiar" and "Copiado" must not resize the row when the feedback swaps. */
    min-width: 64px;
    text-align: start;
  }
  .copy:hover {
    color: var(--wa-accent);
  }
  .copy[data-copied='true'] {
    color: var(--wa-accent);
  }
  .copy[data-copied='true']::before {
    content: "✓ ";
  }
  @media (prefers-reduced-motion: reduce) {
    .trigger {
      transition: none;
    }
    .spinner {
      animation: none;
    }
  }
`;

export function isLongTranscript(text: string): boolean {
  if (text.trim() === '') return false;
  let lines = 0;
  for (const paragraph of text.split('\n')) {
    lines += Math.max(1, Math.ceil(paragraph.length / CHARS_PER_LINE));
    if (lines > COLLAPSED_LINES) return true;
  }
  return false;
}

/** Whether two states paint the same thing (status, text, error message). */
export function sameState(a: InlineTranscriptState | null, b: InlineTranscriptState | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.status !== b.status) return false;
  if (a.status === 'error' && b.status === 'error') return a.message === b.message;
  // The language is still stored (popup, exports), but the inline note no
  // longer paints it, so a language-only change must not repaint anything.
  if (a.status === 'done' && b.status === 'done') return a.text === b.text;
  return true;
}

/**
 * Whether a state paints anything inside the message flow. Idle ("Transcrever")
 * and pending ("Transcrevendo…") live in the out-of-flow dock, so they cannot
 * move the list; the layer uses this to skip scroll measurement entirely for
 * changes that cannot resize a row.
 */
export function occupiesHeight(state: InlineTranscriptState | null): boolean {
  return state !== null && state.status !== 'pending';
}

/** Whether moving from `previous` to `next` may change the box's height. */
export function resizesHeight(
  previous: InlineTranscriptState | null,
  next: InlineTranscriptState | null,
): boolean {
  return !sameState(previous, next) && (occupiesHeight(previous) || occupiesHeight(next));
}

/** WhatsApp paints outgoing bubbles green in both themes; incoming ones are grey/white. */
export function isGreenish(color: string | null): boolean {
  if (color === null) return false;
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(color);
  if (match === null) return false;
  const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return g > r + 15 && g >= b;
}

/** WhatsApp toggles `body.dark`; fall back to the OS setting when it is absent. */
export function isDarkPage(doc: Document): boolean {
  const body = doc.body;
  if (body !== null) {
    if (body.classList.contains('dark')) return true;
    if (body.classList.contains('light')) return false;
  }
  const view = doc.defaultView;
  return view !== null && typeof view.matchMedia === 'function' && view.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** One parsed stylesheet per document, adopted by every note's shadow root. */
const sheets = new WeakMap<Document, CSSStyleSheet | null>();

function adoptStyle(doc: Document, root: ShadowRoot): void {
  let sheet = sheets.get(doc);
  if (sheet === undefined) {
    const Sheet = doc.defaultView?.CSSStyleSheet;
    if (Sheet !== undefined) {
      try {
        sheet = new Sheet();
        sheet.replaceSync(STYLE);
      } catch {
        sheet = null;
      }
    } else {
      sheet = null;
    }
    sheets.set(doc, sheet);
  }
  if (sheet !== null && 'adoptedStyleSheets' in root) {
    try {
      root.adoptedStyleSheets = [sheet];
      return;
    } catch {
      // Older engines expose the slot but reject constructed sheets.
    }
  }
  // Fallback: one parse per note, only on engines without constructable sheets.
  const style = doc.createElement('style');
  style.textContent = STYLE;
  root.append(style);
}

function element<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function action(doc: Document, className: string, label: string, ariaLabel?: string): HTMLButtonElement {
  const button = element(doc, 'button', className, label);
  button.type = 'button';
  if (ariaLabel !== undefined) button.setAttribute('aria-label', ariaLabel);
  // WhatsApp listens for clicks on the whole row; a button inside a bubble must
  // never also select the message or open media.
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  return button;
}

export interface InlineNoteOptions {
  readonly document: Document;
  readonly messageId: string;
  readonly fallback?: boolean;
  /** `auto` (default) follows WhatsApp's `body.dark` class. */
  readonly theme?: InlineNoteTheme;
  /** Known from the row metadata; omit to read it from the bubble (fallback). */
  readonly outgoing?: boolean;
  /** The user asked to transcribe this note through the inline UI. */
  readonly onRequest?: (messageId: string) => void;
  /** The user confirmed the fallback (play the note, mark it as listened). */
  readonly onFallbackConfirmed?: (messageId: string) => void;
  readonly onCopy?: (text: string) => void;
  /** The user expanded or collapsed this transcript. */
  readonly onExpandedChange?: (expanded: boolean, text: string) => void;
}

/**
 * The inline box for one voice note. Rendering is structural only: transcript
 * text is always assigned with `textContent`, never parsed as HTML.
 */
export class InlineNote {
  readonly host: HTMLElement;
  readonly messageId: string;

  private readonly doc: Document;
  private readonly options: InlineNoteOptions;
  private readonly root: ShadowRoot;
  private readonly container: HTMLElement;
  private readonly dock: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly confirmWrap: HTMLElement;
  private readonly confirmButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private readonly error: HTMLElement;
  private readonly errorMessage: HTMLElement;
  private readonly body: HTMLElement;
  private readonly textElement: HTMLElement;
  private readonly moreElement: HTMLButtonElement;
  private readonly footer: HTMLElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly copyStatus: HTMLElement;

  private state: InlineTranscriptState | null = null;
  private fallback: boolean;
  private awaitingConfirm = false;
  private expanded = false;
  private rendered = false;
  private directionResolved: boolean;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: InlineNoteOptions) {
    this.doc = options.document;
    this.options = options;
    this.messageId = options.messageId;
    this.fallback = options.fallback ?? false;

    const doc = options.document;
    this.host = doc.createElement(HOST_TAG);
    this.host.setAttribute('data-wa-transcribe', 'inline');
    // Theme and direction are known *before* insertion: the first frame is
    // already correct, with no microtask repaint and no style read when the row
    // metadata told us the direction.
    this.directionResolved = options.outgoing !== undefined;
    if (options.outgoing !== undefined) {
      this.host.dataset.direction = options.outgoing ? 'outgoing' : 'incoming';
    }
    this.host.dataset.theme = this.themeName();

    this.root = this.host.attachShadow({ mode: 'open' });
    adoptStyle(doc, this.root);

    this.container = element(doc, 'div', 'root');

    this.trigger = action(doc, 'trigger', 'Transcrever', 'Transcrever mensagem de voz');
    // The chip is icon-only and the free band around it is ~40px wide on an
    // incoming bubble (the label cannot grow without covering the time), so the
    // visible name is a native tooltip instead of an in-bubble label.
    this.trigger.title = 'Transcrever';
    this.trigger.addEventListener('click', () => this.onTriggerClick());

    this.status = element(doc, 'div', 'status');
    this.status.hidden = true;
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    const spinner = element(doc, 'span', 'spinner');
    spinner.setAttribute('aria-hidden', 'true');
    this.status.append(spinner, element(doc, 'span', '', 'Transcrevendo…'));

    this.dock = element(doc, 'div', 'dock');
    this.dock.append(this.trigger, this.status);

    this.confirmWrap = element(doc, 'div', 'confirmWrap');
    this.confirmWrap.hidden = true;
    const hint = element(doc, 'p', 'hint', FALLBACK_HINT);
    const confirmRow = element(doc, 'div', 'confirm');
    this.confirmButton = action(doc, '', 'Transcrever mesmo assim');
    this.cancelButton = action(doc, '', 'Cancelar');
    this.confirmButton.addEventListener('click', () => {
      this.awaitingConfirm = false;
      this.apply();
      this.options.onFallbackConfirmed?.(this.messageId);
    });
    this.cancelButton.addEventListener('click', () => {
      this.awaitingConfirm = false;
      this.apply();
      this.trigger.focus({ preventScroll: true });
    });
    this.confirmWrap.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      this.awaitingConfirm = false;
      this.apply();
      this.trigger.focus({ preventScroll: true });
    });
    confirmRow.append(this.confirmButton, this.cancelButton);
    this.confirmWrap.append(hint, confirmRow);

    this.error = element(doc, 'div', 'error');
    this.error.hidden = true;
    this.error.setAttribute('role', 'alert');
    this.errorMessage = element(doc, 'span', 'error__message');
    const retry = action(doc, '', 'Tentar novamente');
    retry.addEventListener('click', () => this.options.onRequest?.(this.messageId));
    this.error.append(this.errorMessage, retry);

    this.textElement = element(doc, 'div', 'text');
    this.body = element(doc, 'div', 'body');
    this.body.hidden = true;
    this.body.append(this.textElement);

    this.moreElement = action(doc, 'more', 'Mostrar mais');
    this.moreElement.hidden = true;
    this.moreElement.setAttribute('aria-expanded', 'false');
    this.moreElement.addEventListener('click', () => {
      this.setExpanded(!this.expanded);
      const current = this.state;
      if (current !== null && current.status === 'done') {
        this.options.onExpandedChange?.(this.expanded, current.text);
      }
    });

    this.copyButton = action(doc, 'copy', 'Copiar', 'Copiar transcrição');
    this.copyButton.addEventListener('click', () => {
      const current = this.state;
      if (current === null || current.status !== 'done') return;
      this.options.onCopy?.(current.text);
      this.showCopied();
    });
    this.copyStatus = element(doc, 'span', 'sr-only');
    this.copyStatus.setAttribute('role', 'status');
    this.copyStatus.setAttribute('aria-live', 'polite');
    this.footer = element(doc, 'div', 'footer');
    this.footer.hidden = true;
    this.footer.append(this.copyButton, this.copyStatus);

    this.container.append(this.dock, this.confirmWrap, this.error, this.body, this.moreElement, this.footer);
    this.root.append(this.container);
  }

  /** The state the box is painting; read by the layer to plan scroll work. */
  get currentState(): InlineTranscriptState | null {
    return this.state;
  }

  /** Whether the box currently occupies space in the message flow. */
  get occupiesHeight(): boolean {
    return occupiesHeight(this.state) || this.awaitingConfirm;
  }

  /** Whether replacing the state with `next` may change the box's height. */
  wouldResize(next: InlineTranscriptState | null): boolean {
    if (this.awaitingConfirm) return true;
    return resizesHeight(this.state, next);
  }

  /**
   * Puts the box inside `parent` (the bubble). Called once per row mount, not
   * per state change. The only style read in this class happens here, and only
   * when the row did not tell us the direction.
   */
  mount(parent: Element): void {
    if (this.host.parentElement !== parent) parent.append(this.host);
    if (!this.directionResolved) this.resolveDirection(parent);
  }

  /**
   * Applies a state. Idempotent: calling it with the same state a thousand times
   * touches nothing. Returns whether the box may have changed height, so the
   * layer can skip scroll sampling when it cannot have moved the list.
   */
  render(state: InlineTranscriptState | null, expanded: boolean): boolean {
    const previous = this.state;
    const firstPaint = !this.rendered;
    this.rendered = true;
    const wasConfirming = this.awaitingConfirm;

    if (!firstPaint && !wasConfirming && sameState(previous, state)) {
      this.state = state;
      if (expanded !== this.expanded) {
        this.expanded = expanded;
        this.applyExpansion();
      }
      return false;
    }

    const mayResize = occupiesHeight(previous) || occupiesHeight(state) || wasConfirming;
    this.state = state;
    this.expanded = expanded;
    this.awaitingConfirm = false;
    this.confirmWrap.hidden = true;
    this.resetCopy();
    this.apply();
    return mayResize;
  }

  setFallback(fallback: boolean): void {
    if (this.fallback === fallback) return;
    this.fallback = fallback;
    if (this.awaitingConfirm && !fallback) {
      this.awaitingConfirm = false;
      this.apply();
    }
  }

  /**
   * Opens the fallback confirmation for a click we held while the page modules
   * were still unknown. The user's click is preserved: no second click needed.
   */
  openFallbackConfirm(): void {
    if (this.state !== null || this.awaitingConfirm) return;
    this.fallback = true;
    this.awaitingConfirm = true;
    this.apply();
    this.confirmButton.focus({ preventScroll: true });
  }

  /** Re-reads the page theme (a `body.dark` toggle), without touching layout. */
  refreshTheme(): void {
    this.host.dataset.theme = this.themeName();
  }

  destroy(): void {
    this.clearCopiedTimer();
    this.host.remove();
  }

  private themeName(): 'light' | 'dark' {
    const override = this.options.theme;
    if (override !== undefined && override !== 'auto') return override;
    return isDarkPage(this.doc) ? 'dark' : 'light';
  }

  /** Last resort only: the row metadata is what normally tells us the direction. */
  private resolveDirection(parent: Element): void {
    const view = this.doc.defaultView;
    const color = view === null ? null : view.getComputedStyle(parent).backgroundColor;
    const outgoing =
      parent.closest('.message-out, [data-outgoing="true"]') !== null || isGreenish(color);
    this.host.dataset.direction = outgoing ? 'outgoing' : 'incoming';
    this.directionResolved = true;
  }

  private onTriggerClick(): void {
    if (this.state !== null && this.state.status === 'pending') return;
    if (this.fallback) {
      this.awaitingConfirm = true;
      this.apply();
      this.confirmButton.focus({ preventScroll: true });
      return;
    }
    this.options.onRequest?.(this.messageId);
  }

  private apply(): void {
    const state = this.state;
    const pending = state !== null && state.status === 'pending';
    const done = state !== null && state.status === 'done';
    const failed = state !== null && state.status === 'error';
    const confirming = this.awaitingConfirm;

    this.dock.hidden = done || failed || confirming;
    this.trigger.hidden = pending || confirming;
    this.status.hidden = !pending;
    this.body.hidden = !done;
    this.footer.hidden = !done;
    this.error.hidden = !failed;
    this.confirmWrap.hidden = !confirming;

    this.textElement.textContent = done ? state.text : '';
    this.errorMessage.textContent = failed ? `Não foi possível transcrever: ${state.message}` : '';
    this.moreElement.hidden = true;
    this.textElement.classList.remove('text--collapsed');
    if (done) this.applyExpansion();
  }

  private applyExpansion(): void {
    const state = this.state;
    const long = state !== null && state.status === 'done' && isLongTranscript(state.text);
    this.textElement.classList.toggle('text--collapsed', long && !this.expanded);
    this.moreElement.hidden = !long;
    this.moreElement.textContent = this.expanded ? 'Mostrar menos' : 'Mostrar mais';
    this.moreElement.setAttribute('aria-expanded', this.expanded ? 'true' : 'false');
  }

  private setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.applyExpansion();
  }

  private showCopied(): void {
    this.clearCopiedTimer();
    this.copyButton.textContent = 'Copiado';
    this.copyButton.dataset['copied'] = 'true';
    this.copyStatus.textContent = 'Transcrição copiada';
    this.copiedTimer = setTimeout(() => {
      this.copiedTimer = null;
      this.resetCopy();
    }, 2_000);
  }

  private resetCopy(): void {
    this.clearCopiedTimer();
    this.copyButton.textContent = 'Copiar';
    delete this.copyButton.dataset['copied'];
    this.copyStatus.textContent = '';
  }

  private clearCopiedTimer(): void {
    if (this.copiedTimer !== null) {
      clearTimeout(this.copiedTimer);
      this.copiedTimer = null;
    }
  }
}