// Starts everything needed for local development with one command:
//   npm run dev            API (with embedded worker) + web app, with reload
//   npm start              the same in production mode (run `npm run build:web` first)
// Works on Windows, macOS and Linux. Stop with Ctrl+C.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const production = process.argv.includes('--production');
const isWin = process.platform === 'win32';

if (!existsSync(path.join(root, '.env'))) {
  console.error('No .env file found. Run "npm run setup" first.');
  process.exit(1);
}
if (!existsSync(path.join(root, 'node_modules'))) {
  console.error('Dependencies are not installed. Run "npm install" first.');
  process.exit(1);
}
try {
  process.loadEnvFile(path.join(root, '.env'));
} catch {
  /* reported by the API itself */
}

function canConnect(url) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return resolve(false);
    }
    const socket = net.connect({ host: u.hostname, port: Number(u.port || 5432), timeout: 2500 });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('timeout', () => (socket.destroy(), resolve(false)));
    socket.once('error', () => resolve(false));
  });
}

if (!(await canConnect(process.env.DATABASE_URL ?? ''))) {
  console.error('\nPostgreSQL is not reachable at DATABASE_URL.');
  console.error('Start it with "npm run db:up" (Docker Desktop) or start your local PostgreSQL service, then try again.\n');
  process.exit(1);
}

const children = [];
function run(name, color, args) {
  const child = spawn(isWin ? 'npm.cmd' : 'npm', args, { cwd: root, env: process.env, shell: isWin, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) out.write(tag + l + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`${tag}exited with code ${code}. Stopping the other processes.`);
      shutdown(code ?? 1);
    }
  });
  children.push(child);
}

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) {
    if (c.exitCode !== null) continue;
    if (isWin) spawn('taskkill', ['/pid', String(c.pid), '/T', '/F']);
    else c.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 800);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('api', '36', ['run', production ? 'start' : 'dev', '-w', '@transfinity/api']);
run('web', '35', ['run', production ? 'start' : 'dev', '-w', '@transfinity/web']);
console.log(`\nTransfinity Business AI is starting…\n  Web app  ${process.env.WEB_ORIGIN ?? 'http://localhost:3000'}\n  API      http://${process.env.API_HOST ?? '127.0.0.1'}:${process.env.API_PORT ?? 4000}/health\n`);
