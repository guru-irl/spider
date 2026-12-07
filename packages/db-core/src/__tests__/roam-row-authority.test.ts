import { describe, expect, it } from "vitest";
import { hubMayPublishHome, peerMayRecordOriginConflict, peerMayWrite, peerRowSkip, stagePeerMemoryBody } from "../roam/row-authority";

const hub = "hub", box = "box", other = "other";
const todo = { entity: "todos", op: "put", writerSession: "session" } as const;
const removeTodo = { ...todo, op: "delete" } as const;
const memory = { entity: "memory", op: "delete", writerSession: null } as const;

describe("roaming row authority", () => {
  it("ignores copies not authored by the sending peer", () => {
    expect(peerRowSkip(box, hub, "todos")).toBe("relayed");
    expect(peerRowSkip(box, other, "runs")).toBe("relayed");
    expect(peerRowSkip(box, box, "todos")).toBeNull();
  });

  it("reserves home changes for publication by the hub", () => {
    expect(peerRowSkip(box, box, "session_homes")).toBe("home");
    expect(peerRowSkip(box, hub, "session_homes")).toBe("relayed");
    expect(hubMayPublishHome(hub, box, hub)).toBe(false);
    expect(hubMayPublishHome(hub, hub, box)).toBe(false);
    expect(hubMayPublishHome(hub, hub, hub)).toBe(true);
  });

  it("never uses the incoming session identity to authorize a different stored row", () => {
    const existing = { author: hub, sessionId: "another-session" };
    expect(peerMayWrite(box, removeTodo, existing, { machineId: box })).toBe(false);
    expect(peerMayWrite(box, todo, existing, { machineId: box })).toBe(false);
  });

  it("lets the current home update or delete existing session rows", () => {
    const existing = { author: hub, sessionId: todo.writerSession };
    expect(peerMayWrite(box, todo, existing, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, removeTodo, existing, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, todo, existing, { machineId: other })).toBe(false);
    expect(peerMayWrite(box, removeTodo, existing, "unknown")).toBe(false);
  });

  it("lets a peer update or delete its own rows without a home grant", () => {
    const existing = { author: box, sessionId: todo.writerSession };
    expect(peerMayWrite(box, todo, existing, null)).toBe(true);
    expect(peerMayWrite(box, removeTodo, existing, null)).toBe(true);
  });

  it.each(["decisions", "status_reports", "status_pull_requests"] as const)("requires a known home for a new %s row", entity => {
    const put = { ...todo, entity };
    expect(peerMayWrite(box, put, null, null)).toBe(false);
    expect(peerMayWrite(box, put, null, "unknown")).toBe(false);
    expect(peerMayWrite(box, put, null, { machineId: other })).toBe(false);
    expect(peerMayWrite(box, put, null, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, { ...put, op: "delete" }, null, { machineId: box })).toBe(false);
  });

  it("does not give a peer write access to hub or third-machine memory", () => {
    expect(peerMayWrite(box, memory, { author: hub, sessionId: null }, null)).toBe(false);
    expect(peerMayWrite(box, { ...memory, op: "put" }, { author: other, sessionId: null }, null)).toBe(false);
    expect(peerMayWrite(box, memory, { author: null, sessionId: null }, null)).toBe(false);
    expect(peerMayWrite(box, memory, { author: box, sessionId: null }, null)).toBe(true);
  });

  it("allows discovery of new rows, but never a delete of an unknown row", () => {
    expect(peerMayWrite(box, todo, null, null)).toBe(true);
    expect(peerMayWrite(box, todo, null, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, todo, null, { machineId: other })).toBe(false);
    expect(peerMayWrite(box, removeTodo, null, { machineId: box })).toBe(false);
  });

  it("recognizes independent first observations from different peers, not conflicts with local history", () => {
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: other, author: other })).toBe(true);
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: hub, author: hub })).toBe(false);
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: other, author: hub })).toBe(false);
    expect(peerMayRecordOriginConflict(box, hub, other, { origin: other, author: other })).toBe(false);
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: box, author: box })).toBe(false);
  });

  it.each(["memory", "global_memory"] as const)("stages %s without changing its content or reviving archived rows", entity => {
    expect(stagePeerMemoryBody(entity, { status: "active", content: "Keep fixture labels short" }))
      .toEqual({ status: "staged", content: "Keep fixture labels short" });
    expect(stagePeerMemoryBody(entity, { status: "archived" })).toEqual({ status: "archived" });
    expect(stagePeerMemoryBody(entity, null)).toBeNull();
  });
});
