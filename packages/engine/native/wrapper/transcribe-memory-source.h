// transcribe-memory-source.h - in-memory GGUF source for embedded builds.
//
// INTERNAL, C++17. Not part of the public ABI.
//
// Some platforms cannot mmap a model file and should not copy a 300+ MB
// GGUF into a virtual filesystem (Emscripten/MEMFS). For those builds the
// public transcribe_model_load_buffer() installs a non-owning MemorySource
// for the duration of the load. Every helper that would otherwise reopen
// the model by path (Loader::reopen_gguf, MappedFile, stream_tensor_data)
// consults memory_source() and reads from the same bytes instead.
//
// Lifetime: the buffer must hold the whole GGUF file and must stay alive
// and unmoved until the model is freed, because mapped tensors keep
// pointers into it. The source is thread-local: a load runs on one thread
// and the source is installed with ScopedMemorySource around it.

#pragma once

#include <cstddef>

namespace transcribe {

struct MemorySource {
    const void * data = nullptr;
    size_t       size = 0;
};

// Path spelling used internally while a memory source is installed. It is
// never passed to a filesystem call.
inline constexpr const char * kMemoryModelPath = "transcribe://memory-model";

inline thread_local const MemorySource * g_memory_source = nullptr;

inline const MemorySource * memory_source() noexcept {
    return g_memory_source;
}

// Install `source` for the current thread while the object is alive.
class ScopedMemorySource {
  public:
    explicit ScopedMemorySource(const MemorySource * source) noexcept : previous_(g_memory_source) {
        g_memory_source = source;
    }

    ~ScopedMemorySource() { g_memory_source = previous_; }

    ScopedMemorySource(const ScopedMemorySource &)             = delete;
    ScopedMemorySource & operator=(const ScopedMemorySource &) = delete;

  private:
    const MemorySource * previous_;
};

}  // namespace transcribe