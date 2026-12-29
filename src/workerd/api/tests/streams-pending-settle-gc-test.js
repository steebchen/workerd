// Pending reads are visited by the garbage collector while they wait in their stream's queue. These
// tests settle them in every way, with a collection right before and during it, and check that each
// read gets its answer. See streams-pending-gc-test.js for the streams that are collected.
import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert';

// More than the queue has room for at first, so that it moves the reads when it grows.
const READS = 20;

async function collectGarbage() {
  for (let i = 0; i < 3; i++) {
    await scheduler.wait(1);
    gc();
  }
}

function open(source = {}, count = READS) {
  let controller;
  const stream = new ReadableStream({
    ...source,
    start(c) {
      controller = c;
    },
  });
  const reader = stream.getReader();
  const reads = [];
  for (let i = 0; i < count; i++) {
    reads.push(reader.read());
    if (i % 7 === 6) gc();
  }
  return { controller, reader, reads };
}

const text = (value) => new TextDecoder().decode(value);

export const answeredLate = {
  async test() {
    const { controller, reads } = open();
    await collectGarbage();
    for (let i = 0; i < READS; i++) {
      controller.enqueue({ i });
      gc();
    }
    deepStrictEqual(
      await Promise.all(reads),
      reads.map((_, i) => ({ value: { i }, done: false }))
    );
  },
};

export const readsAddedAfterCollection = {
  async test() {
    const { controller, reader, reads } = open({}, 3);
    await collectGarbage();
    for (let i = 0; i < READS; i++) reads.push(reader.read());
    await collectGarbage();
    controller.enqueue('first');
    controller.close();
    const [first, ...rest] = await Promise.all(reads);
    strictEqual(first.value, 'first');
    ok(rest.every(({ done, value }) => done && value === undefined));
  },
};

export const canceled = {
  async test() {
    for (const type of [undefined, 'bytes']) {
      let reason;
      const { reader, reads } = open({
        type,
        async cancel(r) {
          gc();
          await collectGarbage();
          reason = r;
        },
      });
      await collectGarbage();
      await reader.cancel('enough');
      strictEqual(reason, 'enough');
      ok((await Promise.all(reads)).every(({ done }) => done));
    }
  },
};

// Resolving a promise with an object looks up its `then`, which runs a collection each time the
// answer of one of the reads is handed out.
export const collectionBetweenTwoAnswers = {
  async test() {
    let calls = 0;
    const settle = {
      close: ({ controller }) => controller.close(),
      cancel: ({ reader }) => reader.cancel(),
      error: ({ controller }) => controller.error(new Error('failed')),
      releaseLock: ({ reader }) => reader.releaseLock(),
    };
    for (const [name, act] of Object.entries(settle)) {
      for (const type of [undefined, 'bytes']) {
        const opened = open({ type });
        await collectGarbage();
        Object.defineProperty(Object.prototype, 'then', {
          configurable: true,
          get() {
            calls++;
            gc();
            return undefined;
          },
        });
        let results;
        try {
          act(opened);
          results = await Promise.allSettled(opened.reads);
        } finally {
          delete Object.prototype.then;
        }
        const failed = name === 'error' || name === 'releaseLock';
        for (const { status, value } of results) {
          strictEqual(status, failed ? 'rejected' : 'fulfilled', name);
          if (!failed) ok(value.done, name);
        }
      }
    }
    ok(calls > 0);
  },
};

// The cancel algorithm runs while the reads of the reader that canceled are already settled, and
// what is left of the stream is reachable from the algorithm alone.
export const canceledThroughAbandonedReader = {
  async test() {
    let finish;
    const reads = (() => {
      const { reader, reads } = open({
        cancel: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      });
      reads.push(reader.cancel().then(() => ({ done: true })));
      return reads;
    })();
    await collectGarbage();
    finish();
    await collectGarbage();
    ok((await Promise.all(reads)).every(({ done }) => done));
  },
};

