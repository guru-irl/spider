import type { Component } from "@earendil-works/pi-tui";

const MESSAGE_TYPES = new Set(["spider.subagent_done", "spider.command", "spider.escalation", "intercom_message"]);

export function isSpiderMessageOrEntry(component: Component): boolean {
  const value = component as Component & { message?: { role?: unknown; customType?: unknown }; entry?: { type?: unknown; customType?: unknown } };
  return (value.message?.role === "custom" && typeof value.message.customType === "string" && MESSAGE_TYPES.has(value.message.customType)) ||
    (value.entry?.type === "custom" && value.entry.customType === "spider.organism");
}
