import { spawn } from 'node:child_process';

const children = [];
let shuttingDown = false;

function prefixStream(stream, prefix, target) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${prefix} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      target.write(`${prefix} ${buffer}\n`);
      buffer = '';
    }
  });
}

function startProcess(name, args) {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const child = spawn(pnpmCmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
    env: process.env,
  });
  prefixStream(child.stdout, `[${name}]`, process.stdout);
  prefixStream(child.stderr, `[${name}]`, process.stderr);
  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`[zhiyu:dev] ${name} exited unexpectedly (code=${code}, signal=${signal})`);
      shutdown(code ?? 1);
    }
  });
  children.push(child);
  return child;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore termination race
      }
    }
  }
  setTimeout(() => process.exit(exitCode), 300);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

startProcess('daemon', ['--filter', '@zhiyu/daemon', 'dev']);
startProcess('console', ['--filter', '@zhiyu/console', 'dev']);
