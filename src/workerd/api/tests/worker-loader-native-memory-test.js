// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
import assert from 'node:assert';

// Lets the checks of `processMemoryTargetBytes`, `reportNativeMemory` and
// `workerMemoryReportSeconds` run in full, for the build with AddressSanitizer. What they log and
// how long they take is checked from outside, in ploy/smoke-test/process-memory.mjs.

// The estimate starts after two minutes, and takes a few checks, which are 5 seconds apart.
const ESTIMATE_MS = 160_000;

const MAIN_MODULE = `
  import {WorkerEntrypoint} from "cloudflare:workers";

  const retained = [];
  let requests = 0;

  export default class extends WorkerEntrypoint {
    ping() { return ++requests; }

    // More than the budget, and V8 is not told about it.
    holdHeaders() {
      for (let i = 0; i < 2000; i++) {
        const headers = new Headers();
        for (let j = 0; j < 20; j++) headers.set("x-h" + j, "v".repeat(2000) + i);
        retained.push(headers);
      }
    }

    holdOneWithManyValues() {
      const headers = new Headers();
      for (let i = 0; i < 100000; i++) headers.append("x-many", "v");
      retained.push(headers);
    }

    // One of two branches is never read.
    async holdTee() {
      const { readable, writable } = new IdentityTransformStream();
      const [read, unread] = readable.tee();
      const writer = writable.getWriter();
      const reader = read.getReader();
      const chunk = new Uint8Array(65536).fill(1);
      for (let i = 0; i < 1280; i++) {
        const written = writer.write(chunk);
        for (let left = chunk.length; left > 0; ) left -= (await reader.read()).value.length;
        await written;
      }
      retained.push(unread);
      this.ctx.waitUntil(scheduler.wait(200000));
    }
  }
`;

export let estimateUnloadsNobody = {
  async test(ctrl, env) {
    const loads = [];
    const get = (name) =>
      env.loader
        .get(name, () => {
          loads.push(name);
          return {
            compatibilityDate: '2025-01-01',
            mainModule: 'main.js',
            modules: { 'main.js': MAIN_MODULE },
            globalOutbound: null,
          };
        })
        .getEntrypoint();
    await get('headers').holdHeaders();
    await get('many').holdOneWithManyValues();
    await get('tee').holdTee();

    for (let waited = 0; waited < ESTIMATE_MS; waited += 1000) {
      // Objects come and go while the walk over them is under way.
      await get('headers').ping();
      await scheduler.wait(1000);
    }
    await get('many').ping();
    await get('tee').ping();
    assert.deepStrictEqual(loads, ['headers', 'many', 'tee']);
  },
};
