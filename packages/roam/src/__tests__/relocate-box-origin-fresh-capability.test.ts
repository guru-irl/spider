import { expect, it } from "vitest";
import { handleRelocateAgent } from "../relocate/remote";
import type { RelocateAdapterOptions } from "../relocate/types";

it("advertises box folder support for moving and read-only checks", async () => {
  const options = { config: { machineId: "22222222-2222-4222-8222-222222222222", role: "box", enabled: true },
    limits: { bulkMaxBytes: 1024 } } as RelocateAdapterOptions;
  for (const kind of ["hello", "check-hello"] as const) {
    const reply = await handleRelocateAgent({ version: 1, kind }, options);
    expect(reply).toMatchObject({ ok: true, value: { boxFoldersV1: 1 } });
  }
}, 90_000);
