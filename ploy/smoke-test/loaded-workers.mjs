// Checks workerMemoryReportSeconds from the outside, with four processes side by side:
//
// - few: large, small, dropped, loading and failed copies, and one with garbage. Each line has the
//   right ones.
// - many: more large copies than one line names.
// - off: the same without the setting. Nothing is logged.
// - evicted: a full cache. The line for each copy that has to go says how much of it was garbage.
//
// Usage: node loaded-workers.mjs <workerd binary>
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const MIB = 1024 * 1024;
const MB = 1_000_000;
// Long enough for a copy over the budget to be dropped before the first line.
const INTERVAL_S = 15;
// Two lines, and time to see that there is no third one.
const DURATION_MS = 37_000;
const LINE = 'memory of each loaded dynamic Worker';

const binary = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), 'loaded-workers-'));
copyFileSync(
  join(import.meta.dirname, 'loaded-workers.js'),
  join(dir, 'main.js')
);

let failed = false;
function check(what, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what} (${detail})`);
  if (!ok) failed = true;
}

function parse(line) {
  const [head, ...copies] = line.split('; name = ');
  const fields = (text) =>
    Object.fromEntries(
      [...text.matchAll(/(\w+) = (\w+)/g)].map((m) => [m[1], m[2]])
    );
  return {
    ...fields(head),
    copies: copies.map((copy) => ({
      name: copy.slice(0, copy.indexOf(';')),
      ...fields(copy),
    })),
  };
}

async function scenario(port, settings, load, flags = '') {
  const file = join(dir, `${port}.capnp`);
  writeFileSync(
    file,
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  v8Flags = [${flags}],
  services = [(name = "main", worker = (
    modules = [(name = "main.js", esModule = embed "main.js")],
    compatibilityDate = "2025-09-15",
    bindings = [(name = "loader", workerLoader = (${settings}))],
  ))],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);`
  );
  const child = spawn(binary, ['serve', file, '--experimental']);
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => (log += chunk));
  const open = new AbortController();
  const get = (path) =>
    fetch(`http://127.0.0.1:${port}${path}`, { signal: open.signal });

  try {
    for (let i = 0; ; i++) {
      try {
        await (await get('/?name=small&mib=5')).text();
        break;
      } catch (error) {
        if (i === 100 || child.exitCode !== null)
          throw new Error(`workerd did not start: ${log}`, { cause: error });
        await sleep(100);
      }
    }
    const started = performance.now();
    await load(get);
    await sleep(DURATION_MS - (performance.now() - started));
    const rollup = readFileSync(`/proc/${child.pid}/smaps_rollup`, 'utf8');
    const answer = await (await get('/?name=small&mib=0')).text();
    return {
      processMb: (Number(/Anonymous:\s+(\d+)/.exec(rollup)[1]) * 1024) / MB,
      lines: log.split('\n').filter((line) => line.includes(LINE)),
      dropped: [...log.matchAll(/dropped dynamic Worker.*?name = (\w+)/g)].map(
        (m) => m[1]
      ),
      evicted: log
        .split('\n')
        .filter((line) => line.includes('evicted dynamic Worker')),
      keptState: answer === 'holding 5',
    };
  } finally {
    open.abort();
    // A normal stop would wait for the copy that is loading.
    child.kill('SIGKILL');
  }
}

async function loadFew(get) {
  await (await get('/?name=large&mib=100')).text();
  await (await get('/?name=medium&mib=60')).text();
  await (await get('/?name=failing')).text();
  get('/?name=loading').catch(() => {});
  // Over the budget, and in use for as long as somebody reads the stream.
  const { body } = await get('/stream?name=streaming&mib=200');
  body.pipeTo(new WritableStream()).catch(() => {});
  // Over the budget because of garbage, so it is collected and stays. Then some more garbage, which
  // is still there in the second line.
  await (await get('/?name=garbage&mib=80')).text();
  await (await get('/garbage?name=garbage&mib=150')).text();
  await sleep(17_000);
  await (await get('/garbage?name=garbage&mib=25')).text();
}
// The two copies loaded first have to go for the last one. Only the second one was ever collected, and
// has made garbage since: buffers, which are not on V8's heap.
async function loadTooMuch(get) {
  await (await get('/?name=images&mib=30&buffers')).text();
  await (await get('/collect?name=images')).text();
  await (await get('/garbage?name=images&mib=40&buffers')).text();
  await (await get('/?name=last&mib=80')).text();
}
async function loadMany(get) {
  for (let i = 0; i < 23; i++)
    await (await get(`/?name=copy${i}&mib=${55 + i}`)).text();
}

