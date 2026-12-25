import type { Peer, Transport } from "../contracts";
import type { V0RefusalCode, V0Result } from "./types";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Invalid v0 object");
  return value as Record<string, unknown>;
}
function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid v0 text");
}

export async function callV0(transport: Transport, peer: Peer, input: unknown, limits: {controlMs:number;replyBytes:number}): Promise<V0Result<Record<string,unknown>>> {
  const bytes = await transport.exec(peer,["roam","agent","--v0"],{stdin:Buffer.from(JSON.stringify(input)),timeoutMs:limits.controlMs,maxBytes:limits.replyBytes});
  if (!Buffer.isBuffer(bytes) || bytes.length > limits.replyBytes) throw new Error("Invalid v0 reply size");
  const reply = object(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)));
  if (reply.ok === false) {
    const r = object(reply.refusal); text(r.code); text(r.message); text(r.nextStep);
    return {ok:false,refusal:r as unknown as {code:V0RefusalCode;message:string;nextStep:string}};
  }
  if (reply.ok !== true) throw new Error("Invalid v0 reply");
  const value = object(reply.value);
  if (value.version !== 1) throw new Error("Peer does not support v0 version 1");
  return {ok:true,value};
}
