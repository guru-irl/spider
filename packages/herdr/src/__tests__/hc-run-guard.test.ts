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
    'grep -r "sh -c" .',
    'echo "bash -c \'hc run --on box-a.invalid\'"',
    'git commit -m "hc run --on box-a.invalid"',
    "echo '$(hc run --on m -- x)'",
  ])('allows %s', async code => {
    expect(await guard(code)).toBeUndefined();
  });

  it('refuses an hc command it cannot parse', async () => {
    expect(await guard('hc run --on "unterminated')).toMatchObject({ block: true, reason: "Can't parse this command to check its hc run use. Start terminals on another machine with --no-parent. Put --no-parent right after hc run, before the task name or --." });
    expect(await guard('echo "unterminated')).toBeUndefined();
  });

  it.each([
    'nohup bash -c "hc run --on box-a.invalid -- x" &',
    "timeout 60 sh -c 'hc run --on box-a.invalid -- x'",
    "nice -n 5 bash -c 'hc run --on box-a.invalid -- x'",
    "xargs -I{} sh -c 'hc run --on box-a.invalid -- x'",
    'nohup bash <<EOF\nhc run --on box-a.invalid -- x\nEOF\n',
    "nohup bash <<'EOF'\nhc run --on box-a.invalid -- x\nEOF\n",
    'nohup bash <<-EOF\n\thc run --on box-a.invalid -- x\n\tEOF\n',
    'nohup bash <<A <<B\necho ok\nA\nhc run --on box-a.invalid -- x\nB\n',
    'echo $(nohup bash <<EOF\nhc run --on box-a.invalid -- x\nEOF\n)',
    'echo `nohup bash <<EOF\nhc run --on box-a.invalid -- x\nEOF\n`',
    'timeout 5 bash <<< "hc run --on box-a.invalid -- x"',
    'nohup bash __herdr_here_string_operand__ <<< "hc run --on box-a.invalid -- x"',
    'nohup bash <<< "echo ok" <<< "hc run --on box-a.invalid -- x"',
    'eval "hc run --on box-a.invalid -- x"',
    'watch -n 2 "hc run --on box-a.invalid -- x"',
  ])('refuses nested code: %s', async code => {
    expect(await guard(code)).toMatchObject({ block: true, reason: expect.stringContaining('on:box-a.invalid') });
  });

  it('treats a literal marker-like argument as data', async () => {
    expect(await guard(`nohup bash __herdr_here_string_operand__ 'hc run --on box-a.invalid -- x' <<< 'echo ok'`)).toBeUndefined();
  });

  it('does not execute an unrelated here-document when a later wrapper runs a shell', async () => {
    expect(await guard("cat <<'EOF'\nhc run --on box-a.invalid -- x\nEOF\nnohup bash -c 'echo ok'\n")).toBeUndefined();
  });

  it('checks a wrapper continued onto another line before a here-document', async () => {
    expect(await guard('nohup \\\nbash <<EOF\nhc run --on box-a.invalid -- x\nEOF\n')).toMatchObject({ block: true });
  });

  it('distinguishes a trailing program option from an hc destination', async () => {
    for (const code of ['hc run -- node server.js --on 3000', 'hc run worker task --on m']) {
      expect(await guard(code)).toEqual({ block: true, reason: 'An --on after the task name may belong to the program. Put hc flags right after hc run, before the task name or --.' });
    }
    expect(await guard('hc run --on box-a.invalid -- node server.js --on 3000')).toMatchObject({ block: true, reason: expect.stringContaining('on:box-a.invalid') });
  });

  it('checks hc even when SSH routing is disabled', async () => {
    const disabled = { ...ports, enabled: () => false };
    for (const event of [
      { toolName: 'bash', input: { command: 'hc run --on box-a.invalid -- x' } },
      { toolName: 'spider', input: { action: 'exec', language: 'shell', code: 'hc run --on box-a.invalid -- x' } },
      { toolName: 'spider', input: { action: 'batch', commands: [{ language: 'shell', code: 'hc run --on box-a.invalid -- x' }] } },
      { toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'doc', code: 'sh "$FILE_CONTENT_PATH"' } },
    ]) expect(await guardHerdrToolCall(event, disabled)).toMatchObject({ block: true });
    expect(await guardHerdrToolCall({ toolName: 'bash', input: { command: 'ssh box-a.invalid' } }, disabled)).toBeUndefined();
    expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'batch', commands: 'bad' } }, disabled)).toBeUndefined();
  });

  it('does not require SSH file inspection while routing is disabled and the file is data', async () => {
    const unreadable = { ...ports, enabled: () => false, readShellFile: async () => { throw new Error('unreadable'); } };
    expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'doc', code: 'grep x "$FILE_CONTENT_PATH"' } }, unreadable)).toBeUndefined();
  });

  it('checks exec_file code even when its file is harmless', async () => {
    expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'doc', code: 'hc run --on box-a.invalid -- x' } }, { ...ports, readShellFile: async () => 'hello' })).toMatchObject({ block: true });
  });

  it.each(['grep hc "$FILE_CONTENT_PATH"', 'grep bash "$FILE_CONTENT_PATH"', "awk '{print}' \"$FILE_CONTENT_PATH\""])('allows analysis of a document: %s', async code => {
    expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'doc', code } }, ports)).toBeUndefined();
  });

  it.each(['bash "$FILE_CONTENT_PATH"', 'nohup bash "$FILE_CONTENT_PATH"', 'source "$FILE_CONTENT_PATH"', '. "$FILE_CONTENT_PATH"', 'eval "$FILE_CONTENT"', `watch -n 2 'bash "$FILE_CONTENT_PATH"'`])('checks file executed by %s', async code => {
    expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'job.sh', code } }, ports)).toMatchObject({ block: true, reason: expect.stringContaining('on:filebox') });
  });

  it.each([
    { toolName: 'bash', input: { command: 'hc run --on m -- x' } },
    { toolName: 'functions.spider', input: { action: 'exec', language: 'bash', code: 'hc run --on m -- x' } },
    { toolName: 'spider', input: { action: 'batch', commands: [{ language: 'shell', code: 'echo ok' }, { language: 'sh', code: 'hc run --on m -- x' }] } },
    { toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'job.sh', code: 'sh "$FILE_CONTENT_PATH"' } },
  ])('checks tool path $toolName $input.action', async event => {
    expect(await guardHerdrToolCall(event, ports)).toMatchObject({ block: true });
  });
});
