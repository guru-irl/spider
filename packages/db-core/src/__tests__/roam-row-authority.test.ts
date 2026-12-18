import { describe, expect, it } from "vitest";
import { hubMayPublishHome, peerMayRecordOriginConflict, peerMayWrite, peerRowSkip } from "../roam/row-authority";

const hub = "hub", box = "box", other = "other";
const note = { entity: "run_events", op: "put", writerSession: "session" } as const;
const removeNote = { ...note, op: "delete" } as const;
const memory = { entity: "memory", op: "delete", writerSession: null } as const;

describe("roaming row authority", () => {
  it("ignores copies not authored by the sending peer", () => {
    expect(peerRowSkip(box, hub, "run_events")).toBe("relayed");
    expect(peerRowSkip(box, other, "runs")).toBe("relayed");
    expect(peerRowSkip(box, box, "run_events")).toBeNull();
  });

  it("reserves home changes for publication by the hub", () => {
    expect(peerRowSkip(box, box, "session_homes")).toBe("home");
    expect(peerRowSkip(box, hub, "session_homes")).toBe("relayed");
    expect(hubMayPublishHome(hub, box, hub)).toBe(false);
    expect(hubMayPublishHome(hub, hub, box)).toBe(false);
    expect(hubMayPublishHome(hub, hub, hub)).toBe(true);
  });

  it.each(["run_events", "decisions", "status_reports", "status_pull_requests"] as const)(
    "rejects a put or delete of %s owned by another session", entity => {
      const existing = { author: hub, sessionId: "another-session" };
      expect(peerMayWrite(box, { ...note, entity }, existing, { machineId: box })).toBe(false);
      expect(peerMayWrite(box, { ...removeNote, entity }, existing, { machineId: box })).toBe(false);
    },
  );

  it("lets the current home update or delete existing session rows", () => {
    const existing = { author: hub, sessionId: note.writerSession };
    expect(peerMayWrite(box, note, existing, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, removeNote, existing, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, note, existing, { machineId: other })).toBe(false);
    expect(peerMayWrite(box, removeNote, existing, "unknown")).toBe(false);
  });

  it("lets a peer update or delete its own rows without a home grant", () => {
    const existing = { author: box, sessionId: note.writerSession };
    expect(peerMayWrite(box, note, existing, null)).toBe(true);
    expect(peerMayWrite(box, removeNote, existing, null)).toBe(true);
  });

  it.each(["decisions", "status_reports", "status_pull_requests"] as const)("requires a known home for a new %s row", entity => {
    const put = { ...note, entity };
    expect(peerMayWrite(box, put, null, null)).toBe(false);
    expect(peerMayWrite(box, put, null, "unknown")).toBe(false);
    expect(peerMayWrite(box, put, null, { machineId: other })).toBe(false);
    expect(peerMayWrite(box, put, null, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, { ...put, op: "delete" }, null, { machineId: box })).toBe(false);
  });

  it.each(["memory", "global_memory"] as const)("lets an enrolled peer put or delete %s regardless of the row author", entity => {
    for (const author of [hub, other, box, null]) {
      const existing = { author, sessionId: null };
      expect(peerMayWrite(box, { ...memory, entity }, existing, null)).toBe(true);
      expect(peerMayWrite(box, { ...memory, entity, op: "put" }, existing, null)).toBe(true);
    }
    expect(peerMayWrite(box, { ...memory, entity }, null, null)).toBe(true);
  });

  it("allows discovery of new rows, but never a delete of an unknown row", () => {
    expect(peerMayWrite(box, note, null, null)).toBe(true);
    expect(peerMayWrite(box, note, null, { machineId: box })).toBe(true);
    expect(peerMayWrite(box, note, null, { machineId: other })).toBe(false);
    expect(peerMayWrite(box, removeNote, null, { machineId: box })).toBe(false);
  });

  it("recognizes independent first observations from different peers, not conflicts with local history", () => {
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: other, author: other })).toBe(true);
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: hub, author: hub })).toBe(false);
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: other, author: hub })).toBe(false);
    expect(peerMayRecordOriginConflict(box, hub, other, { origin: other, author: other })).toBe(false);
    expect(peerMayRecordOriginConflict(box, hub, box, { origin: box, author: box })).toBe(false);
  });
});
