// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// Installed as a private executable per site. Never fall back to the OS manager.
const file = fileURLToPath(import.meta.url), directory = dirname(file);
const kind = basename(file, '.mjs'), args = process.argv.slice(2);
const { socket, core, target, targetPorts, roots, route } = JSON.parse(readFileSync(join(directory, 'ports.json'), 'utf8'));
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
  let fault;
  const at = args.indexOf('--on');
  const job = args.indexOf('deploy-job');
  if (args[0] === 'run' && args.includes('--bg') && at >= 0 && job > args.indexOf('--') && job > 0) {
    const flags = args.slice(job + 1);
    const value = key => flags.includes(key) ? flags[flags.indexOf(key) + 1] : undefined;
    if (value('--role') === 'act' && value('--slot') === 'act') {
      const run = value('--run'), action = value('--action'), root = value('--root');
      if (!root || !Object.hasOwn(roots, args[at + 1]) || root !== roots[args[at + 1]] ||
          !/^[a-f0-9-]{36}$/.test(run) || !/^[a-f0-9]{64}$/.test(action)) throw new Error('wrong fixture action');
      const input = readFileSync(join(root, 'roam/deploy/runs', run, action, 'act/request.json'));
      if (input.length > 65536 || createHash('sha256').update(input).digest('hex') !== value('--request')) throw new Error('wrong fixture request');
      const request = JSON.parse(input), { verb } = request;
      if (request.run !== run || request.action !== action || request.role !== 'act' || !/^[a-z0-9:-]+$/.test(verb)) throw new Error('wrong fixture binding');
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
  const child = spawn(core, args, { env: { ...process.env, ...route }, stdio: ['inherit', fault === 'lost-reply' ? 'ignore' : 'inherit', 'inherit'] });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.once('close', code => { process.exitCode = fault === 'lost-reply' ? 1 : code ?? 1; });
} else throw new Error('unknown fixture executable');
