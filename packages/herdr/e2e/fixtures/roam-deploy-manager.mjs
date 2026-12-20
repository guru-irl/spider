// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// Installed as a private executable per site. Never fall back to the OS manager.
const file = fileURLToPath(import.meta.url), directory = dirname(file);
const kind = basename(file, '.mjs'), args = process.argv.slice(2);
const { socket, core, target, targetPorts, route } = JSON.parse(readFileSync(join(directory, 'ports.json'), 'utf8'));
if (kind === 'launchctl' || kind === 'systemctl') {
  const client = createConnection(socket);
  client.setTimeout(15000, () => client.destroy(new Error('manager deadline')));
  client.write(JSON.stringify({ kind, args }) + '\n');
  let reply = '';
  for await (const chunk of client) reply += chunk;
  const { code, stdout } = JSON.parse(reply);
  process.stdout.write(stdout);
  process.exitCode = code;
} else if (kind === 'hc') {
  let input, fault;
  const at = args.indexOf('--on');
  if (args[0] === 'exec' && at >= 0 && args.includes('deploy-job') && args.includes('--stdin')) {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if ((size += chunk.length) > 65536) throw new Error('oversize fixture request');
      chunks.push(chunk);
    }
    input = Buffer.concat(chunks);
    const { role, verb, action } = JSON.parse(input);
    if (role === 'act' && /^[a-z-]+$/.test(verb) && /^[a-f0-9]{64}$/.test(action)) {
      const event = join(directory, `act-${randomUUID()}`);
      writeFileSync(event + '.new', JSON.stringify({ verb, action }), { mode: 0o600, flag: 'wx' });
      renameSync(event + '.new', event);
      if (args[at + 1] === target) {
        const path = join(directory, 'fault');
        try {
          const armed = JSON.parse(readFileSync(path, 'utf8'));
          if (armed === 'lost-reply' || (armed === 'failed-install' && verb === 'install') || armed === 'hold') {
            renameSync(path, event + '.claimed');
            fault = armed;
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }
  if (fault === 'hold') {
    const gate = createConnection(socket);
    gate.write('{"kind":"hold","args":[]}\n');
    for await (const _ of gate) { /* The fixture releases the request on interruption or close. */ }
    process.exit(1);
  }
  // Let the real installer see a manager failure and produce its own receipt.
  // A transport error here would instead leave the install outcome unknown.
  if (fault === 'failed-install') writeFileSync(join(targetPorts, 'fail-reload'), '', { mode: 0o600, flag: 'wx' });
  const child = spawn(core, args, { env: { ...process.env, ...route }, stdio: [input ? 'pipe' : 'inherit', fault === 'lost-reply' ? 'ignore' : 'inherit', 'inherit'] });
  if (input) child.stdin.end(input);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.once('close', code => { process.exitCode = fault === 'lost-reply' ? 1 : code ?? 1; });
} else throw new Error('unknown fixture executable');
