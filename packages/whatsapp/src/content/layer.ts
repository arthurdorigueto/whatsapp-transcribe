/**
 * The inline transcript layer: keeps one `InlineNote` per voice-note message,
 * no matter how often WhatsApp mounts, unmounts or re-renders rows.
 *
 * Model
 * -----
 * 1. **State is external and complete.** The layer never owns transcript state;
 *    it asks `stateFor(messageId)` every time it paints. A row that mounts after
 *    a transcript was stored therefore renders its transcript on the first
 *    paint, with no round trip, no placeholder and no second layout pass.
 * 2. **Reconcile is cheap and idempotent.** `reconcile()` and `touch()` can run
 *    on every mutation batch. The happy path per row is: one attribute read
 *    (`data-id`), one `contains`, and `render()`, which compares the previous
 *    state and returns whether the box may have changed height.
 * 3. **The DOM is truth for "is my box still there".** React may drop the host
 *    without warning; `contains` notices and re-attaches in the same task, so
 *    the user never sees the box disappear for a frame.
 * 4. **Scroll work is proportional to the risk.** A write that cannot resize a
 *    row (mounting an idle chip, moving a note to pending, repainting the same
 *    transcript) skips scroll sampling entirely. Only writes that can change a
 *    row's height are bracketed by a scroll sample, and even then the browser's
 *    native anchoring is left to do the correction when it is active.
 * 5. **Anchoring is decided once per scroller.** Whether native scroll
 *    anchoring is usable is a property of the scroller (and its ancestors), not
 *    of every write, so it is detected once and cached. If native anchoring is
 *    active the layer never touches `scrollTop` for the reading position; it
 *    only keeps the list glued to the bottom when it was already pinned.
 */

import type { InlineTranscriptState, VoiceMessageRef } from '@whatsapp-transcribe/core';
import type { ChatIdentity } from '../page/idb';
import {
  audioRowFor,
  bubbleOf,
  dataIdOf,
  describeRow,
  isAudioRow,
  voiceRefFor,
  type AudioRow,
} from './dom';
import { InlineNote, isDarkPage, occupiesHeight } from './note';

/** How many expanded transcripts are remembered across row unmounts. */
const MAX_REMEMBERED_EXPANDED = 100;

/** Within this distance from the end of the list, the view counts as pinned. */
const BOTTOM_PIN_PX = 2;

/** Sub-pixel corrections are noise; below this, leave `scrollTop` alone. */
const MIN_SCROLL_CORRECTION_PX = 1;

export interface InlineLayerCallbacks {
  /** The complete state for a message, synchronously. `null` means "not transcribed yet". */
  readonly stateFor: (messageId: string) => InlineTranscriptState | null;
  readonly onRequest: (ref: VoiceMessageRef) => void;
  readonly onFallbackConfirmed: (ref: VoiceMessageRef) => void;
  readonly onCopy: (text: string) => void;
}

export interface InlineLayerOptions {
  readonly callbacks: InlineLayerCallbacks;
  /** The message list's scroll container. */
  readonly scroller?: () => HTMLElement | null;
  /**
   * Force the scroll-anchoring strategy. Omit to detect it once per scroller:
   * native anchoring is used when the engine supports it and neither the
   * scroller nor any of its ancestors sets `overflow-anchor: none`.
   */
  readonly nativeAnchoring?: boolean;
}

interface Binding {
  row: HTMLElement;
  ref: VoiceMessageRef;
  note: InlineNote;
}

interface AnchorSample {
  readonly anchor: HTMLElement | null;
  readonly offset: number;
  readonly pinned: boolean;
}

export class InlineLayer {
  private readonly doc: Document;
  private readonly options: InlineLayerOptions;
  private readonly bindings = new Map<string, Binding>();
  /**
   * Transcripts the user expanded, by message id. The text guards against a
   * transcript that changed since; a rebuilt row comes back expanded.
   */
  private readonly expanded = new Map<string, string>();
  /** Decided once per scroller (and once for the document). */
  private readonly anchoring = new WeakMap<Element, boolean>();
  private readonly bubbles = new WeakMap<HTMLElement, HTMLElement>();
  private documentAnchoring: boolean | null = null;
  private fallback: boolean;
  private chatId: string | null = null;
  private dark: boolean;
  private needsSort = false;

  constructor(doc: Document, options: InlineLayerOptions, fallback = false) {
    this.doc = doc;
    this.options = options;
    this.fallback = fallback;
    this.dark = isDarkPage(doc);
  }

  /**
   * Brings the layer in line with the rows WhatsApp currently has mounted.
   * Runs once per sync; the adapter calls it on start, on chat change and when
   * the message root appears. Everything else goes through `touch()`.
   */
  reconcile(rows: readonly AudioRow[], chat: ChatIdentity): void {
    this.setChat(chat);
    const seen = new Set(rows.map((row) => row.dataId));
    const mayResize = this.pendingResize(rows, seen);
    this.write(mayResize, () => {
      this.pruneBindings(seen);
      for (const row of rows) this.ensure(row, chat);
      this.paintAll();
    });
    this.needsSort = true;
  }

