// transcribe_wasm.cpp - small C wrapper around transcribe.cpp for WebAssembly.
//
// The public C API is already flat and pointer-based, but a JS caller still
// has to know a dozen init functions and struct sizes. This wrapper narrows
// that to the five calls an extension needs (load, create session, run, read
// text/segments, free) and keeps the model bytes in one place.
//
// Memory model on the wasm side (the important part):
//   - JS allocates ONE aligned buffer with tw_model_buffer_alloc(), streams
//     the .gguf into it through the wasm heap, and passes the pointer to
//     tw_model_load_buffer().
//   - transcribe_model_load_buffer() parses the GGUF in place and the CPU
//     backend maps every tensor onto that buffer (host-pointer buffer), so
//     the weights are never copied. On success the wrapper owns the buffer
//     and frees it after transcribe_model_free(); on failure the caller
//     still owns it.
//   - The session allocates its own graph/workspace; the 319 MB model is
//     held once.
//
// Build: build.sh copies this file into the checkout and compiles it at link
// time (it is not part of libtranscribe.a). It also builds natively, which is
// how the API and the audio path were tested first.

#include "transcribe.h"

#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <string>

#if defined(__EMSCRIPTEN__)
#    include <emscripten/emscripten.h>
#    define TW_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#    define TW_EXPORT
#endif

namespace {

struct TwModel {
    transcribe_model * model   = nullptr;
    void *             buffer  = nullptr;  // GGUF bytes owned by the model
    bool               owns_buf = false;
};

struct TwSession {
    transcribe_session * session = nullptr;
    TwModel *            owner   = nullptr;
};

void tw_log(transcribe_log_level level, const char * msg, void * /*userdata*/) {
    const char * tag = "info";
    switch (level) {
        case TRANSCRIBE_LOG_LEVEL_ERROR:
            tag = "error";
            break;
        case TRANSCRIBE_LOG_LEVEL_WARN:
            tag = "warn";
            break;
        case TRANSCRIBE_LOG_LEVEL_DEBUG:
            tag = "debug";
            break;
        default:
            break;
    }
    std::fprintf(stderr, "[transcribe %s] %s\n", tag, msg != nullptr ? msg : "");
}

TwModel * wrap_loaded(transcribe_model * model, void * buffer, bool owns_buffer, int * status) {
    if (status != nullptr) {
        *status = TRANSCRIBE_OK;
    }
    if (model == nullptr) {
        return nullptr;
    }
    TwModel * out = new (std::nothrow) TwModel();
    if (out == nullptr) {
        transcribe_model_free(model);
        if (status != nullptr) {
            *status = TRANSCRIBE_ERR_OOM;
        }
        return nullptr;
    }
    out->model    = model;
    out->buffer   = buffer;
    out->owns_buf = owns_buffer;
    return out;
}

}  // namespace

