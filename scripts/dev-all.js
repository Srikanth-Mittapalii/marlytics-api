#!/usr/bin/env node
/* Local supervisor: starts every service, prefixes their logs and restarts a crashed service with backoff. */
const { spawn } = require('node:child_process');
const { join } = require('node:path');

const SERVICES = [
  ['identity', 'identity-service'], ['channels', 'channel-service'], ['content', 'content-service'],
  ['publishing', 'publishing-service'], ['engagement', 'engagement-service'], ['analytics', 'analytics-service'], ['gateway', 'gateway']
];
const COLORS = [36, 35, 33, 32, 34, 91, 37];
const children = new Map();
let stopping = false;

function start(name, dir, i, restarts = 0) {
  const child = spawn(process.execPath, [join('dist', 'apps', dir, 'src', 'main.js')], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.set(name, child);
  const tag = `\x1b[${COLORS[i]}m${name.padEnd(10)}\x1b[0m`;
  const pipe = (s) => s.on('data', (d) => d.toString().split('\n').filter(Boolean).forEach((l) => process.stdout.write(`${tag} ${l}\n`)));
  pipe(child.stdout); pipe(child.stderr);
  const startedAt = Date.now();
  child.on('exit', (code) => {
    if (stopping) return;
    const next = Date.now() - startedAt > 30_000 ? 0 : restarts + 1;
    const delay = Math.min(30_000, 500 * 2 ** next);
    console.log(`${tag} exited with ${code}; restarting in ${delay} ms`);
    setTimeout(() => start(name, dir, i, next), delay);
  });
}

SERVICES.forEach(([n, d], i) => start(n, d, i));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  stopping = true;
  for (const c of children.values()) c.kill('SIGTERM');
  setTimeout(() => process.exit(0), 3000);
});
