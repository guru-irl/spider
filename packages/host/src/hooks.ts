// packages/host/src/hooks.ts
// Phase 0 registers EMPTY (no-op) handlers for every hook in the contract's
// "Hook wiring" table. Later phases replace each body.
//
// A6 VALIDATE-FIRST resolution: the draft contract named the tool hooks
// `beforeToolCall`/`afterToolCall`, but pi's real ExtensionAPI.on() fires
// `tool_call` (result {block?,reason?}) and `tool_result`
// (result {content?,details?,isError?}) — verified against
// @earendil-works/pi-coding-agent .../core/extensions/types.d.ts. We register the
// REAL event names so Phase 0 handlers actually fire; Phase 3 fills their bodies.
//   - before_agent_start     -> frozen per-session memory snapshot (Phase 1)
//   - session_start          -> session upsert + self-name (Phase 1/6)
//   - session_before_compact -> organism drain (Phase 6)
//   - session_compact        -> bookkeeping (Phase 6)
//   - session_shutdown       -> organism final consolidation (Phase 6)
//   - resources_discover     -> contribute skills dirs + config hot-reload (Phase 0/7)
//
// Task 7b: the `tool_call` / `tool_result` events are now OWNED by routing
// (packages/host/src/routing/index.ts, wired in extension.ts). They are
// intentionally NOT registered here to avoid double-registration.
import { openGlobal, type ProjectInfo, appendEvent, type Db } from "@spider/db-core";
import { StoreProofError } from "@spider/db-core/roam/store-links";
import { openSessionRunDb, preparedForBackgroundWrites, resolveSessionRunProject, sessionStateProject } from "./session-run-db";
import * as piHost from "@earendil-works/pi-coding-agent";
import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { join } from "node:path";
import { cwdOf, sessionIdOf } from "./session-context";
import { readInjectionSnapshot } from "./injection-snapshot";
import { contributeSkillPaths, projectSkillsDir } from "@spider/superpowers";
import { reapOrphanRuns, pollPendingMessages } from "@spider/subagents";
import { execEnforcement } from "./control";
import type { HerdrToolGuard } from "@spider/herdr/ssh/register";
import { backgroundWarning } from "./warnings/index.js";

export interface PiLikeAPI {
  on(name: string, fn: (...args: unknown[]) => unknown): void;
}

export const HOOK_NAMES = [
  "before_agent_start",
  "session_start",
  "session_before_compact",
  "session_compact",
  "session_shutdown",
  "resources_discover",
  "tool_call",
] as const;

function trustsRepositorySkills(cwd: string, ctx: Partial<ExtensionContext> | undefined): boolean {
  try {
    if (piHost.hasTrustRequiringProjectResources(cwd)) return ctx?.isProjectTrusted?.() === true;
    // Pi can report true without making a decision for a Spider-only project.
    const override = piHost.parseArgs(process.argv.slice(2)).projectTrustOverride;
    if (override !== undefined) return override;
    const agentDir = piHost.getAgentDir();
    const decision = new piHost.ProjectTrustStore(agentDir).get(cwd);
    if (decision !== null) return decision;
    return piHost.SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getDefaultProjectTrust() === "always";
  } catch {
    // Missing or unreadable Pi trust information must not enable project skills.
    return false;
  }
}

const SKIPPED_SKILLS_NOTICES = Symbol.for("spider.skipped-skills-notices.v1");
const hostGlobal = globalThis as typeof globalThis & { [SKIPPED_SKILLS_NOTICES]?: WeakMap<object, Set<string>> };
const skippedSkillsNotices = hostGlobal[SKIPPED_SKILLS_NOTICES] ??= new WeakMap<object, Set<string>>();

function notifySkippedSkills(cwd: string, ctx: Partial<ExtensionContext> | undefined, fallback: object): void {
  const manager = ctx?.sessionManager ?? fallback;
  const sessionId = sessionIdOf(ctx);
  const sessions = skippedSkillsNotices.get(manager) ?? new Set<string>();
  if (sessions.has(sessionId)) return;
  sessions.add(sessionId);
  skippedSkillsNotices.set(manager, sessions);
  const notice = `Spider skipped repository skills in ${cwd}. Use Pi's /trust command to trust this folder.`;
  if (ctx?.hasUI && ctx.ui?.notify) backgroundWarning(ctx, notice, "skills");
  else console.warn(notice);
}

export function upsertSession(db: Db, sessionId: string, ctx: unknown, reason: string | null): void {
  const sm = (ctx as Partial<ExtensionContext>)?.sessionManager;
  const sessionName = sm?.getSessionName?.()?.trim() || null;
  db.prepare(
    "INSERT INTO sessions(id, name, reason, started_at) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET reason=excluded.reason, " +
    "name=COALESCE(excluded.name,sessions.name), ended_at=NULL",
  ).run(sessionId, sessionName, reason, Date.now());
}

