# Ploy's workerd

Upstream workerd release plus the patches Ploy's handler needs. Binaries are published as GitHub
releases by `.github/workflows/ploy-release.yml`.

## Patches

### CPU limits for dynamic workers

Upstream accepts `limits: { cpuMs }` on Worker Loader code and entrypoints but does not enforce it
(`NullIsolateLimitEnforcer`). This build enforces `cpuMs`:

```js
const worker = env.loader.get(id, () => code);
await worker.getEntrypoint(undefined, { limits: { cpuMs: 1000 } }).fetch(request);
```

- Budget is per request and covers all JavaScript the request runs, including after awaits.
  Waiting on I/O does not count. `WorkerCode.limits.cpuMs` is the default for entrypoints that do
  not pass their own.
- Once spent, a watchdog thread terminates execution and the request fails with
  `Worker exceeded CPU time limit.` (outcome `exceededCpu`). The isolate keeps serving other
  requests.
- Implementation: `src/workerd/server/cpu-limit-enforcer.c++`. Tests:
  `src/workerd/api/tests/worker-loader-cpu-limit-test.js`, plus `ploy/smoke-test/run.sh`, which the
  release workflow runs against the built binary.

### CPU limit on dynamic worker startup

`limits.cpuMs` only covers requests. A dynamic worker's top-level code runs when the Worker Loader
builds the isolate, outside any request, so a tenant that loops at the top level would still hold
the thread. This build adds `WorkerCode.limits.startupCpuMs`:

```js
const worker = env.loader.get(id, () => ({ ...code, limits: { startupCpuMs: 2000 } }));
```

- Covers module compilation, top-level evaluation and the evaluation of dynamically-imported
  modules (`enterStartupJs`, `enterStartupPython`, `enterDynamicImportJs`), measured on the same
  per-thread CPU clock and enforced by the same watchdog as `cpuMs`.
- Once spent, the worker fails to load with `Worker exceeded CPU time limit during startup.`;
  requests to it fail with that error, and the process keeps serving other workers. A dynamic import
  that runs out fails that import only.
- Ignored on `getEntrypoint()` limits; it is a property of the worker's code.
- Implementation: `enterStartupCpuLimit()` in `src/workerd/server/cpu-limit-enforcer.c++`, used by
  `NullIsolateLimitEnforcer` in `server.c++`.

### CPU time in tail events

Upstream reports `cpuTime: 0` for every tail event (`RequestObserverWithTracer` hard-codes it).
This build reports the CPU time each request spent running JavaScript, for every worker, from the
same measurement the CPU limit uses:

- The per-request enforcer reads the isolate thread's CPU clock (`CLOCK_THREAD_CPUTIME_ID`) on
  entering and leaving JavaScript, so I/O waits and OS preemption are not counted.
- `LimitEnforcer::reportMetrics()`, which IoContext calls whenever a request stops being current,
  hands the accumulated time to the request's observer (`RequestObserver::reportCpuTime()`), which
  passes it to `setOutcome()` and so to `TraceItem.cpuTime`.
- On Linux the watchdog also reads the CPU clock of the thread it guards, so `cpuMs` counts CPU
  time, not wall time: a request preempted on a busy node is not cut off early.

### Wall time in tail events

Upstream also reports `wallTime: 0`. This build reports the time from when the request reached the
worker (including any wait for the isolate lock) until the request and its `waitUntil()` tasks
finished, measured on the monotonic clock in `RequestObserverWithTracer`. `wallTime - cpuTime` is
the time the request spent waiting: on I/O, or on other requests holding the isolate thread.

### Memory-bounded Worker Loader cache

Upstream keeps every named Worker loaded through a Worker Loader for the life of the process, so a
host that serves many tenants (or many deployments of one tenant) only grows. This build adds a
soft memory budget per loader binding:

```capnp
(name = "loader", workerLoader = (maxCachedMemoryBytes = 1073741824)),
```

- Each cached Worker is charged its isolate's V8 heap and external memory plus its retained source
  and serialized `env`, re-measured when it finishes loading and after every request.
- When the total exceeds the budget, the least recently used Workers are dropped from the cache. A
  stub or request that still holds an evicted Worker keeps it alive until released; the next
  `loader.get()` for that name calls the code callback again and loads a fresh isolate.
- Each eviction is logged at WARNING (visible at the default log level, and as a JSON line under
  `logging.structuredLogging`): `evicted dynamic Worker from loader cache; namespace = <binding>;
  name = <name>; memoryUsage = <bytes>; totalCachedMemory = <bytes>; maxCachedMemory = <bytes>`.
  Count these per `name` to spot a Worker that is evicted and reloaded repeatedly.
- Zero (the default) keeps upstream's unbounded behavior. Bindings that share an `id` must use the
  same budget. Unnamed (`loader.load()`) Workers are not cached and not counted.
- Implementation: `WorkerLoaderNamespace` in `src/workerd/server/server.c++`. Tests:
  `src/workerd/api/tests/worker-loader-eviction-test.js`, plus the eviction and RSS checks in
  `ploy/smoke-test/run.sh`.

### Body sizes and content type in tail events

Upstream tail events say nothing about how many bytes a request moved. This build adds, for HTTP
requests to workers that have tail workers:

