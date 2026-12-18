import { Type, type TObject, type TString, type TOptional, type TInteger } from "typebox";
import type { CheckedLaunch } from "./worker-policy";
import type { ModelRequest } from "./model-resolve";

export const MessageParams: TObject = Type.Object({
  to: Type.String({ description: "Target session name/id" }) as TString,
  message: Type.String({ description: "Message body" }) as TString,
  kind: Type.Optional(Type.String()) as TOptional<TString>,
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })) as TOptional<TInteger>,
});

export const PERSISTED_EVENT_TYPES: readonly string[] = ["warning", "extension_error", "queue_update", "steer_delivery", "spider_usage", "spider_compaction"];

export const KNOWN_RUN_EVENT_TYPES: readonly string[] = [
  ...PERSISTED_EVENT_TYPES,
  "tool_intent", "tool_result", "status", "handoff", "escalation", "message", "log", "steer",
  "completion_delivered", "spider_usage_reported", "rpc_wait_resumed", "child_supervisor", "child_transcript", "chain_steps",
];

export interface PipelineStage extends CheckedLaunch { agent: string; profile?: ModelRequest["profile"]; name?: string; role?: string; phase?: string; task?: string; as?: string; model?: string; thinking?: string; skill?: string; context?: "fresh" | "fork"; count?: number; wakeOn?: "done" | "accepted"; }
export interface RunPipelineArgs { pipeline: PipelineStage[]; handoff: "intercom" | "wait"; }