export function registerHooks(pi: PiLikeAPI, herdrGuard?: HerdrToolGuard, admitted: () => boolean = () => true): void {
  // Instance-local: reloads and subagent processes get independent snapshots.
  // Empty snapshots are frozen too, so the first write cannot change the prefix.
  let frozenMemory: { key: string; target: string; text: string } | undefined;
  let deliveredMemory: { key: string; text: string } | undefined;
  const memoryFailures = new Set<string>();
  const memoryKeyOf = (ctx?: unknown): string => {
    const sessionFile = (ctx as Partial<ExtensionContext> | undefined)?.sessionManager?.getSessionFile?.();
    return JSON.stringify([sessionIdOf(ctx), sessionFile ?? null, cwdOf(ctx) ?? process.cwd()]);
  };
  const projectOf = (cwd: string, ctx: unknown): ProjectInfo =>
    resolveSessionRunProject(cwd, sessionIdOf(ctx), "read-only");
  const memoryTextOf = (key: string, cwd: string, sessionId: string, project?: ProjectInfo): string => {
    const target = project && !project.catalogUnavailable ? JSON.stringify([project.repoDbPath, project.stateRoot]) : undefined;
    if (target !== undefined && frozenMemory?.key === key && frozenMemory.target === target) return frozenMemory.text;
    const snapshot = readInjectionSnapshot(cwd, sessionId, project);
    if (target !== undefined && Object.keys(snapshot.errors).length === 0) {
      frozenMemory = { key, target, text: snapshot.text };
    }
    return snapshot.text;
  };
  // One handler per hook. DBs are opened lazily, and injection is defensive so
  // a memory failure never blocks agent start or a provider request.
  for (const name of HOOK_NAMES) {
    if (name === "before_agent_start") {
      pi.on(name, (event: any, ctx?: unknown) => {
        if (!admitted()) return undefined;
        const options = event?.systemPromptOptions as BeforeAgentStartEvent["systemPromptOptions"] | undefined;
        if (!options?.sections) return undefined;
        try {
          const key = memoryKeyOf(ctx);
          const cwd = cwdOf(ctx) ?? process.cwd();
          let project: ProjectInfo | undefined;
          let keepFrozen = false;
          try {
            project = projectOf(cwd, ctx);
            keepFrozen = project.catalogUnavailable === true && frozenMemory?.key === key;
          } catch (error) {
            if (error instanceof StoreProofError) {
              if (frozenMemory?.key === key) frozenMemory = undefined;
              if (deliveredMemory?.key === key) deliveredMemory = undefined;
            } else keepFrozen = frozenMemory?.key === key;
          }
          let text = deliveredMemory?.key === key ? deliveredMemory.text : "";
          try {
            text = keepFrozen ? frozenMemory!.text : memoryTextOf(key, cwd, sessionIdOf(ctx), project);
            deliveredMemory = { key, text };
          } catch (error) {
            if (!memoryFailures.has(key)) {
              memoryFailures.add(key);
              let db: Db | undefined;
              try {
                const sessionId = sessionIdOf(ctx);
                if (sessionId) {
                  const child = process.env.PI_SUBAGENT_CHILD === "1";
                  db = openSessionRunDb(cwdOf(ctx) ?? process.cwd(), sessionId, undefined, child ? "existing" : "write", ctx).db;
                  if (!db.raw.memory && (!child || preparedForBackgroundWrites(projectOf(cwd, ctx)))) appendEvent(db, {
                    sessionId, ts: Date.now(), phase: "after", tool: "memory",
                    description: `memory injection failed: ${String((error as Error)?.message ?? error)}`,
                  });
                }
              } catch { /* a diagnostic must not block agent start */ }
              finally { db?.close(); }
            }
          }
          const state = project?.storage === "private"
            ? `Keep agent temporary files under ${join(project.stateRoot, "agent-tmp")}, not in the working folder.` : "";
          if (state) options.sections.spider_private_state = state;
          else delete options.sections.spider_private_state;
          if (text) options.sections.spider_memory = text;
          else delete options.sections.spider_memory;
          // An earlier extension's force masks structured sections. Extend that
          // force only; ordinary runs must leave later extensions free to compose.
          for (const section of [text, state]) {
            if (section && options.forceSystemPrompt !== undefined && !options.forceSystemPrompt.includes(section)) options.forceSystemPrompt += "\n\n" + section;
          }
        } catch {
          // Snapshot injection is best-effort; never block agent start.
        }
        return undefined;
      });
    } else if (name === "session_start") {
      pi.on(name, (event: any, ctx?: unknown) => {
        if (!admitted()) return undefined;
        const sessionId = sessionIdOf(ctx);
        // No invented "unknown" session: native session events carry no ID.
        if (!sessionId) return undefined;
        const cwd = cwdOf(ctx) ?? process.cwd();
        return (async () => {
          let db: Db | undefined;
          let globalDb: Db | undefined;
          const logFailure = (tool: string, error: unknown) => {
            if (!db) return;
            try {
              if (!preparedForBackgroundWrites(resolveSessionRunProject(cwd, sessionId))) return;
              appendEvent(db, {
                sessionId, ts: Date.now(), phase: "after", tool,
                description: `${tool} failed: ${String((error as Error)?.message ?? error)}`,
              });
            } catch { /* a diagnostic must not break session start */ }
          };
          try {
            const opened = openSessionRunDb(cwd, sessionId, undefined, "existing");
            db = opened.db;
            globalDb = openGlobal();
            if (db.raw.memory || !preparedForBackgroundWrites(opened.project)) {
              await pollPendingMessages(globalDb, sessionId, pi);
              return;
            }
            upsertSession(db, sessionId, ctx, event?.reason ?? null);

            // Keep these connection lifetimes through the asynchronous operations,
            // then close them. Startup must never poll a made-up session ID.
            await Promise.all([
              reapOrphanRuns({ db, globalDb }).then(r => { if (r.error) logFailure("reaper", r.error); })
                .catch(e => logFailure("reaper", e)),
              pollPendingMessages(globalDb, sessionId, pi).catch(e => logFailure("poller", e)),
            ]);
          } catch (e) {
            logFailure("session", e);
          } finally {
            db?.close();
            globalDb?.close();
          }
        })();
      });
    } else if (name === "resources_discover") {
      // Contribute the superpowers baseline skills + the project's .spider/skills
      // tier. Best-effort: a discovery failure must never break session start.
      pi.on(name, (event: any, ctx?: unknown) => {
        try {
          const cwd = cwdOf(ctx) ?? String(event?.cwd ?? process.cwd());
          const context = ctx as Partial<ExtensionContext> | undefined;
          const skillPaths = contributeSkillPaths(cwd);
          try {
            const project = projectOf(cwd, ctx);
            const local = project.storage === "private" ? join(project.stateRoot, "skills") : projectSkillsDir(cwd);
            if (statSync(local, { throwIfNoEntry: false })?.isDirectory()) {
              if (trustsRepositorySkills(cwd, context)) skillPaths.push(local);
              else notifySkippedSkills(cwd, context, pi);
            }
          } catch { /* Never let the optional repository tier block bundled skills. */ }
          return { skillPaths };
        } catch {
          return undefined;
        }
      });
    } else if (name === "tool_call") {
      // Mechanically enforce spider exec over bash. Unknown enforcement state
      // must block bash, not silently permit it.
      pi.on(name, (event: any, ctx?: unknown) => {
        if (!admitted()) return { block: true, reason: "Session ownership is not available; run /spider roam doctor." };
        const enforce = () => {
        try {
          const tool = event?.toolName;
          if (tool !== "bash") return undefined;
          
          const cwd = String(event?.cwd ?? process.cwd());
          const project = sessionIdOf(ctx) ? projectOf(cwd, ctx) : undefined;
          const { current, errors } = execEnforcement(project ? sessionStateProject(cwd, sessionIdOf(ctx), project) : cwd);

          // Default ON when unset or a layer is malformed; only explicitly false is safe.
          if (errors.length === 0 && current === false) return undefined;
          
          const cmd = String(event?.input?.command ?? "");
          // Cap command display at 500 chars to avoid bloating the reason
          const displayCmd = cmd.length > 500 ? cmd.slice(0, 500) + "\n[... truncated]" : cmd;
          
          const reason = `bash is disabled in this project — use spider exec (only what you print enters context).

Replace this call with:
  spider({ action: "exec", language: "shell", code: ${JSON.stringify(displayCmd)} })`;
          
          return { block: true, reason };
        } catch {
          // A lookup or event failure must not make bash available.
          return { block: true, reason: "bash is disabled in this project; use spider exec" };
        }
        };
        // Await an injected routing policy before either bash opt-out or dispatch.
        if (!herdrGuard) return enforce();
        return herdrGuard(event).then(refusal => refusal ?? enforce()).catch(() => ({ block: true, reason: "SSH policy failed; use spider exec with on:<machine>" }));
      });
    } else {
      pi.on(name, () => undefined);
    }
  }
}
