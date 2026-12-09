/**
 * Fallback capture path: observe the page's own blob creation and audio
 * playback instead of resolving WhatsApp modules.
 *
 * The probe showed no `<audio>` element in the DOM, so the useful signals are
 * `URL.createObjectURL(blob)` (WhatsApp builds the voice note blob before
 * playback) and `HTMLMediaElement.prototype.play` (the actual user gesture).
 * `AudioContext.decodeAudioData` is a last resort when the page decodes the
 * bytes without ever creating an object URL.
 *
 * This module is only ever armed from an explicit user action on one audio
 * bubble. It never observes a chat dump, never plays unprompted and pauses and
 * mutes whatever it had to start.
 */

interface BlobEntry {
  readonly blob: Blob;
  readonly createdAt: number;
}

interface HookState {
  readonly blobs: Map<string, BlobEntry>;
  decoded: Array<{ bytes: ArrayBuffer; createdAt: number }>;
  armed: { readonly resolve: (value: CapturedAudio | null) => void; timer: ReturnType<typeof setTimeout> } | null;
  installed: boolean;
}

export interface CapturedAudio {
  readonly bytes: ArrayBuffer;
  readonly mimeType: string;
  readonly blob: Blob | null;
  readonly source: 'object-url' | 'decoded' | 'media-element';
}

type UnknownRecord = Record<string, unknown>;

const BLOB_TTL_MS = 120_000;
const MAX_TRACKED_BLOBS = 40;
const MAX_DECODED = 2;

const states = new WeakMap<Window, HookState>();

function stateFor(win: Window): HookState {
  let state = states.get(win);
  if (state === undefined) {
    state = { blobs: new Map(), decoded: [], armed: null, installed: false };
    states.set(win, state);
  }
  return state;
}

function prune(state: HookState, now: number): void {
  for (const [url, entry] of state.blobs) {
    if (now - entry.createdAt > BLOB_TTL_MS) state.blobs.delete(url);
  }
  while (state.blobs.size > MAX_TRACKED_BLOBS) {
    const oldest = state.blobs.keys().next();
    if (oldest.done === true) break;
    state.blobs.delete(oldest.value);
  }
  state.decoded = state.decoded.filter((entry) => now - entry.createdAt <= BLOB_TTL_MS).slice(-MAX_DECODED);
}

function readBlob(win: Window, blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const Ctor = (win as Window & { FileReader?: typeof FileReader }).FileReader;
    if (Ctor === undefined) {
      reject(new Error('blob_reader_unavailable'));
      return;
    }
    const reader = new Ctor();
    reader.onerror = () => reject(new Error('blob_read_failed'));
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('blob_read_failed'));
    };
    reader.readAsArrayBuffer(blob);
  });
}

function settle(state: HookState, value: CapturedAudio | null): void {
  const armed = state.armed;
  if (armed === null) return;
  state.armed = null;
  clearTimeout(armed.timer);
  armed.resolve(value);
}

async function settleWithBlob(win: Window, state: HookState, blob: Blob, source: CapturedAudio['source']): Promise<void> {
  if (state.armed === null) return;
  try {
    const bytes = await readBlob(win, blob);
    settle(state, { bytes, mimeType: blob.type.length > 0 ? blob.type : 'audio/ogg', blob, source });
  } catch {
    settle(state, null);
  }
}

/** Returns a still-tracked blob for a URL, if the hooks saw it. */
export function readCachedBlob(win: Window, url: string): Blob | null {
  installBlobHook(win);
  const entry = stateFor(win).blobs.get(url);
  if (entry === undefined) return null;
  if (Date.now() - entry.createdAt > BLOB_TTL_MS) {
    stateFor(win).blobs.delete(url);
    return null;
  }
  return entry.blob;
}

