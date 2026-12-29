// A tenant shaped like a Next.js server: everything a request does runs inside AsyncLocalStorage
// stores, and the Response is made in there too, so a store and its Response reach each other.
import { AsyncLocalStorage } from 'node:async_hooks';

const requestContext = new AsyncLocalStorage();
const workStore = new AsyncLocalStorage();
const encoder = new TextEncoder();
const CHUNK = `<li class="row">${'content '.repeat(120)}</li>\n`;

function render(rows) {
  const tree = Array.from({ length: rows }, (_, i) => ({
    type: 'li',
    key: i,
    props: { i },
  }));
  workStore.getStore().tree = tree;
  return tree;
}

function stream(chunks, wait) {
  const { readable, writable } = new TransformStream();
  const write = async () => {
    const writer = writable.getWriter();
    try {
      for (let i = 0; i < chunks; i++) {
        if (i % 8 === 7) await scheduler.wait(wait);
        workStore.getStore().written = i;
        await writer.write(encoder.encode(CHUNK));
      }
      await writer.close();
    } catch {
      // The client went away.
    }
  };
  requestContext.getStore().pending.push(write());
  return readable;
}

async function route(url, env) {
  switch (url.pathname) {
    case '/page':
      render(400);
      return new Response(stream(70, 0), {
        headers: { 'content-type': 'text/html' },
      });
    case '/rsc':
      render(300);
      return new Response(stream(46, 0), {
        headers: { 'content-type': 'text/x-component' },
      });
    case '/rsc-slow':
      render(300);
      return new Response(stream(46, 20), {
        headers: { 'content-type': 'text/x-component' },
      });
    case '/abandoned': {
      const rows = render(100);
      const chunks = new ReadableStream({
        start: (controller) => controller.enqueue(`rows ${rows.length}`),
      }).getReader();
      const { value } = await chunks.read();
      // Nothing follows, and nobody waits for it.
      chunks.read();
      return new Response(value);
    }
    case '/lookup': {
      const found = await env.ASSETS.fetch('http://assets/missing.js');
      workStore.getStore().lookup = found;
      return new Response(found.body, { status: found.status });
    }
    case '/cache': {
      const cached = await env.ASSETS.fetch('http://assets/page.cache');
      const entry = await cached.json();
      workStore.getStore().entry = entry;
      return new Response(`rows ${entry.rows.length}`);
    }
    default: {
      const asset = await env.ASSETS.fetch('http://assets/missing.html');
      workStore.getStore().asset = asset;
      render(1_500);
      const error = new Error('NEXT_HTTP_ERROR_FALLBACK;404');
      workStore.getStore().error = error;
      return new Response(stream(20, 0), {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/gc') {
      for (let i = 0; i < 6; i++) {
        await scheduler.wait(5);
        gc();
      }
      return new Response('ok');
    }
    const context = { id: crypto.randomUUID(), pending: [], request };
    return requestContext.run(context, () =>
      workStore.run(
        { url, headers: new Headers(request.headers) },
        async () => {
          const response = await route(url, env);
          context.response = response;
          ctx.waitUntil(Promise.all(context.pending));
          return response;
        }
      )
    );
  },
};
