// Copyright (c) 2026 Ploy
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
import assert from 'node:assert';
import { WorkerEntrypoint } from 'cloudflare:workers';

// Tests for `drop()` on Worker Loader bindings. ploy/smoke-test/drop.sh checks from the outside that
// the memory of dropped Workers is freed.

const MAIN_MODULE = `
  import {WorkerEntrypoint} from "cloudflare:workers";
  let requests = 0;
  export default class extends WorkerEntrypoint {
    ping() { return ++requests; }
    async slow(ms) {
      await scheduler.wait(ms);
      return ++requests;
    }
    background(steps) {
      this.ctx.waitUntil((async () => {
        for (let i = 0; i < steps; i++) {
          await scheduler.wait(50);
          await this.env.SINK.step();
        }
      })());
    }
    fetch(request) {
      if (request.headers.get("Upgrade") === "websocket") {
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        server.addEventListener("message", (event) => {
          server.send(event.data + " " + ++requests);
        });
        server.addEventListener("close", () => server.close());
        return new Response(null, { status: 101, webSocket: client });
      }
      let chunks = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (chunks === 10) return controller.close();
          await scheduler.wait(50);
          controller.enqueue(new TextEncoder().encode(String(chunks++)));
        },
      }));
    }
  }
`;

let backgroundSteps = 0;
export class Sink extends WorkerEntrypoint {
  step() {
    ++backgroundSteps;
  }
}

// Returns a function that gets the entrypoint of the named Worker, and counts its loads.
function dynamicWorker(env, ctx, name) {
  const get = (beforeLoad) =>
    env.loader
      .get(name, async () => {
        ++get.loads;
        await beforeLoad;
        return {
          compatibilityDate: '2025-01-01',
          compatibilityFlags: ['streams_enable_constructors'],
          mainModule: 'main.js',
          modules: { 'main.js': MAIN_MODULE },
          globalOutbound: null,
          env: { SINK: ctx.exports.Sink({ props: {} }) },
        };
      })
      .getEntrypoint();
  get.loads = 0;
  return get;
}

export let droppedWorkerIsLoadedAgain = {
  async test(ctrl, env, ctx) {
    const get = dynamicWorker(env, ctx, 'loadedAgain');
    const other = dynamicWorker(env, ctx, 'other');
    assert.strictEqual(await get().ping(), 1);
    assert.strictEqual(await get().ping(), 2);
    assert.strictEqual(await other().ping(), 1);

    assert.strictEqual(env.loader.drop('loadedAgain'), true);
    assert.strictEqual(env.loader.drop('loadedAgain'), false);
    assert.strictEqual(env.loader.drop('neverLoaded'), false);

    assert.strictEqual(await get().ping(), 1);
    assert.strictEqual(get.loads, 2);
    assert.strictEqual(await other().ping(), 2);
    assert.strictEqual(other.loads, 1);
  },
};

export let runningWorkFinishes = {
  async test(ctrl, env, ctx) {
    const get = dynamicWorker(env, ctx, 'running');
    assert.strictEqual(await get().ping(), 1);

    const slow = get().slow(300);
    const stream = await get().fetch('http://example.com/');
    const { webSocket } = await get().fetch('http://example.com/', {
      headers: { Upgrade: 'websocket' },
    });
    webSocket.accept();
    const echo = (message) =>
      new Promise((resolve, reject) => {
        webSocket.addEventListener('message', (e) => resolve(e.data), {
          once: true,
        });
        webSocket.addEventListener('close', () => reject(new Error('closed')), {
          once: true,
        });
        webSocket.send(message);
      });
    assert.strictEqual(await echo('before'), 'before 2');

    assert.strictEqual(env.loader.drop('running'), true);
    gc();

    // New requests get a new copy; everything that was running stays on the old one.
    assert.strictEqual(await get().ping(), 1);
    assert.strictEqual(await slow, 3);
    assert.strictEqual(await stream.text(), '0123456789');
    assert.strictEqual(await echo('after'), 'after 4');
    webSocket.close();

    // The end of the old copy does not touch the new one.
    gc();
    await scheduler.wait(100);
    assert.strictEqual(await get().ping(), 2);
    assert.strictEqual(get.loads, 2);
  },
};

export let backgroundWorkFinishes = {
  async test(ctrl, env, ctx) {
    const get = dynamicWorker(env, ctx, 'background');
    await get().background(10);
    assert.strictEqual(env.loader.drop('background'), true);
    gc();
    for (let i = 0; i < 100 && backgroundSteps < 10; i++) {
      await scheduler.wait(50);
    }
    assert.strictEqual(backgroundSteps, 10);
  },
};

export let entrypointOutlivesDrop = {
  async test(ctrl, env, ctx) {
    const get = dynamicWorker(env, ctx, 'entrypoint');
    const entrypoint = get();
    assert.strictEqual(await entrypoint.ping(), 1);
    assert.strictEqual(env.loader.drop('entrypoint'), true);
    assert.strictEqual(await entrypoint.ping(), 2);
    assert.strictEqual(get.loads, 1);
  },
};

export let dropWhileLoading = {
  async test(ctrl, env, ctx) {
    const get = dynamicWorker(env, ctx, 'loading');
    const { promise, resolve } = Promise.withResolvers();
    const first = get(promise).ping();
    await scheduler.wait(20);
    assert.strictEqual(get.loads, 1);
    assert.strictEqual(env.loader.drop('loading'), true);

    assert.strictEqual(await get().ping(), 1);
    assert.strictEqual(get.loads, 2);
    resolve();
    assert.strictEqual(await first, 1);
    assert.strictEqual(await get().ping(), 2);
    assert.strictEqual(get.loads, 2);
  },
};