  /**
   * Handles rows that just appeared (a row mounted, or React swapped the node
   * under an existing `data-id`). Cheap: no document sweep, no pruning.
   */
  touch(element: HTMLElement, chat: ChatIdentity): boolean {
    this.setChat(chat);
    // The element may be a row, a bubble or the slider itself.
    const dataId = dataIdOf(element);
    if (dataId === null) return false;

    const existing = this.bindings.get(dataId);
    if (existing !== undefined && existing.row.isConnected) {
      // The common case: React re-rendered in place, or only touched children.
      // One `querySelector` guards against a row recycled for a text message;
      // no style read, no layout.
      if (!isAudioRow(existing.row)) {
        this.write(existing.note.occupiesHeight, () => this.drop(dataId));
        return false;
      }
      const row =
        existing.row.contains(element) || element.contains(existing.row)
          ? existing.row
          : (audioRowFor(element, dataId) ?? existing.row);
      const next = this.options.callbacks.stateFor(dataId);
      const mayResize =
        existing.note.host.isConnected || existing.note.occupiesHeight
          ? existing.note.wouldResize(next)
          : occupiesHeight(next);
      this.write(mayResize, () => {
        existing.row = row;
        this.attach(existing);
        this.paint(dataId);
      });
      this.needsSort = true;
      return true;
    }

    const row = audioRowFor(element, dataId);
    const described = row === null ? null : describeRow(row, chat.title ?? null, dataId);
    if (described === null) {
      // The row stopped being a voice note (or was reused for another message).
      this.write(existing?.note.occupiesHeight ?? false, () => this.drop(dataId));
      return false;
    }
    const next = this.options.callbacks.stateFor(dataId);
    const mayResize =
      existing === undefined
        ? occupiesHeight(next)
        : existing.note.wouldResize(next) || (!existing.note.host.isConnected && occupiesHeight(next));
    this.write(mayResize, () => {
      this.ensure(described, chat);
      this.paint(dataId);
    });
    this.needsSort = true;
    return true;
  }

  /** Drops notes whose row is gone or now carries another message. */
  prune(): void {
    const stale = this.staleBindings();
    if (stale.length === 0) return;
    const mayResize = stale.some(([, binding]) => binding.note.occupiesHeight);
    this.write(mayResize, () => {
      for (const [messageId] of stale) this.drop(messageId);
    });
  }

  /** Re-renders one message after its state changed in the adapter. */
  applyState(messageId: string): void {
    const binding = this.bindings.get(messageId);
    if (binding === undefined) return;
    const next = this.options.callbacks.stateFor(messageId);
    if (!binding.note.wouldResize(next)) {
      // Nothing can move: skip the scroll sample and the write bookkeeping.
      this.paint(messageId);
      return;
    }
    this.write(true, () => this.paint(messageId));
  }

  /** Re-renders everything whose state the adapter may have changed. */
  refresh(): void {
    if (this.bindings.size === 0) return;
    const mayResize = [...this.bindings.values()].some((binding) =>
      binding.note.wouldResize(this.options.callbacks.stateFor(binding.ref.messageId)),
    );
    this.write(mayResize, () => this.paintAll());
  }

