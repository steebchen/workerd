#pragma once

#include <kj/async-io.h>
#include <kj/refcount.h>

#include <atomic>

namespace workerd {

kj::Own<kj::AsyncIoStream> newNullIoStream();
kj::Own<kj::AsyncInputStream> newNullInputStream();
kj::Own<kj::AsyncOutputStream> newNullOutputStream();

// Get a shared global null output stream (singleton, thread-safe)
kj::AsyncOutputStream& getGlobalNullOutputStream();

// When maybeBacking is provided, it is held onto by the MemoryInputStream
// using a kj::Rc<...> so that teeing the stream can share ownership of
// the backing storage without the need for any additional buffering. If
// the backing storage is not provided, then optimized teeing of the stream
// will not be supported and the implementation will return a kj::none from
// tryTee().
kj::Own<kj::AsyncInputStream> newMemoryInputStream(
    kj::ArrayPtr<const kj::byte>, kj::Maybe<kj::Own<void>> maybeBacking = kj::none);
kj::Own<kj::AsyncInputStream> newMemoryInputStream(
    kj::StringPtr, kj::Maybe<kj::Own<void>> maybeBacking = kj::none);

// An InputStream that can be disconnected.
class NeuterableInputStream: public kj::AsyncInputStream, public kj::Refcounted {
 public:
  virtual void neuter(kj::Exception ex) = 0;
};

class NeuterableIoStream: public kj::AsyncIoStream, public kj::Refcounted {
 public:
  virtual void neuter(kj::Exception ex) = 0;
};

// Until kj::AsyncOutputStream has an end() method of its own... We
// provide this subclass that adds it.
class EndableAsyncOutputStream: public kj::AsyncOutputStream {
 public:
  // By default, end() is a no-op. Subclasses may override.
  virtual kj::Promise<void> end() {
    co_return;
  }
};

kj::Own<NeuterableInputStream> newNeuterableInputStream(kj::AsyncInputStream&);
kj::Rc<NeuterableIoStream> newNeuterableIoStream(kj::AsyncIoStream&);

// How many bytes the branches of tees hold because they have not been read yet. Each branch has a
// copy of its own.
class TeeBufferCount final: public kj::AtomicRefcounted {
 public:
  uint64_t get() const {
    return bytes.load(std::memory_order_relaxed);
  }
  void add(uint64_t amount) const {
    bytes.fetch_add(amount, std::memory_order_relaxed);
  }
  void subtract(uint64_t amount) const {
    bytes.fetch_sub(amount, std::memory_order_relaxed);
  }

 private:
  mutable std::atomic<uint64_t> bytes = 0;
};

// Like kj::newTee(), but adds what the branches buffer to `count`. Nothing is counted if `input` can
// be teed without buffering.
kj::Tee newCountedTee(
    kj::Own<kj::AsyncInputStream> input, uint64_t limit, kj::Arc<const TeeBufferCount> count);

}  // namespace workerd
