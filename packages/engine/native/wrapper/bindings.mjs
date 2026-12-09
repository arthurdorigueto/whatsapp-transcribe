// JS bindings for the transcribe-wasm wrapper (packages/engine/native).
//
// Besides hiding the raw pointer plumbing, this file is where the "model is
// held only once" promise is kept for streaming loads: model bytes go straight
// into the wasm heap (Node file reads or fetch body chunks), never staged in a
// multi-hundred-MB JS ArrayBuffer first. The ArrayBuffer fallback for small
// models or un-sized responses needs both copies during the transfer.
//
// Usage:
//   import createTranscribe from './transcribe.mjs';
//   import { TranscribeWasm } from './bindings.mjs';
//   const wasm = new TranscribeWasm(await createTranscribe());
//   const model = wasm.loadModelFromFile('/path/model.gguf');
//   const session = wasm.createSession(model, { threads: 1 });
//   const result = wasm.transcribe(session, float32Pcm16k, { language: 'pt' });
//   wasm.freeSession(session); wasm.freeModel(model);

const STATUS_OK = 0;

function statusText(module, code) {
  return module.UTF8ToString(module._tw_status_string(code));
}

export class TranscribeWasm {
  constructor(module) {
    this.module = module;
    this._status = module._malloc(4);
    // Keep logs on the console by default; comment out for a silent engine.
    module._tw_log_to_stderr();
  }

  get version() {
    return this.module.UTF8ToString(this.module._tw_version());
  }

  _alloc(bytes, what) {
    if (!this._status) throw new Error('engine already disposed');
    const ptr = this.module._malloc(bytes);
    if (!ptr) throw new Error(`out of wasm memory allocating ${bytes} bytes for ${what}`);
    return ptr;
  }

  _check(code, what) {
    if (!this._status) throw new Error('engine already disposed');
    if (code !== STATUS_OK) {
      throw new Error(`${what} failed: ${code} (${statusText(this.module, code)})`);
    }
  }

  // Allocate a model-sized buffer in wasm memory. The caller (Node or browser)
  // then fills it incrementally; no second copy of the model is created.
  allocModelBuffer(byteLength) {
    const ptr = this.module._tw_model_buffer_alloc(byteLength);
    if (!ptr) throw new Error(`could not allocate ${byteLength} bytes in wasm memory`);
    return ptr;
  }

  // After the bytes are in place: parse the GGUF in place and map tensors onto
  // this buffer. On success the engine owns `ptr` (freed by freeModel); on
  // failure the caller still owns it.
  finishModelLoad(ptr, byteLength) {
    const model = this.module._tw_model_load_buffer(ptr, byteLength, this._status);
    const status = this.module.getValue(this._status, 'i32');
    if (!model || status !== STATUS_OK) {
      this.module._tw_model_buffer_free(ptr);
      throw new Error(`model load failed: ${status} (${statusText(this.module, status)})`);
    }
    return model;
  }

  // Copies one JS buffer into wasm memory. Prefer the file/URL streaming
  // methods for large models; this path needs both copies at once.
  loadModelFromArrayBuffer(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let ptr = this.allocModelBuffer(bytes.byteLength);
    try {
      new Uint8Array(this.module.HEAPU8.buffer, ptr, bytes.byteLength).set(bytes);
      const handedOff = ptr;
      ptr = 0;
      // finishModelLoad frees the buffer itself if parsing fails.
      return this.finishModelLoad(handedOff, bytes.byteLength);
    } finally {
      if (ptr) this.module._tw_model_buffer_free(ptr);
    }
  }

  // Node: read the file in 8 MiB chunks directly into the wasm heap. The only
  // copies are the kernel's read into wasm memory; JS never holds the file.
  async loadModelFromFile(path, chunkBytes = 8 << 20) {
    const fs = await import('node:fs');
    const fd = fs.openSync(path, 'r');
    let ptr = 0;
    let loaded = false;
    try {
      const size = fs.fstatSync(fd).size;
      ptr = this.allocModelBuffer(size);
      let off = 0;
      while (off < size) {
        const n = Math.min(chunkBytes, size - off);
        const view = Buffer.from(this.module.HEAPU8.buffer, ptr + off, n);
        const got = fs.readSync(fd, view, 0, n, off);
        if (got <= 0) throw new Error(`short read at ${off}/${size}`);
        off += got;
      }
      const handedOff = ptr;
      ptr = 0;
      loaded = true;
      return this.finishModelLoad(handedOff, size);
    } finally {
      fs.closeSync(fd);
      if (ptr && !loaded) this.module._tw_model_buffer_free(ptr);
    }
  }

