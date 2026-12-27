// A tenant that holds 64 MiB. /stream sends a byte every 20 ms for as long as it is read.
const TENANT = `
const retained = new Uint8Array(64 * 1024 * 1024).fill(1);
export default {
  fetch(request) {
    if (new URL(request.url).pathname !== "/stream") return new Response(String(retained.length));
    return new Response(new ReadableStream({
      async pull(controller) {
        await scheduler.wait(20);
        controller.enqueue(new TextEncoder().encode("."));
      },
    }));
  }
};`;

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    const name = url.searchParams.get('name');
    if (url.pathname === '/drop')
      return new Response(String(env.loader.drop(name)));
    const worker = env.loader.get(name, () => ({
      compatibilityDate: '2025-09-15',
      mainModule: 'tenant.js',
      modules: { 'tenant.js': TENANT },
      globalOutbound: null,
    }));
    return worker.getEntrypoint().fetch(request);
  },
};
