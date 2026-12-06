import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { readFileSync, watch } from "node:fs";
import { attachChildReporter } from "../../child-reporter";

/** Fixture only: no network or real model. Release the first response from the test. */
export default function (pi: ExtensionAPI): void {
  const waitStory = process.env.SPIDER_FIXTURE_WAIT === "1";
  if (waitStory) attachChildReporter(pi);
  let clearGate = () => {};
  let calls = 0;
  pi.on("input", async event => {
    if (event.text.includes("INJECT_THEN_PASS")) { void pi.sendUserMessage("unrelated injected", { deliverAs: "steer" }); await new Promise(r => setTimeout(r, 50)); return { action: "continue" }; }
    if (event.text.includes("HANG_STEER")) await new Promise(() => {});
    if (event.text.includes("SWALLOW_STEER")) return { action: "handled" };
    if (event.text.includes("TRANSFORM_STEER")) return { action: "transform", text: "transformed instruction" };
    return { action: "continue" };
  });
  pi.on("session_shutdown", () => clearGate());
  pi.registerProvider("spider-offline", {
    baseUrl: "https://offline.invalid", apiKey: "fixture-only", api: "spider-offline-api",
    models: [{ id: "fixture", name: "Offline fixture", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(), stopReason: "pending" };
      const first = ++calls === 1;
      const text = first && waitStory ? "ESCALATION[question]: Which option?" : "offline report";
      const finish = () => {
        message.content = [{ type: "text", text }]; message.stopReason = "stop";
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        stream.push({ type: "done", reason: "stop", message }); stream.end();
      };
      stream.push({ type: "start", partial: message });
      if (first) {
        const release = process.env.STEER_RELEASE_FILE!;
        let held = true;
        const check = () => {
          if (!held || readFileSync(release, "utf8") !== "release") return;
          held = false; clearGate(); finish();
        };
        // Re-read complete state rather than depending on the first fs.watch
        // notification (which may be lost on macOS during setup or a rename).
        const watcher = watch(release, check);
        const poll = setInterval(check, 25);
        clearGate = () => { watcher.close(); clearInterval(poll); };
        check();
      } else queueMicrotask(finish);
      return stream;
    },
  });
}
