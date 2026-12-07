import { isAbsolute, resolve } from "node:path";
import type { ProcessIdentity } from "@spider/db-core/roam/types";

export interface BoxRestartOffer {
  readonly version: 1;
  readonly sessionId: string;
  readonly homeEpoch: number;
  readonly owner: Readonly<ProcessIdentity>;
  readonly target: Readonly<{ release: string; digest: string; key: string }>;
}

export interface PlannedRestart {
  readonly phase: "offered" | "acknowledged";
  readonly offer: BoxRestartOffer;
}

export function sameOwner(left: Readonly<ProcessIdentity>, right: Readonly<ProcessIdentity>): boolean {
  return left.bootId === right.bootId && left.pid === right.pid && left.startTime === right.startTime;
}

const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

export function isBoxRestartOffer(value: unknown): value is BoxRestartOffer {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { version, sessionId, homeEpoch, owner, target } = value as Partial<BoxRestartOffer>;
  return version === 1 && text(sessionId, 1024) && typeof homeEpoch === "number" && Number.isSafeInteger(homeEpoch) && homeEpoch > 0 &&
    !!owner && text(owner.bootId, 1024) && Number.isSafeInteger(owner.pid) && owner.pid > 0 && text(owner.startTime, 1024) &&
    !!target && text(target.digest, 64) && /^[a-f0-9]{64}$/.test(target.digest) && text(target.key, 8192) &&
    text(target.release, 4096) && isAbsolute(target.release) && resolve(target.release) === target.release &&
    target.release.endsWith(`/spider-releases/${target.digest}/node_modules/@guru-irl/spider`);
}
