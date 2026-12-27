const TENANT = `
const retained = [];
let requests = 0;
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/native") {
      // About 200 MiB of native memory that V8 is not told about, and 40 MiB on the heap.
      for (let i = 0; i < 40; i++) retained.push(new Array(131072).fill(1.5));
      for (let i = 0; i < 5000; i++) {
        const headers = new Headers();
        for (let j = 0; j < 20; j++) headers.set("x-h" + j, "v".repeat(2000) + i);
        retained.push(headers);
      }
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
