// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
import assert from 'node:assert';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

// Tests for `workerMemoryBudgetBytes` and `workerMemoryLimitBytes` on Worker Loader bindings,
// enforced by workerd's server (src/workerd/server/isolate-memory-limit.c++ and
// WorkerLoaderNamespace in server.c++).
//
// The loader under test has a budget of 128 MiB and a limit of 256 MiB. Every test runs in the same
// process, so a Worker that takes the process down fails the whole file.

// Memory is checked on a timer; a decision takes up to three rounds of it.
const DECISION_TIMEOUT_MS = 40_000;

const MAIN_MODULE = `
  import {WorkerEntrypoint} from "cloudflare:workers";

  const MIB = 1024 * 1024;
  let retained = [];
  let growing = false;
  let requests = 0;

  // One MiB on the V8 heap.
  const heapMib = () => new Array(MIB / 8).fill(1.5);

  export default class extends WorkerEntrypoint {
    ping() { return ++requests; }

    // Grows a little per turn, so that other Workers run in between.
    async growSlowly() {
      for (;;) {
        for (let i = 0; i < 4; i++) retained.push(heapMib());
        await scheduler.wait(1);
      }
    }
    // Never returns to the event loop.
    growAtOnce() { for (;;) retained.push(heapMib()); }
    // Each allocation alone is larger than what is left below the limit.
    growInHugeSteps() { for (;;) retained.push(new Array(25 * MIB).fill(1.5)); }
    growBuffersAtOnce() { for (;;) retained.push(new Uint8Array(16 * MIB).fill(1)); }

    holdHeap(mib) {
      for (let i = 0; i < mib; i++) retained.push(heapMib());
      return requests;
    }
    holdBuffers(mib) {
      for (let i = 0; i < mib; i += 8) retained.push(new Uint8Array(8 * MIB).fill(1));
      return requests;
    }
    async borrow(mib, ms) {
      const borrowed = [];
      for (let i = 0; i < mib; i += 8) borrowed.push(new Uint8Array(8 * MIB).fill(1));
      await scheduler.wait(ms);
      return borrowed.length;
    }

    async idle() { await scheduler.wait(600_000); }
    startGrowing() { growing = true; }
    background(steps) {
      this.ctx.waitUntil((async () => {
        for (let i = 0; i < steps; i++) {
          await scheduler.wait(100);
          await this.env.SINK.step();
        }
      })());
    }

    fetch(request) {
      // Ticks for as long as it is read. Grows with every tick once told to.
      return new Response(new ReadableStream({
        async pull(controller) {
          await scheduler.wait(10);
          if (growing) for (let i = 0; i < 4; i++) retained.push(heapMib());
          controller.enqueue(new Uint8Array(1));
        },
      }));
    }
  }
`;

function newWorker(env, loads, name, overrides = {}, loader = env.loader) {
  return loader.get(name, () => {
    loads.set(name, (loads.get(name) ?? 0) + 1);
    return {
      compatibilityDate: '2025-01-01',
      compatibilityFlags: ['streams_enable_constructors'],
      mainModule: 'main.js',
      modules: { 'main.js': MAIN_MODULE },
      globalOutbound: null,
      ...overrides,
    };
  });
}

function assertMemoryLimitError(e) {
  assert.match(String(e?.message ?? e), /exceeded memory limit/);
  return true;
}

async function eventually(check, timeoutMs = DECISION_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await scheduler.wait(500);
  }
  return false;
}

// A second Worker with its own state and an open stream. It must notice nothing.
async function startNeighbor(env, loads, name) {
  const get = () => newWorker(env, loads, name).getEntrypoint();
  const response = await get().fetch('http://example.com/');
  const reader = response.body.getReader();
  let chunks = 0;
  let stopped = false;
  const reading = (async () => {
    while (!stopped) {
      const { done } = await reader.read();
      assert.ok(!done, 'the stream of another Worker ended');
      ++chunks;
    }
    await reader.cancel();
  })();
  let pings = 0;
  return {
    // Still answers, from the same copy, and its stream still moves.
    async check() {
      assert.strictEqual(await get().ping(), ++pings);
      assert.strictEqual(loads.get(name), 1);
      const before = chunks;
      assert.ok(
        await eventually(() => chunks > before + 2, 10_000),
        'the stream of another Worker stalled'
      );
    },
    async stop() {
      stopped = true;
      await reading;
    },
  };
}

