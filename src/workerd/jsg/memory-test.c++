// Copyright (c) 2017-2022 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#include <workerd/jsg/memory.h>
#include <workerd/jsg/setup.h>
#include <workerd/jsg/type-wrapper.h>

#include <v8-profiler.h>

#include <kj/map.h>
#include <kj/test.h>

namespace workerd::jsg::test {
namespace {

V8System v8System({"--expose-gc"_kj});
class ContextGlobalObject: public Object, public ContextGlobal {};

struct Baz {
  kj::String qux = kj::str("test");

  JSG_MEMORY_INFO(Baz) {
    tracker.trackField("qux", qux);
  }
};

struct Foo: public Object {
  kj::String bar = kj::str("test");
  kj::Maybe<jsg::JsRef<jsg::JsObject>> ref;
  jsg::TracedOwn<Baz> traced = kj::heap<Baz>();
  jsg::TracedOwn<Baz> empty = nullptr;

  Foo(jsg::Lock& js): ref(js.obj().addRef(js)) {}

  JSG_RESOURCE_TYPE(Foo) {}
  void visitForMemoryInfo(MemoryTracker& tracker) const {
    tracker.trackField("bar", bar);
    tracker.trackField("ref", ref);
    tracker.trackField("traced", traced);
    tracker.trackField("empty", empty);
  }
};

struct MemoryTrackerContext: public ContextGlobalObject {
  JSG_RESOURCE_TYPE(MemoryTrackerContext) {}
};
// Refers to a Foo, as a Response does to its Headers.
struct Holder: public Object {
  kj::Array<kj::byte> data;
  Ref<Foo> foo;

  Holder(size_t size, Ref<Foo> foo): data(kj::heapArray<kj::byte>(size)), foo(kj::mv(foo)) {}

  JSG_RESOURCE_TYPE(Holder) {}
  void visitForMemoryInfo(MemoryTracker& tracker) const {
    tracker.trackField("data", data);
    tracker.trackField("foo", foo);
  }
};

// Holds as many strings as an app likes, as a Headers does.
struct Strings: public Object {
  kj::String value;
  size_t count;
  mutable size_t visited = 0;

  Strings(size_t count, kj::String value): value(kj::mv(value)), count(count) {}

