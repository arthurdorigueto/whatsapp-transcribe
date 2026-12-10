/**
 * WhatsApp Web integration contract.
 *
 * `@whatsapp-transcribe/whatsapp` owns every DOM detail (selectors, React
 * internals, how the encoded audio is obtained, inline rendering). The content
 * script owns the flow: it asks the adapter for voice notes and audio, sends the
 * audio to the background, then hands the transcript back to the adapter for
 * rendering.
 *
 * The adapter must not call `browser.runtime` or the engine.
 */

import type { LanguageCode, ModelId } from '../types';

export interface VoiceMessageRef {
  /** WhatsApp chat id (JID), e.g. `5511999999999@c.us`. */
  readonly chatId: string;
  /** Stable id of the message inside the chat. */
  readonly messageId: string;
  readonly chatTitle: string | null;
  /**
   * Display name of whoever sent the voice note, as WhatsApp shows it (the
   * contact name in a 1:1 chat, the participant name in a group). `null` when
   * the DOM does not expose it — the UI then falls back to its own label.
   */
  readonly senderName: string | null;
  /**
   * ISO-8601 timestamp of when the voice note was sent, taken from the bubble's
   * metadata (`data-pre-plain-text` or the equivalent). `null` when unknown, so
   * every consumer must handle it.
   */
  readonly sentAt: string | null;
  readonly durationMs: number | null;
  /** `true` when the message was sent by the account owner. */
  readonly outgoing: boolean;
}

/** Metadata of the conversation currently open in the tab. */
export interface ChatSummary {
  readonly chatId: string;
  readonly title: string | null;
  readonly isGroup: boolean;
}

/** Progress of {@link WhatsAppAdapter.enumerateVoiceMessages}. */
export interface ChatEnumerationProgress {
  readonly chatId: string;
  /** Bubbles inspected so far, including non-audio ones. */
  readonly messagesScanned: number;
  readonly voiceMessagesFound: number;
  /** `true` once the oldest message of the chat has been reached. */
  readonly reachedStart: boolean;
}

export interface ChatEnumerationOptions {
  /** Stop after this many voice notes. Defaults to unlimited. */
  readonly maxVoiceMessages?: number;
  /** Safety bound on scroll steps, so a broken selector cannot loop forever. */
  readonly maxScrollSteps?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: ChatEnumerationProgress) => void;
}

export interface ChatEnumerationResult {
  readonly chatId: string;
  readonly chatTitle: string | null;
  /** Voice notes in chat order, newest first (the order WhatsApp renders). */
  readonly messages: readonly VoiceMessageRef[];
  /** `true` when a limit (not the start of the chat) ended the walk. */
  readonly truncated: boolean;
  /** `true` when the walk reached the first message of the conversation. */
  readonly reachedStart: boolean;
}

/**
 * One entry of {@link WhatsAppAdapter.listChats}. Read from the web client's own
 * chat collection, so it works without opening or switching any conversation.
 */
export interface ChatListEntry {
  /** WhatsApp chat id (JID); opaque to everything outside the adapter. */
  readonly chatId: string;
  /** Display name, only so the extension UI can label a group. Never logged. */
  readonly title: string | null;
  readonly isGroup: boolean;
  /** Last activity of the chat, epoch milliseconds (`0` when unknown). */
  readonly lastActivityMs: number;
}

export interface ListChatsOptions {
  /** Only chats with activity at or after this epoch (ms). */
  readonly sinceMs?: number;
  /** Cap on returned chats (newest first). */
  readonly limit?: number;
}

export interface ScanChatOptions {
  /** Voice notes sent before this epoch (ms) are not needed. */
  readonly sinceMs: number;
  /** Stop after this many voice notes. */
  readonly maxVoiceMessages?: number;
  readonly signal?: AbortSignal;
}

export type InlineTranscriptState =
  | { readonly status: 'pending' }
  | { readonly status: 'error'; readonly message: string }
  | {
      readonly status: 'done';
      readonly text: string;
      readonly language: LanguageCode | null;
      readonly modelId: ModelId;
      readonly createdAt: string;
    };