  /** Voice refs for the mounted notes, in document order. */
  refs(): VoiceMessageRef[] {
    const list = [...this.bindings.values()];
    if (this.needsSort) {
      list.sort((left, right) => {
        const position = left.row.compareDocumentPosition(right.row);
        if ((position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return -1;
        if ((position & Node.DOCUMENT_POSITION_PRECEDING) !== 0) return 1;
        return 0;
      });
      this.needsSort = false;
    }
    return list.map((binding) => binding.ref);
  }

  /** Refreshes the page theme; no-op unless WhatsApp flipped `body.dark`. */
  syncTheme(): void {
    const dark = isDarkPage(this.doc);
    if (dark === this.dark) return;
    this.dark = dark;
    for (const binding of this.bindings.values()) binding.note.refreshTheme();
  }

  setFallback(fallback: boolean): void {
    if (this.fallback === fallback) return;
    this.fallback = fallback;
    for (const binding of this.bindings.values()) binding.note.setFallback(fallback);
  }

  /** Opens the fallback confirmation for one note (a held request, see the adapter). */
  openFallbackConfirm(messageId: string): void {
    this.bindings.get(messageId)?.note.openFallbackConfirm();
  }

  /** Forgets everything (the page navigated away or the layer is shutting down). */
  clear(): void {
    for (const binding of this.bindings.values()) binding.note.destroy();
    this.bindings.clear();
    this.expanded.clear();
    this.chatId = null;
  }

  destroy(): void {
    this.clear();
  }

  private setChat(chat: ChatIdentity): void {
    if (this.chatId === chat.chatId) return;
    // A different conversation: remembered expansions are meaningless there.
    this.expanded.clear();
    this.chatId = chat.chatId;
  }

  private ensure(row: AudioRow, chat: ChatIdentity): void {
    const ref = voiceRefFor(row, chat);
    const existing = this.bindings.get(row.dataId);
    if (existing !== undefined) {
      existing.row = row.row;
      existing.ref = ref;
      this.attach(existing);
      return;
    }
    const binding: Binding = { row: row.row, ref, note: this.createNote(row.dataId, ref) };
    this.bindings.set(row.dataId, binding);
    this.attach(binding);
  }

  private createNote(messageId: string, ref: VoiceMessageRef): InlineNote {
    // Callbacks read the current ref, which changes when React swaps the row.
    const refFor = (): VoiceMessageRef => this.bindings.get(messageId)?.ref ?? ref;
    return new InlineNote({
      document: this.doc,
      messageId,
      fallback: this.fallback,
      // Direction comes from WhatsApp's own row metadata, never from a style read.
      outgoing: ref.outgoing,
      onRequest: () => this.options.callbacks.onRequest(refFor()),
      onFallbackConfirmed: () => this.options.callbacks.onFallbackConfirmed(refFor()),
      onCopy: (text) => this.options.callbacks.onCopy(text),
      onExpandedChange: (expanded, text) => this.rememberExpanded(messageId, expanded, text),
    });
  }

  /**
   * Puts the host in the bubble, or notices that React threw it away. The happy
   * path is a single `contains()`: no style read, no layout.
   */
  private attach(binding: Binding): void {
    const host = binding.note.host;
    if (host.isConnected && binding.row.contains(host)) return;
    const target = this.bubbleFor(binding.row);
    if (host.parentElement !== target) binding.note.mount(target);
  }

  /**
   * `bubbleOf` reads the computed style of every ancestor between the slider
   * and the painted bubble: that is a forced style recalc per row mount, the
   * one place we cannot avoid it (the bubble is not addressable by class name).
   * Reuse the answer while the row still contains it: a React re-render that
   * drops our host but keeps the bubble costs nothing; a new bubble is found
   * again in the same task.
   */
  private bubbleFor(row: HTMLElement): HTMLElement {
    const cached = this.bubbles.get(row);
    if (cached !== undefined && row.contains(cached)) return cached;
    const found = bubbleOf(row) ?? row;
    this.bubbles.set(row, found);
    return found;
  }

  private paint(messageId: string): void {
    const binding = this.bindings.get(messageId);
    if (binding === undefined) return;
    this.paintBinding(binding);
  }

  private paintAll(): void {
    for (const binding of this.bindings.values()) this.paintBinding(binding);
  }

  private paintBinding(binding: Binding): void {
    const state = this.options.callbacks.stateFor(binding.ref.messageId);
    const expandedText = this.expanded.get(binding.ref.messageId);
    const expanded = expandedText !== undefined && expandedText === textOf(state);
    binding.note.render(state, expanded);
  }

  private rememberExpanded(messageId: string, expanded: boolean, text: string): void {
    if (!expanded) {
      this.expanded.delete(messageId);
      return;
    }
    this.expanded.delete(messageId);
    this.expanded.set(messageId, text);
    if (this.expanded.size > MAX_REMEMBERED_EXPANDED) {
      const oldest = this.expanded.keys().next();
      if (!oldest.done) this.expanded.delete(oldest.value);
    }
  }

  private drop(dataId: string): void {
    const binding = this.bindings.get(dataId);
    if (binding === undefined) return;
    binding.note.destroy();
    this.bindings.delete(dataId);
  }

  /** Bindings whose row is gone or now carries another message. */
  private staleBindings(): Array<[string, Binding]> {
    const stale: Array<[string, Binding]> = [];
    for (const entry of this.bindings) {
      const [messageId, binding] = entry;
      if (!binding.row.isConnected || dataIdOf(binding.row) !== messageId) stale.push(entry);
    }
    return stale;
  }

  /** Drops bindings for rows that are gone or now carry another message. */
  private pruneBindings(keep: ReadonlySet<string> | null): void {
    for (const [messageId, binding] of this.bindings) {
      if (keep !== null && !keep.has(messageId)) {
        binding.note.destroy();
        this.bindings.delete(messageId);
        continue;
      }
      if (!binding.row.isConnected || dataIdOf(binding.row) !== messageId) {
        binding.note.destroy();
        this.bindings.delete(messageId);
      }
    }
  }

  /**
   * Whether reconciling `rows`/`seen` against the current bindings can change
   * any row's height. Mounting an idle chip (or moving to pending) cannot, which
   * is the whole point of the zero-height dock.
   */
  private pendingResize(rows: readonly AudioRow[], seen: ReadonlySet<string>): boolean {
    for (const row of rows) {
      const binding = this.bindings.get(row.dataId);
      const next = this.options.callbacks.stateFor(row.dataId);
      if (binding === undefined) {
        if (occupiesHeight(next)) return true;
        continue;
      }
      if (!binding.note.host.isConnected) {
        if (occupiesHeight(next) || binding.note.occupiesHeight) return true;
        continue;
      }
      if (binding.note.wouldResize(next)) return true;
    }
    for (const [messageId, binding] of this.bindings) {
      const stale = !seen.has(messageId) || !binding.row.isConnected;
      if (stale && binding.note.occupiesHeight) return true;
    }
    return false;
  }

  /** Whether native scroll anchoring is active for `scroller` (cached). */
  private nativeAnchoringFor(scroller: HTMLElement | null): boolean {
    const forced = this.options.nativeAnchoring;
    if (forced !== undefined) return forced;
    const view = this.doc.defaultView;
    if (view === null) return false;
    const css = view.CSS as typeof CSS | undefined;
    if (css === undefined || typeof css.supports !== 'function') return false;
    if (!css.supports('overflow-anchor', 'auto')) return false;

    if (scroller === null) {
      this.documentAnchoring ??= this.chainAllowsAnchoring(view, [this.doc.body, this.doc.documentElement]);
      return this.documentAnchoring;
    }
    const cached = this.anchoring.get(scroller);
    if (cached !== undefined) return cached;
    const chain: Element[] = [];
    for (let node: Element | null = scroller; node !== null; node = node.parentElement) chain.push(node);
    const value = this.chainAllowsAnchoring(view, chain);
    this.anchoring.set(scroller, value);
    return value;
  }

  private chainAllowsAnchoring(view: Window, chain: readonly (Element | null)[]): boolean {
    for (const node of chain) {
      if (node === null) continue;
      if (view.getComputedStyle(node).overflowAnchor === 'none') return false;
    }
    return true;
  }

  /**
   * Runs DOM writes, and only pays for scroll bookkeeping when the writes can
   * resize a row. When they can: one anchor sample before, the browser does the
   * correction if native anchoring is on, otherwise one `scrollTop` delta.
   */
  private write(mayResize: boolean, work: () => void): void {
    const scroller = this.options.scroller?.() ?? null;
    if (scroller === null || !mayResize) {
      work();
      return;
    }
    const before = this.sample(scroller);
    if (before === null) {
      work();
      return;
    }
    try {
      work();
    } finally {
      this.settle(scroller, before);
    }
  }

  private sample(scroller: HTMLElement): AnchorSample | null {
    const rect = scroller.getBoundingClientRect();
    if (rect.height === 0) return null;
    const pinned =
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= BOTTOM_PIN_PX;
    const anchor = this.anchorAt(scroller, rect);
    return {
      anchor,
      offset: anchor === null ? 0 : anchor.getBoundingClientRect().top - rect.top,
      pinned,
    };
  }

  /**
   * The element the user is reading at, in O(1) when hit testing exists. The
   * fallback loop is for engines without `elementFromPoint` (jsdom).
   */
  private anchorAt(scroller: HTMLElement, rect: DOMRect): HTMLElement | null {
    const view = this.doc.defaultView;
    const hit = view?.document.elementFromPoint?.(rect.left + 6, rect.top + 2);
    const fromHit = hit?.closest?.<HTMLElement>('[data-id]') ?? null;
    if (fromHit !== null && scroller.contains(fromHit)) return fromHit;
    for (const candidate of this.doc.querySelectorAll<HTMLElement>('[data-id]')) {
      if (!scroller.contains(candidate)) continue;
      if (candidate.getBoundingClientRect().bottom > rect.top) return candidate;
    }
    return null;
  }

  private settle(scroller: HTMLElement, before: AnchorSample): void {
    const max = scroller.scrollHeight - scroller.clientHeight;
    if (before.pinned) {
      // The user was reading the newest message; keep them there.
      if (max - scroller.scrollTop > MIN_SCROLL_CORRECTION_PX) scroller.scrollTop = max;
      return;
    }
    // Native anchoring already kept the reading position: correcting again is
    // what made the list feel like it fought the user.
    if (before.anchor === null || this.nativeAnchoringFor(scroller)) return;
    const rect = scroller.getBoundingClientRect();
    const drift = before.anchor.getBoundingClientRect().top - rect.top - before.offset;
    if (Math.abs(drift) < MIN_SCROLL_CORRECTION_PX) return;
    scroller.scrollTop += drift;
  }
}

function textOf(state: InlineTranscriptState | null): string {
  return state !== null && state.status === 'done' ? state.text : '';
}