function stopsOnlyThatWorker(name, grow) {
  return {
    async test(ctrl, env) {
      const loads = new Map();
      const neighbor = await startNeighbor(env, loads, `${name}Neighbor`);
      await neighbor.check();

      const get = () => newWorker(env, loads, name).getEntrypoint();
      assert.strictEqual(await get().ping(), 1);
      // A request that is only waiting ends with the same error.
      const waiting = assert.rejects(get().idle(), assertMemoryLimitError);
      const stopped = get();
      await assert.rejects(grow(stopped), assertMemoryLimitError);
      await waiting;
      await neighbor.check();

      // The next request loads the Worker again, from scratch.
      assert.strictEqual(await get().ping(), 1);
      assert.strictEqual(loads.get(name), 2);
      // Whoever still holds the stopped copy gets the error, not a half-dead Worker.
      await assert.rejects(async () => {
        await stopped.ping();
      }, assertMemoryLimitError);

      await neighbor.check();
      await neighbor.stop();
    },
  };
}

export let slowGrowth = stopsOnlyThatWorker('slowGrowth', (e) =>
  e.growSlowly()
);
export let growthAtOnce = stopsOnlyThatWorker('growthAtOnce', (e) =>
  e.growAtOnce()
);
export let growthInHugeSteps = stopsOnlyThatWorker('growthInHugeSteps', (e) =>
  e.growInHugeSteps()
);
// Buffers live outside the V8 heap, so V8's own limit does not see them.
export let bufferGrowthAtOnce = stopsOnlyThatWorker('bufferGrowthAtOnce', (e) =>
  e.growBuffersAtOnce()
);
export let heldBuffers = stopsOnlyThatWorker('heldBuffers', async (e) => {
  await e.holdBuffers(320);
  await e.idle();
});

// Top-level code runs outside any request.
export let growthDuringStartup = {
  async test(ctrl, env) {
    const loads = new Map();
    const name = 'growthDuringStartup';
    const neighbor = await startNeighbor(env, loads, `${name}Neighbor`);
    const broken = newWorker(env, loads, name, {
      modules: {
        'main.js': `const retained = [];
          for (;;) retained.push(new Array(131072).fill(1.5));
          export default {};`,
      },
    });
    await assert.rejects(async () => {
      await broken.getEntrypoint().ping();
    }, assertMemoryLimitError);
    await neighbor.check();

    // The failed copy is not kept: a fixed version under the same name loads.
    const fixed = newWorker(env, loads, name).getEntrypoint();
    assert.strictEqual(await fixed.ping(), 1);
    assert.strictEqual(loads.get(name), 2);
    await neighbor.check();
    await neighbor.stop();
  },
};

async function openStream(entrypoint) {
  const response = await entrypoint.fetch('http://example.com/');
  const reader = response.body.getReader();
  return {
    reader,
    async stillMoves() {
      // More than any chunks that could be waiting in a buffer.
      for (let i = 0; i < 50; i++) {
        assert.ok(!(await reader.read()).done);
      }
    },
    stop: () => reader.cancel(),
  };
}

// Above its budget a Worker is dropped from the cache: what it is doing finishes, and the next
// request loads it again.
export let overBudgetIsReplaced = {
  async test(ctrl, env) {
    for (const hold of ['holdHeap', 'holdBuffers']) {
      const loads = new Map();
      const name = `overBudgetIsReplaced-${hold}`;
      const get = () => newWorker(env, loads, name).getEntrypoint();
      const running = await openStream(get());
      await get()[hold](160);
      assert.ok(
        await eventually(async () => {
          await get().ping();
          return loads.get(name) === 2;
        }),
        `${hold}: still cached above its budget`
      );
      await running.stillMoves();
      await running.stop();
    }
  },
};

// A Worker that needs more than its budget as soon as it is loaded is replaced once. A second copy
// shows that this does not help, so it stays, under the limit alone.
export let largeWorkerIsReplacedOnce = {
  async test(ctrl, env) {
    const loads = new Map();
    const name = 'largeWorkerIsReplacedOnce';
    const get = () =>
      newWorker(env, loads, name, {
        modules: {
          'main.js': `${MAIN_MODULE}
            for (let i = 0; i < 160; i++) retained.push(heapMib());`,
        },
      }).getEntrypoint();
    await get().ping();
    assert.ok(
      await eventually(async () => {
        await get().ping();
        return loads.get(name) === 2;
      }),
      'the first copy was not replaced'
    );

    // Long enough to be replaced twice more.
    const until = Date.now() + 40_000;
    while (Date.now() < until) {
      await get().ping();
      await scheduler.wait(500);
    }
    assert.strictEqual(loads.get(name), 2);

    // The limit still applies to the copy that was kept.
    await assert.rejects(get().growSlowly(), assertMemoryLimitError);
    await get().ping();
    assert.strictEqual(loads.get(name), 3);
  },
};

// With a limit but no budget, a Worker is only ever stopped.
export let withoutBudgetNothingIsReplaced = {
  async test(ctrl, env) {
    const loads = new Map();
    const name = 'withoutBudgetNothingIsReplaced';
    const get = () =>
      newWorker(env, loads, name, {}, env.noBudgetLoader).getEntrypoint();
    await get().holdHeap(160);
    let pings = 0;
    const until = Date.now() + 25_000;
    while (Date.now() < until) {
      assert.strictEqual(await get().ping(), ++pings);
      await scheduler.wait(500);
    }
    assert.strictEqual(loads.get(name), 1);

    await assert.rejects(get().growSlowly(), assertMemoryLimitError);
    assert.strictEqual(await get().ping(), 1);
    assert.strictEqual(loads.get(name), 2);
  },
};

