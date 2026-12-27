// Compares two workerd binaries: how long a dynamic Worker takes to answer its first request, and
// how long further requests take. Prints numbers only, as shared runners are too noisy to fail on.
//
// Usage: node memory-bench.mjs <baseline binary> <new binary>
import { spawn } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ROUNDS = 6;
const FIRST_LOADS = 40;
const REQUESTS = 1500;

const dir = mkdtempSync(join(tmpdir(), 'memory-bench-'));
cpSync(import.meta.dirname, dir, { recursive: true });
const config = readFileSync(join(dir, 'memory.capnp'), 'utf8');

function start(label, binary, port, capnp) {
  const file = join(dir, `${label}.capnp`);
  writeFileSync(file, capnp.replace('127.0.0.1:8081', `127.0.0.1:${port}`));
  const child = spawn(binary, ['serve', file, '--experimental'], {
    stdio: 'ignore',
  });
  return { label, child, url: `http://127.0.0.1:${port}`, first: [], next: [] };
}

async function time(url) {
  const begin = performance.now();
  const response = await fetch(url);
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`${url}: status ${response.status}`);
  return performance.now() - begin;
}

function quantile(samples, q) {
  const sorted = samples.toSorted((a, b) => a - b);
  return sorted[Math.floor(q * (sorted.length - 1))].toFixed(3);
}

const [baseline, current] = process.argv.slice(2);
const servers = [
  // The baseline may not know the limits yet.
  start(
    'baseline',
    baseline,
    8091,
    config.replace(/^\s*workerMemory\w+ = .*\n/gm, '')
  ),
  start('new', current, 8092, config),
];
try {
  for (const { url } of servers) {
    for (let i = 0; ; i++) {
      try {
        await time(`${url}/hello?name=warm`);
        break;
      } catch (error) {
        if (i === 100) throw error;
        await sleep(100);
      }
    }
  }
  for (let round = 0; round < ROUNDS; round++) {
    // Alternate, so that a slow phase of the machine hits both.
    for (const server of round % 2 ? servers.toReversed() : servers) {
      for (let i = 0; i < FIRST_LOADS; i++) {
        server.first.push(
          await time(`${server.url}/hello?name=r${round}-${i}`)
        );
      }
      for (let i = 0; i < REQUESTS; i++) {
        server.next.push(await time(`${server.url}/hello?name=warm`));
      }
    }
  }
  for (const { label, first, next } of servers) {
    console.log(
      `${label.padEnd(8)} first request p50 ${quantile(first, 0.5)} ms, p95 ${quantile(first, 0.95)} ms; ` +
        `next requests p50 ${quantile(next, 0.5)} ms, p95 ${quantile(next, 0.95)} ms`
    );
  }
} finally {
  for (const { child } of servers) child.kill();
  rmSync(dir, { recursive: true });
}
