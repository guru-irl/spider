// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Disposable, Owner, ExecutionEnvironmentPolicy } from '../contracts.js';
import { ordinaryExecutionEnvironment } from './shim.js';
import { parseFailureDecision, type SshPolicy } from './policy.js';
import { shellCommands, commandName } from './parse.js';
import { HERDR_NOTICES } from '../notices.js';
export interface RoutingPorts {
  policy: SshPolicy; environmentPolicy: ExecutionEnvironmentPolicy; currentOwner(ctx: ExtensionContext): Owner | null;
  createBashTool: typeof import('@earendil-works/pi-coding-agent').createBashTool;
  createLocalBashOperations: typeof import('@earendil-works/pi-coding-agent').createLocalBashOperations;
  readShellFile(path: string, on?: string): Promise<string>;
  enabled(): boolean; reportDisabled?(reason: string): void; start?(): Promise<void>; stop?(): void | Promise<void>;
}
export type HerdrToolGuard = (event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block: true; reason: string } | undefined>;
const shell = (language: unknown) => ['shell', 'bash', 'sh', 'zsh'].includes(String(language).toLowerCase());
function setsProgramBypass(code: string): boolean {
  const assignment = /\b(?:SPIDER_HERDR_SSH_BYPASS|process\.env\.SPIDER_HERDR_SSH_BYPASS|(?:os\.)?environ\s*\[\s*['"]SPIDER_HERDR_SSH_BYPASS['"]\s*\]|process\.env\s*\[\s*['"]SPIDER_HERDR_SSH_BYPASS['"]\s*\]|ENV\s*\[\s*['"]SPIDER_HERDR_SSH_BYPASS['"]\s*\])\s*=(?!=)/;
  // Scan in source order: a quoted example or comment is consumed before its contents can match.
  const inert = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\//;
  const tokens = new RegExp(`${inert.source}|(${assignment.source})`, 'gi');
  return [...code.matchAll(tokens)].some(match => match[1] !== undefined);
}
function setsShellBypass(code: string): boolean {
  const wordsSet = (words: string[]): boolean => {
    let index = 0;
    while (/^[A-Za-z_]\w*=/.test(words[index] ?? '')) {
      if (/^SPIDER_HERDR_SSH_BYPASS=/i.test(words[index++])) return true;
    }
    const name = commandName(words[index++]), rest = words.slice(index);
    if (['export', 'readonly', 'declare', 'typeset'].includes(name)) {
      const printing = rest.some(word => /^-[^-]*p/.test(word));
      return rest.some(word => printing ? /^SPIDER_HERDR_SSH_BYPASS=/i.test(word) : /^SPIDER_HERDR_SSH_BYPASS(?:=|$)/i.test(word));
    }
    if (['env', 'command', 'exec', 'sudo', 'then', 'do', 'if', 'elif', 'while', 'until', '!'].includes(name)) {
      const operands = name === 'env' ? ['-u', '--unset', '-C', '--chdir'] : name === 'sudo' ? ['-u', '-g', '-h', '-p'] : name === 'exec' ? ['-a'] : [];
      while (rest[0]?.startsWith('-')) { const flag = rest.shift()!; if (operands.includes(flag)) rest.shift(); if (flag === '--') break; }
      return wordsSet(rest);
    }
    if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(name)) {
      const option = rest.findIndex(word => /^-[^-]*c/.test(word));
      return option >= 0 && rest[option + 1] !== undefined && setsShellBypass(rest[option + 1]);
    }
    if (/^(?:python[\d.]*|node|ruby|perl)$/.test(name)) {
      const option = rest.findIndex(word => ['-c', '-e', '--eval'].includes(word));
      return option >= 0 && rest[option + 1] !== undefined && setsProgramBypass(rest[option + 1]);
    }
    return false;
  };
  try { return shellCommands(code, false).some(wordsSet); }
  catch (error) { return parseFailureDecision(code, error).kind === 'refuse'; }
}
const setsBypass = (code: string, language: unknown) => /SPIDER_HERDR_SSH_BYPASS/i.test(code) && (shell(language) ? setsShellBypass(code) : setsProgramBypass(code));

// Start terminals on another machine with --no-parent. Put the flag right after
// hc run, before the task name or --.
function unsafeHcRun(code: string, depth = 0): string | undefined {
  if (depth > 64) throw new Error('Shell nesting too deep');
  for (const command of shellCommands(code)) {
    const name = commandName(command[0]);
    if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(name)) {
      const option = command.findIndex(word => /^-[^-]*c/.test(word));
      if (option >= 0 && command[option + 1] !== undefined) {
        const machine = unsafeHcRun(command[option + 1], depth + 1);
        if (machine !== undefined) return machine;
      }
    }
    for (let start = 0; start < command.length; start++) {
      if (!['hc', 'herdr-core'].includes(commandName(command[start]))) continue;
      let i = start + 1;
      while (command[i] === '--json') i++;
      if (command[i++] !== 'run') continue;
      let machine: string | undefined, safe = false, trailing = false;
      for (; i < command.length; i++) {
        const word = command[i];
        if (word === '--') { trailing = true; continue; }
        if (!word.startsWith('-')) { trailing = true; continue; }
        const [flag, ...equals] = word.split('=');
        const hasValue = ['--on', '--parent', '--name', '--cwd', '--label', '--timeout'].includes(flag);
        const value = hasValue ? (equals.length ? equals.join('=') : command[++i]) : undefined;
        if (flag === '--on' && value) machine = value;
        if (!trailing && (flag === '--no-parent' || flag === '--parent' && value && !value.startsWith('-'))) safe = true;
      }
      if (machine !== undefined && !safe) return machine;
    }
  }
}