/** Installs the hooks once per window. Safe to call repeatedly. */
export function installBlobHook(win: Window): void {
  const state = stateFor(win);
  if (state.installed) return;
  state.installed = true;

  const urlApi = (win as Window & { URL?: typeof URL }).URL;
  if (urlApi !== undefined) {
    const originalCreate = urlApi.createObjectURL;
    if (typeof originalCreate === 'function') {
      urlApi.createObjectURL = function patchedCreateObjectURL(object: Blob | MediaSource): string {
        const url = originalCreate.call(urlApi, object);
        if (object instanceof Object && typeof (object as Blob).size === 'number') {
          const blob = object as Blob;
          state.blobs.set(url, { blob, createdAt: Date.now() });
        }
        prune(state, Date.now());
        return url;
      };
    }
    const originalRevoke = urlApi.revokeObjectURL;
    if (typeof originalRevoke === 'function') {
      urlApi.revokeObjectURL = function patchedRevokeObjectURL(url: string): void {
        state.blobs.delete(url);
        originalRevoke.call(urlApi, url);
      };
    }
  }

  const mediaProto = (win as Window & { HTMLMediaElement?: typeof HTMLMediaElement }).HTMLMediaElement?.prototype;
  if (mediaProto !== undefined) {
    const originalPlay = mediaProto.play;
    if (typeof originalPlay === 'function') {
      mediaProto.play = function patchedPlay(this: HTMLMediaElement): Promise<void> {
        const result = originalPlay.call(this);
        if (state.armed !== null) {
          try {
            this.muted = true;
            this.pause();
          } catch {
            // ignore
          }
          const src = this.currentSrc.length > 0 ? this.currentSrc : this.src;
          const entry = state.blobs.get(src);
          if (entry !== undefined) {
            void settleWithBlob(win, state, entry.blob, 'object-url');
          }
        }
        return result;
      };
    }
  }

  const audioContextCtor = (win as unknown as UnknownRecord)['AudioContext'];
  const proto =
    typeof audioContextCtor === 'function'
      ? (audioContextCtor as { prototype?: UnknownRecord }).prototype
      : undefined;
  if (proto !== undefined) {
    const originalDecode = proto['decodeAudioData'];
    if (typeof originalDecode === 'function') {
      const original = originalDecode as (
        this: unknown,
        buffer: ArrayBuffer,
        ...rest: readonly unknown[]
      ) => Promise<AudioBuffer>;
      proto['decodeAudioData'] = function patchedDecode(
        this: unknown,
        buffer: ArrayBuffer,
        ...rest: readonly unknown[]
      ): Promise<AudioBuffer> {
        if (state.armed !== null && buffer instanceof ArrayBuffer && buffer.byteLength <= 64 * 1024 * 1024) {
          try {
            state.decoded.push({ bytes: buffer.slice(0), createdAt: Date.now() });
            state.decoded = state.decoded.slice(-MAX_DECODED);
          } catch {
            // ignore
          }
        }
        return original.call(this, buffer, ...rest);
      };
    }
  }
}

const PLAY_LABEL_PATTERN = /play|reproduzir|tocar|ouvir|escuta/i;

function findPlayControl(scope: ParentNode): HTMLElement | null {
  const candidates = scope.querySelectorAll<HTMLElement>('button, [role="button"]');
  for (const candidate of candidates) {
    const label = `${candidate.getAttribute('aria-label') ?? ''} ${candidate.getAttribute('title') ?? ''}`;
    if (PLAY_LABEL_PATTERN.test(label)) return candidate;
  }
  return null;
}

/**
 * Captures one voice note, only in response to a user gesture. It clicks the
 * row's own play control once, with the hook armed; the patched `play`
 * immediately mutes and pauses, so the audio is marked as played but nothing
 * is heard.
 */
export async function captureAudioForRow(
  win: Window,
  row: HTMLElement,
  options: { readonly timeoutMs: number },
): Promise<CapturedAudio | null> {
  installBlobHook(win);
  const state = stateFor(win);
  if (state.armed !== null) return null;

  const control = findPlayControl(row);
  if (control === null) return null;

  const capture = new Promise<CapturedAudio | null>((resolve) => {
    const timer = setTimeout(() => settle(state, null), options.timeoutMs);
    state.armed = { resolve, timer };
  });

  try {
    control.click();
  } catch {
    settle(state, null);
  }

  const result = await capture;
  if (result !== null) return result;

  const now = Date.now();
  const recent = [...state.blobs.values()].filter((entry) => now - entry.createdAt < BLOB_TTL_MS).pop();
  if (recent !== undefined) {
    try {
      const bytes = await readBlob(win, recent.blob);
      return {
        bytes,
        mimeType: recent.blob.type.length > 0 ? recent.blob.type : 'audio/ogg',
        blob: recent.blob,
        source: 'object-url',
      };
    } catch {
      // fall through to decoded buffers
    }
  }
  const decoded = state.decoded[state.decoded.length - 1];
  if (decoded !== undefined) {
    return { bytes: decoded.bytes, mimeType: 'audio/ogg', blob: null, source: 'decoded' };
  }
  return null;
}
