import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

const limit = 16 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const fail = () => { throw Error("ledger-readiness-unverified"); };
function snapshot(path) {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path || !process.getuid) return fail();
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700) return fail();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n ||
      before.size < 1n || before.size > BigInt(limit)) return fail();
    const bytes = readFileSync(fd), after = fstatSync(fd,{bigint:true}), named = lstatSync(path,{bigint:true});
    if (BigInt(bytes.length) !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size || named.dev !== before.dev || named.ino !== before.ino || named.ctimeNs !== before.ctimeNs) return fail();
    return {bytes, dev:before.dev, ino:before.ino, ctime:before.ctimeNs};
  } finally { closeSync(fd); }
}

// `main` must be the inspector from the verified private stage copy.
export async function syntheticLedgerReadiness(main, input) {
  if (typeof main !== "function" || !input || !/^[a-f0-9]{64}$/.test(input.sha256) || !/^[a-f0-9]{64}$/.test(input.inspectedSha256) ||
    typeof input.candidate !== "string" || !isAbsolute(input.candidate) || resolve(input.candidate) !== input.candidate ||
    typeof input.machine !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.machine)) return fail();
  const before = snapshot(input.manifest);
  if (digest(before.bytes) !== input.sha256) return fail();
  const bundle = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(before.bytes));
  if (bundle?.version !== 1 || !Array.isArray(bundle.parts) || !bundle.parts.length ||
    bundle.parts.some(part => part?.content?.version !== 2)) return fail();
  let out = "", overflow = false;
  const code = await main(["control","migrate","inspect","--manifest",input.manifest], {
    out(text) { if (typeof text !== "string" || out.length + text.length > limit) overflow = true; else out += text; },
    err() {},
  });
  const after = snapshot(input.manifest);
  if (code !== 0 || overflow || !before.bytes.equals(after.bytes) || before.dev !== after.dev || before.ino !== after.ino || before.ctime !== after.ctime ||
    !out.endsWith("\n") || out.slice(0,-1).includes("\n")) return fail();
  const result = JSON.parse(out);
  if (result?.sha256 !== input.inspectedSha256 || !Array.isArray(result.impacts) || !Array.isArray(result.verdicts) ||
    !result.impacts.some(row => row?.machine === input.machine && row?.file === input.candidate && row?.status === "candidate")) return fail();
  return {sha256:input.sha256,inspectedSha256:input.inspectedSha256,format:2,candidate:input.candidate};
}
