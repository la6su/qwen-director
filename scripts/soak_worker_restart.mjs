import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import pg from 'pg';
import './lib/test-database.mjs';

const { values } = parseArgs({ options: { minutes: { type: 'string', default: '120' } } });
const duration = Number(values.minutes) * 60_000;
if (!/^\d+$/.test(values.minutes) || !Number.isSafeInteger(duration) || duration <= 0) {
  throw new Error('--minutes must be a positive whole number');
}
if (process.platform === 'win32') throw new Error('This restart soak needs POSIX process groups');

const pool = new pg.Pool({connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000});
const started = performance.now();
let passed = 0;
let active;
let interrupted = false;

function killCycle() {
  if (!active?.pid) return;
  try { process.kill(-active.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function interrupt() {
  interrupted = true;
  killCycle();
}

async function assertEmptyQueue() {
  const { rows: [counts] } = await pool.query(`
    select (select count(*)::int from jobs) as jobs,
           (select count(*)::int from attempts) as attempts,
           (select count(*)::int from nodes) as nodes
  `);
  if (Object.values(counts).some(count => count !== 0)) {
    throw new Error('Soak requires an empty, dedicated test database: ' + JSON.stringify(counts));
  }
}

async function runCycle() {
  if (interrupted) throw new Error('Soak interrupted');
  active = spawn(process.execPath, [
    '--import', 'tsx', 'scripts/smoke_workbench_image_edit_e2e.mjs', '--restart-after-submit', '--natural-lease',
  ], { detached: true, stdio: 'inherit' });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killCycle(); }, 180_000);
  try {
    const [code, signal] = await once(active, 'exit');
    if (timedOut) throw new Error('Restart cycle exceeded 180 seconds');
    if (signal || code !== 0) throw new Error('Restart cycle failed: ' + (signal ?? code));
  } finally {
    clearTimeout(timer);
    // Reap any fixture workers left in the child's process group on abnormal exit.
    killCycle();
    active = undefined;
  }
}

function report(event) {
  console.log(JSON.stringify({event, passed, elapsedSeconds: Math.floor((performance.now() - started) / 1000)}));
}

process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
try {
  await assertEmptyQueue();
  do {
    await runCycle();
    await assertEmptyQueue();
    if (interrupted) throw new Error('Soak interrupted');
    passed++;
    report('cycle');
  } while (passed < 2 || performance.now() - started < duration);
  report('complete');
} finally {
  await pool.end();
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
