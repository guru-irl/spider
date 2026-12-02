// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, it } from 'vitest';
import { createBashTool, createLocalBashOperations } from '@earendil-works/pi-coding-agent';
import { createTransportPolicy } from '../ssh/admin.js';
import { createSshPolicyReader } from '../ssh/policy.js';
import { guardHerdrToolCall, type RoutingPorts } from '../ssh/register.js';

const policy = createTransportPolicy(createSshPolicyReader(async () => null), () => ({}));
const ports: RoutingPorts = {
  enabled: () => true, policy, readShellFile: async () => 'hc run --on filebox -- x',
  environmentPolicy: env => env, currentOwner: () => null, createBashTool, createLocalBashOperations,
};
const guard = (code: string) => guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec', language: 'shell', code } }, ports);

describe('remote hc run parent guard', () => {
  it.each([
    ['hc run --on box-1 -- bash', 'box-1'],
    ['hc run --bg --on=box -- x', 'box'],
    ['/abs/path/hc run --on m --name n -- cmd', 'm'],
    ['herdr-core run --on m -- x', 'm'],
    ['cd /x && hc run --on m -- y', 'm'],
    ['echo $(hc run --on m -- y)', 'm'],
    ['echo hi; hc run --on m -- y', 'm'],
    ['bash -c "hc run --on m -- y"', 'm'],
    ['hc run --on m -- x --no-parent', 'm'],
    ['hc run --on m -- x --parent t3', 'm'],
    ['hc run --on m --name --no-parent -- x', 'm'],
    ['hc --json run --on m -- x', 'm'],
    ['hc run worker task --on m', 'm'],
    ['nohup hc run --on m -- x', 'm'],
    ['timeout 60 hc run --on m -- x', 'm'],
    ['time hc run --on m -- x', 'm'],
    ['nice -n 5 hc run --on m -- x', 'm'],
    ['stdbuf -oL hc run --on m -- x', 'm'],
    ['xargs hc run --on m -- x', 'm'],
    ['nohup /path/herdr-core run --on m -- x', 'm'],
    ['nohup hc exec hc run --on m -- x', 'm'],
    ["hc run --on 'bad;name' -- x", 'bad?name'],
  ])('refuses %s', async (code, machine) => {
    const result = await guard(code);
    expect(result).toMatchObject({ block: true });
    expect(result?.reason).toBe(`Start terminals on another machine with --no-parent. Put --no-parent right after hc run, before the task name or --. Or use spider exec with on:${machine}, or hc exec --on ${machine}.`);
  });

  it.each([
    'hc run --on m --no-parent -- x',
    'timeout 60 hc run --on m --no-parent -- x',
    'xargs herdr-core run --parent t3 --on m -- x',
    'hc run --on m --parent t3 -- x',
    'hc run --on=m --parent=t3 -- x',
    'hc run --on m --no-parent -- x --on other',
    'hc run --bg -- x',
    'hc exec --on m -- cmd',
    'hc file write --on m p',
    'echo "hc run --on m"',
    'git commit -m "hc run --on box-a"',
    "echo '$(hc run --on m -- x)'",
  ])('allows %s', async code => {
    expect(await guard(code)).toBeUndefined();
  });

  it('refuses an hc command it cannot parse', async () => {
    expect(await guard('hc run --on "unterminated')).toMatchObject({ block: true, reason: 'Cannot check this hc command. Put --no-parent right after hc run, before the task name or --. Or use spider exec with on.' });
  });

  it.each([
    { toolName: 'bash', input: { command: 'hc run --on m -- x' } },
    { toolName: 'functions.spider', input: { action: 'exec', language: 'bash', code: 'hc run --on m -- x' } },
    { toolName: 'spider', input: { action: 'batch', commands: [{ language: 'shell', code: 'echo ok' }, { language: 'sh', code: 'hc run --on m -- x' }] } },
    { toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'job.sh' } },
  ])('checks tool path $toolName $input.action', async event => {
    expect(await guardHerdrToolCall(event, ports)).toMatchObject({ block: true });
  });
});
