// Checks processMemoryTargetBytes and reportNativeMemory from the outside, with nine processes
// side by side, then two more:
//
// - freed: a tenant with much native memory is unloaded. The process shrinks again.
// - off: the same without a target, to show that it would not shrink by itself.
// - held: a tenant goes on holding native memory that nobody counts. One line with the sizes is
//   logged, and no tenant is unloaded.
// - counted: a tenant holds as much on its heap, which is counted. Nothing is logged.
// - objects, tee: like held, with the estimate switched on. The tenant is named, and only it.
// - enforced: like objects, but once it is named the tenant goes above its budget by what is
//   counted. The estimate has just collected its garbage, which must not delay the unloading.
// - forgotten: the tenant gives its memory up between that collection and the second estimate, and
//   takes it again. It is still named, though the next collection is an hour away.
// - many: one object holds a million values. Looking at it must not take longer than at others.
// - small, large: heaps full of small objects, below and above the size up to which garbage is
//   collected for the estimate. Both tenants are named. Nobody waits for the large one.
//
// Usage: node process-memory.mjs <workerd binary>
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
// Two minutes until the process is reported, and time to see that it is not reported twice.
const REPORT_MS = 160_000;
// The estimate begins with that report, does a little in each check, and starts again after 5
// minutes. Long enough for two rounds.
const ESTIMATE_MS = 470_000;
// The allocator keeps what it needed within the last 5 minutes. Then it goes back in portions.
const RELEASE_MS = 400_000;
// Few, as each leaves some native memory behind until V8 collects it.
const PINGS_PER_SECOND = 2;
// Handing memory back stops every request meanwhile. Far more than it takes, as CI machines stall.
const LONGEST_PAUSE_MS = 100;
// Above the budget in two checks 5 seconds apart, then unloaded. If the estimate's collection
// counted as one of the budget's own, which are a minute apart, it would take about 50 seconds.
const LATEST_DROP_MS = 30_000;
const GIVE_UP_MS = 90_000;
const PORTION = 'handed freed memory back to the system';
// An estimate stops after 5 ms, or after the object it is at. Far more than that, as CI machines
// stall, and far less than a million values take.
const LONGEST_ESTIMATE_MS = 25;
// The first estimate, and the next one 5 minutes later.
const FORGOTTEN_MS = 500_000;
// More than one check, so that it sees that the memory is gone.
const GONE_MS = 12_000;
const COLLECTED = 'collected the garbage of a dynamic Worker for its estimate';
// Every Worker of the process waits for a collection.
const LONGEST_COLLECTION_MS = 250;
const NOT_COLLECTED = '; garbage not collected';
const DROPPED = 'dropped dynamic Worker';
const WOULD_DROP = 'would drop dynamic Worker';
const LINE = 'process memory is high and not accounted for';

const binary = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), 'process-memory-'));
copyFileSync(
  join(import.meta.dirname, 'process-memory.js'),
  join(dir, 'main.js')
);

let failed = false;
function check(what, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what} (${detail})`);
  if (!ok) failed = true;
}

async function scenario(
  port,
  { settings, path, duration, grow, forget, until, flags = '' }
) {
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
  const child = spawn(binary, ['serve', file, '--experimental', '--verbose']);
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => (log += chunk));
  const get = async (target) => {
    const response = await fetch(`http://127.0.0.1:${port}${target}`);
    const text = await response.text();
    if (!response.ok) throw new Error(`${target}: ${response.status} ${text}`);
    return text;
  };
  const memory = () => {
    const rollup = readFileSync(`/proc/${child.pid}/smaps_rollup`, 'utf8');
    return (Number(/Anonymous:\s+(\d+)/.exec(rollup)[1]) * 1024) / MIB;
  };

  try {
    for (let i = 0; ; i++) {
      try {
        await get('/?name=neighbour');
        break;
      } catch (error) {
        if (i === 100 || child.exitCode !== null)
          throw new Error(`workerd did not start: ${log}`, { cause: error });
        await sleep(100);
      }
    }
    const start = memory();
    await get(`${path}?name=tenant`);
    await sleep(1000);
    const peak = memory();

    // The neighbour goes on answering. Its longest wait contains the longest pause.
    let requests = 1;
    let answers = '';
    let longestMs = 0;
    let grownAt;
    let droppedAfterMs = Infinity;
    let goneAt;
    let back = false;
    const end = performance.now() + duration;
    while (performance.now() < end) {
      if (grownAt !== undefined) {
        const passed = performance.now() - grownAt;
        if (log.includes(DROPPED)) {
          droppedAfterMs = passed;
          break;
        }
        if (passed > GIVE_UP_MS) break;
      } else if (grow && log.includes(WOULD_DROP)) {
        grownAt = performance.now();
        await get(`${grow}?name=tenant`);
      }
      if (forget && goneAt === undefined && log.includes(COLLECTED)) {
        await get('/release?name=tenant');
        goneAt = performance.now();
      } else if (!back && performance.now() - goneAt > GONE_MS) {
        back = true;
        await get(`${path}?name=tenant`);
      }
      if (until && log.includes(until)) break;
      const begin = performance.now();
      answers = await get('/?name=neighbour');
      longestMs = Math.max(longestMs, performance.now() - begin);
      requests++;
      await sleep(1000 / PINGS_PER_SECOND);
    }
    return {
      start,
      peak,
      end: memory(),
      longestMs,
      lines: log.split('\n').filter((line) => line.includes(LINE)),
      portions: [
        ...log.matchAll(
          new RegExp(`${PORTION}.*; bytes = (\\d+); micros = (\\d+)`, 'g')
        ),
      ].map((m) => ({ mib: Number(m[1]) / MIB, ms: Number(m[2]) / 1000 })),
      wouldDrop: log.split('\n').filter((line) => line.includes(WOULD_DROP)),
      collected: log.split('\n').filter((line) => line.includes(COLLECTED)),
      back,
      summaries: log
        .split('\n')
        .filter((line) => line.includes('estimated the native memory')),
      dropped: log.split(DROPPED).length - 1,
      droppedAfterMs,
      keptState: answers === `requests=${requests}`,
      loads: await get('/loads?name=tenant'),
      neighbourLoads: await get('/loads?name=neighbour'),
    };
  } finally {
    child.kill();
  }
}

