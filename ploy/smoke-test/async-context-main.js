import code from 'app.txt';

export default {
  async fetch(request, env) {
    // Clean up in every isolate, so the memory of the process can be compared as well.
    if (new URL(request.url).pathname === '/gc') {
      await env.assets.fetch(request.url);
      gc();
    }
    const worker = env.loader.get('app', () => ({
      compatibilityDate: '2025-09-15',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'app.js',
      modules: { 'app.js': code },
      env: { ASSETS: env.assets },
      globalOutbound: null,
      tails: [env.assets],
    }));
    return worker.getEntrypoint().fetch(request);
  },
};
