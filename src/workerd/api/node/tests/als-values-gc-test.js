// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

// Stored values are traced through the frame that holds them. These tests make sure that a value
// stays there for as long as anything can still run in its frame, whichever way the frame is kept.

import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { deepStrictEqual, strictEqual } from 'node:assert';

const als = new AsyncLocalStorage();
const other = new AsyncLocalStorage();

// Looking a string up as a property key internalizes it: the original becomes a forwarder to the
// internalized copy, which the garbage collector handles separately from other values.
function internalize(string) {
  return { [string]: true }[string];
}

function newStores() {
  const id = crypto.randomUUID();
  const string = crypto.randomUUID();
  internalize(string);
  const expected = `${string.slice(0, 18)}${string.slice(18)}`;
  return { object: { id, nested: { id } }, string, id, expected };
}

function check(where, id, expected) {
  deepStrictEqual(als.getStore(), { id, nested: { id } }, where);
  strictEqual(other.getStore(), expected, where);
}

// Runs `callback` in a frame with one object and one string value. Only the frame keeps them.
function runWithStores(callback) {
  const { object, string, id, expected } = newStores();
  return als.run(object, () =>
    other.run(string, () => callback((where) => check(where, id, expected)))
  );
}

function collect() {
  const garbage = [];
  for (let i = 0; i < 2_000; i++) garbage.push({ i, list: [i] });
  gc({ type: 'minor' });
  gc();
  gc({ type: 'minor' });
}

async function collectAcrossTurns() {
  for (let i = 0; i < 5; i++) {
    collect();
    await scheduler.wait(1);
  }
}

export default {
  async fetch(request) {
    return runWithStores((verify) => {
      collect();
      verify('request');
      const body = new ReadableStream({
        async start(controller) {
          for (let i = 0; i < 5; i++) {
            await scheduler.wait(1);
            collect();
            verify('stream');
            controller.enqueue(new TextEncoder().encode('x'));
          }
          controller.close();
        },
      });
      return new Response(body);
    });
  },
};

export const requestAndStream = {
  async test(_, env) {
    const response = await env.SELF.fetch('http://test/');
    await collectAcrossTurns();
    strictEqual(await response.text(), 'xxxxx');
  },
};

export const htmlRewriter = {
  async test() {
    const seen = [];
    const response = runWithStores((verify) =>
      new HTMLRewriter()
        .on('p', {
          async element() {
            verify('rewriter');
            await scheduler.wait(1);
            collect();
            verify('rewriter after a wait');
            seen.push('p');
          },
        })
        .transform(new Response('<p>1</p><p>2</p>'))
    );
    await collectAcrossTurns();
    strictEqual(await response.text(), '<p>1</p><p>2</p>');
    deepStrictEqual(seen, ['p', 'p']);
  },
};

export const timers = {
  async test() {
    const timeout = Promise.withResolvers();
    const interval = Promise.withResolvers();
    runWithStores((verify) => {
      setTimeout(() => {
        try {
          collect();
          verify('timeout');
          timeout.resolve();
        } catch (error) {
          timeout.reject(error);
        }
      }, 20);
    });
    runWithStores((verify) => {
      let ticks = 0;
      const id = setInterval(() => {
        try {
          collect();
          verify('interval');
          if (++ticks < 5) return;
          interval.resolve();
        } catch (error) {
          interval.reject(error);
        }
        clearInterval(id);
      }, 5);
    });
    await collectAcrossTurns();
    await Promise.all([timeout.promise, interval.promise]);
  },
};

export const promises = {
  async test() {
    const gate = Promise.withResolvers();
    const pending = [];
    runWithStores((verify) => {
      pending.push(gate.promise.then(() => verify('then')));
      pending.push(
        (async () => {
          for (let i = 0; i < 5; i++) {
            await scheduler.wait(1);
            collect();
            verify('await');
          }
        })()
      );
      queueMicrotask(() =>
        pending.push(scheduler.wait(5).then(() => verify('microtask')))
      );
    });
    await collectAcrossTurns();
    gate.resolve();
    await Promise.all(pending);
  },
};

export const capturedFrames = {
  async test() {
    const { snapshot, bound, resource, verify } = runWithStores((verify) => ({
      snapshot: AsyncLocalStorage.snapshot(),
      bound: AsyncLocalStorage.bind(() => verify('bind')),
      resource: new AsyncResource('test'),
      verify,
    }));
    await collectAcrossTurns();
    snapshot(() => verify('snapshot'));
    bound();
    resource.runInAsyncScope(() => verify('resource'));
    strictEqual(als.getStore(), undefined);
  },
};

export const nestedFrames = {
  async test() {
    // A frame made inside another one copies its values. They must outlive the outer frame.
    const inner = runWithStores((verify) =>
      new AsyncLocalStorage().run(1, () => {
        const run = AsyncLocalStorage.snapshot();
        return () => run(() => verify('inner frame'));
      })
    );
    await collectAcrossTurns();
    inner();
  },
};

export const manyStringValues = {
  test() {
    // Strings move from the young generation while marking runs, in frames of every age.
    const kept = [];
    for (let i = 0; i < 2_000; i++) {
      kept.push(
        runWithStores((verify) => {
          const run = AsyncLocalStorage.snapshot();
          return () => run(() => verify(`value ${i}`));
        })
      );
      if (kept.length > 50) kept.shift();
      const garbage = [];
      for (let j = 0; j < 300; j++) garbage.push({ j, list: [j] });
      if (i % 20 === 0) gc({ type: 'minor' });
      if (i % 10 === 0) for (const verify of kept) verify();
    }
  },
};

export const internalizedAbortReason = {
  test() {
    // The same collector path with a value that is traced by another API. A signal's reason is
    // already traced, so this shows the V8 fault without any async context.
    const kept = [];
    for (let i = 0; i < 2_000; i++) {
      const controller = new AbortController();
      const reason = crypto.randomUUID();
      controller.abort(reason);
      kept.push({ signal: controller.signal, reason });
      internalize(reason);
      if (kept.length > 50) kept.shift();
      const garbage = [];
      for (let j = 0; j < 300; j++) garbage.push({ j, list: [j] });
      if (i % 20 === 0) gc({ type: 'minor' });
      for (const { signal, reason } of kept) strictEqual(signal.reason, reason);
    }
  },
};