const target = (mib) => `processMemoryTargetBytes = ${mib * MIB}`;
// Far below what the tenant really holds, so that its copy is unloaded.
const budget = `workerMemoryBudgetBytes = ${32 * MIB}`;
// More than the tenant is known to hold, and less than it does.
const enough = `workerMemoryBudgetBytes = ${160 * MIB}`;
const report = 'reportNativeMemory = true';
try {
  const [freed, off, held, counted, objects, tee, enforced, forgotten, many] =
    await Promise.all([
      scenario(8094, {
        settings: `${budget}, ${target(140)}`,
        path: '/native',
        duration: RELEASE_MS,
      }),
      scenario(8095, {
        settings: budget,
        path: '/native',
        duration: RELEASE_MS,
      }),
      scenario(8096, {
        settings: target(160),
        path: '/native',
        duration: REPORT_MS,
      }),
      scenario(8097, {
        settings: `${target(200)}, ${report}, workerMemoryBudgetBytes = ${500 * MIB}`,
        path: '/heap',
        duration: REPORT_MS,
      }),
      scenario(8098, {
        settings: `${target(160)}, ${report}, ${enough}`,
        path: '/native',
        duration: ESTIMATE_MS,
      }),
      scenario(8099, {
        settings: `${target(160)}, ${report}, ${enough}`,
        path: '/tee',
        duration: ESTIMATE_MS,
      }),
      scenario(8100, {
        settings: `${target(160)}, ${report}, ${enough}`,
        path: '/native',
        duration: ESTIMATE_MS,
        grow: '/buffers',
      }),
      scenario(8101, {
        // A quarter of the target is far above what stays behind once the tenant gives up.
        settings: `${target(240)}, ${report}, ${enough}`,
        path: '/native',
        duration: FORGOTTEN_MS,
        forget: true,
        flags: '"--expose-gc"',
      }),
      scenario(8102, {
        settings: `${target(160)}, ${report}, workerMemoryBudgetBytes = ${500 * MIB}`,
        path: '/many',
        duration: REPORT_MS,
      }),
    ]);
  // Afterwards, as a collection uses all cores.
  const [small, large] = await Promise.all([
    scenario(8103, {
      settings: `${target(160)}, ${report}, workerMemoryBudgetBytes = ${200 * MIB}`,
      // The limit counts garbage too, and the tenant's other memory leaves about 70 MB of it.
      path: '/objects/200000',
      duration: REPORT_MS,
      until: WOULD_DROP,
    }),
    scenario(8104, {
      settings: `${target(160)}, ${report}, workerMemoryBudgetBytes = ${512 * MIB}`,
      path: '/objects/7500000',
      duration: REPORT_MS,
      until: WOULD_DROP,
    }),
  ]);
  for (const [name, r] of Object.entries({
    freed,
    off,
    held,
    counted,
    objects,
    tee,
    enforced,
    forgotten,
    many,
    small,
    large,
  })) {
    console.log(
      `     ${name.padEnd(8)} process ${r.start.toFixed(0)} MiB at the start, ${r.peak.toFixed(0)} with the tenant, ` +
        `${r.end.toFixed(0)} at the end; longest wait of the neighbour ${r.longestMs.toFixed(1)} ms`
    );
    for (const line of [
      ...r.lines,
      ...r.collected,
      ...r.wouldDrop,
      ...r.summaries,
    ])
      console.log(`     ${line.trim()}`);
  }

  const share = (r) => (r.end - r.start) / (r.peak - r.start);
  const percent = (r) => `${(share(r) * 100).toFixed(0)}% is left`;
  check('the tenant was unloaded', freed.dropped === 1, freed.dropped);
  check(
    'its memory went back to the system',
    share(freed) < 0.5,
    percent(freed)
  );
  const pauses = freed.portions.map((p) => p.ms).sort((a, b) => a - b);
  const largest = Math.max(...freed.portions.map((p) => p.mib));
  check(
    'it went back in portions with short pauses',
    pauses.length > 1 && pauses.at(-1) < LONGEST_PAUSE_MS,
    `${pauses.length} portions, up to ${largest.toFixed(0)} MiB; pause p50 ${pauses[pauses.length >> 1]} ms, longest ${pauses.at(-1)} ms`
  );
  check(
    'nothing goes back without a target',
    !off.portions.length,
    off.portions.length
  );
  check('without a target it stays', share(off) > 0.6, percent(off));
  check(
    'nothing is logged about freed memory',
    !freed.lines.length,
    freed.lines.length
  );
  check(
    'nothing is logged without a target',
    !off.lines.length,
    off.lines.length
  );
  check(
    'memory that nobody counts is logged once',
    held.lines.length === 1,
    held.lines.length
  );
  const sizes = Object.fromEntries(
    [...(held.lines[0] ?? '').matchAll(/(\w+) = (\d+)/g)].map((m) => [
      m[1],
      Number(m[2]) / MIB,
    ])
  );
  check(
    'the line has the right size',
    sizes.unaccountedMemory > (held.peak - held.start) / 2 &&
      sizes.unaccountedMemory < held.peak,
    sizes.unaccountedMemory
  );
  check(
    'the line names no tenant',
    !/tenant|neighbour/.test(held.lines.join()),
    'names'
  );
  check(
    'nothing is logged about counted memory',
    !counted.lines.length,
    counted.lines.length
  );
  for (const [name, r] of Object.entries({ freed, off, held, counted }))
    check(
      `no tenant is blamed (${name})`,
      !r.wouldDrop.length && !r.summaries.length,
      0
    );
  for (const [name, r] of Object.entries({ objects, tee })) {
    check(
      `the tenant is named once (${name})`,
      r.wouldDrop.length === 1,
      r.wouldDrop.length
    );
    const line = r.wouldDrop.join();
    check(
      `and nobody else (${name})`,
      /name = tenant;/.test(line) && !/neighbour/.test(line),
      'names'
    );
    const estimate =
      Number(/estimatedNativeMemory = (\d+)/.exec(line)?.[1]) / MIB;
    check(
      `with about the right size (${name})`,
      estimate > 120 && estimate < 260,
      `${estimate} MiB`
    );
    check(
      `there is a second round (${name})`,
      r.summaries.length === 2,
      r.summaries.length
    );
    const warnings = r.summaries.filter((l) => l.includes('warning:')).length;
    check(`only one is a warning (${name})`, warnings === 1, warnings);
  }
  check(
    'the estimate does not delay the budget',
    enforced.dropped === 1 && enforced.droppedAfterMs < LATEST_DROP_MS,
    `unloaded after ${(enforced.droppedAfterMs / 1000).toFixed(1)} s`
  );
  check(
    'a tenant is named although the first round ended early',
    forgotten.back &&
      forgotten.collected.length === 1 &&
      forgotten.wouldDrop.length === 1,
    `${forgotten.collected.length} collection, named ${forgotten.wouldDrop.length} times`
  );
  const longest = Math.max(
    ...many.summaries.map(
      (line) => Number(/longestCheckMicros = (\d+)/.exec(line)[1]) / 1000
    )
  );
  check(
    'an object with a million values takes no longer than others',
    many.summaries.length > 0 &&
      !many.collected.length &&
      longest < LONGEST_ESTIMATE_MS,
    `${longest} ms`
  );
  const size = (line) =>
    (Number(/memoryUsage = (\d+)/.exec(line)?.[1]) / MIB).toFixed(0);
  const ms = Number(/micros = (\d+)/.exec(small.collected[0])?.[1]) / 1000;
  check(
    'the garbage of a small heap is collected, and not for long',
    small.collected.length === 1 &&
      ms < LONGEST_COLLECTION_MS &&
      small.wouldDrop.length === 1 &&
      !small.wouldDrop[0].includes(NOT_COLLECTED),
    `${ms} ms for ${size(small.collected[0])} MiB`
  );
  check(
    'that of a large heap is not, and its line says so',
    !large.collected.length &&
      large.wouldDrop.length === 1 &&
      large.wouldDrop[0].includes(NOT_COLLECTED),
    `${size(large.wouldDrop[0])} MiB`
  );
  for (const [name, r] of Object.entries({
    held,
    counted,
    objects,
    tee,
    small,
    large,
  }))
    check(
      `nobody is unloaded (${name})`,
      r.loads === '1' && r.dropped === 0,
      r.loads
    );
  for (const [name, r] of Object.entries({
    freed,
    off,
    held,
    counted,
    objects,
    tee,
  }))
    check(
      `the neighbour goes on (${name})`,
      r.keptState && r.neighbourLoads === '1',
      r.neighbourLoads
    );
} finally {
  rmSync(dir, { recursive: true });
}
process.exit(failed ? 1 : 0);
