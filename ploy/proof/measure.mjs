// Usage: node measure.mjs <label>=<workerd binary>...
// Runs Ploy's handler (HANDLER_DIR) with its real configuration on stand-ins for storage and the
// internal API, and loads a Next.js build (APP_DIR/dist) and a small stream app into it.
// By default it measures the heap of each app after a garbage collection. With PLATEAU=1 it sends
// the same rounds to every binary, without collecting, until the memory of the whole process stays
// within 5% for five rounds in a row.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const HANDLER = process.env.HANDLER_DIR;
const PLATEAU = process.env.PLATEAU === '1';
const REQUESTS = Number(process.env.REQUESTS ?? 1500);
const PORTS = {
  http: 18080,
  internal: 18081,
  preflight: 18082,
  inspector: 18083,
  api: 18084,
  s3: 18085,
};
const MIB = 1048576;
const STREAMS = `
const CHUNK = new Uint8Array(65536);
for (let i = 0; i < CHUNK.length; i++) CHUNK[i] = i * 31;
function source(mib, onCancel) {
  let left = mib * 16;
  return new ReadableStream({
    async pull(c) { if (left-- === 0) return c.close(); if (left % 64 === 0) await scheduler.wait(1); c.enqueue(CHUNK.slice()); },
    cancel() { onCancel?.(); },
  });
}
let canceled = 0;
export default { async fetch(request) {
  const url = new URL(request.url);
  const mib = Number(url.searchParams.get('mib') ?? 1);
  switch (url.pathname) {
    case '/big': return new Response(source(mib, () => canceled++));
    case '/transform': return new Response(source(mib).pipeThrough(new TransformStream({ transform(x, c) { c.enqueue(x); } })));
    case '/tee': { const [a, b] = source(mib).tee(); const other = (async () => { let n = 0; for await (const x of b) n += x.length; return n; })();
      return new Response(a.pipeThrough(new TransformStream({ async flush() { if (await other !== mib * 1048576) throw new Error('tee'); } }))); }
    case '/echo': return new Response(request.body);
    case '/canceled': return new Response(String(canceled));
  }
  return new Response('ok');
} };`;
const GC = `for (let i = 0; i < 6; i++) { await scheduler.wait(5); gc(); } return new Response('ok');`;
const next =
  readFileSync(`${process.env.APP_DIR}/dist/worker.js`, 'utf8').replace(
    /worker_default as default/,
    'gcWrapper as default'
  ) +
  `\nconst gcWrapper = { async fetch(q, e, c) { if (new URL(q.url).pathname === '/__gc') { ${GC} } return worker_default.fetch(q, e, c); } };\n`;
const FILES = {
  next,
  streams: STREAMS.replace(
    'switch (url.pathname) {',
    `switch (url.pathname) { case '/__gc': { ${GC} }`
  ),
};
const MAIN = { next: 'worker.js', streams: 'index.js' };

http
  .createServer((q, s) => {
    const host = new URL(q.url, 'http://x').searchParams.get('url') ?? '';
    const id = host.split('.')[0];
    if (q.method === 'POST') {
      q.resume();
      return s.end('{}');
    }
    if (!FILES[id]) return s.writeHead(404).end();
    s.end(
      JSON.stringify({
        projectId: 'project',
        deploymentId: id,
        projectKind: 'dynamic',
        organizationId: 'org',
      })
    );
  })
  .listen(PORTS.api, '127.0.0.1');
http
  .createServer((q, s) => {
    const [, id, file] =
      /^\/ploy\/sites\/project\/([^/]+)\/(.+)$/.exec(
        new URL(q.url, 'http://x').pathname
      ) ?? [];
    if (!FILES[id]) return s.writeHead(404).end();
    if (file === 'ploy-manifest.json')
      return s.end(JSON.stringify({ version: 1, mainModule: MAIN[id] }));
    if (file === MAIN[id]) return s.end(FILES[id]);
    s.writeHead(404).end();
  })
  .listen(PORTS.s3, '127.0.0.1');