extern "C" {

// ---------------------------------------------------------------------------
// Build/identity
// ---------------------------------------------------------------------------

TW_EXPORT const char * tw_version(void) {
    return transcribe_version();
}

TW_EXPORT const char * tw_status_string(int status) {
    return transcribe_status_string(status);
}

TW_EXPORT void tw_log_to_stderr(void) {
    transcribe_log_set(tw_log, nullptr);
}

// ---------------------------------------------------------------------------
// Model buffer allocation
// ---------------------------------------------------------------------------

// GGUF tensor data is 32-byte aligned inside the file; the CPU host-pointer
// buffer requires its base to be 32-byte aligned too. malloc() is only 16 on
// wasm32, which would silently push every tensor onto the copy path, so the
// buffer is allocated with 64-byte alignment.
TW_EXPORT void * tw_model_buffer_alloc(size_t size) {
#if defined(_WIN32)
    return _aligned_malloc(size, 64);
#else
    void * p = nullptr;
    if (posix_memalign(&p, 64, size) != 0) {
        return nullptr;
    }
    return p;
#endif
}

TW_EXPORT void tw_model_buffer_free(void * ptr) {
    if (ptr == nullptr) {
        return;
    }
#if defined(_WIN32)
    _aligned_free(ptr);
#else
    std::free(ptr);
#endif
}

// ---------------------------------------------------------------------------
// Model lifecycle
// ---------------------------------------------------------------------------

// Load a GGUF from wasm memory. Takes ownership of `data` on success (freed
// by tw_model_free); on failure the caller keeps it.
TW_EXPORT TwModel * tw_model_load_buffer(void * data, size_t size, int * status) {
    if (status != nullptr) {
        *status = TRANSCRIBE_ERR_INVALID_ARG;
    }
    if (data == nullptr || size < 4) {
        return nullptr;
    }
    transcribe_model * model = nullptr;
    const transcribe_status st = transcribe_model_load_buffer(data, size, nullptr, &model);
    if (status != nullptr) {
        *status = st;
    }
    if (st != TRANSCRIBE_OK) {
        return nullptr;
    }
    if (model == nullptr) {
        if (status != nullptr) {
            *status = TRANSCRIBE_ERR_BACKEND;
        }
        return nullptr;
    }
    return wrap_loaded(model, data, true, status);
}

// Native/testing entry point: load from a filesystem path (no buffer owned).
TW_EXPORT TwModel * tw_model_load_file(const char * path, int * status) {
    if (status != nullptr) {
        *status = TRANSCRIBE_ERR_INVALID_ARG;
    }
    if (path == nullptr) {
        return nullptr;
    }
    transcribe_model * model = nullptr;
    const transcribe_status st = transcribe_model_load_file(path, nullptr, &model);
    if (status != nullptr) {
        *status = st;
    }
    if (st != TRANSCRIBE_OK) {
        return nullptr;
    }
    if (model == nullptr) {
        if (status != nullptr) {
            *status = TRANSCRIBE_ERR_BACKEND;
        }
        return nullptr;
    }
    return wrap_loaded(model, nullptr, false, status);
}

TW_EXPORT void tw_model_free(TwModel * m) {
    if (m == nullptr) {
        return;
    }
    transcribe_model_free(m->model);
    m->model = nullptr;
    if (m->owns_buf) {
        tw_model_buffer_free(m->buffer);
    }
    delete m;
}

TW_EXPORT const char * tw_model_arch(const TwModel * m) {
    return m != nullptr ? transcribe_model_arch_string(m->model) : "";
}

TW_EXPORT const char * tw_model_variant(const TwModel * m) {
    return m != nullptr ? transcribe_model_variant_string(m->model) : "";
}

TW_EXPORT int tw_model_n_languages(const TwModel * m) {
    if (m == nullptr) {
        return 0;
    }
    transcribe_capabilities caps;
    transcribe_capabilities_init(&caps);
    if (transcribe_model_get_capabilities(m->model, &caps) != TRANSCRIBE_OK) {
        return 0;
    }
    return caps.n_languages;
}

TW_EXPORT const char * tw_model_language(const TwModel * m, int index) {
    if (m == nullptr || index < 0) {
        return "";
    }
    transcribe_capabilities caps;
    transcribe_capabilities_init(&caps);
    if (transcribe_model_get_capabilities(m->model, &caps) != TRANSCRIBE_OK || index >= caps.n_languages ||
        caps.languages == nullptr || caps.languages[index] == nullptr) {
        return "";
    }
    return caps.languages[index];
}

TW_EXPORT int tw_model_native_sample_rate(const TwModel * m) {
    if (m == nullptr) {
        return 0;
    }
    transcribe_capabilities caps;
    transcribe_capabilities_init(&caps);
    if (transcribe_model_get_capabilities(m->model, &caps) != TRANSCRIBE_OK) {
        return 0;
    }
    return caps.native_sample_rate;
}

TW_EXPORT int tw_model_max_audio_ms(const TwModel * m) {
    if (m == nullptr) {
        return 0;
    }
    transcribe_capabilities caps;
    transcribe_capabilities_init(&caps);
    if (transcribe_model_get_capabilities(m->model, &caps) != TRANSCRIBE_OK) {
        return 0;
    }
    return caps.max_audio_ms;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

TW_EXPORT int tw_max_threads() {
#if defined(__EMSCRIPTEN__) && !defined(__EMSCRIPTEN_PTHREADS__)
    return 1;
#else
    return 64;
#endif
}

TW_EXPORT TwSession * tw_session_create(TwModel * m, int n_threads, int * status) {
    if (status != nullptr) {
        *status = TRANSCRIBE_ERR_INVALID_ARG;
    }
    if (m == nullptr || m->model == nullptr) {
        return nullptr;
    }
    transcribe_session_params params;
    transcribe_session_params_init(&params);
    params.n_threads = n_threads > 0 ? n_threads : 1;
#if defined(__EMSCRIPTEN__) && !defined(__EMSCRIPTEN_PTHREADS__)
    // The single-threaded module has no thread runtime; ignore a larger request
    // instead of failing at run time.
    params.n_threads = 1;
#endif

    transcribe_session * session = nullptr;
    const transcribe_status st = transcribe_session_init(m->model, &params, &session);
    if (status != nullptr) {
        *status = st;
    }
    if (st != TRANSCRIBE_OK) {
        return nullptr;
    }
    if (session == nullptr) {
        if (status != nullptr) {
            *status = TRANSCRIBE_ERR_BACKEND;
        }
        return nullptr;
    }
    TwSession * out = new (std::nothrow) TwSession();
    if (out == nullptr) {
        transcribe_session_free(session);
        if (status != nullptr) {
            *status = TRANSCRIBE_ERR_OOM;
        }
        return nullptr;
    }
    out->session = session;
    out->owner   = m;
    return out;
}

TW_EXPORT void tw_session_free(TwSession * s) {
    if (s == nullptr) {
        return;
    }
    transcribe_session_free(s->session);
    delete s;
}

// ---------------------------------------------------------------------------
// Transcription
// ---------------------------------------------------------------------------

// pcm: Float32 mono 16 kHz, n_samples samples. language: ISO code or NULL/""
// for autodetect. timestamps: transcribe_timestamp_kind (0=NONE,1=AUTO,...).
// Returns a transcribe_status; on OK the text/segment accessors are valid
// until the next tw_transcribe()/tw_session_free().
TW_EXPORT int tw_transcribe(TwSession * s, const float * pcm, int n_samples, const char * language, int timestamps,
                            int diarize) {
    if (s == nullptr || s->session == nullptr || pcm == nullptr || n_samples <= 0) {
        return TRANSCRIBE_ERR_INVALID_ARG;
    }
    transcribe_run_params params;
    transcribe_run_params_init(&params);
    params.task       = TRANSCRIBE_TASK_TRANSCRIBE;
    params.timestamps = static_cast<transcribe_timestamp_kind>(timestamps);
    params.language   = (language != nullptr && language[0] != '\0') ? language : nullptr;
    if (diarize != 0) {
        params.diarize = TRANSCRIBE_DIARIZE_MODE_ON;
    }
    return transcribe_run(s->session, pcm, n_samples, &params);
}

TW_EXPORT const char * tw_text(const TwSession * s) {
    return s != nullptr ? transcribe_full_text(s->session) : "";
}

TW_EXPORT const char * tw_raw_text(const TwSession * s) {
    return s != nullptr ? transcribe_raw_text(s->session) : "";
}

TW_EXPORT const char * tw_detected_language(const TwSession * s) {
    return s != nullptr ? transcribe_detected_language(s->session) : "";
}

TW_EXPORT int tw_returned_timestamps(const TwSession * s) {
    return s != nullptr ? static_cast<int>(transcribe_returned_timestamp_kind(s->session)) : 0;
}

TW_EXPORT int tw_n_segments(const TwSession * s) {
    return s != nullptr ? transcribe_n_segments(s->session) : 0;
}

// Copy one segment out. Returns 0 when `index` is out of range, 1 otherwise.
// `text` receives a session-owned pointer (valid until the next run/free).
TW_EXPORT int tw_get_segment(const TwSession * s, int index, int64_t * t0_ms, int64_t * t1_ms, const char ** text,
                             int32_t * speaker_id) {
    if (s == nullptr || index < 0) {
        return 0;
    }
    transcribe_segment seg;
    transcribe_segment_init(&seg);
    if (transcribe_get_segment(s->session, index, &seg) != TRANSCRIBE_OK) {
        return 0;
    }
    if (t0_ms != nullptr) {
        *t0_ms = seg.t0_ms;
    }
    if (t1_ms != nullptr) {
        *t1_ms = seg.t1_ms;
    }
    if (text != nullptr) {
        *text = seg.text;
    }
    if (speaker_id != nullptr) {
        *speaker_id = seg.speaker_id;
    }
    return 1;
}

TW_EXPORT int tw_get_timings(const TwSession * s, float * load_ms, float * mel_ms, float * encode_ms,
                             float * decode_ms) {
    if (s == nullptr) {
        return TRANSCRIBE_ERR_INVALID_ARG;
    }
    transcribe_timings t;
    transcribe_timings_init(&t);
    const transcribe_status st = transcribe_get_timings(s->session, &t);
    if (st != TRANSCRIBE_OK) {
        return st;
    }
    if (load_ms != nullptr) {
        *load_ms = t.load_ms;
    }
    if (mel_ms != nullptr) {
        *mel_ms = t.mel_ms;
    }
    if (encode_ms != nullptr) {
        *encode_ms = t.encode_ms;
    }
    if (decode_ms != nullptr) {
        *decode_ms = t.decode_ms;
    }
    return TRANSCRIBE_OK;
}

}  // extern "C"