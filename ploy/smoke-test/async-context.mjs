// Usage: node async-context.mjs <workerd binary> [<older workerd binary>]
// Sends requests to a tenant shaped like a Next.js server and checks that its heap is as small
// after them as before, once garbage is collected. Prints the memory of the process as well, since
// part of what a request holds is outside the V8 heap. An older binary is only measured, to compare.
// REQUESTS sets the number of requests of each kind.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const REQUESTS = Number(process.env.REQUESTS ?? 2_000);
const WARM_UP = 1_000;
const MAX_KIB_PER_REQUEST = 1;
const PORT = 8082;
const INSPECTOR_PORT = 8083;
const config = fileURLToPath(new URL('async-context.capnp', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A page, with the requests a browser sends for it: 18 RSC answers, 25 lookups that find nothing
// and 5 reads of a large cache file.
const MIX = [
  '/page',
  ...Array(18).fill('/rsc'),
  ...Array(25).fill('/lookup'),
  ...Array(5).fill('/cache'),
];
const KINDS = {
  'HTML page': () => '/page',
  'missing page': () => '/missing',
  'RSC answer': () => '/rsc',
  'RSC answer, broken off': () => '/rsc-slow',
  'abandoned read': () => '/abandoned',
  'missing asset lookup': () => '/lookup',
  'cache file read': () => '/cache',
  'page with its requests': (i) => MIX[i % MIX.length],
};
const EXPECTED = {
  '/page': [200, 68_000],
  '/missing': [404, 19_000],
  '/rsc': [200, 45_000],
  '/rsc-slow': [200, 1],
  '/abandoned': [200, 8],
  '/lookup': [404, 9],
  '/cache': [200, 9],
  '/gc': [200, 2],
};

const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });

function get(path) {
  return new Promise((resolve, reject) => {
    const request = http.get({ port: PORT, path, agent }, (response) => {
      let size = 0;
      const [status, minimum] = EXPECTED[path];
      if (response.statusCode !== status)
        reject(new Error(`${path}: ${response.statusCode}`));
      response.on('data', (chunk) => {
        size += chunk.length;
        if (path === '/rsc-slow') {
          request.destroy();
          resolve();
        }
      });
      response.on('end', () => {
        if (path === '/rsc-slow')
          reject(new Error('the answer was not broken off'));
        else if (size < minimum)
          reject(new Error(`${path}: only ${size} bytes`));
        else resolve();
      });
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

async function send(kind, count) {
  let next = 0;
  const client = async () => {
    while (next < count) await get(KINDS[kind](next++));
  };
  await Promise.all(Array.from({ length: 16 }, client));
}

// The heap of the tenant alone, as V8 counts it. Asks the inspector with one small WebSocket frame.
function heapUsed() {
  return new Promise((resolve, reject) => {
    const request = http.get({
      port: INSPECTOR_PORT,
      path: '/loader:app',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });
    request.on('error', reject);
    request.on('response', (response) =>
      reject(new Error(`inspector: ${response.statusCode}`))
    );
    request.on('upgrade', (_, socket) => {
      const message = Buffer.from(
        JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' })
      );
      socket.write(
        Buffer.concat([
          Buffer.from([0x81, 0x80 | message.length, 0, 0, 0, 0]),
          message,
        ])
      );
      let answer = '';
      socket.on('data', (chunk) => {
        answer += chunk.toString('latin1');
        const used = /"usedSize":(\d+)/.exec(answer)?.[1];
        if (used === undefined) return;
        socket.destroy();
        resolve(Number(used));
      });
    });
  });
}

function rss(pid) {
  return (
    Number(
      /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]
    ) * 1024
  );
}

async function measure(binary, kind) {
  const child = spawn(
    binary,
    [
      'serve',
      '--experimental',
      config,
      `--inspector-addr=127.0.0.1:${INSPECTOR_PORT}`,
    ],
    { stdio: 'ignore' }
  );
  const exited = new Promise((_, reject) =>
    child.on('exit', (code, signal) =>
      reject(new Error(`workerd ended: ${code ?? signal}`))
    )
  );
  const run = async () => {
    for (let i = 0; ; i++) {
      try {
        await get('/gc');
        break;
      } catch (error) {
        if (i === 100) throw error;
        await sleep(100);
      }
    }
    const settled = async () => {
      await sleep(300);
      await get('/gc');
      return { heap: await heapUsed(), rss: rss(child.pid) };
    };
    await send(kind, WARM_UP);
    const before = await settled();
    const points = [before];
    for (let half = 0; half < 2; half++) {
      await send(kind, REQUESTS / 2);
      points.push(await settled());
    }
    return points;
  };
  try {
    return await Promise.race([run(), exited]);
  } finally {
    exited.catch(() => {});
    agent.destroy();
    child.kill('SIGKILL');
    await exited.catch(() => {});
  }
}

const [binary, older] = process.argv.slice(2);
const list = (points, key) =>
  points.map((point) => (point[key] / 1024 / 1024).toFixed(1)).join(' -> ') +
  ' MiB';
let failed = false;
console.log(
  `${REQUESTS} requests of each kind after ${WARM_UP} to warm up. Measured after GC: before, halfway, at the end.`
);
for (const kind of Object.keys(KINDS)) {
  for (const [label, path] of [
    ['older', older],
    ['this', binary],
  ]) {
    if (!path) continue;
    const points = await measure(path, kind);
    const perRequest = (points[2].heap - points[0].heap) / 1024 / REQUESTS;
    const bad = path === binary && perRequest > MAX_KIB_PER_REQUEST;
    failed ||= bad;
    console.log(
      `${path === binary ? (bad ? 'FAIL' : 'PASS') : '    '} ${kind} (${label} build): ` +
        `heap ${list(points, 'heap')}, ${perRequest.toFixed(2)} KiB per request, ` +
        `process ${list(points, 'rss')}`
    );
  }
}
process.exit(failed ? 1 : 0);