export const erroredByLiveController = {
  async test() {
    let controller;
    const reads = (() => {
      const opened = open();
      controller = opened.controller;
      return opened.reads;
    })();
    await collectGarbage();
    controller.error(new Error('failed late'));
    gc();
    for (const read of reads) await rejects(read, { message: 'failed late' });
  },
};

export const releasedAndReadAgain = {
  async test() {
    let controller;
    const stream = new ReadableStream({
      start(c) {
        controller = c;
      },
    });
    const first = stream.getReader();
    const abandoned = Array.from({ length: READS }, () => first.read());
    await collectGarbage();
    first.releaseLock();
    gc();
    for (const read of abandoned) await rejects(read, TypeError);
    const second = stream.getReader();
    const read = second.read();
    await collectGarbage();
    controller.enqueue('for the second reader');
    strictEqual((await read).value, 'for the second reader');
  },
};

export const byobReadAnsweredLate = {
  async test() {
    let request;
    const read = (() => {
      const stream = new ReadableStream({
        type: 'bytes',
        async pull(controller) {
          request = controller.byobRequest;
          await collectGarbage();
          new Uint8Array(request.view.buffer).set([1, 2, 3]);
          gc();
          request.respond(3);
        },
      });
      return stream.getReader({ mode: 'byob' }).read(new Uint8Array(8));
    })();
    await collectGarbage();
    const { value, done } = await read;
    ok(!done);
    deepStrictEqual([...value], [1, 2, 3]);
  },
};

// Reads into `size` bytes from a source that keeps nothing but the request, which it passes on.
function readByRequestAlone(onRequest, { size = 8, min } = {}) {
  return new ReadableStream({
    type: 'bytes',
    pull(controller) {
      onRequest(controller.byobRequest);
    },
  })
    .getReader({ mode: 'byob' })
    .read(new Uint8Array(size), { min });
}

// The request holds its controller, and so the read that it answers.
export const byobReadAnsweredByRequestAlone = {
  async test() {
    const answers = {
      respond(request) {
        request.view[0] = 7;
        request.respond(1);
      },
      respondWithNewView(request) {
        const { buffer, byteOffset } = request.view;
        const view = new Uint8Array(buffer, byteOffset, 1);
        view[0] = 7;
        request.respondWithNewView(view);
      },
    };
    for (const [name, answer] of Object.entries(answers)) {
      let request;
      let result;
      readByRequestAlone((r) => (request ??= r)).then((r) => (result = r));
      await collectGarbage();
      answer(request);
      await collectGarbage();
      ok(result, name);
      ok(!result.done, name);
      deepStrictEqual([...result.value], [7], name);
    }
  },
};

export const byobReadAnsweredInPartsByRequestAlone = {
  async test() {
    let request;
    let result;
    readByRequestAlone((r) => (request ??= r), { min: 3 }).then(
      (r) => (result = r)
    );
    for (let i = 1; i <= 3; i++) {
      await collectGarbage();
      strictEqual(result, undefined);
      request.view[0] = i;
      request.respond(1);
    }
    await collectGarbage();
    deepStrictEqual([...result.value], [1, 2, 3]);
  },
};

// A request that is not reachable itself must not keep its stream, also if the stream reaches it.
export const abandonedByobRequestIsCollected = {
  async test() {
    const refs = [];
    const abandon = {
      'never asked for': () => {},
      'dropped by the source': (c) => void c.byobRequest,
      'kept by the source': (c, source) => (source.request = c.byobRequest),
      'pointing to its controller': (c) => (c.byobRequest.controller = c),
      closed: (c, source) => {
        source.request = c.byobRequest;
        c.close();
        source.request.respond(0);
      },
      // With pedantic_wpt, close() makes a request that JavaScript has never seen.
      'closed without a request': (c) => c.close(),
      errored: (c, source) => {
        source.request = c.byobRequest;
        c.error(new Error('failed'));
      },
    };
    for (const [name, act] of Object.entries(abandon)) {
      for (let i = 0; i < 20; i++) {
        const source = {
          type: 'bytes',
          pull(controller) {
            if (!source.pulled) act(controller, source);
            source.pulled = true;
          },
        };
        const stream = new ReadableStream(source);
        const reader = stream.getReader({ mode: 'byob' });
        reader.read(new Uint8Array(8)).catch(() => {});
        refs.push([name, new WeakRef(stream)]);
      }
      await collectGarbage();
    }
    await collectGarbage();
    const left = refs.filter(([, ref]) => ref.deref()).map(([name]) => name);
    // The last one may still be referenced from the stack.
    ok(left.length <= 1, `not collected: ${left}`);
  },
};