const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
function get(host, path, { status = 200, stopAt = Infinity, body } = {}) {
  return new Promise((accept, reject) => {
    const q = http.request(
      {
        host: '127.0.0.1',
        port: PORTS.http,
        path,
        agent,
        method: body ? 'POST' : 'GET',
        headers: { host },
      },
      (r) => {
        const hash = createHash('sha256');
        let size = 0,
          text = '';
        r.on('data', (d) => {
          size += d.length;
          hash.update(d);
          if (size < 100_000) text += d;
          if (size >= stopAt) {
            q.destroy();
            accept({ size });
          }
        });
        r.on('end', () =>
          r.statusCode === status
            ? accept({ size, text, sha: hash.digest('hex') })
            : reject(
                new Error(`${path}: ${r.statusCode} ${text.slice(0, 300)}`)
              )
        );
        r.on('error', reject);
      }
    );
    q.on('error', reject);
    q.end(body);
  });
}
async function many(count, clients, f) {
  let next = 0;
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (next < count) await f(next++);
    })
  );
}
const rss = (pid) =>
  Number(
    /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]
  ) / 1024;

// Collects garbage inside the worker, then asks the inspector for the heap and buffers of that worker alone.
async function heap(name) {
  await sleep(300);
  await get(name + '.example.com', '/__gc');
  await get(name + '.example.com', '/__gc');
  const ws = new WebSocket(
    `ws://127.0.0.1:${PORTS.inspector}/loader:d-project-${name}-bindings:[null,[]]`
  );
  const used = await new Promise((accept, reject) => {
    ws.onopen = () => ws.send('{"id":1,"method":"Runtime.getHeapUsage"}');
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === 1) accept(m.result);
    };
    ws.onerror = () => reject(new Error('inspector'));
    setTimeout(() => reject(new Error('inspector: no answer')), 10_000).unref();
  });
  ws.close();
  return (used.usedSize + used.backingStorageSize) / MIB;
}

async function handler(binary, config = 'workerd.gc.capnp') {
  const child = spawn(
    binary,
    [
      'serve',
      '--experimental',
      ...['http', 'internal', 'preflight'].map(
        (n) => `--socket-addr=${n}=127.0.0.1:${PORTS[n]}`
      ),
      ...(PLATEAU ? [] : [`--inspector-addr=127.0.0.1:${PORTS.inspector}`]),
      `--external-addr=internal=127.0.0.1:${PORTS.api}`,
      `--external-addr=s3=127.0.0.1:${PORTS.s3}`,
      ...['db', 'primary', 'broker', 'sandbox', 'diagnostics'].map(
        (n) => `--external-addr=${n}=127.0.0.1:1`
      ),
      `${HANDLER}/${config}`,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        S3_BUCKET: 'ploy',
        S3_ENDPOINT: 'http://storage.test',
        S3_REGION: 'us-east-1',
        S3_ACCESS_KEY_ID: 'key',
        S3_SECRET_ACCESS_KEY: 'secret',
      },
    }
  );
  let log = '',
    drops = 0;
  for (const s of [child.stdout, child.stderr])
    s.on('data', (d) => {
      log = (log + d).slice(-3000);
      drops +=
        String(d).split('dropped dynamic Worker over its memory budget')
          .length - 1;
    });
  for (let i = 0; ; i++) {
    try {
      await get('streams.example.com', '/');
      break;
    } catch (e) {
      if (i === 100) throw new Error(`${e.message}\n${log}`);
      await sleep(100);
    }
  }
  return {
    child,
    log: () => log,
    drops: () => drops,
    stop: async () => {
      child.kill('SIGKILL');
      await sleep(300);
    },
  };
}

