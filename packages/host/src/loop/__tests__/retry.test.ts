import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeTime, setup, type Harness } from "./harness";

const NOW = Date.parse("2026-10-20T12:00:00Z");
const MINUTE = 60_000;
const error = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out" });
const answer = () => fauxAssistantMessage("Done");

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); vi.stubEnv("PI_SUBAGENT_CHILD", "0"); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function finish(h: Harness, messages = [error()], aborted = false) {
  await h.emit("agent_start");
  for (const message of messages) h.appendMessage(message);
  await h.emit("agent_settled", { aborted });
  await vi.advanceTimersByTimeAsync(0);
}
async function firedOnce() {
  const h = setup();
  await h.runtime.schedule({ at: "2026-10-20T12:01Z", prompt: "check CI" }, h.ctx);
  await vi.advanceTimersByTimeAsync(MINUTE);
  await finish(h);
  return h;
}

describe("unanswered scheduled prompts", () => {
  it("retries a one-shot after ten minutes, marks it late and stops after an answer", async () => {
    const h = await firedOnce();
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(h.prompts()).toEqual(["check CI"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.prompts()).toEqual(["check CI", expect.stringContaining("2026-10-20T12:01:00.000Z UTC")]);
    expect(h.prompts()[1]).toContain("Sent again");
    await finish(h, [answer()]);
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
    expect((await h.runtime.loop({}, h.ctx)).details.triggers).toEqual([]);
  });

  it("explains a repeat even after a later unrelated answer", async () => {
    const h = await firedOnce();
    await h.emit("agent_start"); h.appendMessage(answer()); await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()[1]).toContain("Sent again because the last attempt got no answer. Skip anything already done.");
    expect(h.prompts()[1]).not.toMatch(/busy|closed|asleep/);
  });

  it("marks a repeated user prompt template without changing its command", async () => {
    const h = setup(); await h.slash("/check"); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()[1]).toMatch(/^\/check\n/);
    expect(h.prompts()[1]).toContain("Sent again because the last attempt got no answer. Skip anything already done.");
    expect(h.messages[1]!.options).toMatchObject({ expandPromptTemplates: true });
  });

  it("backs off by ten, twenty, forty, then sixty minutes", async () => {
    const h = await firedOnce();
    for (const [index, minutes] of [10, 20, 40, 60, 60].entries()) {
      await vi.advanceTimersByTimeAsync(minutes * MINUTE - 1);
      expect(h.prompts()).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.prompts()).toHaveLength(index + 2);
      await finish(h);
    }
  });

  it("leaves failed fixed-interval ticks on their original cadence", async () => {
    const h = await firedOnce();
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2);
    await finish(h, [answer()]);
    await h.runtime.loop({ interval: "30m", prompt: "interval work" }, h.ctx);
    expect(h.prompts()).toHaveLength(3); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(20 * MINUTE); expect(h.prompts()).toHaveLength(4);
    expect(h.prompts()[3]).toBe("interval work");
  });

  it("retries a cron without shifting its next regular occurrence", async () => {
    const time = fakeTime();
    time.occurrences.set("0 * * * *", [NOW + MINUTE, NOW + 60 * MINUTE, NOW + 120 * MINUTE]);
    const h = setup(time);
    await h.runtime.loop({ cron: "0 * * * *", prompt: "cron work" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toEqual(["cron work", expect.stringContaining("Sent again")]);
    await finish(h, [answer()]);
    expect((await h.runtime.loop({}, h.ctx)).details.triggers).toEqual([expect.objectContaining({ nextAt: NOW + 60 * MINUTE })]);
    await vi.advanceTimersByTimeAsync(49 * MINUTE);
    expect(h.prompts()).toHaveLength(3);
    expect(h.prompts()[2]).toBe("cron work");
  });

  it("uses the next regular cron occurrence when it comes before the retry", async () => {
    const time = fakeTime();
    time.occurrences.set("* * * * *", [NOW + MINUTE, NOW + 16 * MINUTE, NOW + 31 * MINUTE, NOW + 46 * MINUTE]);
    const h = setup(time);
    await h.runtime.loop({ cron: "* * * * *", prompt: "frequent cron" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toEqual(["frequent cron", expect.stringContaining("Sent again")]);
    await finish(h);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(h.prompts()).toEqual(["frequent cron", expect.stringContaining("Sent again"), "frequent cron"]);
    await finish(h, [answer()]);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.prompts()).toHaveLength(4);
    expect(h.prompts()[3]).toBe("frequent cron");
  });

  it("lets a regular cron occurrence win when a retry runs past the deadline", async () => {
    const time = fakeTime();
    time.occurrences.set("* * * * *", [NOW + MINUTE, NOW + 16 * MINUTE, NOW + 48 * 60 * MINUTE]);
    const h = setup(time);
    await h.runtime.loop({ cron: "* * * * *", prompt: "long cron" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2);
    h.setIdle(false); await h.emit("agent_start");
    vi.setSystemTime(NOW + 26 * 60 * MINUTE);
    h.appendMessage(error()); h.setIdle(true); await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(h.notifications.filter(n => n.level === "error")).toEqual([]);
    expect(h.prompts()).toHaveLength(3);
    expect(h.prompts()[2]).toContain(new Date(NOW + 16 * MINUTE).toISOString());
  });

  it("retries a self-paced iteration which never re-armed", async () => {
    const h = setup();
    await h.runtime.loop({ prompt: "watch CI" }, h.ctx); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toEqual([expect.stringContaining("watch CI\n"), expect.stringContaining("Sent again")]);
    expect(h.prompts()[1]).toContain('"/loop watch CI"');
    await finish(h, [answer()]);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
  });

  it("retries an error removed from the model context", async () => {
    const h = await firedOnce();
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2);
    await h.emit("agent_start"); h.appendMessage(error());
    h.omitMessage(h.entries.at(-1)!.id);
    await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(h.prompts()).toHaveLength(3);
  });

  it.each(["aborted", "assistant aborted", "partly answered"])("does not repeat a retry that was %s", async outcome => {
    const h = await firedOnce();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
    const messages = outcome === "partly answered" ? [answer(), error()]
      : outcome === "assistant aborted" ? [error(), fauxAssistantMessage("", { stopReason: "aborted" })] : [error()];
    await finish(h, messages, outcome === "aborted");
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
  });

  it.each(["replace", "cancel", "slash stop all"])("lets %s win while a one-shot retry is in flight", async action => {
    const h = await firedOnce();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
    await h.emit("agent_start");
    if (action === "replace") await h.runtime.schedule({ delaySeconds: 60, prompt: "new work" }, h.ctx);
    else if (action === "cancel") await h.runtime.schedule({ stop: true }, h.ctx);
    else await h.slash("stop all");
    h.appendMessage(error()); await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(action === "replace" ? 3 : 2);
    if (action === "replace") expect(h.prompts()[2]).toContain("new work");
  });

  it("lets stopping an in-flight self-paced loop win", async () => {
    const h = setup(); await h.runtime.loop({ prompt: "watch" }, h.ctx); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
    await h.emit("agent_start"); await h.runtime.loop({ stop: true }, h.ctx);
    h.appendMessage(error()); await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
  });

  it.each(["once", "cron", "self-paced"])("restores a saved %s retry with its backoff and original due time", async kind => {
    const time = fakeTime();
    time.occurrences.set("0 * * * *", [NOW + MINUTE, NOW + 180 * MINUTE, NOW + 240 * MINUTE]);
    let h = setup(time);
    if (kind === "once") await h.runtime.schedule({ at: "2026-10-20T12:01Z", prompt: "saved work" }, h.ctx);
    else await h.runtime.loop({ prompt: "saved work", ...(kind === "cron" ? { cron: "0 * * * *" } : {}) }, h.ctx);
    if (kind !== "self-paced") await vi.advanceTimersByTimeAsync(MINUTE);
    const original = Date.now(); await finish(h);
    h = await h.restart("reload");
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toEqual([expect.stringContaining(new Date(original).toISOString())]);
    await finish(h);
    h = await h.restart("reload");
    await vi.advanceTimersByTimeAsync(20 * MINUTE - 1); expect(h.prompts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); expect(h.prompts()).toHaveLength(1);
    await finish(h, [answer()]);
    if (kind === "cron") expect((await h.runtime.loop({}, h.ctx)).details.triggers).toEqual([expect.objectContaining({ nextAt: NOW + 180 * MINUTE })]);
  });

  it.each(["asleep", "closed"])("still sends a saved repeat after Pi was %s for a weekend", async how => {
    let h = await firedOnce(); const before = h.prompts().length;
    if (how === "closed") await h.emit("session_shutdown");
    vi.setSystemTime(NOW + 60 * 60 * MINUTE);
    if (how === "closed") h = await h.restart("resume");
    await vi.advanceTimersByTimeAsync(how === "closed" ? 0 : 30_000);
    expect(h.prompts()).toHaveLength(how === "closed" ? 1 : before + 1);
    await finish(h);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(h.prompts()).toHaveLength(how === "closed" ? 2 : before + 2);
    expect(h.prompts().at(-1)).toContain("2026-10-20T12:01:00.000Z UTC");
    expect(h.notifications).toEqual([]);
  });

  it("sends a cron repeat and a regular time missed during sleep only once", async () => {
    const time = fakeTime();
    time.occurrences.set("0 * * * *", [NOW + MINUTE, NOW + 60 * MINUTE, NOW + 240 * MINUTE]);
    const h = setup(time); await h.runtime.loop({ cron: "0 * * * *", prompt: "cron work" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE); await finish(h);
    vi.setSystemTime(NOW + 90 * MINUTE); await vi.advanceTimersByTimeAsync(31_000);
    expect(h.prompts()).toHaveLength(2);
    expect(h.prompts()[1]).toContain("2026-10-20T12:01:00.000Z UTC");
    await finish(h, [answer()]);
    await vi.advanceTimersByTimeAsync(30 * MINUTE); expect(h.prompts()).toHaveLength(2);
    expect(h.runtime.listTriggers()).toEqual([expect.objectContaining({ nextAt: NOW + 240 * MINUTE })]);
  });

  it("reports a cron that never gets an answer and keeps its regular times", async () => {
    const time = fakeTime(), day = 24 * 60 * MINUTE;
    const regular = Array.from({ length: 9 }, (_, i) => NOW + MINUTE + i * day);
    time.occurrences.set("0 0 * * *", regular);
    const h = setup(time); await h.runtime.loop({ cron: "0 0 * * *", prompt: "daily" }, h.ctx);
    let seen = 0, sentAtLimit = 0; const sent: number[] = [];
    for (let i = 0; i < 3 * 24 * 60; i++) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      if (h.prompts().length > seen) { seen = h.prompts().length; sent.push(Date.now()); await finish(h); }
      if (!sentAtLimit && h.notifications.some(n => n.level === "error")) sentAtLimit = seen;
    }
    expect(h.notifications.find(n => n.level === "error")?.text).toContain("It runs again at its next regular time.");
    // The next regular time starts a fresh count, so its own repeats follow.
    expect(sentAtLimit).toBeGreaterThan(0);
    expect(seen - sentAtLimit).toBeGreaterThan(3);
    expect(regular.slice(0, 3).every(at => sent.some(t => Math.abs(t - at) <= MINUTE))).toBe(true);
    expect(seen).toBeLessThanOrEqual(3 * 26);
  });

  it("counts failures across regular hourly cron runs", async () => {
    const time = fakeTime(), hour = 60 * MINUTE;
    const regular = Array.from({ length: 76 }, (_, i) => NOW + MINUTE + i * hour);
    time.occurrences.set("0 * * * *", regular);
    const h = setup(time); await h.runtime.loop({ cron: "0 * * * *", prompt: "hourly" }, h.ctx);
    let seen = 0;
    for (let i = 0; i < 3 * 24 * 60; i++) {
      await vi.advanceTimersByTimeAsync(MINUTE);
      if (h.prompts().length > seen) { seen = h.prompts().length; await finish(h); }
    }
    expect(h.notifications.filter(n => n.level === "error").length).toBeGreaterThan(0);
    expect(seen).toBeLessThanOrEqual(84);
  });

  it("ignores a damaged retry without losing any trigger", async () => {
    let h = await firedOnce(); await h.runtime.schedule({ name: "other", delaySeconds: 3600, prompt: "x" }, h.ctx);
    const entry = h.entries.at(-1)!;
    if (entry.type === "custom") (entry.data as { triggers: { retry?: unknown }[] }).triggers[0]!.retry = { failures: 0, scheduledAt: NOW + MINUTE };
    h = await h.restart("reload");
    expect(h.runtime.listTriggers().map(t => [t.name, t.retry])).toEqual([["other", undefined], ["wakeup", undefined]]);
  });

  it("does not repeat after an error on a branch without the delivered prompt", async () => {
    const h = await firedOnce(); const earlier = h.entries[0]!.id;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await h.emit("agent_start"); h.branch(earlier); h.appendMessage(error());
    await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(60 * MINUTE); expect(h.prompts()).toHaveLength(2);
  });

  it.each(["one-shot", "slash loop", "slash loop beside a later trigger"])("does not repeat a %s without a run when a later run fails", async kind => {
    const h = setup();
    if (kind === "slash loop beside a later trigger") await h.runtime.schedule({ name: "later", delaySeconds: 3600, prompt: "later work" }, h.ctx);
    if (kind === "one-shot") { await h.runtime.schedule({ delaySeconds: 60, prompt: "refused" }, h.ctx); await vi.advanceTimersByTimeAsync(MINUTE); }
    else await h.slash("/done-at-once");
    expect(h.prompts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    await finish(h);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(h.prompts()).toHaveLength(1);
  });

  it("still repeats a prompt whose run starts after the gate would expire", async () => {
    const h = setup(); await h.runtime.schedule({ delaySeconds: 60, prompt: "slow start" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE);
    h.setIdle(false); await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await h.emit("agent_start"); h.appendMessage(error()); h.setIdle(true);
    await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toEqual(["slow start", expect.stringContaining("Sent again")]);
  });

  it("does not save or retry when ownership is lost before settlement", async () => {
    let admitted = true;
    const h = setup(fakeTime(), undefined, () => admitted);
    await h.runtime.schedule({ delaySeconds: 60, prompt: "owned work" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await h.emit("agent_start"); h.appendMessage(error());
    const saves = h.snapshots().length;
    admitted = false; await h.emit("agent_settled", { aborted: false });
    expect(h.snapshots()).toHaveLength(saves);
    admitted = true; await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.prompts()).toEqual(["owned work"]);
  });

  it("treats a self-paced re-arm as a new iteration, not a repeat", async () => {
    const h = setup(); await h.runtime.loop({ prompt: "watch" }, h.ctx); await finish(h);
    await h.runtime.schedule({ name: "loop", delaySeconds: 60, prompt: "/loop watch" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.prompts()[1]).not.toContain("Sent again");
    await finish(h); await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toHaveLength(3);
  });

  it("keeps a re-arm made while the failing attempt is still running", async () => {
    const h = setup(); await h.runtime.loop({ prompt: "watch" }, h.ctx);
    await h.emit("agent_start");
    await h.runtime.schedule({ name: "loop", delaySeconds: 60, prompt: "/loop watch" }, h.ctx);
    h.appendMessage(error()); await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.prompts()).toHaveLength(2);
    expect(h.prompts()[1]).not.toContain("Sent again");
  });

  it("loop stop cannot cancel a one-shot of the same name while it runs", async () => {
    const h = setup(); await h.runtime.schedule({ name: "shared", delaySeconds: 60, prompt: "once" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE); await h.emit("agent_start");
    expect((await h.runtime.loop({ name: "shared", stop: true }, h.ctx)).details.stopped).toBe(false);
    h.appendMessage(error()); await h.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2);
  });

  it("delivers without retry when the session has no leaf API", async () => {
    const h = setup(); Object.assign(h.ctx.sessionManager, { getLeafId: undefined });
    await h.runtime.schedule({ delaySeconds: 60, prompt: "once" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await finish(h); await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.prompts()).toEqual(["once"]);
  });

  it("reserves a trigger slot while an in-flight one-shot may need a retry", async () => {
    const h = await firedOnce();
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2);
    await h.emit("agent_start");
    for (let i = 0; i < 19; i++) await h.runtime.schedule({ name: `other-${i}`, delaySeconds: 3600, prompt: "other" }, h.ctx);
    await expect(h.runtime.schedule({ name: "overflow", delaySeconds: 3600, prompt: "other" }, h.ctx)).rejects.toThrow(/20 triggers/);
    h.appendMessage(error()); await h.emit("agent_settled", { aborted: false });
    expect((await h.runtime.loop({}, h.ctx)).details.triggers).toHaveLength(20);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(h.prompts()).toHaveLength(3);
    expect(h.prompts()[2]).toContain("check CI");
  });

  it.each(["once", "self-paced"])("stops a failed %s after 25 repeats, including after reload", async kind => {
    let h: Harness;
    if (kind === "once") h = await firedOnce();
    else { h = setup(); await h.runtime.loop({ prompt: "watch" }, h.ctx); await finish(h); }
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2); await finish(h);
    h = await h.restart("reload");
    for (const [index, minutes] of [20, 40, ...Array<number>(22).fill(60)].entries()) {
      await vi.advanceTimersByTimeAsync(minutes * MINUTE);
      expect(h.prompts()).toHaveLength(index + 1);
      await finish(h);
    }
    expect(h.notifications.filter(n => n.level === "error")).toEqual([expect.objectContaining({ text: expect.stringMatching(/retry|repeat/i) })]);
    expect(h.runtime.listTriggers()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(24);
    expect(h.notifications.filter(n => n.level === "error")).toHaveLength(1);
  });
});
