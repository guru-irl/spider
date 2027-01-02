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
    expect(h.prompts()[1]).toContain("Running late");
    await finish(h, [answer()]);
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(2);
    expect((await h.runtime.loop({}, h.ctx)).details.triggers).toEqual([]);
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
    expect(h.prompts()).toEqual(["cron work", expect.stringContaining("Running late")]);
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
    expect(h.prompts()).toEqual(["frequent cron", expect.stringContaining("Running late")]);
    await finish(h);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(h.prompts()).toEqual(["frequent cron", expect.stringContaining("Running late"), "frequent cron"]);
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
    expect(h.prompts()).toEqual([expect.stringContaining("watch CI\n"), expect.stringContaining("Running late")]);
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

  it("reports an expired retry before a later missed cron occurrence after sleep", async () => {
    const time = fakeTime();
    time.occurrences.set("0 0 * * *", [NOW + MINUTE, NOW + 2 * 24 * 60 * MINUTE, NOW + 3 * 24 * 60 * MINUTE]);
    const h = setup(time);
    await h.runtime.loop({ cron: "0 0 * * *", prompt: "daily work" }, h.ctx);
    await vi.advanceTimersByTimeAsync(MINUTE); await finish(h);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.prompts()).toHaveLength(2); await finish(h);
    vi.setSystemTime(NOW + 2 * 24 * 60 * MINUTE + 5 * MINUTE);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(h.notifications.filter(n => n.level === "error")).toEqual([expect.objectContaining({ text: expect.stringMatching(/retry|repeat/i) })]);
    expect(h.prompts()).toHaveLength(3);
    expect(h.prompts()[2]).toContain(new Date(NOW + 2 * 24 * 60 * MINUTE).toISOString());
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

  it("expires after 24 hours with one error notice, including after reload", async () => {
    let h = await firedOnce();
    const deadline = Date.now() + 24 * 60 * MINUTE;
    await vi.advanceTimersByTimeAsync(10 * MINUTE); expect(h.prompts()).toHaveLength(2); await finish(h);
    h = await h.restart("reload");
    for (const [index, minutes] of [20, 40, ...Array<number>(22).fill(60)].entries()) {
      await vi.advanceTimersByTimeAsync(minutes * MINUTE);
      expect(h.prompts()).toHaveLength(index + 1);
      await finish(h);
    }
    await vi.advanceTimersByTimeAsync(deadline - Date.now());
    expect(h.notifications.filter(n => n.level === "error")).toEqual([expect.objectContaining({ text: expect.stringMatching(/retry|repeat/i) })]);
    const count = h.prompts().length;
    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(h.prompts()).toHaveLength(count);
    expect(h.notifications.filter(n => n.level === "error")).toHaveLength(1);
  });
});
