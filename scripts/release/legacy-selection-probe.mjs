import { isThinkingLevel } from "../../dist/roam/legacy-binding.mjs";
import { isAbsolute, resolve } from "node:path";

// The caller binds the launch credential and the private observation writer.
export function registerLegacySelectionProbe(pi, record) {
  if (!pi || typeof pi.on !== "function" || typeof pi.getThinkingLevel !== "function" || typeof record !== "function") {
    throw Error("legacy-selection-unverified");
  }
  let used = false;
  const remove = pi.on("session_start", async (event, ctx) => {
    if (used) return;
    used = true;
    remove();
    const session = ctx?.sessionManager?.getSessionId?.(), file = ctx?.sessionManager?.getSessionFile?.();
    const leaf = ctx?.sessionManager?.getLeafId?.(), provider = ctx?.model?.provider, model = ctx?.model?.id;
    const thinking = pi.getThinkingLevel();
    if (event?.reason !== "startup" || typeof session !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session) ||
      typeof file !== "string" || file.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(file) || !isAbsolute(file) || resolve(file) !== file ||
      typeof leaf !== "string" || !leaf || leaf.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(leaf) ||
      typeof provider !== "string" || !/^[A-Za-z0-9._/:-]{1,128}$/.test(provider) ||
      typeof model !== "string" || !/^[A-Za-z0-9._/:-]{1,128}$/.test(model) ||
      !isThinkingLevel(thinking) ||
      (ctx.thinkingLevel !== undefined && ctx.thinkingLevel !== thinking)) throw Error("legacy-selection-unverified");
    await record({session,file,leaf,provider,model,thinking,pid:process.pid});
  });
  if (typeof remove !== "function") throw Error("legacy-selection-unverified");
  return remove;
}