// A dropped copy lives on while a stream is open. It is still watched.
export let droppedCopyIsStopped = {
  async test(ctrl, env) {
    const loads = new Map();
    const name = 'droppedCopyIsStopped';
    const neighbor = await startNeighbor(env, loads, `${name}Neighbor`);
    const get = () => newWorker(env, loads, name).getEntrypoint();

    let first = get();
    const stream = await openStream(first);
    await first.holdHeap(160);
    assert.ok(
      await eventually(async () => {
        await get().ping();
        return loads.get(name) === 2;
      }),
      'still cached above its budget'
    );
    await first.startGrowing();
    first = null;

    await assert.rejects(async () => {
      for (;;) assert.ok(!(await stream.reader.read()).done);
    });

    // Neither the copy that replaced it nor the other Worker is affected.
    assert.ok((await get().ping()) > 1);
    assert.strictEqual(loads.get(name), 2);
    await neighbor.check();
    await neighbor.stop();
  },
};

// Memory that is given back does not count, whether V8 has collected it yet or not.
export let shortUseIsNotPunished = {
  async test(ctrl, env) {
    const loads = new Map();
    const name = 'shortUseIsNotPunished';
    const get = () => newWorker(env, loads, name).getEntrypoint();
    assert.strictEqual(await get().ping(), 1);
    for (let i = 0; i < 5; i++) {
      assert.strictEqual(await get().borrow(200, 500), 25);
      await scheduler.wait(3000);
    }
    assert.strictEqual(await get().ping(), 2);
    assert.strictEqual(loads.get(name), 1);
  },
};

// A Worker that hits the limit again and again is not loaded in a loop.
export let repeatedStopsArePaused = {
  async test(ctrl, env) {
    const loads = new Map();
    const name = 'repeatedStopsArePaused';
    const get = () => newWorker(env, loads, name).getEntrypoint();
    await assert.rejects(get().growAtOnce(), assertMemoryLimitError);
    await assert.rejects(get().growAtOnce(), assertMemoryLimitError);
    assert.strictEqual(loads.get(name), 2);

    const pausedAt = Date.now();
    await assert.rejects(async () => {
      await get().ping();
    }, /exceeded memory limit repeatedly/);
    assert.strictEqual(loads.get(name), 2);

    // Other names are not paused, and this one comes back by itself.
    await newWorker(env, loads, `${name}Neighbor`).getEntrypoint().ping();
    assert.ok(
      await eventually(async () => {
        try {
          return (await get().ping()) > 0;
        } catch (e) {
          assertMemoryLimitError(e);
          return false;
        }
      })
    );
    assert.ok(Date.now() - pausedAt > 2000, 'was not paused');
    assert.strictEqual(loads.get(name), 3);
  },
};

let backgroundSteps = 0;
export class Sink extends WorkerEntrypoint {
  step() {
    ++backgroundSteps;
  }
}

// Dropping a Worker from the cache must not cut off its waitUntil() work.
export let droppedCopyFinishesBackgroundWork = {
  async test(ctrl, env, ctx) {
    await env.tinyLoader
      .get('background', () => ({
        compatibilityDate: '2025-01-01',
        mainModule: 'main.js',
        modules: { 'main.js': MAIN_MODULE },
        globalOutbound: null,
        env: { SINK: ctx.exports.Sink({ props: {} }) },
      }))
      .getEntrypoint()
      .background(10);
    gc();
    await eventually(() => backgroundSteps === 10, 10_000);
    assert.strictEqual(backgroundSteps, 10);
  },
};

// Tail events are delivered to a different execution context; bounce them back through an actor.
export class RendezvousActor extends DurableObject {
  promiseAndResolvers = Promise.withResolvers();
  resolve(value) {
    this.promiseAndResolvers.resolve(value);
  }
  wait() {
    return this.promiseAndResolvers.promise;
  }
}

export class MemoryTail extends WorkerEntrypoint {
  async tail(events) {
    await this.ctx.exports.RendezvousActor.getByName('tail').resolve(
      events.map((e) => e.outcome)
    );
  }
}

export let tailReportsExceededMemory = {
  async test(ctrl, env, ctx) {
    const worker = newWorker(env, new Map(), 'tailReportsExceededMemory', {
      tails: [ctx.exports.MemoryTail({ props: {} })],
    });
    await assert.rejects(
      worker.getEntrypoint().growAtOnce(),
      assertMemoryLimitError
    );
    const outcomes = await ctx.exports.RendezvousActor.getByName('tail').wait();
    assert.deepStrictEqual(outcomes, ['exceededMemory']);
  },
};