  JSG_RESOURCE_TYPE(Strings) {}
  void visitForMemoryInfo(MemoryTracker& tracker) const {
    for (auto i KJ_UNUSED: kj::zeroTo(count)) {
      ++visited;
      tracker.trackField("value", value);
    }
  }
};

JSG_DECLARE_ISOLATE_TYPE(MemoryTrackerIsolate, MemoryTrackerContext, Foo, Holder, Strings);

void runTest(auto callback) {
  MemoryTrackerIsolate isolate(v8System, kj::heap<jsg::IsolateObserver>());
  isolate.runInLockScope([&](MemoryTrackerIsolate::Lock& lock) {
    JSG_WITHIN_CONTEXT_SCOPE(lock, lock.newContext<MemoryTrackerContext>().getHandle(lock),
        [&](jsg::Lock& js) { callback(js, lock.getTypeHandler<Ref<Foo>>()); });
  });
}

KJ_TEST("MemoryTracker test") {
  // Verifies that workerd details are included in the heapsnapshot.
  // This is not a comprehensive test of the heapsnapshot content,
  // it is designed just to make sure that we are, in fact, publishing
  // internal details to the snapshot.

  runTest([&](jsg::Lock& js, const TypeHandler<Ref<Foo>>& fooHandler) {
    kj::Vector<char> serialized;
    HeapSnapshotActivity activity([](auto, auto) { return true; });
    HeapSnapshotWriter writer([&](kj::Maybe<kj::ArrayPtr<char>> maybeChunk) {
      KJ_IF_SOME(chunk, maybeChunk) {
        serialized.addAll(chunk);
      }
      return true;
    });

    auto foo = fooHandler.wrap(js, js.alloc<Foo>(js));
    KJ_ASSERT(foo->IsObject());

    auto profiler = js.v8Isolate->GetHeapProfiler();

    HeapSnapshotDeleter deleter;

    auto snapshot = kj::Own<const v8::HeapSnapshot>(
        profiler->TakeHeapSnapshot(&activity, nullptr, true, true), deleter);
    snapshot->Serialize(&writer, v8::HeapSnapshot::kJSON);

    auto parsed = js.parseJson(serialized.asPtr());
    JsValue value = JsValue(parsed.getHandle(js));
    KJ_ASSERT(value.isObject());

    JsObject obj = KJ_ASSERT_NONNULL(value.tryCast<JsObject>());

    auto strings = obj.get(js, "strings");
    KJ_ASSERT(strings.isArray());

    JsArray array = KJ_ASSERT_NONNULL(strings.tryCast<JsArray>());

    size_t count = 0;

    kj::HashSet<kj::String> checks;
    checks.insert(kj::str("workerd / IsolateBase"));
    checks.insert(kj::str("workerd / kj::String"));
    checks.insert(kj::str("workerd / HeapTracer"));
    checks.insert(kj::str("workerd / CppgcShim"));
    checks.insert(kj::str("workerd / MemoryTrackerContext"));
    checks.insert(kj::str("workerd / Foo"));
    checks.insert(kj::str("ref"));
    checks.insert(kj::str("bar"));
    checks.insert(kj::str("workerd / Baz"));
    checks.insert(kj::str("traced"));
    checks.insert(kj::str("qux"));

    // Find what we're looking for... this is slow but, you know
    for (size_t n = 0; n < array.size(); n++) {
      JsValue check = array.get(js, n);
      auto str = check.toString(js);
      if (checks.find(str) != kj::none) {
        count++;
      }
    }
    KJ_ASSERT(count == checks.size());
  });
}

void runSampleTest(auto callback) {
  MemoryTrackerIsolate isolate(v8System, kj::heap<jsg::IsolateObserver>());
  isolate.runInLockScope([&](MemoryTrackerIsolate::Lock& lock) {
    JSG_WITHIN_CONTEXT_SCOPE(
        lock, lock.newContext<MemoryTrackerContext>().getHandle(lock), [&](jsg::Lock& js) {
      callback(js, lock.getTypeHandler<Ref<Foo>>(), lock.getTypeHandler<Ref<Holder>>());
    });
  });
}

NativeMemorySample sampleAll(jsg::Lock& js, size_t sampleSize) {
  auto deadline = kj::systemPreciseMonotonicClock().now() + 1 * kj::HOURS;
  return KJ_ASSERT_NONNULL(
      HeapTracer::getTracer(js.v8Isolate).sampleNativeMemory(deadline, sampleSize));
}

KJ_TEST("native memory of a few objects is added up exactly") {
  runSampleTest([&](jsg::Lock& js, const auto& fooHandler, const auto& holderHandler) {
    auto before = sampleAll(js, 1000);

    // This Foo has no wrapper, so it belongs to its Holder.
    auto holder = holderHandler.wrap(js, js.alloc<Holder>(100'000, js.alloc<Foo>(js)));
    auto one = sampleAll(js, 1000);
    KJ_EXPECT(one.objects == before.objects + 1);
    KJ_EXPECT(one.sampled == one.objects);
    auto size = one.estimate() - before.estimate();
    KJ_EXPECT(size >= 100'000 + sizeof(Holder) + sizeof(Foo), size);
    KJ_EXPECT(size < 101'000, size);

    // This one has, and must not be counted twice.
    auto foo = js.alloc<Foo>(js);
    auto fooHandle = fooHandler.wrap(js, foo.addRef());
    auto withFoo = sampleAll(js, 1000);
    auto second = holderHandler.wrap(js, js.alloc<Holder>(100'000, foo.addRef()));
    auto withBoth = sampleAll(js, 1000);
    KJ_EXPECT(withBoth.estimate() - withFoo.estimate() < size);
    KJ_EXPECT(withBoth.estimate() - one.estimate() < size + 1000);
  });
}

KJ_TEST("native memory of many objects is estimated from a sample") {
  runSampleTest([&](jsg::Lock& js, const auto& fooHandler, const auto& holderHandler) {
    // Large and small ones in turn, so a sample at a fixed distance could see only one kind.
    v8::LocalVector<v8::Value> handles(js.v8Isolate);
    static constexpr size_t PAIRS = 5'000;
    for (auto i KJ_UNUSED: kj::zeroTo(PAIRS)) {
      handles.push_back(holderHandler.wrap(js, js.alloc<Holder>(10'000, js.alloc<Foo>(js))));
      handles.push_back(fooHandler.wrap(js, js.alloc<Foo>(js)));
    }

    auto sample = sampleAll(js, 1000);
    KJ_EXPECT(sample.objects >= PAIRS * 2);
    KJ_EXPECT(sample.sampled > 800 && sample.sampled < 1200, sample.sampled);
    KJ_EXPECT(sample.estimate() > PAIRS * 10'000 * 8 / 10, sample.estimate());
    KJ_EXPECT(sample.estimate() < PAIRS * 10'000 * 12 / 10, sample.estimate());
  });
}

KJ_TEST("one object with very many strings is not visited to the end") {
  MemoryTrackerIsolate isolate(v8System, kj::heap<jsg::IsolateObserver>());
  isolate.runInLockScope([&](MemoryTrackerIsolate::Lock& lock) {
    JSG_WITHIN_CONTEXT_SCOPE(
        lock, lock.newContext<MemoryTrackerContext>().getHandle(lock), [&](jsg::Lock& js) {
      for (auto value: {"value"_kj, ""_kj}) {
        auto strings = js.alloc<Strings>(1'000'000, kj::str(value));
        auto handle KJ_UNUSED = lock.getTypeHandler<Ref<Strings>>().wrap(js, strings.addRef());
        auto sample = sampleAll(js, 1000);
        KJ_EXPECT(strings->visited > 5'000 && strings->visited <= 10'001, strings->visited);
        KJ_EXPECT(sample.sampled == sample.objects);
        // What was visited counts.
        KJ_EXPECT(sample.estimate() >= strings->visited * value.size() / 2, sample.estimate());
      }

      // The next object starts from the beginning.
      auto few = js.alloc<Strings>(5'000, kj::str("value"));
      auto handle KJ_UNUSED = lock.getTypeHandler<Ref<Strings>>().wrap(js, few.addRef());
      sampleAll(js, 1000);
      KJ_EXPECT(few->visited == 5'000, few->visited);
    });
  });
}

KJ_TEST("a single large object is not taken for all") {
  NativeMemorySample sample{.objects = 10'000,
    .sampled = 100,
    .sampledBytes = 99 * 100 + 1'000'000,
    .largestSample = 1'000'000};
  KJ_EXPECT(sample.estimate() == 1'000'000 + 990'000);
  KJ_EXPECT(NativeMemorySample{}.estimate() == 0);
}

KJ_TEST("sampling native memory goes on where it stopped, also if objects go away") {
  setPredictableModeForTest();
  runSampleTest([&](jsg::Lock& js, const auto& fooHandler, const auto& holderHandler) {
    auto& tracer = HeapTracer::getTracer(js.v8Isolate);
    auto past = kj::systemPreciseMonotonicClock().now();
    size_t steps = 0;
    js.withinHandleScope([&] {
      v8::LocalVector<v8::Value> handles(js.v8Isolate);
      for (auto i KJ_UNUSED: kj::zeroTo(5'000)) {
        handles.push_back(fooHandler.wrap(js, js.alloc<Foo>(js)));
      }
      for (auto i KJ_UNUSED: kj::zeroTo(5)) {
        KJ_EXPECT(tracer.sampleNativeMemory(past, 10) == kj::none);
      }
    });

    // Frees all of them, the one that the walk has stopped at included.
    js.requestGcForTesting();
    kj::Maybe<NativeMemorySample> result;
    while (result == kj::none) {
      result = tracer.sampleNativeMemory(past, 10);
      KJ_ASSERT(++steps < 100);
    }
    KJ_EXPECT(KJ_ASSERT_NONNULL(result).objects < 5'000);

    // The next walk starts from the beginning.
    KJ_EXPECT(sampleAll(js, 10).objects < 1'000);
  });
}

}  // namespace
}  // namespace workerd::jsg::test
