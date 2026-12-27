// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

#include "async-context.h"
#include "jsg-test.h"

namespace workerd::jsg::test {
namespace {

V8System v8System({"--expose-gc"_kj});

struct AsyncContextTestContext: public Object, public ContextGlobal {
  JSG_RESOURCE_TYPE(AsyncContextTestContext) {}
};
JSG_DECLARE_ISOLATE_TYPE(AsyncContextTestIsolate, AsyncContextTestContext);

void collectGarbage(Lock& js) {
  auto script = check(v8::Script::Compile(js.v8Context(), js.str("gc(); gc();"_kj)));
  check(script->Run(js.v8Context()));
}

KJ_TEST("async frame storage values survive GC while the frame is current") {
  Evaluator<AsyncContextTestContext, AsyncContextTestIsolate> evaluator(v8System);
  evaluator.run([&](auto& js) {
    auto key = kj::arc<AsyncContextFrame::StorageKey>();
    v8::Global<v8::Object> weakValue;
    {
      v8::HandleScope handleScope(js.v8Isolate);
      AsyncContextFrame::StorageScope scope = [&]() {
        v8::HandleScope innerScope(js.v8Isolate);
        auto value = v8::Object::New(js.v8Isolate);
        weakValue.Reset(js.v8Isolate, value);
        weakValue.SetWeak();
        return AsyncContextFrame::StorageScope(
            js, key.addRef(), js.v8Ref(value.template As<v8::Value>()));
      }();
      collectGarbage(js);
      KJ_ASSERT(!weakValue.IsEmpty(), "current async frame lost its storage value");
      auto& frame = KJ_ASSERT_NONNULL(AsyncContextFrame::current(js));
      auto stored = KJ_ASSERT_NONNULL(frame.get(*key)).getHandle(js);
      KJ_EXPECT(stored == weakValue.Get(js.v8Isolate));
    }
    collectGarbage(js);
    KJ_EXPECT(weakValue.IsEmpty());
  });
}

KJ_TEST("async frame storage keeps an internalized string value while the frame is current") {
  Evaluator<AsyncContextTestContext, AsyncContextTestIsolate> evaluator(v8System);
  evaluator.run([&](auto& js) {
    auto key = kj::arc<AsyncContextFrame::StorageKey>();
    v8::HandleScope handleScope(js.v8Isolate);
    auto scope = [&]() {
      v8::HandleScope innerScope(js.v8Isolate);
      auto value = v8Str(js.v8Isolate, kj::str("not-yet-internalized-", kj::hashCode(&key)));
      auto result = kj::heap<AsyncContextFrame::StorageScope>(
          js, key.addRef(), js.v8Ref(value.template As<v8::Value>()));
      // Using the string as a property key internalizes it, which can turn the original string
      // into a ThinString that forwards to the internalized copy.
      auto obj = v8::Object::New(js.v8Isolate);
      KJ_ASSERT(obj->Set(js.v8Context(), value, v8::True(js.v8Isolate)).FromJust());
      return result;
    }();
    js.v8Isolate->RequestGarbageCollectionForTesting(
        v8::Isolate::kMinorGarbageCollection, v8::StackState::kNoHeapPointers);
    collectGarbage(js);
    auto& frame = KJ_ASSERT_NONNULL(AsyncContextFrame::current(js));
    auto stored = KJ_ASSERT_NONNULL(frame.get(*key)).getHandle(js);
    KJ_EXPECT(!stored.IsEmpty(), "current async frame lost an internalized string value");
  });
}

KJ_TEST("async frame storage values that reach the frame are collected") {
  // A stored value that references its own frame forms a cycle. The frame must trace its values
  // instead of holding them as strong roots, or the cycle can never be collected.
  Evaluator<AsyncContextTestContext, AsyncContextTestIsolate> evaluator(v8System);
  evaluator.run([&](auto& js) {
    auto key = kj::arc<AsyncContextFrame::StorageKey>();
    v8::Global<v8::Object> weakValue;
    {
      v8::HandleScope handleScope(js.v8Isolate);
      auto value = v8::Object::New(js.v8Isolate);
      weakValue.Reset(js.v8Isolate, value);
      weakValue.SetWeak();
      AsyncContextFrame::StorageScope scope(
          js, key.addRef(), js.v8Ref(value.template As<v8::Value>()));
      auto& frame = KJ_ASSERT_NONNULL(AsyncContextFrame::current(js));
      KJ_ASSERT(value->Set(js.v8Context(), v8Str(js.v8Isolate, "frame"_kj), frame.getJSWrapper(js))
                    .FromJust());
    }
    collectGarbage(js);
    KJ_EXPECT(weakValue.IsEmpty(), "async frame storage value was never collected");
  });
}

KJ_TEST("async frame storage values copied from an outer frame are collected") {
  // Each nested frame copies the values of the frame around it, so a value that references the
  // innermost frame forms a cycle with every frame that holds a copy.
  Evaluator<AsyncContextTestContext, AsyncContextTestIsolate> evaluator(v8System);
  evaluator.run([&](auto& js) {
    auto key = kj::arc<AsyncContextFrame::StorageKey>();
    v8::Global<v8::Object> weakValue;
    {
      v8::HandleScope handleScope(js.v8Isolate);
      auto value = v8::Object::New(js.v8Isolate);
      weakValue.Reset(js.v8Isolate, value);
      weakValue.SetWeak();
      AsyncContextFrame::StorageScope outer(
          js, key.addRef(), js.v8Ref(value.template As<v8::Value>()));
      AsyncContextFrame::StorageScope inner(js, kj::arc<AsyncContextFrame::StorageKey>(),
          js.v8Ref(v8::Object::New(js.v8Isolate).template As<v8::Value>()));
      auto& frame = KJ_ASSERT_NONNULL(AsyncContextFrame::current(js));
      KJ_EXPECT(KJ_ASSERT_NONNULL(frame.get(*key)).getHandle(js) == value);
      KJ_ASSERT(value->Set(js.v8Context(), v8Str(js.v8Isolate, "frame"_kj), frame.getJSWrapper(js))
                    .FromJust());
    }
    collectGarbage(js);
    KJ_EXPECT(weakValue.IsEmpty(), "copied async frame storage value was never collected");
  });
}

KJ_TEST("weak handle to an internalized string follows the string over a minor GC") {
  // Traced values are held by weak handles, so V8 must not clear one whose string is still
  // referenced. Internalizing a young string turns it into a ThinString, which the scavenger skips.
  Evaluator<AsyncContextTestContext, AsyncContextTestIsolate> evaluator(v8System);
  evaluator.run([&](auto& js) {
    v8::HandleScope handleScope(js.v8Isolate);
    auto value = v8Str(js.v8Isolate, kj::str("not-yet-internalized-", kj::hashCode(&handleScope)));
    v8::Global<v8::String> weakValue(js.v8Isolate, value);
    weakValue.SetWeak();
    auto obj = v8::Object::New(js.v8Isolate);
    KJ_ASSERT(obj->Set(js.v8Context(), value, v8::True(js.v8Isolate)).FromJust());
    js.v8Isolate->RequestGarbageCollectionForTesting(
        v8::Isolate::kMinorGarbageCollection, v8::StackState::kNoHeapPointers);
    KJ_ASSERT(!weakValue.IsEmpty(), "weak handle was cleared while its string is in use");
    KJ_EXPECT(weakValue.Get(js.v8Isolate)->StringEquals(value));
  });
}

KJ_TEST("AsyncContextFrame::Scope retains its prior frame") {
  Evaluator<AsyncContextTestContext, AsyncContextTestIsolate> evaluator(v8System);
  evaluator.run([&](auto& js) {
    auto key = kj::arc<AsyncContextFrame::StorageKey>();
    kj::Maybe<Ref<AsyncContextFrame>> prior = AsyncContextFrame::create(js,
        AsyncContextFrame::StorageEntry(
            kj::mv(key), js.v8Ref(v8Str(js.v8Isolate, "prior"_kj).template As<v8::Value>())));
    auto weakPrior = KJ_ASSERT_NONNULL(prior).getWeakRef(js);

    auto priorScope = [&]() {
      v8::HandleScope handleScope(js.v8Isolate);
      return kj::heap<AsyncContextFrame::Scope>(js, *KJ_ASSERT_NONNULL(prior).get());
    }();
    {
      auto rootScope = [&]() {
        v8::HandleScope handleScope(js.v8Isolate);
        return kj::heap<AsyncContextFrame::Scope>(js, kj::none);
      }();
      prior = kj::none;
      collectGarbage(js);
      KJ_EXPECT(weakPrior.isAlive(), "scope did not retain the prior async context frame");
    }

    KJ_IF_SOME(current, AsyncContextFrame::current(js)) {
      KJ_IF_SOME(restored, weakPrior.tryGet()) {
        KJ_EXPECT(&current == &restored);
      } else {
        KJ_FAIL_EXPECT("restored async context frame was destroyed");
      }
    } else {
      KJ_FAIL_EXPECT("prior async context frame was not restored");
    }
  });
}

}  // namespace
}  // namespace workerd::jsg::test
