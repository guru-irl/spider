import { isThinkingLevel, thinkingFromModel, stripThinkingSuffix, paths } from "@spider/db-core";
export { thinkingFromModel, stripThinkingSuffix } from "@spider/db-core";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveMcpDirectToolNames } from "./mcp-direct-tool-allowlist";
import { getPiSpawnCommand } from "./pi-spawn";
import { piRpcCompatibility } from "./pi-version";
import { finalChildEnvironment } from "@spider/herdr/ssh/shim";
import type { ExecutionEnvironmentPolicy } from "@spider/herdr";

// Vendored locally from pi-subagents' structured-output module: these are just
// the two env-name constants (the full structured-output runtime is not ported).
export const STRUCTURED_OUTPUT_SCHEMA_ENV = "PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA";
export const STRUCTURED_OUTPUT_CAPTURE_ENV = "PI_SUBAGENT_STRUCTURED_OUTPUT_CAPTURE";

// Inlined from pi-subagents' shared/types (only this alias was used here).
type JsonSchemaObject = Record<string, unknown>;

const TASK_ARG_LIMIT = 8000;
// In child mode (PI_SUBAGENT_CHILD=1), spider attaches the run-event reporter.
// Bundled modules share dist/extension.js as import.meta.url; Pi must instead
// load the sibling package entry so it can provide its host classes to spider.

export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD";
export const SUBAGENT_ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
export const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
export const SUBAGENT_RUN_NAME_ENV = "PI_SUBAGENT_RUN_NAME";
export const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
export const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
export const SUBAGENT_FANOUT_CHILD_ENV = "PI_SUBAGENT_FANOUT_CHILD";
export const SUBAGENT_INTERCOM_SESSION_NAME_ENV = "PI_SUBAGENT_INTERCOM_SESSION_NAME";

/** Path to the spider run database, threaded to every child process. */
export const SPIDER_DB_PATH_ENV = "PI_SPIDER_DB_PATH";
// The owning spider session id. Passed to the child so its run_events are tagged with
// the PARENT session (headless children can't resolve getSessionName() and would
// otherwise fall back to the runId, which the UI's per-session bus filter drops).
export const SPIDER_SESSION_ID_ENV = "PI_SPIDER_SESSION_ID";
/** Stable remote-job owner across child and grandchild sessions. */
export const SPIDER_TOP_SESSION_ID_ENV = "PI_SPIDER_TOP_SESSION_ID";

interface BuildPiArgsInput {
	baseArgs: string[];
	task: string;
	/** RPC sends the task over stdin, never as a positional argument. */
	rpc?: boolean;
	sessionEnabled: boolean;
	sessionDir?: string;
	sessionFile?: string;
	/** Session id/path to fork the child from (pi `--fork <path|id>`). */
	forkFromSessionId?: string;
	model?: string;
	thinking?: string;
	systemPromptMode?: "append" | "replace";
	inheritProjectContext: boolean;
	inheritSkills: boolean;
	requireReadTool?: boolean;
	tools?: string[];
	extensions?: string[];
	subagentOnlyExtensions?: string[];
	systemPrompt?: string | null;
	mcpDirectTools?: string[];
	cwd?: string;
	promptFileStem?: string;
	intercomSessionName?: string;
	orchestratorIntercomTarget?: string;
	runId?: string;
	childAgentName?: string;
	childIndex?: number;
	/** Scratch root for task/prompt overflow temp files (never the system temp dir). */
	scratchRoot?: string;
	/** Absolute path to the shared spider run database. */
	dbPath?: string;
	structuredOutput?: {
		schema: JsonSchemaObject;
		schemaPath: string;
		outputPath: string;
	};
}

interface BuildPiArgsResult {
	args: string[];
	env: Record<string, string | undefined>;
	tempDir?: string;
}

export function applyThinkingSuffix(model: string | undefined, thinking: string | undefined, replaceExisting = false): string | undefined {
	if (!model || !thinking) return model;
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx !== -1 && isThinkingLevel(model.substring(colonIdx + 1))) {
		return replaceExisting ? `${model.slice(0, colonIdx)}:${thinking}` : model;
	}
	return `${model}:${thinking}`;
}

