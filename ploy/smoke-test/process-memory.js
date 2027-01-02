const TENANT = `
const retained = [];
let requests = 0;
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/release") {
      retained.length = 0;
      for (let i = 0; i < 3; i++) {
        gc();
        await scheduler.wait(10);
      }
    }
    if (url.pathname === "/many") {
      const headers = new Headers();
      for (let i = 0; i < 1000000; i++) headers.append("x-many", "v");
      retained.push(headers);
    }
    if (url.pathname.startsWith("/objects/")) {
      // Small objects that refer to each other all over the heap, about 90 bytes each.
      const all = [];
      const count = Number(url.pathname.slice(9));
      for (let i = 0; i < count; i++) {
        all.push({ last: all[i - 1], any: all[(Math.random() * i) | 0], text: "k" + i, i });
      }
      retained.push(all);
    }
    if (["/native", "/many"].includes(url.pathname) || url.pathname.startsWith("/objects/")) {
      // About 200 MiB of native memory that V8 is not told about, and 40 MiB on the heap.
      for (let i = 0; i < 40; i++) retained.push(new Array(131072).fill(1.5));
      for (let i = 0; i < 5000; i++) {
        const headers = new Headers();
        for (let j = 0; j < 20; j++) headers.set("x-h" + j, "v".repeat(2000) + i);
        retained.push(headers);
      }
    }
    if (url.pathname === "/tee") {
      // 200 MiB that only one of two branches has read.
      const { readable, writable } = new IdentityTransformStream();
      const [read, unread] = readable.tee();
      const writer = writable.getWriter();
      const reader = read.getReader();
      const chunk = new Uint8Array(65536).fill(1);
      for (let i = 0; i < 3200; i++) {
        const written = writer.write(chunk);
        for (let left = chunk.length; left > 0; ) left -= (await reader.read()).value.length;
        await written;
      }
      retained.push(unread);
      ctx.waitUntil(scheduler.wait(600000));
    }
    if (url.pathname === "/buffers") {
      // 200 MiB that V8 is told about.
      for (let i = 0; i < 20; i++) retained.push(new Uint8Array(10485760).fill(1));
    }
    if (url.pathname === "/heap") {
      for (let i = 0; i < 300; i++) retained.push(new Array(131072).fill(1.5));
    }
    return new Response("requests=" + ++requests);
  }
};`;
const loads = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const name = url.searchParams.get('name');
    if (url.pathname === '/loads')
      return new Response(String(loads.get(name) ?? 0));
    const worker = env.loader.get(name, () => {
      loads.set(name, (loads.get(name) ?? 0) + 1);
      return {
        compatibilityDate: '2025-09-15',
        mainModule: 'tenant.js',
        modules: { 'tenant.js': TENANT },
        globalOutbound: null,
      };
    });
    return worker.getEntrypoint().fetch('http://tenant' + url.pathname);
  },
};