const budget = `workerMemoryBudgetBytes = ${150 * MIB}`;
const report = `workerMemoryReportSeconds = ${INTERVAL_S}`;
try {
  const [few, many, off, full] = await Promise.all([
    scenario(8101, `${budget}, ${report}`, loadFew),
    scenario(8102, report, loadMany),
    scenario(8103, budget, loadFew),
    scenario(
      8104,
      `maxCachedMemoryBytes = ${140 * MIB}`,
      loadTooMuch,
      '"--expose-gc"'
    ),
  ]);
  for (const line of [...few.lines, ...many.lines, ...full.evicted])
    console.log(`     ${line.trim()}`);

  const lines = few.lines.map(parse);
  check('a line per interval', lines.length === 2, lines.length);
  check('and none without the setting', !off.lines.length, off.lines.length);
  const names = lines.map((l) => l.copies.map((c) => c.name).join());
  check(
    'it names the large copies, the largest first, and the one that is loading',
    names.every((n) => n === 'streaming,large,garbage,medium,loading'),
    names.join(' | ')
  );
  const last = lines.at(-1) ?? { copies: [] };
  const of = (name) => last.copies.find((c) => c.name === name) ?? {};
  for (const [name, mib] of [
    ['streaming', 200],
    ['large', 100],
    ['medium', 60],
  ]) {
    const size = Number(of(name).megabytes);
    const held = (mib * MIB) / MB;
    check(
      `with the right size (${name})`,
      size >= held && size < held + 25,
      size
    );
    const age = Number(of(name).ageSeconds);
    check(`and age (${name})`, age >= 25 && age <= 40, age);
  }
  check(
    'a copy without a size is loading',
    of('loading').megabytes === 'loading' && !of('loading').liveMegabytes,
    of('loading').megabytes
  );
  for (const [name, mib] of [
    ['garbage', 80],
    ['streaming', 200],
  ]) {
    const live = Number(of(name).liveMegabytes);
    const held = (mib * MIB) / MB;
    check(
      `with the size without garbage (${name})`,
      live >= held && live < held + 12,
      live
    );
  }
  check(
    'garbage is only in the other size',
    Number(of('garbage').megabytes) >= Number(of('garbage').liveMegabytes) + 20,
    `${of('garbage').megabytes}, live ${of('garbage').liveMegabytes}`
  );
  check(
    'nobody knows the size without garbage before the first full collection',
    of('medium').megabytes && !of('medium').liveMegabytes,
    of('medium').liveMegabytes ?? 'left out'
  );
  check(
    'a dropped copy that is still in use says so',
    Number(of('streaming').droppedForSeconds) > 0 &&
      !of('large').droppedForSeconds,
    of('streaming').droppedForSeconds
  );
  check(
    'the others are summed up, without the one that failed',
    last.workers === '6' &&
      last.otherWorkers === '1' &&
      Number(last.otherMegabytes) >= 5 &&
      Number(last.otherMegabytes) < 30,
    `${last.otherWorkers} of ${last.workers}: ${last.otherMegabytes}`
  );

  const crowded = parse(many.lines.at(-1) ?? '');
  const sizes = crowded.copies.map((c) => Number(c.megabytes));
  const sum = sizes.reduce((a, b) => a + b, 0) + Number(crowded.otherMegabytes);
  check('a line names at most 20 copies', sizes.length === 20, sizes.length);
  check(
    'the largest ones',
    crowded.copies[0]?.name === 'copy22' &&
      sizes.every((size, i) => i === 0 || size <= sizes[i - 1]),
    sizes.join()
  );
  check(
    'and the rest is in the sum',
    crowded.workers === '24' &&
      crowded.otherWorkers === '4' &&
      Math.abs(sum - Number(crowded.workerMegabytes)) <= 21,
    `${sum} of ${crowded.workerMegabytes}`
  );
  for (const [name, r] of Object.entries({ few, many })) {
    const size = Number(parse(r.lines.at(-1) ?? '').processMegabytes);
    check(
      `the size of the process is right (${name})`,
      Math.abs(size - r.processMb) < r.processMb * 0.15,
      `${size}, from outside ${r.processMb.toFixed(0)}`
    );
  }

  const [small, images, ...rest] = full.evicted
    .slice(0, 3)
    .map((line) => ({ text: line, ...parse(line).copies[0] }));
  check(
    'a full cache evicts the copies that were used least recently',
    small?.name === 'small' && images?.name === 'images' && !rest.length,
    full.evicted.length
  );
  check(
    'the line says what the copy was charged, with its garbage',
    Number(images?.memoryUsage) >= 70 * MIB,
    images?.memoryUsage
  );
  check(
    'and what was left after the last full collection, without buffers that are garbage',
    Number(images?.liveMemory) >= 30 * MIB &&
      Number(images?.liveMemory) < 30 * MIB + 12 * MB,
    images?.liveMemory
  );
  check(
    'nothing is said of what is left if there was no full collection',
    Number(small?.memoryUsage) >= 5 * MIB && !small.liveMemory,
    small?.liveMemory ?? 'left out'
  );

  check(
    'the line holds nothing of a tenant but its name',
    !/made-up-secret/.test(
      [...few.lines, ...many.lines, ...full.evicted].join()
    ),
    'secret'
  );
  for (const [name, r, dropped] of [
    ['few', few, 'streaming'],
    ['many', many, ''],
    ['off', off, 'streaming'],
  ])
    check(
      `no copy is dropped because of it (${name})`,
      r.dropped.join() === dropped && r.keptState,
      r.dropped.join() || 'none'
    );
} finally {
  rmSync(dir, { recursive: true });
}
process.exit(failed ? 1 : 0);
