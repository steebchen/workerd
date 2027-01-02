const TENANT = `
const retained = [];
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const mib = Number(url.searchParams.get("mib"));
    // Given up only once all of it is there, so that it takes a full collection to free it.
    const garbage = [];
    const target = url.pathname === "/garbage" ? garbage : retained;
    const buffers = url.searchParams.has("buffers");
    for (let i = 0; i < mib; i++) {
      target.push(buffers ? new Uint8Array(1048576).fill(1) : new Array(131072).fill(1.5));
    }
    if (url.pathname === "/collect") {
      for (let i = 0; i < 3; i++) {
        gc();
        await scheduler.wait(10);
      }
    }
    if (url.pathname === "/stream") {
      return new Response(new ReadableStream({
        async pull(controller) {
          await scheduler.wait(100);
          controller.enqueue(new TextEncoder().encode("."));
        },
      }));
    }
    return new Response("holding " + retained.length);
  }
};`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const name = url.searchParams.get('name');
    const worker = env.loader.get(name, async () => {
      if (name === 'failing') throw new Error('made-up-secret');
      if (name === 'loading') await scheduler.wait(600_000);
      return {
        compatibilityDate: '2025-09-15',
        mainModule: 'tenant.js',
        modules: { 'tenant.js': TENANT },
        globalOutbound: null,
        env: { SECRET: 'made-up-secret' },
      };
    });
    return worker
      .getEntrypoint()
      .fetch(`http://tenant${url.pathname}${url.search}`);
  },
};