export const answeredByobRequestKeepsNothing = {
  async test() {
    let request;
    let controller;
    (() => {
      new ReadableStream({
        type: 'bytes',
        pull(c) {
          controller ??= new WeakRef(c);
          request ??= c.byobRequest;
        },
      })
        .getReader({ mode: 'byob' })
        .read(new Uint8Array(8));
    })();
    await collectGarbage();
    ok(controller.deref());
    await collectGarbage();
    request.respond(1);
    await collectGarbage();
    strictEqual(request.view, null);
    strictEqual(controller.deref(), undefined);
  },
};

export const byobReadCanceled = {
  async test() {
    let request;
    const stream = new ReadableStream({
      type: 'bytes',
      pull(controller) {
        request = controller.byobRequest;
      },
    });
    const reader = stream.getReader({ mode: 'byob' });
    const read = reader.read(new Uint8Array(8));
    await collectGarbage();
    await reader.cancel();
    ok((await read).done);
    gc();
    // The request can be answered no more, and must not reach the read that is gone.
    try {
      request.respond(1);
    } catch {
      // Expected.
    }
  },
};

export const branchesOfTeeSettleApart = {
  async test() {
    for (const type of [undefined, 'bytes']) {
      let controller;
      const [a, b] = new ReadableStream({
        type,
        start(c) {
          controller = c;
        },
      }).tee();
      const canceled = a.getReader();
      const canceledReads = [canceled.read(), canceled.read()];
      const left = b.getReader();
      const leftReads = [left.read(), left.read()];
      await collectGarbage();
      canceled.cancel();
      await collectGarbage();
      ok((await Promise.all(canceledReads)).every(({ done }) => done));
      const chunk = new TextEncoder().encode('chunk');
      controller.enqueue(chunk);
      await collectGarbage();
      controller.close();
      if (type) controller.byobRequest?.respond(0);
      const [answered, ended] = await Promise.all(leftReads);
      strictEqual(text(answered.value), 'chunk');
      ok(ended.done);
    }
  },
};

export const bodyReadAnsweredLate = {
  async test() {
    let controller;
    const { readable, writable } = new TransformStream();
    const transformed = new Response(readable).text();
    const body = new Response(
      new ReadableStream({
        type: 'bytes',
        start(c) {
          controller = c;
        },
      })
    ).text();
    await collectGarbage();
    const writer = writable.getWriter();
    writer.write(new TextEncoder().encode('through a transform'));
    await collectGarbage();
    writer.close();
    controller.enqueue(new TextEncoder().encode('body'));
    await collectGarbage();
    controller.close();
    strictEqual(await transformed, 'through a transform');
    strictEqual(await body, 'body');
  },
};

// Reads that are never answered must not break the ones that are.
export const manyAbandoned = {
  async test() {
    const refs = [];
    for (let i = 0; i < 200; i++) {
      const { reader, controller } = open(
        { type: i % 2 ? 'bytes' : undefined },
        2
      );
      if (i % 5 === 0) reader.cancel();
      if (i % 5 === 1) reader.releaseLock();
      if (i % 5 === 2) controller.enqueue(new Uint8Array(1));
      refs.push(new WeakRef(reader));
    }
    await collectGarbage();
    await answeredLate.test();
    // The last few may still be referenced from the stack.
    ok(refs.filter((ref) => ref.deref()).length < 10);
  },
};
