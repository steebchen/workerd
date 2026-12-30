// Usage: node run.mjs <workerd binary> [--baseline] [--repeat=N] [--json=<file>]
//
// Sends SIGTERM to a real workerd process with waitUntil() work left and checks what still finishes
// and when the process ends. `--baseline` runs the same cases without the flags, also with a binary
// that does not have them, and checks that the process does not wait for the work.
// `--latency-only` skips the shutdown cases, `--only=<text>` runs just those with that text in their
// name, without the latency.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { Agent, createServer, get } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const binary = args.find((arg) => !arg.startsWith('--'));
const option = (name) =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1];
const baseline = args.includes('--baseline');
const repeat = Number(option('repeat') ?? 3);
const config = fileURLToPath(new URL('config.capnp', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// When each report arrived.
const reported = new Map();
const sink = createServer((request, response) => {
  reported.set(request.url.slice(1), performance.now());
  if (!request.url.endsWith('/hang')) response.end();
});
await once(sink.listen(0, '127.0.0.1'), 'listening');

async function freePort() {
  const server = createTcpServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(url, agent) {
  return new Promise((resolve) => {
    get(url, { agent }, (response) => {
      let bytes = 0;
      response.on('data', (data) => (bytes += data.length));
      response.on('error', () => resolve({ ok: false }));
      response.on('end', () =>
        resolve({ ok: response.statusCode === 200 && bytes > 0 })
      );
    }).on('error', () => resolve({ ok: false }));
  });
}

// A pipe that is full and that nothing reads, so that every write to `fd` blocks.
function fullPipe() {
  const directory = mkdtempSync(join(tmpdir(), 'shutdown-test-'));
  const path = join(directory, 'pipe');
  execFileSync('mkfifo', [path]);
  const filler = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
  const fd = openSync(path, constants.O_WRONLY);
  rmSync(directory, { recursive: true });
  for (const size of [4096, 1]) {
    try {
      for (;;) writeSync(filler, Buffer.alloc(size, '.'));
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
    }
  }
  return { fd, filler };
}

async function start(flags, { env = {}, stderrFull = false } = {}) {
  const port = await freePort();
  const pipe = stderrFull ? fullPipe() : undefined;
  const child = spawn(
    binary,
    [
      'serve',
      '--experimental',
      config,
      `--socket-addr=http=127.0.0.1:${port}`,
      `--external-addr=sink=127.0.0.1:${sink.address().port}`,
      ...flags,
    ],
    {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', pipe?.fd ?? 'pipe'],
    }
  );
  let output = '';
  child.stdout.on('data', (data) => (output += data));
  child.stderr?.on('data', (data) => (output += data));
  const exited = once(child, 'exit').then(([code, signal]) => {
    const at = performance.now();
    if (pipe) {
      closeSync(pipe.fd);
      closeSync(pipe.filler);
    }
    return { code, signal, at };
  });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; !(await request(`${origin}/none?in=main`)).ok; i++) {
    if (i > 200 || child.exitCode !== null)
      throw new Error(`workerd did not start: ${output}`);
    await sleep(50);
  }
  return { child, exited, origin, output: () => output };
}

// `wait` and `grace` are the flags. `killAfter` is when the process is killed, counted from SIGTERM.
// `exit` is when it must end, `steps` which of the reports must arrive.
// These cases must not use the wait of 5 seconds. They end within milliseconds, but not on a busy
// machine.
const FAST = 1000;
const cases = [
  { name: 'idle', path: '/none?in=main', exit: [0, FAST] },
  {
    name: 'task in main worker',
    path: '/task?in=main',
    steps: ['done'],
    exit: [150, 700],
    repeat: 10,
  },
  {
    name: 'task in dynamic worker',
    path: '/task?in=tenant',
    steps: ['done'],
    exit: [150, 700],
    repeat: 10,
  },
  {
    name: 'task in dropped dynamic worker',
    path: '/task?in=dropped',
    steps: ['done'],
    exit: [150, 700],
    repeat: 10,
  },
  {
    name: 'task in durable object',
    path: '/task?in=actor',
    steps: ['done'],
    exit: [150, 700],
  },
  {
    name: 'nested tasks',
    path: '/nested?in=tenant',
    steps: ['first', 'second', 'done'],
    exit: [700, 1300],
  },
  {
    name: 'worker loaded by a task',
    path: '/task?in=chain',
    steps: ['done'],
    exit: [300, 1000],
  },
  {
    name: 'late task of an open request',
    path: '/task?in=tenant&hold=700',
    open: true,
    steps: ['done'],
    exit: [800, 1400],
  },
  {
    name: 'rejected task next to a good one',
    path: '/reject?in=tenant',
    steps: ['done'],
    exit: [150, 700],
  },
  {
    name: 'open stream, then task',
    path: '/task?in=tenant&stream=1200&ms=1600',
    open: true,
    steps: ['done'],
    exit: [1300, 2100],
  },
  {
    name: 'promise that cannot settle',
    path: '/never?in=tenant',
    exit: [0, FAST],
  },
  {
    name: 'stuck task',
    path: '/stuck?in=tenant',
    wait: 1000,
    exit: [950, 1300],
    warns: true,
  },
  {
    name: 'stuck task, dropped worker',
    path: '/stuck?in=dropped',
    wait: 1000,
    exit: [950, 1300],
    warns: true,
  },
  {
    name: 'stuck task, clean teardown',
    path: '/stuck?in=tenant',
    wait: 1000,
    exit: [950, 1600],
    warns: true,
    env: { KJ_CLEAN_SHUTDOWN: '1' },
  },
  {
    name: 'stuck actor, clean teardown',
    path: '/stuck?in=actor',
    wait: 1000,
    exit: [950, 1600],
    warns: true,
    env: { KJ_CLEAN_SHUTDOWN: '1' },
  },
  {
    name: 'stream uses up part of the grace',
    path: '/stuck?in=tenant&stream=1000',
    open: true,
    wait: 5000,
    grace: 1800,
    exit: [1700, 2100],
    warns: true,
  },
  {
    name: 'stream uses up all of the grace',
    path: '/stuck?in=tenant&stream=1500',
    open: true,
    wait: 5000,
    grace: 1000,
    exit: [1300, 1900],
    warns: true,
  },
  {
    name: 'task never yields',
    path: '/spin?in=main&ms=200',
    wait: 1000,
    exit: [1400, 1800],
    code: 124,
  },
  // Nothing reads stderr in these, and the pipe is full.
  {
    name: 'task never yields, stderr full',
    path: '/spin?in=main&ms=200',
    stderrFull: true,
    wait: 1000,
    exit: [1400, 1800],
    code: 124,
  },
  {
    name: 'task blocks on a log line, stderr full',
    path: '/log?in=tenant&ms=200',
    stderrFull: true,
    wait: 1000,
    exit: [1400, 1800],
    code: 124,
  },
  {
    name: 'warning about a stuck task blocks, stderr full',
    path: '/stuck?in=tenant',
    stderrFull: true,
    wait: 1000,
    exit: [1400, 1800],
    code: 124,
  },
  {
    name: 'warning blocks after all of the grace is used, stderr full',
    path: '/stuck?in=tenant&stream=1500',
    open: true,
    stderrFull: true,
    wait: 5000,
    grace: 1000,
    exit: [1700, 2300],
    code: 124,
  },
  {
    name: 'task finishes, stderr full',
    path: '/task?in=tenant',
    stderrFull: true,
    steps: ['done'],
    exit: [150, 700],
  },
  {
    name: 'request never ends, killed',
    path: '/none?in=tenant&stream=60000',
    open: true,
    wait: 1000,
    killAfter: 2500,
    exit: [2400, 2800],
    signal: 'SIGKILL',
  },
  {
    name: 'killed while waiting',
    path: '/task?in=tenant&ms=2000',
    wait: 5000,
    killAfter: 800,
    lost: true,
    exit: [750, 1100],
    signal: 'SIGKILL',
  },
];

// Without the flags, the process ends as soon as the open requests are done, and only one that never
// ends keeps it until it is killed. How soon is measured from when the response must be complete, not
// from SIGTERM, and with a lot of room: a wait for the work of these cases would take longer or let
// a report through.
const BASELINE_MARGIN = 1000;
function checkBaseline(test, run, { opened, signaled, at }) {
  const endless = isEndless(test);
  const params = new URLSearchParams(test.path.split('?')[1]);
  let expected = signaled;
  if (endless) expected += test.killAfter;
  else if (test.open)
    expected = opened + Number(params.get('hold') ?? params.get('stream'));

  const problems = [];
  const late = Math.round(at - expected);
  // Timers and the clocks of the two processes can be a little apart.
  if (late < -50 || late > BASELINE_MARGIN)
    problems.push(`exit ${late}ms after the expected time`);
  const signal = endless ? 'SIGKILL' : null;
  const code = endless ? null : 0;
  if (run.signal !== signal || run.code !== code)
    problems.push(`code ${run.code} signal ${run.signal}`);
  if (run.responseOk === endless)
    problems.push(
      endless ? 'the endless response completed' : 'response was cut off'
    );
  if (run.done > 0) problems.push(`${run.done} reports`);
  if (run.warned) problems.push('warned');
  return problems;
}

const isEndless = (test) => test.open === true && test.signal !== undefined;

const failures = [];
const results = [];
let nextId = 0;
const only = option('only');
const selected = args.includes('--latency-only')
  ? []
  : cases.filter((test) => test.name.includes(only ?? ''));
for (const test of selected) {
  const runs = [];
  for (let i = 0; i < (test.repeat ?? repeat); i++) {
    const { wait = 5000, grace = 9000, steps = [] } = test;
    const flags = baseline
      ? []
      : [
          `--shutdown-wait-until-ms=${wait}`,
          `--shutdown-grace-period-ms=${grace}`,
        ];
    const server = await start(flags, test);
    const id = `r${nextId++}`;
    const response = request(`${server.origin}${test.path}&id=${id}`);
    if (test.open) {
      for (let i = 0; !reported.has(`${id}/open`); i++) {
        if (i > 1000) throw new Error(`${test.name}: request did not start`);
        await sleep(10);
      }
    } else if (!(await response).ok)
      throw new Error(`${test.name}: request failed`);
    const signaled = performance.now();
    server.child.kill('SIGTERM');
    const kill = setTimeout(
      () => server.child.kill('SIGKILL'),
      // Without the flags, only a request that never ends gets to be killed.
      (baseline && !isEndless(test) ? undefined : test.killAfter) ?? 12000
    );
    const { code, signal, at } = await server.exited;
    clearTimeout(kill);
    await sleep(20);
    const run = {
      exitMs: Math.round(at - signaled),
      code,
      signal,
      done: steps.filter((step) => reported.has(`${id}/${step}`)).length,
      warned: server.output().includes('gave up on waitUntil() work'),
      responseOk: (await response).ok,
    };
    runs.push(run);
    if (baseline) {
      const opened = reported.get(`${id}/open`);
      const problems = checkBaseline(test, run, { opened, signaled, at });
      if (problems.length > 0)
        failures.push(`${test.name}: ${problems.join(', ')}`);
      continue;
    }

    const problems = [];
    if (run.exitMs < test.exit[0] || run.exitMs > test.exit[1])
      problems.push(`exit after ${run.exitMs}ms`);
    if (
      signal !== (test.signal ?? null) ||
      (!test.signal && code !== (test.code ?? 0))
    )
      problems.push(`code ${code} signal ${signal}`);
    if (run.done !== steps.length)
      problems.push(`${run.done}/${steps.length} reports`);
    if (test.lost && reported.has(`${id}/done`))
      problems.push('reported after all');
    if (run.warned !== (test.warns ?? false))
      problems.push(`warned: ${run.warned}`);
    if (!test.signal && !run.responseOk) problems.push('response was cut off');
    if (
      /SIGSEGV|SIGABRT|Fatal|assertion|still has references/i.test(
        server.output()
      )
    )
      problems.push(server.output());
    if (problems.length > 0)
      failures.push(`${test.name}: ${problems.join(', ')}`);
  }
  const times = runs.map((run) => run.exitMs).sort((a, b) => a - b);
  const complete = runs.filter(
    (run) => run.done === (test.steps ?? []).length
  ).length;
  const ends = [...new Set(runs.map((run) => run.signal ?? run.code))].join(
    '/'
  );
  results.push({ name: test.name, runs });
  console.log(
    `${test.name}: ${test.steps ? `${complete}/${runs.length} finished, ` : ''}` +
      `exit ${times[0]}-${times.at(-1)}ms, status ${ends}`
  );
}

const server = await start(
  baseline
    ? []
    : ['--shutdown-wait-until-ms=5000', '--shutdown-grace-period-ms=9000']
);
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const latency = {};
for (const where of only ? [] : ['main', 'tenant']) {
  const times = [];
  for (let i = 0; i < 6000; i++) {
    const begin = performance.now();
    if (
      !(
        await request(
          `${server.origin}/task?in=${where}&ms=0&id=latency`,
          agent
        )
      ).ok
    )
      throw new Error('latency request failed');
    if (i >= 1000) times.push(performance.now() - begin);
  }
  times.sort((a, b) => a - b);
  const at = (q) => Number(times[Math.floor(times.length * q)].toFixed(3));
  latency[where] = { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
  console.log(`latency ${where}: ${JSON.stringify(latency[where])}`);
}
agent.destroy();
server.child.kill('SIGKILL');
sink.close();
sink.closeAllConnections();

if (option('json'))
  writeFileSync(option('json'), JSON.stringify({ results, latency }, null, 2));
for (const failure of failures) console.log(`FAIL ${failure}`);
process.exit(failures.length > 0 ? 1 : 0);