- `TraceItem.event.request.bodySize`: bytes the worker read from the request body.
- `TraceItem.event.response.bodySize`: bytes the worker wrote to the response body.
- `TraceItem.event.response.contentType`: the response's `Content-Type` header.

`RequestObserverWithTracer` wraps the request body stream and the response it hands to the worker
and counts bytes as they are read and written, pumps included, so chunked uploads and streamed
responses without a `Content-Length` are counted exactly. It hands the totals to the tracer next to
`cpuTime` and `wallTime` when the request finishes. A request body the worker never reads counts
as 0. Tests: `tailReportsStreamedBodySizes` and `tailReportsUnreadBodyAsZero` in
`worker-loader-cpu-limit-test.js`, and the chunked upload in `ploy/smoke-test/run.sh`.

## Aborted streaming responses

`v1.20261012.1-ploy.11` backports the generic KJ HTTP body-abort fix for
cloudflare/workerd#6818. Aborting a chunked body now marks it broken instead of allowing its
destructor to emit a successful terminating chunk. Gzip and Brotli output wrappers, and Ploy's
`CountingOutputStream`, forward `abortWrite()` to the underlying stream.

The Cap'n Proto revision stays pinned; `patches/capnp/` carries the small backport until the upstream
fix is available in a dependency update. This is separate from the RPC byte-accounting fix in
cloudflare/workerd#7754. The release smoke verifies that both an ordinary stream exception and a
streaming CPU limit produce an incomplete transfer after the initial 200 response, while successful
responses and body-size accounting remain unchanged. Both release architectures run this smoke.

## Async context frames are traced

`v1.20261012.1-ploy.12` backports upstream's `2167595db` ("Trace AsyncContextFrame storage values
again", fixes cloudflare/workerd#7851, first released in v1.20261024.1). An `AsyncContextFrame` held
the values of its `AsyncLocalStorage` stores with strong handles. A `Response` keeps the frame it
was made in, so a store that reaches such a `Response` formed a loop that was never collected, and
the worker's memory grew with every request that did so. Frames now trace their values.

- The upstream commit is written for frames with two kinds of storage. This base has one table, so
  `AsyncContextFrame::jsgVisitForGc()` is a single loop here. Take upstream's version when moving to
  v1.20261024.1 or later.
- `patches/v8/0045-Forward-ThinStrings-shortcut-by-the-scavenger.patch` is part of the fix. Traced
  values are held by weak handles, and V8's scavenger cleared a weak handle to a string that had
  been internalized, although the string was still in use. Values that were traced before, such as
  the reason of an `AbortSignal`, could already get lost that way. Upstream carries it as 0046.
- Tests: `async-context-test.c++`, `als-gc-test.js` (a store that reaches a `Response` is
  collected), `als-values-gc-test.js` (values stay while a request, stream, timer, promise or
  captured frame needs them) and `ploy/smoke-test/async-context.mjs`, which `run.sh` starts. It sends
  requests to a tenant shaped like a Next.js server and fails when its heap grows.

## Pending stream reads are traced

A read of a `ReadableStream` that nothing answers was held with a strong handle. Its promise reaches
the reader and the stream, so a stream that was abandoned with a read pending was never collected,
nor anything its source reached. Pending reads are now traced through the controller that can answer
them. Backported from upstream:

- `612c95ac8` "Add jsg::TracedOwn so visited handles survive their owner moving"
- `4ce968ae1` "Reject refcounted types in jsg::TracedOwn"
- `04995b93c` "Make pending reads strong on cancel and guard TracedOwn moves in GC"
- `1903eeea6` "Log TracedOwn moves during GC finalization in release builds"
- `afc96a0af` "Remove the gc-complete-tracing autogate" (first released in v1.20261217.1)

Different from upstream:

- There is no autogate. The change is always on, as it is upstream since the last commit.
- Upstream rewrote how a queue closes (`bc7398b21`) before these commits. This base has the older
  code, so `ReadableImpl::close()` and `doError()` also make pending reads strong before they drop
  the queue, and `ConsumerImpl::cancel()` and `cancelPendingReads()` take the reads out before they
  settle them, in the order upstream uses.
- Only the reads of the stream queues use `jsg::TracedOwn`. Upstream also moved other places to it
  that already held their handles safely, and added a clang-tidy check for new ones.

Take upstream's version when moving to v1.20261217.1 or later.

Tests: `tracing-test.c++`, `memory-test.c++` and `streams-pending-gc-test.js` from upstream,
`streams-pending-settle-gc-test.js` (reads that are answered late, canceled, errored or released
after a collection still settle, and abandoned ones are collected) and the `abandoned read` case of
`ploy/smoke-test/async-context.mjs`. `.github/workflows/ploy-asan.yml` runs the stream and tracing
tests with AddressSanitizer, some of them with a collection at every await, for pull requests that
touch this code.

## Releasing

1. Rebase `ploy/main` onto the upstream release tag (`git rebase v1.YYYYMMDD.N`) and push it. The
   workflow builds `linux-64` and `linux-arm64` and runs the Worker Loader tests and smoke test.
2. Once it is green, tag the commit `v1.YYYYMMDD.N-ploy.M` and push the tag. The tag run publishes
   `workerd-<arch>.gz` plus `SHA256SUMS` as a release.
3. A cold build can exceed the 6 hour job limit; re-run the failed job and it resumes from the
   saved Bazel cache.
