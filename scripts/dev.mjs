// Starts the Python bridge and the Vite dev server together. No extra dependencies.
//   node scripts/dev.mjs [--simulated] [--bridge-only] [--open] [-- <extra bridge args>]
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const extra = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];

function findPython() {
  const venv = process.platform === 'win32' ? join(root, '.venv', 'Scripts', 'python.exe') : join(root, '.venv', 'bin', 'python');
  if (existsSync(venv)) return venv;
  console.warn('[dev] .venv not found - falling back to system Python. Run scripts\\setup.ps1 first.');
  return process.platform === 'win32' ? 'python' : 'python3';
}

const children = [];
function run(name, cmd, cmdArgs, opts = {}) {
  const p = spawn(cmd, cmdArgs, { stdio: 'inherit', cwd: root, ...opts });
  p.on('error', (e) => { console.error(`[dev] failed to start ${name}: ${e.message}`); shutdown(1); });
  p.on('exit', (code) => { if (!shuttingDown) { console.error(`[dev] ${name} exited (code ${code})`); shutdown(code ?? 1); } });
  children.push(p);
}
let shuttingDown = false;
function shutdown(code = 0) {
  shuttingDown = true;
  for (const c of children) { try { c.kill(); } catch { /* already gone */ } }
  setTimeout(() => process.exit(code), 200);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const bridgeArgs = ['-m', 'avatar_bridge', ...(flag('--simulated') ? ['--simulated'] : []), ...extra];
run('bridge', findPython(), bridgeArgs, { cwd: join(root, 'bridge') });
if (!flag('--bridge-only')) {
  const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  run('vite', process.execPath, [vite, ...(flag('--open') ? ['--open'] : [])]);
}
