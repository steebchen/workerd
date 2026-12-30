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
  name = <name>; memoryUsage = <bytes>; totalCachedMemory = <bytes>; maxCachedMemory = <bytes>;
  droppedWorkers = <count>; droppedMemory = <bytes>`. Count these per `name` to spot a Worker that
  is evicted and reloaded repeatedly. The last two are the copies that were removed from the cache
  and are still in use: evicting others cannot free that memory.
- A Worker whose code callback fails is not kept: requests that wait for this load get the error, and
  the next `loader.get()` for that name calls the callback again. Upstream keeps the failure for the
  life of the process. A Worker that was fetched but fails to start is still kept, as its startup
  would otherwise run again for every request.
- Zero (the default) keeps upstream's unbounded behavior. Bindings that share an `id` must use the
  same budget. Unnamed (`loader.load()`) Workers are not cached and not counted.
- Implementation: `WorkerLoaderNamespace` in `src/workerd/server/server.c++`. Tests:
  `src/workerd/api/tests/worker-loader-eviction-test.js`, plus the eviction and RSS checks in
  `ploy/smoke-test/run.sh`.

### Memory limit of each dynamic Worker

V8 ends the whole process when one heap is full, so in upstream a single Worker that leaks takes
down every other Worker of the host. The cache budget above does not help: the growing Worker is
usually the busiest one, so the quiet ones are evicted first. This build adds two limits for each
single Worker of a loader binding, off by default:

```capnp
(name = "loader", workerLoader = (
  workerMemoryBudgetBytes = 402653184,
  workerMemoryLimitBytes = 805306368,
)),
```

`workerMemoryBudgetBytes` is the soft one. A Worker that stays above it is removed from the cache:
its running requests finish, and the next request loads a fresh copy. All copies are measured every
5 seconds. One that is above the budget twice in a row is garbage collected first (at most once a
minute, and only then), so memory that is used for a short time and given back costs nothing.

That is for memory that adds up over time. A Worker whose next copy is over the budget again within
10 minutes of loading simply needs that much: this copy is kept, one line is logged, and only the
limit applies to it. So a name is never replaced more often than every 10 minutes, apart from the
first time.

`workerMemoryLimitBytes` is the hard one, and applies to every copy, also to those that were removed
from the cache and live on because of an open stream, WebSocket or `waitUntil()` task. JavaScript is
terminated, all requests of this copy fail with `Worker exceeded memory limit.` (tail outcome
`exceededMemory`), and the next request loads a fresh copy. Other Workers do not notice. It triggers

- when the V8 heap is full, through V8's near-heap-limit callback, also within one synchronous
  function and during startup;
- when buffers outside the heap exceed twice the limit after a garbage collection;
- when heap, buffers and source together exceed the limit in the 5-second check.

A name that is stopped again within 10 minutes is paused, for 5 seconds after the second stop and
up to a minute after further ones. Meanwhile requests fail with `Worker exceeded memory limit
repeatedly and is paused.` without loading anything.

Log lines, all at WARNING unless noted, start with one of these and go on with
`; namespace = <binding>; name = <name>` and the sizes in bytes. They contain nothing else about the
Worker or its requests:

| Message | When |
| --- | --- |
| `dynamic Worker memory is high` | From half of the budget on (or of the limit, without a budget), at most once per copy and hour |
| `dropped dynamic Worker over its memory budget` | Removed from the cache |
| `kept dynamic Worker that is over its memory budget again soon after loading` | See above; once per name |
| `stopped dynamic Worker at its memory limit` | `cause` is `heap`, `external` or `total` |
| `paused dynamic Worker after repeated stops at its memory limit` | With `stops` and `pauseSeconds` |
| `canceled background work of a dynamic Worker that nothing uses any more` | See below |
| `Worker reached the heap limit; the process ends if it cannot free memory` (ERROR) | V8 is about to end the process, often logged twice; also for Workers without a limit and for static ones |

Copies stay on a list from loading until nothing uses them. This also changes what happens to
`waitUntil()` work of a copy that was removed from the cache: upstream cancels it as soon as the
last request ends, here it may finish, for at most 10 minutes. It does not hold up a shutdown.
Together these copies have no limit of their own, as anything that frees their memory would cut off
streams and work of Workers that did nothing wrong. Each of them has the hard limit, and
`droppedWorkers` and `droppedMemory` in the eviction line say how many there are.

What this cannot catch:

- A single built-in call that V8 cannot interrupt and that needs more than about 2 GiB beyond the
  limit, such as filling an array of a hundred million elements. V8 then ends the process.
- Memory that is neither on the V8 heap nor reported to V8 as external.
- Many Workers that are each below their limit. Plan the memory of the host for the cache budget,
  plus the limit and its headroom (up to about 2 GiB, in use only while a Worker is being stopped).
- Static Workers. They have no limit; the ERROR line above names the one that filled its heap.

Implementation: `src/workerd/server/isolate-memory-limit.c++` and `WorkerLoaderNamespace` in
`src/workerd/server/server.c++`. Tests: `src/workerd/api/tests/worker-loader-memory-limit-test.js`
and `ploy/smoke-test/memory.sh`, which checks the log lines and that a stream of another Worker goes
on. `ploy/smoke-test/memory-bench.mjs` compares the time of first and further requests with the
latest release.

### Dropping a Worker from the Worker Loader cache

Upstream has no way to remove a named Worker, so one that the app will not use again stays in memory
for the life of the process, or until a budget evicts it. This build adds `drop()`:

```js
const wasCached = env.loader.drop(name);
```

- The Worker is removed from the cache at once, and the next `loader.get()` for that name calls the
  code callback again and loads a fresh isolate. Returns `false` if no Worker is cached under that
  name; nothing is loaded in that case.
- What already uses the dropped copy goes on: requests, streams, WebSockets, stubs and entrypoints
  that were taken from it. Its memory is freed after the last of them has ended, as for a copy that
  was evicted. Until then it is counted in `droppedWorkers` and `droppedMemory`, and
  `workerMemoryLimitBytes` still applies to it.
- `waitUntil()` work goes on, too, for at most 10 minutes after nothing else uses the copy any more.
  Work that is still running then is canceled where it is, without an exception that the Worker
  could catch, the memory is freed, and `canceled background work of a dynamic Worker that nothing
  uses any more` is logged with the name. Work that must not be lost belongs in a request that
  something waits for, or must be safe to repeat.
- A Worker that is dropped while it is loading finishes loading for the requests that wait for it.
- Stops and drops at the memory limits are remembered by name, so `drop()` does not end a pause.
- Implementation: `WorkerLoaderNamespace::dropIsolate()` in `src/workerd/server/server.c++`. Tests:
  `src/workerd/api/tests/worker-loader-drop-test.js` and `ploy/smoke-test/drop.sh`, which checks
  that the process gives the memory back, and only after open streams have ended.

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
- A `ReadableStreamBYOBRequest` also traces its controller. Upstream does not, up to at least
  `432f5e92f`, so there a byte source that keeps nothing but the request loses its stream, and the
  read never settles.
- Only the reads of the stream queues use `jsg::TracedOwn`. Upstream also moved other places to it
  that already held their handles safely, and added a clang-tidy check for new ones.

Take upstream's version when moving to v1.20261217.1 or later, and keep the reference from the
request to its controller unless upstream has one by then.

Tests: `tracing-test.c++`, `memory-test.c++` and `streams-pending-gc-test.js` from upstream,
`streams-pending-settle-gc-test.js` (reads that are answered late, canceled, errored or released
after a collection still settle, and abandoned ones are collected) and the `abandoned read` case of
`ploy/smoke-test/async-context.mjs`. `.github/workflows/ploy-asan.yml` runs the stream and tracing
tests with AddressSanitizer, some of them with a collection at every await, for pull requests that
touch this code.

### Time for `waitUntil()` work on shutdown

After SIGTERM, upstream finishes the open requests and exits; `waitUntil()` work that is still
running is lost. This build can wait for it:

```sh
workerd serve config.capnp --shutdown-wait-until-ms=30000 --shutdown-grace-period-ms=525000
```

- `--shutdown-wait-until-ms` is the longest wait after the last open request, at most 30000. It
  covers every Worker, including dynamic ones that were dropped or loaded in the meantime, and work
  that other work starts. The wait is over as soon as none is left.
- `--shutdown-grace-period-ms` counts from SIGTERM and includes the time the open requests took.
  Whatever they leave of it limits the wait further.
- The grace period must end before the supervisor's SIGKILL, with time for what comes after it: at
  least one second, more with containers. In Kubernetes, `terminationGracePeriodSeconds` starts
  before the `preStop` hook, and SIGTERM only follows after it. So 600 seconds with a `preStop` of 65
  leave 535 seconds, and 525000 keeps 10 of them in reserve. Docker's default of 10 seconds leaves
  9000, with a wait of 8000.
- Each flag needs the other. Without them nothing changes. Other builds of workerd reject them.
- The flags limit only this wait. An open request that never ends still keeps the process until it is
  killed, and so does JavaScript or a log line that blocks before the wait starts. The cleanup of
  containers comes after the wait and has no limit of its own.
- When the time is over, `gave up on waitUntil() work that did not finish before shutdown` is logged
  as a warning. The work is not told and can go on during the cleanup of containers; it ends with the
  process.
- If the event loop is blocked during the wait or by that warning, for example by JavaScript that
  never yields or because nothing reads stderr, the process exits with status 124 half a second after
  the end of the wait. It does so without a message and without any cleanup.
- This is best effort. A crash, an out-of-memory kill, a lost node or slow work still loses it, so
  whatever must not be lost, such as billing, has to be stored durably before the response.
- Implementation: `Server::drainBackgroundTasks()` in `src/workerd/server/server.c++`. Tests:
  `server-test.c++` and `ploy/shutdown-test/run.mjs`, which the release workflow runs against the built
  binary, with and without the flags.

## Releasing

1. Rebase `ploy/main` onto the upstream release tag (`git rebase v1.YYYYMMDD.N`) and push it. The
   workflow builds `linux-64` and `linux-arm64` and runs the Worker Loader tests and smoke test.
2. Once it is green, tag the commit `v1.YYYYMMDD.N-ploy.M` and push the tag. The tag run publishes
   `workerd-<arch>.gz` plus `SHA256SUMS` as a release.
3. A cold build can exceed the 6 hour job limit; re-run the failed job and it resumes from the
   saved Bazel cache.