export interface WhatsAppAdapterOptions {
  /** Defaults to `document`; injectable for tests. */
  readonly document?: Document;
  /** Called for every voice note discovered (including already known ones). */
  readonly onVoiceMessages?: (messages: readonly VoiceMessageRef[]) => void;
  /** Called when a voice note becomes visible in the open chat. */
  readonly onVoiceMessageVisible?: (message: VoiceMessageRef) => void;
  /** Called when the user switches conversations (or closes the chat). */
  readonly onChatChanged?: (chat: ChatSummary | null) => void;
  /**
   * Called when the user asks to transcribe a voice note through the inline UI
   * (the "Transcrever" button, or an explicit retry after an error).
   *
   * The adapter owns the button: the content script cannot see DOM nodes inside
   * its shadow root, so this callback is the only way the user's request reaches
   * the flow that uploads the audio. The adapter renders the pending state
   * before calling it and expects `renderTranscript`/`clearTranscript` to update
   * the box once the request finishes or fails.
   *
   * In the DOM + blob-hook fallback the adapter may first show a confirmation
   * that playing the note marks it as listened; the callback only fires after
   * that explicit confirmation.
   */
  readonly onTranscribeRequested?: (message: VoiceMessageRef) => void;
  /**
   * Reads a transcript that already exists for a message (stored history), by
   * message id. The adapter calls it every time it renders a note, including
   * the first paint of a row that just mounted, so a reopened conversation
   * shows its transcripts without a round trip.
   *
   * Message ids are unique per account, so no chat id is needed: the lookup
   * must work even before the adapter knows which chat is open.
   */
  readonly storedTranscript?: (messageId: string) => InlineTranscriptState | null;
  /**
   * Timing knobs. Defaults are tuned for WhatsApp Web; tests override them to
   * keep debounce and scroll settling short.
   */
  readonly timing?: AdapterTiming;
}

export interface AdapterTiming {
  /** Debounce for mutation-triggered rescans. Defaults to 200 ms. */
  readonly scanDebounceMs?: number;
  /** How long to wait for the message list to settle after a scroll. Defaults to 400 ms. */
  readonly scrollSettleMs?: number;
  /** Per-request timeout for the page bridge. Defaults to 20 s. */
  readonly bridgeRequestTimeoutMs?: number;
  /** How long the fallback waits for a blob after pressing play. Defaults to 15 s. */
  readonly captureTimeoutMs?: number;
}

export interface WhatsAppAdapter {
  start(): void;
  stop(): void;
  /** Conversation currently open, or `null` on the chat list. */
  currentChat(): ChatSummary | null;
  /** All voice notes currently mounted in the DOM, in document order. */
  listVoiceMessages(): readonly VoiceMessageRef[];
  /**
   * Walks the open chat back to its oldest message, mounting history as it
   * scrolls, and returns every voice note it found. This is what makes
   * "transcribe the whole conversation" possible: `listVoiceMessages` only ever
   * sees what is mounted.
   *
   * Contract:
   *  - no audio is read here, only metadata;
   *  - the returned refs stay usable with {@link readAudio} after their bubbles
   *    are unmounted again;
   *  - `signal` aborts the walk and resolves with what was collected so far
   *    (`truncated: true`), it must not reject;
   *  - it restores the scroll position when it finishes.
   */
  enumerateVoiceMessages(options?: ChatEnumerationOptions): Promise<ChatEnumerationResult>;
  /**
   * Lists the chats of the account (groups and individual chats, never status,
   * broadcast lists or channels), newest activity first. Reads the web client's
   * local data only. Rejects with `unsupported_audio` when the page modules are
   * not available (DOM fallback), since the DOM cannot list chats that are not
   * on screen.
   */
  listChats(options?: ListChatsOptions): Promise<readonly ChatListEntry[]>;
  /**
   * Voice notes of *any* chat sent since `sinceMs`, newest first, read from the
   * local message database. It does not open the chat, scroll or touch the UI.
   * Rejects like {@link listChats} when the page modules are missing.
   */
  scanChat(chat: ChatListEntry, options: ScanChatOptions): Promise<readonly VoiceMessageRef[]>;
  /**
   * Reads the encoded audio (OGG/Opus) of a voice note, working for any ref the
   * adapter produced, mounted or not. Must reject with `unsupported_audio` when
   * the bytes are unavailable (deleted media, video note, expired).
   *
   * How the bytes are obtained is the adapter's business: the mounted
   * `<audio>`/blob URL, the page's blob store, or the web client's download
   * action. Nothing outside this package may rely on blob URLs existing.
   */
  readAudio(message: VoiceMessageRef): Promise<Blob>;
  /** Renders or updates the inline transcript under the voice note bubble. */
  renderTranscript(message: VoiceMessageRef, transcript: InlineTranscriptState): void;
  /** Removes the inline transcript and any pending indicator. */
  clearTranscript(message: VoiceMessageRef): void;
  /** Maps a transcript record (e.g. from history) onto its message, if mounted. */
  findMessage(chatId: string, messageId: string): VoiceMessageRef | null;
}

/** Implemented by `@whatsapp-transcribe/whatsapp`. */
export type WhatsAppAdapterFactory = (options?: WhatsAppAdapterOptions) => WhatsAppAdapter;