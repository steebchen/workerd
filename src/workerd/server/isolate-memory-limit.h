// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#pragma once

#include <workerd/jsg/jsg.h>

#include <v8-isolate.h>

#include <kj/async.h>
#include <kj/function.h>
#include <kj/one-of.h>
#include <kj/refcount.h>
#include <kj/string.h>
#include <kj/time.h>

#include <atomic>

namespace workerd::server {

// The error that every request of a Worker gets once the Worker reached its memory limit: "Worker
// exceeded memory limit." (outcome `exceededMemory`).
kj::Exception memoryLimitExceeded(kj::StringPtr message = "Worker exceeded memory limit."_kj);

// The memory limit of one isolate, shared by its IsolateLimitEnforcer, the LimitEnforcer of each of
// its requests and the Worker Loader that owns it.
//
// V8 ends the process when a heap is full, unless a near-heap-limit callback raises the limit. With
// a limit set, the callback grants headroom once, so that the allocation V8 is working on succeeds,
// and terminates JavaScript. From then on the isolate is condemned: JavaScript is terminated as soon
// as it is entered, onExceeded() rejects, and the owner is told to let go of it.
//
// V8 runs the callbacks on whichever thread holds the isolate lock, so what they touch is atomic.
// settle(), onExceeded() and setOnStopped() belong to the thread that created the object.
class IsolateMemoryLimit final: public kj::Refcounted {
 public:
  // `label` identifies the Worker in log lines. No `limit` only logs whose heap was full before V8
  // ends the process.
  IsolateMemoryLimit(kj::String label, kj::Maybe<size_t> limit);
  ~IsolateMemoryLimit() noexcept(false);
  KJ_DISALLOW_COPY_AND_MOVE(IsolateMemoryLimit);

  kj::StringPtr getLabel() const {
    return label;
  }
  kj::Maybe<size_t> getLimit() const {
    return limit;
  }

  // Applies the limit to an isolate about to be created, and watches it once it exists. This object
  // must outlive the isolate.
  v8::Isolate::CreateParams getCreateParams() const;
  void watch(v8::Isolate* isolate);

  // Once true, stays true.
  bool isExceeded() const {
    return exceeded.load(std::memory_order_acquire);
  }

  // Rejects with memoryLimitExceeded() once the limit was exceeded and settle() was called.
  kj::Promise<void> onExceeded();

  // Called once by settle() after the limit was exceeded, possibly while the isolate is locked.
  void setOnStopped(kj::Function<void()> callback) {
    onStopped = kj::mv(callback);
  }
  void clearOnStopped() {
    onStopped = kj::none;
  }

  // Bracket JavaScript that runs for a request. The isolate must be locked.
  void enterJs(v8::Isolate* isolate);
  void leaveJs(v8::Isolate* isolate);

  // Scope for IsolateLimitEnforcer::enterStartupJs() and friends: when the limit was exceeded by
  // the time it is dropped, `limitErrorOrTime` holds the error.
  kj::Own<void> enterStartup(
      jsg::Lock& lock, kj::OneOf<kj::Exception, kj::Duration>& limitErrorOrTime);

  // Clears a termination that no JavaScript has seen, so it cannot hit whatever runs next on the
  // isolate. The isolate must be locked.
  void clearPendingTermination(v8::Isolate* isolate);

  // Condemns the isolate from the outside, for memory that V8's heap limit does not cover.
  void stop(kj::StringPtr cause, size_t memoryUsage);

  // Tells requests and the owner about a limit that was exceeded since the last call.
  void settle();

  // Heap in use when the last full garbage collection ended, or none before the first one.
  kj::Maybe<size_t> getHeapAfterFullGc() const;
  uint getFullGcCount() const {
    return fullGcCount.load(std::memory_order_acquire);
  }

 private:
  const kj::String label;
  const kj::Maybe<size_t> limit;

  std::atomic<bool> exceeded = false;
  std::atomic<bool> terminationRequested = false;
  std::atomic<size_t> heapAfterFullGc = 0;
  std::atomic<uint> fullGcCount = 0;
  // Guarded by the isolate lock.
  uint raises = 0;

  bool settled = false;
  kj::ForkedPromise<void> exceededPromise;
  kj::Own<kj::PromiseFulfiller<void>> exceededFulfiller;
  kj::Maybe<kj::Function<void()>> onStopped;

  IsolateMemoryLimit(kj::String label, kj::Maybe<size_t> limit, kj::PromiseFulfillerPair<void> paf);

  void terminate(v8::Isolate* isolate);
  size_t nearHeapLimit(v8::Isolate* isolate, size_t currentLimit);
  void fullGcDone(v8::Isolate* isolate);
};

}  // namespace workerd::server