function mkdtempInScratch(scratchRoot: string | undefined): string {
	if (!scratchRoot) {
		throw new Error("buildPiArgs requires scratchRoot to spill oversized task/prompt args (the system temp dir is not permitted).");
	}
	fs.mkdirSync(scratchRoot, { recursive: true });
	return fs.mkdtempSync(path.join(scratchRoot, "subagent-tasks-"));
}

function uniqueExtensions(extensions: string[]): string[] {
	const seen = new Set<string>();
	return extensions.filter(extension => {
		let key = path.resolve(extension);
		try { key = fs.realpathSync(key); } catch { /* missing paths use their normalized spelling */ }
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function buildPiArgs(input: BuildPiArgsInput): BuildPiArgsResult {
	const args = [...input.baseArgs];

	if (input.forkFromSessionId) {
		args.push("--fork", input.forkFromSessionId);
	}

	if (input.sessionFile) {
		fs.mkdirSync(path.dirname(input.sessionFile), { recursive: true });
		args.push("--session", input.sessionFile);
	} else {
		if (!input.sessionEnabled) {
			args.push("--no-session");
		}
		if (input.sessionDir) {
			fs.mkdirSync(input.sessionDir, { recursive: true });
			args.push("--session-dir", input.sessionDir);
		}
	}

	const thinking = input.thinking ?? thinkingFromModel(input.model);
	if (thinking !== undefined && !isThinkingLevel(thinking)) throw Error(`invalid thinking level: ${thinking}`);
	const modelArg = stripThinkingSuffix(input.model);
	if (modelArg) {
		args.push("--model", modelArg);
	}

	if (thinking) args.push("--thinking", thinking);

	const declaredBuiltinToolsBase = input.tools?.filter((tool) => !(tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js"))) ?? [];
	const declaredBuiltinTools = input.requireReadTool && input.tools?.length && !declaredBuiltinToolsBase.includes("read")
		? ["read", ...declaredBuiltinToolsBase]
		: declaredBuiltinToolsBase;
	const fanoutAuthorized = declaredBuiltinTools.includes("subagent");
	const toolExtensionPaths: string[] = [];
	if (input.tools?.length) {
		const builtinTools = [...declaredBuiltinTools];
		for (const tool of input.tools) {
			if (!declaredBuiltinTools.includes(tool) && (tool.includes("/") || tool.endsWith(".ts") || tool.endsWith(".js"))) {
				toolExtensionPaths.push(tool);
			}
		}
		if (builtinTools.length > 0) {
			if (input.mcpDirectTools?.length) {
				builtinTools.push(...resolveMcpDirectToolNames(input.mcpDirectTools, input.cwd));
			}
			args.push("--tools", builtinTools.join(","));
		}
	}

	// Spider children do not load the upstream helper extensions (not ported); the child
	// extension (the spider bundle) is supplied via input.extensions by buildChildSpawnSpec.
	const runtimeExtensions: string[] = [];
	if (input.extensions !== undefined) {
		args.push("--no-extensions");
		for (const extPath of uniqueExtensions([...runtimeExtensions, ...toolExtensionPaths, ...input.extensions, ...(input.subagentOnlyExtensions ?? [])])) {
			args.push("--extension", extPath);
		}
	} else {
		for (const extPath of uniqueExtensions([...runtimeExtensions, ...toolExtensionPaths, ...(input.subagentOnlyExtensions ?? [])])) {
			args.push("--extension", extPath);
		}
	}

	if (!input.inheritSkills) {
		args.push("--no-skills");
	}

	let tempDir: string | undefined;
	if (input.systemPrompt !== undefined && input.systemPrompt !== null) {
		tempDir = mkdtempInScratch(input.scratchRoot);
		const stem = (input.promptFileStem ?? "prompt").replace(/[^\w.-]/g, "_");
		const promptPath = path.join(tempDir, `${stem}.md`);
		fs.writeFileSync(promptPath, input.systemPrompt, { mode: 0o600 });
		args.push(input.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt", promptPath);
	}

	if (input.rpc) {
		// The parent sends exactly one RPC prompt after spawn.
	} else if (input.task.length > TASK_ARG_LIMIT) {
		if (!tempDir) {
			tempDir = mkdtempInScratch(input.scratchRoot);
		}
		const taskFilePath = path.join(tempDir, "task.md");
		fs.writeFileSync(taskFilePath, `Task: ${input.task}`, { mode: 0o600 });
		args.push(`@${taskFilePath}`);
	} else {
		args.push(`Task: ${input.task}`);
	}

	const env: Record<string, string | undefined> = {};
	env[SUBAGENT_CHILD_ENV] = "1";
	env[SUBAGENT_FANOUT_CHILD_ENV] = fanoutAuthorized ? "1" : "0";
	env.PI_SUBAGENT_INHERIT_PROJECT_CONTEXT = input.inheritProjectContext ? "1" : "0";
	env.PI_SUBAGENT_INHERIT_SKILLS = input.inheritSkills ? "1" : "0";
	if (input.intercomSessionName) {
		env[SUBAGENT_INTERCOM_SESSION_NAME_ENV] = input.intercomSessionName;
	}
	if (input.orchestratorIntercomTarget) {
		env[SUBAGENT_ORCHESTRATOR_TARGET_ENV] = input.orchestratorIntercomTarget;
	}
	if (input.runId) {
		env[SUBAGENT_RUN_ID_ENV] = input.runId;
	}
	if (input.childAgentName) {
		env[SUBAGENT_CHILD_AGENT_ENV] = input.childAgentName;
	}
	if (input.childIndex !== undefined) {
		env[SUBAGENT_CHILD_INDEX_ENV] = String(input.childIndex);
	}
	if (input.dbPath) {
		env[SPIDER_DB_PATH_ENV] = input.dbPath;
	}
	if (input.mcpDirectTools?.length) {
		env.MCP_DIRECT_TOOLS = input.mcpDirectTools.join(",");
	} else {
		env.MCP_DIRECT_TOOLS = "__none__";
	}
	if (input.structuredOutput) {
		env[STRUCTURED_OUTPUT_CAPTURE_ENV] = input.structuredOutput.outputPath;
		env[STRUCTURED_OUTPUT_SCHEMA_ENV] = input.structuredOutput.schemaPath;
	}

	return { args, env, tempDir };
}

export interface SupervisorLaunch {
  entry?: string;
  hcBinary?: string;
  directory: string;
  dbPath: string;
  runId: string;
  sessionId: string;
}

export interface ChildSpawnSpec {
  /** Local supervisor owns stdio and persists the outcome independently of the parent. */
  supervisor?: SupervisorLaunch;
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	/** Fresh children use a fixed file; pi chooses the filename for forks. */
	sessionFile?: string;
	sessionDir?: string;
	childMode?: "rpc" | "print";
	/** Model attribution before the child emits its first assistant message. */
	model?: string;
	prompt?: string;
	onRpcEvent?: (event: Record<string, any>) => void;
	/** Compatibility fallback reason, persisted by the runner in run details. */
	launchWarning?: string;
	/** Configured extension files skipped before launch. Persisted as warning events. */
	extensionWarnings?: string[];
}

/**
 * Compose the spider-owned system prompt for subagent children. Includes
 * the explicit escalation instruction — unhedged, with concrete triggers.
 */
export function composeChildSystemPrompt(mode?: "rpc" | "print"): string {
	const waitInstruction = mode === "rpc"
		? "\n\nAfter a blocked or question escalation, end your turn and wait. The parent's answer arrives as your next message." : "";
	return `## Escalation (mandatory)

You MUST escalate to the orchestrator when:
- You are blocked and cannot proceed with the task
- The task is ambiguous in a way that changes the outcome
- You are about to do something destructive or irreversible
- You have discovered the task's premise is wrong

Escalating is expected and is NOT a failure. Failing silently is worse than escalating.

To escalate: emit a line beginning with ESCALATION[severity]: followed by your message.
Supported severities: blocked, question, warning.
Example: ESCALATION[blocked]: Cannot proceed without approval for production deletion.${waitInstruction}`;
}

export interface BuildChildSpawnSpecInput {
	/** Apply after the child-specific merge; defaults to the inherited ordinary SSH policy. */
	executionEnvironmentPolicy?: ExecutionEnvironmentPolicy;
	runId: string;
	sessionId: string;
	agent: string;
	role?: string;
	name?: string;
	childMode?: "rpc" | "print";
	supervise?: boolean;
	/** User-global reviewer profile, never taken from run arguments. */
	reviewerExcludeTools?: readonly string[];
	subagentOnlyExtensions?: string[];
	task: string;
	model?: string;
	thinking?: string;
	context: "fresh" | "fork";
	parentSessionId: string;
	/** Actual calling session file from pi's session manager, required for forks. */
	parentSessionFile?: string;
	childIndex: number;
	/** Absolute path to the selected skill, resolved and validated before dispatch. */
	skill?: string;
	dbPath: string;
	scratchRoot: string;
	orchestratorTarget?: string;
	intercomSessionName?: string;
	/** Extension the child loads. Defaults to the Pi-facing package entry when bundled.
	 * Injectable for tests. */
	childExtensionPath?: string;
	/** Working directory the child process should be spawned in. Callers (the
	 * production Runner) resolve this once per run and must thread it through so
	 * the child executes in the same worktree the parent's DB writes target.
	 * Falls back to process.cwd() for legacy direct callers that never set it. */
	cwd?: string;
}

/**
 * Build the full argv/env/cwd/sessionFile needed to spawn a spider subagent
 * child process. Pure arg-building over getPiSpawnCommand + buildPiArgs; the
 * only filesystem side effect is a best-effort mkdir of the session directory
 * under the spider scratch root (never the system temp dir).
 */
export function buildChildSpawnSpec(input: BuildChildSpawnSpecInput): ChildSpawnSpec {
	if (input.context === "fork" && !input.parentSessionFile) throw new Error("Cannot fork: parent has no session file. Use context:\"fresh\" for an in-memory parent.");
	const cwd = input.cwd ?? process.cwd();
	// Explicit selection must be acted on, not merely listed among available skills.
	// A file instruction also works when automatic skill discovery is disabled.
	const task = input.skill === undefined ? input.task
		: `Before starting the task, read and follow the skill at ${JSON.stringify(input.skill)}. Resolve the skill's relative paths against its directory.\n\n${input.task}`;
	const sessionDir = path.join(input.scratchRoot, "subagent-sessions", input.runId);
	const sessionFile = path.join(sessionDir, `${input.runId}.jsonl`);
	try {
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	} catch {
		// Session dir creation is best-effort here; the launcher re-creates it at spawn time.
	}

	const isFork = input.context === "fork";
	// Disable extension discovery. Load the spider reporter plus only explicitly
	// configured non-intercom resources. Intercom comes from the spider bundle.
	const modulePath = fileURLToPath(import.meta.url);
	const defaultExtension = path.basename(modulePath) === "extension.js" && path.basename(path.dirname(modulePath)) === "dist"
		? path.join(path.dirname(modulePath), "..", "scripts", "package-extension.ts") : modulePath;
	const spiderExtension = input.childExtensionPath ?? defaultExtension;
	// Pi rejects --fork with --session. Forks select their own ID and directory;
	// pi writes a timestamped filename there. Fresh children retain the fixed path.
	// Session flags stay in baseArgs so directory creation remains best-effort.
	const spawnCommand = getPiSpawnCommand([]);
	const compatibility = input.childMode === "print" ? undefined : piRpcCompatibility(spawnCommand, cwd);
	const launchWarning = compatibility?.warning;
	const childMode = compatibility?.fallback ? "print" : input.childMode ?? "rpc";
	const extensionWarnings: string[] = [];
	for (const extension of input.subagentOnlyExtensions ?? []) {
		if (isLegacyIntercomExtension(extension)) throw new Error("Legacy intercom extension cannot load in a child. Intercom is bundled with spider.");
	}
	const subagentOnlyExtensions = uniqueExtensions(input.subagentOnlyExtensions ?? []).filter(extPath => {
		try {
			if (fs.statSync(extPath).isFile()) return true;
		} catch { /* missing or inaccessible file */ }
		extensionWarnings.push(`Skipping subagents.extensions path ${extPath}: missing or not a file.`);
		return false;
	});
	const sessionName = `${input.name ?? input.agent}-${input.runId.slice(0, 8)}`;
	const excludedTools = [...new Set([
		...(childMode === "rpc" ? ["intercom", "contact_supervisor"] : []),
		...(input.agent === "reviewer" ? input.reviewerExcludeTools ?? ["edit", "write"] : []),
	])];
	const sessionArgs = isFork ? ["--session-dir", sessionDir, "--session-id", input.runId] : ["--session", sessionFile];
	const modeArgs = childMode === "print"
		? ["--mode", "json", "-p", ...sessionArgs]
		: ["--mode", "rpc", ...sessionArgs, "--name", sessionName];
	if (excludedTools.length) modeArgs.push("--exclude-tools", excludedTools.join(","));
	const { args, env: builtEnv } = buildPiArgs({
		baseArgs: modeArgs,
		rpc: childMode === "rpc",
		task,
		sessionEnabled: true,
		forkFromSessionId: isFork ? input.parentSessionFile : undefined,
		model: input.model,
		thinking: input.thinking,
		inheritProjectContext: true,
		inheritSkills: true,
		runId: input.runId,
		childAgentName: input.agent,
		childIndex: input.childIndex,
		scratchRoot: input.scratchRoot,
		dbPath: input.dbPath,
		extensions: [spiderExtension],
		subagentOnlyExtensions,
		intercomSessionName: input.intercomSessionName,
		orchestratorIntercomTarget: childMode === "rpc" ? input.orchestratorTarget : undefined,
		systemPrompt: composeChildSystemPrompt(input.supervise ? childMode : undefined) + (input.agent === "planner"
			? "\n\n## Planner role\n\nWork inline, with no delegation. Follow the supplied planning stage, write only requested planning artifacts, and do not implement or ask the user questions. Return decisions, risks and next checks to the parent, and stop."
			: ""),
	});

	const argv = [spawnCommand.command, ...spawnCommand.args, ...args];

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(builtEnv)) {
		if (value !== undefined) env[key] = value;
	}
	env[SUBAGENT_CHILD_ENV] = "1";
	env[SPIDER_DB_PATH_ENV] = input.dbPath;
	env.SPIDER_GLOBAL_ROOT = paths.globalRoot;
	env[SPIDER_SESSION_ID_ENV] = input.sessionId;
	env[SPIDER_TOP_SESSION_ID_ENV] = process.env[SUBAGENT_CHILD_ENV] === "1"
		? process.env[SPIDER_TOP_SESSION_ID_ENV] || process.env[SPIDER_SESSION_ID_ENV] || input.sessionId
		: input.sessionId;
	env[SUBAGENT_RUN_ID_ENV] = input.runId;
	env[SUBAGENT_RUN_NAME_ENV] = input.name ?? input.agent;
	env[SUBAGENT_CHILD_AGENT_ENV] = input.agent;
	env[SUBAGENT_CHILD_INDEX_ENV] = String(input.childIndex);
	if (childMode === "rpc" && input.orchestratorTarget) {
		env[SUBAGENT_ORCHESTRATOR_TARGET_ENV] = input.orchestratorTarget;
	}
	if (input.intercomSessionName) {
		env[SUBAGENT_INTERCOM_SESSION_NAME_ENV] = input.intercomSessionName;
	}

	if (childMode === "rpc") {
		env.PI_INTERCOM_STABLE_ID = `spider-${input.runId}`;
		env.PI_INTERCOM_SESSION_ID = `spider-${input.runId}`;
		env.PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR = "";
		env.PI_SUBAGENT_ORCHESTRATOR_SESSION_ID = input.orchestratorTarget ?? input.sessionId;
		env[SUBAGENT_ORCHESTRATOR_TARGET_ENV] = input.orchestratorTarget ?? input.sessionId;
		env[SUBAGENT_INTERCOM_SESSION_NAME_ENV] = input.intercomSessionName ?? sessionName;
	}
	const finalEnv = finalChildEnvironment(process.env, env, input.executionEnvironmentPolicy);
	return { argv, env: Object.fromEntries(Object.entries(finalEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)), cwd, sessionDir, ...(!isFork ? { sessionFile } : {}), childMode, model: stripThinkingSuffix(input.model), ...(extensionWarnings.length ? { extensionWarnings } : {}), ...(launchWarning ? { launchWarning } : {}), ...(childMode === "rpc" ? { prompt: `Task: ${task}` } : {}) };
}

/** Reject legacy resources even when installed under a renamed directory. */
function isLegacyIntercomExtension(file: string): boolean {
  if (/(?:^|[\\/])pi-intercom(?:[\\/]|$)/.test(file)) return true;
  let directory = path.resolve(file);
  if (!fs.existsSync(path.join(directory, 'package.json'))) directory = path.dirname(directory);
  for (;;) {
    const manifest = path.join(directory, "package.json");
    if (fs.existsSync(manifest)) {
      try { if (JSON.parse(fs.readFileSync(manifest, "utf8")).name === "pi-intercom") return true; }
      catch { /* Pi reports invalid extension packages separately. */ }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}