const f = (x) => x.toFixed(1);
if (PLATEAU) {
  const ROUNDS = Number(process.env.ROUNDS ?? 60);
  for (const spec of process.argv.slice(2)) {
    const [label, binary] = spec.split('=');
    const h = await handler(binary, `workerd.${label}.capnp`);
    const all = [];
    let flat = false;
    // Every round has as many normal pages as missing ones of both kinds.
    const paths = [
      () => '/',
      (n) => `/missing-${n}`,
      () => '/',
      (n) => `/docs/no-${n}`,
    ];
    for (
      let k = 0;
      k < ROUNDS && (!flat || k < Number(process.env.MIN_ROUNDS ?? 0));
      k++
    ) {
      await many(2500, 8, (i) =>
        get('next.example.com', paths[i % 4](k * 1e6 + i), {
          status: i % 2 ? 404 : 200,
        })
      );
      all.push(rss(h.child.pid));
      const last = all.slice(-5);
      flat =
        last.length === 5 &&
        Math.max(...last) - Math.min(...last) <= 0.05 * Math.max(...last);
      console.log(
        `${label} | round ${k + 1} | process ${f(all.at(-1))} MiB | dropped over budget: ${h.drops()}`
      );
    }
    // Five more rounds show that it is a plateau and not a pause.
    for (let k = 0; flat && k < 5; k++) {
      await many(2500, 8, (i) =>
        get('next.example.com', paths[i % 4](1e9 + k * 1e6 + i), {
          status: i % 2 ? 404 : 200,
        })
      );
      all.push(rss(h.child.pid));
      console.log(
        `${label} | control round ${k + 1} | process ${f(all.at(-1))} MiB | dropped over budget: ${h.drops()}`
      );
    }
    console.log(
      `${label} | ${flat ? 'FLAT' : 'NOT FLAT'} | ${all.length} rounds of 2500 requests | highest ${f(Math.max(...all))} MiB | last five ${all.slice(-5).map(f).join(', ')} MiB | dropped over budget: ${h.drops()}`
    );
    await h.stop();
  }
  process.exit(0);
}
for (const spec of process.argv.slice(2)) {
  const [label, binary] = spec.split('=');
  for (const [kind, path, status] of [
    ['404 page, no route', (i) => `/missing-${i}`, 404],
    ['404 page, notFound() in a route', (i) => `/docs/no-${i}`, 404],
    ['page', () => '/', 200],
  ]) {
    const h = await handler(binary);
    try {
      await many(500, 8, (i) => get('next.example.com', path(i), { status }));
      const points = [[await heap('next'), rss(h.child.pid)]];
      for (let k = 1; k <= 2; k++) {
        await many(REQUESTS, 8, (i) =>
          get('next.example.com', path(i + k * 1e6), { status })
        );
        points.push([await heap('next'), rss(h.child.pid)]);
      }
      const per = ((points[2][0] - points[0][0]) * 1024) / (2 * REQUESTS);
      console.log(
        `${label} | Next.js ${kind} | heap ${points.map((p) => f(p[0])).join(' -> ')} MiB | ${per.toFixed(2)} KiB per request | process ${points.map((p) => f(p[1])).join(' -> ')} MiB`
      );
    } catch (e) {
      console.log(`${label} | ${kind} | FAILED ${e.message}\n${h.log()}`);
    }
    await h.stop();
  }
  if (process.env.SKIP_STREAMS) continue;
  const h = await handler(binary);
  try {
    const chunk = Buffer.alloc(65536);
    for (let i = 0; i < chunk.length; i++) chunk[i] = i * 31;
    const want = (mib) => {
      const x = createHash('sha256');
      for (let i = 0; i < mib * 16; i++) x.update(chunk);
      return x.digest('hex');
    };
    const sha = want(64);
    let peak = 0;
    const timer = setInterval(
      () => (peak = Math.max(peak, rss(h.child.pid))),
      50
    );
    const before = await heap('streams');
    const t = Date.now();
    for (const path of ['/big', '/transform', '/tee'])
      for (let i = 0; i < 4; i++) {
        const all = await Promise.all(
          [0, 1].map(() => get('streams.example.com', `${path}?mib=64`))
        );
        for (const r of all)
          if (r.sha !== sha)
            throw new Error(`${path}: wrong body, ${r.size} bytes`);
      }
    const up = randomBytes(32 * MIB);
    const upSha = createHash('sha256').update(up).digest('hex');
    for (let i = 0; i < 4; i++)
      if (
        (await get('streams.example.com', '/echo', { body: up })).sha !== upSha
      )
        throw new Error('/echo: wrong body');
    const ms = Date.now() - t;
    await many(300, 8, () =>
      get('streams.example.com', '/big?mib=64', { stopAt: MIB })
    );
    await sleep(1000);
    const canceled = (await get('streams.example.com', '/canceled')).text;
    clearInterval(timer);
    console.log(
      `${label} | big streams | 24 answers of 64 MiB and 4 echoes of 32 MiB byte-exact in ${ms} ms | 300 broken off, ${canceled} canceled at the source | heap ${f(before)} -> ${f(await heap('streams'))} MiB | peak process ${f(peak)} MiB`
    );
  } catch (e) {
    console.log(`${label} | big streams | FAILED ${e.message}\n${h.log()}`);
  }
  await h.stop();
}
process.exit(0);
