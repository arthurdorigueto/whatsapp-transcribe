/**
 * Reconciles the inline UI with WhatsApp's virtualised message list.
 *
 * React reuses and replaces row nodes on every scroll, so bindings are keyed by
 * `data-id` and re-attached whenever the DOM node changes. State lives in the
 * adapter, not in the node, so a remounted row gets the last known transcript.
 */

import type { InlineTranscriptState, VoiceMessageRef } from '@whatsapp-transcribe/core';
import type { ChatIdentity } from '../page/idb';
import { voiceRefFor, type AudioRow } from './dom';
import { InlineTranscriptUi } from './ui';

export interface RowUiCallbacks {
  readonly onRequest: (ref: VoiceMessageRef, dataId: string) => void;
  readonly onFallbackConfirmed: (ref: VoiceMessageRef, dataId: string) => void;
  readonly onCopy: (text: string) => void;
  readonly stateFor: (messageId: string) => InlineTranscriptState | null;
}

interface Binding {
  row: HTMLElement;
  ref: VoiceMessageRef;
  ui: InlineTranscriptUi;
}

/** How many expanded transcripts are remembered while rows scroll away and back. */
const MAX_REMEMBERED_EXPANDED = 100;

/** Nearest painted, rounded ancestor of the voice note's slider, if any. */
export function bubbleOf(row: HTMLElement): HTMLElement | null {
  const view = row.ownerDocument.defaultView;
  if (view === null) return null;
  let node: HTMLElement | null = row.querySelector<HTMLElement>('[role="slider"]');
  while (node !== null && node !== row) {
    const style = view.getComputedStyle(node);
    const painted = style.backgroundColor !== '' && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
    // Bubbles with a tail have one square corner, so look at all four.
    const rounded = [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomRightRadius,
      style.borderBottomLeftRadius,
    ].some((radius) => parseFloat(radius) >= 6);
    if (painted && rounded) return node;
    node = node.parentElement;
  }
  return null;
}

export class InlineUiController {
  private readonly bindings = new Map<string, Binding>();
  private readonly doc: Document;
  private readonly callbacks: RowUiCallbacks;
  private fallback: boolean;
  /**
   * Transcripts the user expanded, by message id (the text guards against a
   * changed transcript). WhatsApp throws rows away when they scroll out of view,
   * and the rebuilt row would otherwise come back collapsed. Bounded, and
   * dropped when the open chat changes.
   */
  private readonly expanded = new Map<string, string>();
  private expandedChatId: string | null = null;

  constructor(doc: Document, callbacks: RowUiCallbacks, fallback: boolean) {
    this.doc = doc;
    this.callbacks = callbacks;
    this.fallback = fallback;
  }

  private rememberExpanded(messageId: string, expanded: boolean, text: string): void {
    if (!expanded) {
      if (this.expanded.get(messageId) === text) this.expanded.delete(messageId);
      return;
    }
    this.expanded.delete(messageId);
    this.expanded.set(messageId, text);
    // Oldest entries go first once the memory is full.
    while (this.expanded.size > MAX_REMEMBERED_EXPANDED) {
      const oldest = this.expanded.keys().next().value;
      if (oldest === undefined) break;
      this.expanded.delete(oldest);
    }
  }

  setFallback(fallback: boolean): void {
    this.fallback = fallback;
    for (const binding of this.bindings.values()) binding.ui.setFallback(fallback);
  }

  /**
   * Mounts/updates the UI for the given rows and returns their refs in document
   * order. Bindings for rows that disappeared are dropped (their state remains
   * in the adapter).
   */
  sync(chat: ChatIdentity, rows: readonly AudioRow[]): VoiceMessageRef[] {
    const seen = new Set<string>();
    const refs: VoiceMessageRef[] = [];
    if (this.expandedChatId !== chat.chatId) {
      this.expandedChatId = chat.chatId;
      this.expanded.clear();
    }

    for (const audioRow of rows) {
      const ref = voiceRefFor(audioRow, chat);
      seen.add(audioRow.dataId);
      refs.push(ref);

      const existing = this.bindings.get(audioRow.dataId);
      if (existing !== undefined) {
        existing.ref = ref;
        existing.ui.syncAppearance();
        if (existing.row !== audioRow.row || !audioRow.row.contains(existing.ui.host) || existing.ui.host.parentElement !== (bubbleOf(audioRow.row) ?? audioRow.row)) {
          this.attach(existing.ui, audioRow.row);
          existing.row = audioRow.row;
        }
        continue;
      }

      const ui = new InlineTranscriptUi({
        document: this.doc,
        fallback: this.fallback,
        onRequest: () => {
          const binding = this.bindings.get(audioRow.dataId);
          if (binding !== undefined) this.callbacks.onRequest(binding.ref, audioRow.dataId);
        },
        onCopy: this.callbacks.onCopy,
        wasExpanded: (text) => this.expanded.get(ref.messageId) === text,
        onExpandedChange: (expanded, text) => this.rememberExpanded(ref.messageId, expanded, text),
      });
      ui.bindConfirmation(
        () => {
          const binding = this.bindings.get(audioRow.dataId);
          if (binding !== undefined) this.callbacks.onFallbackConfirmed(binding.ref, audioRow.dataId);
        },
        () => {
          // Cancelled: nothing was played and nothing will be captured.
        },
      );
      ui.setState(this.callbacks.stateFor(ref.messageId));
      this.attach(ui, audioRow.row);
      this.bindings.set(audioRow.dataId, { row: audioRow.row, ref, ui });
    }

    for (const [dataId, binding] of this.bindings) {
      if (!seen.has(dataId)) {
        binding.ui.destroy();
        this.bindings.delete(dataId);
      }
    }

    return refs;
  }

  /**
   * The UI lives inside the message bubble, under the audio controls, so it
   * reads as part of the message. The bubble is the nearest ancestor of the
   * seek slider that has its own background and rounded corners; if WhatsApp
   * changes its markup we fall back to appending to the row.
   */
  private attach(ui: InlineTranscriptUi, row: HTMLElement): void {
    const target = bubbleOf(row) ?? row;
    if (ui.host.parentElement !== target) target.appendChild(ui.host);
    ui.syncAppearance();
  }

  setState(dataId: string, state: InlineTranscriptState | null): void {
    const binding = this.bindings.get(dataId);
    if (binding !== undefined) binding.ui.setState(state);
  }

  setStateByMessageId(messageId: string, state: InlineTranscriptState | null): void {
    for (const [dataId, binding] of this.bindings) {
      if (binding.ref.messageId === messageId || dataId === messageId) binding.ui.setState(state);
    }
  }

  clear(dataId: string): void {
    this.setState(dataId, null);
  }

  /** Refreshes every mounted UI from the adapter's state map. */
  refreshStates(): void {
    for (const binding of this.bindings.values()) {
      binding.ui.setState(this.callbacks.stateFor(binding.ref.messageId));
    }
  }

  destroy(): void {
    for (const binding of this.bindings.values()) binding.ui.destroy();
    this.bindings.clear();
  }
}