export async function guardHerdrToolCall(event: { toolName: string; input: Record<string, unknown> }, ports: RoutingPorts): Promise<{ block: true; reason: string } | undefined> {
  if (!ports.enabled()) return;
  const input = event.input;
  if (event.toolName !== 'bash' && !['spider', 'functions.spider'].includes(event.toolName)) return;
  const block = (reason: string) => ({ block: true as const, reason });
  try {
    const bypassRefusal = () => block(HERDR_NOTICES.sshBypass.text);
    const codes: string[] = [];
    if (event.toolName === 'bash') {
      const code = String(input.command ?? ''); if (setsBypass(code, 'shell')) return bypassRefusal(); codes.push(code);
    } else if (input.action === 'exec') {
      const code = String(input.code ?? ''); if (setsBypass(code, input.language)) return bypassRefusal(); if (shell(input.language)) codes.push(code);
    }
    else if (input.action === 'exec_file') {
      if (typeof input.path !== 'string') return block(HERDR_NOTICES.sshPath.text);
      let code: string;
      try { code = await ports.readShellFile(input.path, typeof input.on === 'string' ? input.on : undefined); }
      catch (error) {
        const file = JSON.stringify(input.path.slice(0, 1000));
        const machine = typeof input.on === 'string' ? ` on ${JSON.stringify(input.on.slice(0, 200))}` : '';
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        const missing = code === 'ENOENT' || code === 'not_found' || error instanceof Error && /\bENOENT\b|no such file/i.test(error.message);
        return block((missing ? HERDR_NOTICES.sshFileMissing.text : HERDR_NOTICES.sshFile.text).replace('<file>', file + machine));
      }
      if (setsBypass(code, input.language)) return bypassRefusal();
      if (shell(input.language)) codes.push(code);
    } else if (input.action === 'batch') {
      if (!Array.isArray(input.commands)) return block(HERDR_NOTICES.sshBatch.text);
      for (const entry of input.commands) {
        if (!entry || typeof entry !== 'object') return block(HERDR_NOTICES.sshBatch.text);
        const code = String(entry.code ?? ''); if (setsBypass(code, entry.language)) return bypassRefusal();
        if (shell(entry.language)) codes.push(code);
      }
    }
    for (const code of codes) {
      const result = await ports.policy.checkShell(code); if (result.kind === 'refuse') return block(result.reason);
      let machine: string | undefined;
      try { machine = unsafeHcRun(code); }
      catch {
        if (/\b(?:hc|herdr-core)\b/i.test(code)) return block('Cannot check this hc command. Put --no-parent right after hc run, before the task name or --. Or use spider exec with on.');
        continue;
      }
      if (machine !== undefined) {
        machine = machine.slice(0, 200).replace(/[^a-zA-Z0-9._:-]/g, '?');
        return block(`Start terminals on another machine with --no-parent. Put --no-parent right after hc run, before the task name or --. Or use spider exec with on:${machine}, or hc exec --on ${machine}.`);
      }
    }
  } catch { return block(HERDR_NOTICES.sshUnclear.text); }
}
export function registerHerdrRouting(pi: ExtensionAPI, ports: RoutingPorts): Disposable {
  let disposed = false;
  const environment: ExecutionEnvironmentPolicy = env => process.env.PI_SUBAGENT_CHILD === '1' && !ports.enabled() ? ordinaryExecutionEnvironment(env) : ports.environmentPolicy(env);
  const bash = ports.createBashTool(process.cwd(), { spawnHook: context => ({ ...context, env: { ...environment(context.env) } }) });
  pi.registerTool({ ...bash, async execute(id, params, signal, onUpdate, ctx) {
    // Resolve cwd from this call rather than the extension's loading directory.
    const local = ports.createBashTool(ctx.cwd, { spawnHook: context => ({ ...context, env: { ...environment(context.env) } }) });
    return local.execute(id, params, signal, onUpdate);
  } });
  const unsubscribe = [
    pi.on('user_bash', async event => {
      const refusal = await guardHerdrToolCall({ toolName: 'bash', input: { command: event.command } }, ports);
      if (refusal) return { result: { output: refusal.reason, exitCode: 126, cancelled: false, truncated: false } };
      const local = ports.createLocalBashOperations();
      return { operations: { exec: (command, cwd, options) => local.exec(command, cwd, { ...options, env: { ...environment(options.env ?? process.env) } }) } };
    }),
    pi.on('session_start', async () => { if (!disposed && ports.enabled()) await ports.start?.(); }),
    pi.on('session_shutdown', async () => { await ports.stop?.(); }),
  ];
  return { async dispose() { if (disposed) return; disposed = true; for (const off of unsubscribe) off(); await ports.stop?.(); } };
}
