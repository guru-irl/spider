// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
const startupMs = Math.round(process.uptime() * 1000);
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

// The launcher supplies private fixture paths. No arguments or input are logged.
const [real, log, ...args] = process.argv.slice(2);
const startedAt = Date.now();
const separator = args.indexOf('--');
const options = separator < 0 ? args : args.slice(0, separator);
const on = options.indexOf('--on');
const rawTarget = on >= 0 ? options[on + 1] : options.find(value => value.startsWith('--on='))?.slice(5);
const safeWord = value => typeof value === 'string' && /^[A-Za-z0-9_./-]{1,512}$/.test(value) ? value : null;
const target = safeWord(rawTarget);
const subcommand = ['server', 'machine', 'file'].includes(args[0])
  ? `${args[0]} ${safeWord(args[1]) ?? 'unknown'}` : safeWord(args[0]) ?? 'unknown';
const command = args[0] === 'exec' && separator >= 0 ? safeWord(args[separator + 1]) : null;
const remote = separator < 0 ? [] : args.slice(separator + 1);
const agent = args[0] === 'exec' && options.includes('--stdin') && remote.slice(-3).join(' ') === 'roam agent --v0';

// Recognize only the fixed public prefix and an allowlisted kind. Stop reading
// the prefix as soon as it diverges or reaches the kind's closing quote.
const kinds = new Set(['hello', 'source', 'destination', 'prerequisite', 'seed', 'home', 'locate', 'activate', 'start', 'confirm', 'owner', 'stop', 'capture', 'authorize', 'install', 'data', 'artifact', 'ensure-stopped', 'session-observation', 'review-config']);
const prefix = '{"version":1,"kind":"';
let position = 0, candidate = '', kind = null, inspecting = agent;
function inspect(chunk) {
  if (!inspecting) return;
  for (const byte of chunk) {
    const char = String.fromCharCode(byte);
    if (position < prefix.length) {
      if (char !== prefix[position++]) { inspecting = false; break; }
    } else if (char === '"') {
      kind = kinds.has(candidate) ? candidate : null; inspecting = false; break;
    } else if (/^[a-z-]$/.test(char) && candidate.length < 32) candidate += char;
    else { inspecting = false; break; }
  }
}
const child = spawn(real, args, { env: process.env, stdio: [agent ? 'pipe' : 'inherit', 'inherit', 'inherit'] });
if (agent) {
  process.stdin.on('data', inspect);
  process.stdin.pipe(child.stdin);
  child.stdin.on('error', () => {}); // The real CLI may close stdin early.
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
let finished = false;
function finish(code, signal) {
  if (finished) return;
  finished = true;
  const endedAt = Date.now();
  try { appendFileSync(log, JSON.stringify({ startedAt, endedAt, subcommand, target, command, kind, startupMs }) + '\n', { mode: 0o600 }); }
  catch { /* Leave the CLI's exit unchanged. The reader detects a missing log. */ }
  if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal); }
  else process.exit(code ?? 1);
}
child.once('error', () => finish(1, null));
child.once('close', finish);
