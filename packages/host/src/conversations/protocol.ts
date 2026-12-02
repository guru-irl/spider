import type { Db } from "@spider/db-core";

export type ConversationJob =
  | { type: "catch-up"; cwd: string; file: string }
  | { type: "sweep"; cwd: string; sessionDirectory?: string };
export type ConversationEvent = { type: "warning"; reason: string; stop?: true } | { type: "idle"; received: number };
export interface ConversationTarget { open(): Db; directories: string[] }