  // Browser: stream response chunks into wasm memory. Works with a normal
  // same-origin asset served with Content-Length, or with OPFS/IndexedDB blob.
  // A compressed response has no useful byte count, so it falls back to one
  // ArrayBuffer copy (and therefore needs both copies at once).
  async loadModelFromUrl(url, { onProgress } = {}) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`fetch ${url}: HTTP ${response.status}`);
    const total = Number(response.headers.get('content-length') || 0);
    const encoded = response.headers.get('content-encoding');
    if (!total || encoded || !response.body) {
      return this.loadModelFromArrayBuffer(await response.arrayBuffer());
    }
    if (total > 4 * 1024 * 1024 * 1024) throw new Error(`model too large for wasm: ${total} bytes`);
    let ptr = this.allocModelBuffer(total);
    let reader;
    let off = 0;
    try {
      reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;
        if (off + value.byteLength > total) throw new Error('model response longer than Content-Length');
        new Uint8Array(this.module.HEAPU8.buffer, ptr + off, value.byteLength).set(value);
        off += value.byteLength;
        onProgress?.(off, total);
      }
      if (off !== total) throw new Error(`model truncated: got ${off} of ${total} bytes`);
      const handedOff = ptr;
      ptr = 0;
      return this.finishModelLoad(handedOff, off);
    } catch (err) {
      if (reader) await reader.cancel().catch(() => {});
      throw err;
    } finally {
      if (ptr) this.module._tw_model_buffer_free(ptr);
    }
  }

  // Browser: read a File/Blob (e.g. straight from OPFS) in chunks into wasm
  // memory. `blob.stream()` reads lazily from disk, so the only full copy is
  // the one inside the wasm heap.
  async loadModelFromBlob(blob, { onProgress } = {}) {
    const total = blob.size;
    if (!total) throw new Error('empty model blob');
    if (total > 4 * 1024 * 1024 * 1024) throw new Error(`model too large for wasm: ${total} bytes`);
    let ptr = this.allocModelBuffer(total);
    const reader = blob.stream().getReader();
    let off = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (off + value.byteLength > total) throw new Error('model blob longer than its size');
        new Uint8Array(this.module.HEAPU8.buffer, ptr + off, value.byteLength).set(value);
        off += value.byteLength;
        onProgress?.(off, total);
      }
      if (off !== total) throw new Error(`model blob truncated: got ${off} of ${total} bytes`);
      const handedOff = ptr;
      ptr = 0;
      return this.finishModelLoad(handedOff, off);
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      if (ptr) this.module._tw_model_buffer_free(ptr);
    }
  }

  modelInfo(model) {
    const m = this.module;
    return {
      arch: m.UTF8ToString(m._tw_model_arch(model)),
      variant: m.UTF8ToString(m._tw_model_variant(model)),
      languageCount: m._tw_model_n_languages(model),
      nativeSampleRate: m._tw_model_native_sample_rate(model),
      maxAudioMs: m._tw_model_max_audio_ms(model),
    };
  }

  freeModel(model) {
    this.module._tw_model_free(model);
  }

  dispose() {
    if (!this._status) return;
    this.module._free(this._status);
    this._status = 0;
  }

  createSession(model, { threads = 1 } = {}) {
    if (!this._status) throw new Error('engine already disposed');
    const maxThreads = this.module._tw_max_threads ? this.module._tw_max_threads() : threads;
    const effective = Math.max(1, Math.min(threads, maxThreads));
    const ptr = this.module._tw_session_create(model, effective, this._status);
    this._check(this.module.getValue(this._status, 'i32'), 'session create');
    return { ptr, threads: effective };
  }

  freeSession(session) {
    this.module._tw_session_free(session?.ptr ?? session);
  }

  // pcm: Float32Array, mono, 16 kHz. Returns text + segments + timings.
  transcribe(session, pcm, { language = '', timestamps = 1, diarize = 0 } = {}) {
    const m = this.module;
    if (!(pcm instanceof Float32Array)) throw new TypeError('pcm must be a Float32Array');
    const s = session?.ptr ?? session;
    let pcmPtr = 0;
    let langPtr = 0;
    try {
      pcmPtr = this._alloc(pcm.byteLength, 'PCM');
      new Uint8Array(m.HEAPU8.buffer, pcmPtr, pcm.byteLength).set(
        new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
      );

      if (language) {
        const encoded = new TextEncoder().encode(language);
        langPtr = this._alloc(encoded.length + 1, 'language');
        m.HEAPU8.set(encoded, langPtr);
        m.HEAPU8[langPtr + encoded.length] = 0;
      }

      const status = m._tw_transcribe(s, pcmPtr, pcm.length, langPtr, timestamps, diarize);
      this._check(status, 'transcribe');

      const timingsPtr = this._alloc(16, 'timings');
      let timings;
      try {
        this._check(m._tw_get_timings(s, timingsPtr, timingsPtr + 4, timingsPtr + 8, timingsPtr + 12), 'timings');
        const t = new Float32Array(m.HEAPF32.buffer, timingsPtr, 4);
        timings = { loadMs: t[0], melMs: t[1], encodeMs: t[2], decodeMs: t[3] };
      } finally {
        m._free(timingsPtr);
      }

      const text = m.UTF8ToString(m._tw_text(s));
      const rawText = m.UTF8ToString(m._tw_raw_text(s));
      const detectedLanguage = m.UTF8ToString(m._tw_detected_language(s));
      const returnedTimestamps = m._tw_returned_timestamps(s);

      const n = m._tw_n_segments(s);
      const t0 = this._alloc(8, 'segment start');
      const t1 = this._alloc(8, 'segment end');
      const textPtr = this._alloc(4, 'segment text');
      const speaker = this._alloc(4, 'segment speaker');
      const segments = [];
      try {
        for (let i = 0; i < n; i++) {
          if (!m._tw_get_segment(s, i, t0, t1, textPtr, speaker)) continue;
          segments.push({
            t0Ms: Number(m.getValue(t0, 'i64')),
            t1Ms: Number(m.getValue(t1, 'i64')),
            text: m.UTF8ToString(m.getValue(textPtr, 'i32')),
            speakerId: m.getValue(speaker, 'i32'),
          });
        }
      } finally {
        m._free(t0);
        m._free(t1);
        m._free(textPtr);
        m._free(speaker);
      }
      return { text, rawText, detectedLanguage, returnedTimestamps, segments, timings };
    } finally {
      m._free(pcmPtr);
      if (langPtr) m._free(langPtr);
    }
  }
}