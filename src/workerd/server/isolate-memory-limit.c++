// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#include "isolate-memory-limit.h"

#include <workerd/jsg/exception.h>
#include <workerd/util/exception.h>

#include <v8-callbacks.h>
#include <v8-statistics.h>

#include <kj/debug.h>

namespace workerd::server {

namespace {

// How far the callback raises V8's heap limit. V8 gives up when an allocation still does not fit, so
// this covers the largest single object V8 allocates on its heap (about 1 GiB) plus what running
// code allocates until it notices the termination. The memory is only used if the Worker allocates
// it, and is freed with the isolate.
constexpr size_t HEAP_HEADROOM = 1088ull << 20;

// Code that V8 cannot interrupt, such as a long-running built-in, may use up the headroom. Past this
// many raises the process is in danger, and V8 is left to end it.
constexpr uint MAX_RAISES = 2;

// External memory includes buffers that V8 has found unreachable and not freed yet, at most about
// as much as is in use. Beyond this multiple of the limit the memory is really in use.
constexpr size_t EXTERNAL_LIMIT_FACTOR = 2;

size_t getUsedHeap(v8::Isolate* isolate) {
  v8::HeapStatistics stats;
  isolate->GetHeapStatistics(&stats);
  return stats.used_heap_size();
}

}  // namespace

kj::Exception memoryLimitExceeded(kj::StringPtr message) {
  auto exception = JSG_KJ_EXCEPTION(OVERLOADED, Error, message);
  exception.setDetail(MEMORY_LIMIT_DETAIL_ID, kj::heapArray<kj::byte>(0));
  return exception;
}

IsolateMemoryLimit::IsolateMemoryLimit(kj::String label, kj::Maybe<size_t> limit)
    : IsolateMemoryLimit(kj::mv(label), limit, kj::newPromiseAndFulfiller<void>()) {}

IsolateMemoryLimit::IsolateMemoryLimit(
    kj::String label, kj::Maybe<size_t> limit, kj::PromiseFulfillerPair<void> paf)
    : label(kj::mv(label)),
      limit(limit),
      exceededPromise(paf.promise.fork()),
      exceededFulfiller(kj::mv(paf.fulfiller)) {}

IsolateMemoryLimit::~IsolateMemoryLimit() noexcept(false) {}

v8::Isolate::CreateParams IsolateMemoryLimit::getCreateParams() const {
  v8::Isolate::CreateParams params;
  KJ_IF_SOME(l, limit) {
    params.constraints.set_max_old_generation_size_in_bytes(l);
  }
  return params;
}

void IsolateMemoryLimit::watch(v8::Isolate* isolate) {
  isolate->AddNearHeapLimitCallback(
      [](void* data, size_t currentLimit, size_t initialLimit) noexcept -> size_t {
    // V8 only calls this for the isolate that is allocating, which is the current one.
    return reinterpret_cast<IsolateMemoryLimit*>(data)->nearHeapLimit(
        v8::Isolate::GetCurrent(), currentLimit);
  }, this);
  isolate->AddGCEpilogueCallback(
      [](v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags flags, void* data) noexcept {
    reinterpret_cast<IsolateMemoryLimit*>(data)->fullGcDone(isolate);
  }, this, v8::GCType::kGCTypeMarkSweepCompact);
}

kj::Promise<void> IsolateMemoryLimit::onExceeded() {
  return exceededPromise.addBranch();
}

void IsolateMemoryLimit::enterJs(v8::Isolate* isolate) {
  if (isExceeded()) terminate(isolate);
}

void IsolateMemoryLimit::leaveJs(v8::Isolate* isolate) {
  if (terminationRequested.exchange(false)) {
    // If JavaScript returned before V8 noticed the request, the termination is still pending and
    // would hit whatever runs next on this isolate.
    isolate->CancelTerminateExecution();
  }
  settle();
}

kj::Own<void> IsolateMemoryLimit::enterStartup(
    jsg::Lock& lock, kj::OneOf<kj::Exception, kj::Duration>& limitErrorOrTime) {
  enterJs(lock.v8Isolate);
  return kj::heap(
      kj::defer([self = addRefToThis(), isolate = lock.v8Isolate, &limitErrorOrTime]() mutable {
    self->clearPendingTermination(isolate);
    if (self->isExceeded()) {
      limitErrorOrTime = memoryLimitExceeded();
      self->settle();
    }
  }));
}

void IsolateMemoryLimit::clearPendingTermination(v8::Isolate* isolate) {
  // A termination that V8 is already unwinding is left for the caller to observe through its
  // v8::TryCatch; V8 clears it once no JavaScript is left on the stack.
  if (terminationRequested.exchange(false) && !isolate->IsExecutionTerminating()) {
    isolate->CancelTerminateExecution();
  }
}

void IsolateMemoryLimit::stop(kj::StringPtr cause, size_t memoryUsage) {
  if (exceeded.exchange(true)) return;
  KJ_LOG(WARNING,
      kj::str("stopped dynamic Worker at its memory limit; ", label, "; cause = ", cause,
          "; memoryUsage = ", memoryUsage, "; memoryLimit = ", limit.orDefault(0)));
}

void IsolateMemoryLimit::settle() {
  if (settled || !isExceeded()) return;
  settled = true;
  exceededFulfiller->reject(memoryLimitExceeded());
  KJ_IF_SOME(registered, onStopped) {
    // The callback may release the owner, which clears `onStopped`.
    auto callback = kj::mv(registered);
    onStopped = kj::none;
    callback();
  }
}

kj::Maybe<size_t> IsolateMemoryLimit::getHeapAfterFullGc() const {
  if (getFullGcCount() == 0) return kj::none;
  return heapAfterFullGc.load(std::memory_order_relaxed);
}

void IsolateMemoryLimit::terminate(v8::Isolate* isolate) {
  terminationRequested = true;
  isolate->TerminateExecution();
}

size_t IsolateMemoryLimit::nearHeapLimit(v8::Isolate* isolate, size_t currentLimit) {
  auto usedHeap = getUsedHeap(isolate);
  if (limit != kj::none && raises < MAX_RAISES) {
    ++raises;
    stop("heap"_kj, usedHeap);
    terminate(isolate);
    return currentLimit + HEAP_HEADROOM;
  }
  // V8 may ask again after a last garbage collection, which can still save the process.
  KJ_LOG(ERROR,
      kj::str("Worker reached the heap limit; the process ends if it cannot free memory; ", label,
          "; memoryUsage = ", usedHeap, "; heapLimit = ", currentLimit));
  return currentLimit;
}

void IsolateMemoryLimit::fullGcDone(v8::Isolate* isolate) {
  heapAfterFullGc.store(getUsedHeap(isolate), std::memory_order_relaxed);
  fullGcCount.fetch_add(1, std::memory_order_release);

  KJ_IF_SOME(l, limit) {
    // V8 collects garbage whenever external memory has grown by a share of the heap limit, so this
    // also ends code that allocates buffers without ever returning to the event loop.
    auto external = isolate->GetExternalMemory();
    if (external > 0 && static_cast<size_t>(external) / EXTERNAL_LIMIT_FACTOR > l) {
      stop("external"_kj, static_cast<size_t>(external));
      terminate(isolate);
    }
  }
}

}  // namespace workerd::server
