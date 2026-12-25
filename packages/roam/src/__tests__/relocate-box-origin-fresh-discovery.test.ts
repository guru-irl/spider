import { boxBorn, BOX } from "./relocate-box-origin-linked-fixture";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readFolderAssociation, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { inspectBoxOrigin } from "../relocate/box-origin";

const markers = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@spider/db-core/roam/repo-map", async load => ({ ...await load<typeof import("@spider/db-core/roam/repo-map")>(),
  readBoxBirth: (_db: unknown, key: string) => markers.get(key) }));
const nonce = "49aee18f-1e4f-4b4d-971f-dfdc20d5ea57";

it("attaches verified birth identities and the project prefix of a nested cwd", async () => {
  const { f, id, box, project } = await boxBorn({ subfolder: true });
  const association = readFolderAssociation(box.options.globalDb, project)!;
  for (const key of [association.worktreeKey, association.repoKey]) {
    const link = verifyStoreLink(box.options.globalDb, key);
    markers.set(key, { machine: BOX, key, stream: link.streamId, instance: scopedFileIdentity(link.file).instance, file: link.file, nonce });
  }
  const priorHome = process.env.HOME, priorAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(f.f.root, BOX); process.env.PI_CODING_AGENT_DIR = join(f.f.root, BOX, "agent");
  try {
    const found = await inspectBoxOrigin(id, box.options);
    const work = markers.get(association.worktreeKey) as { stream: string; instance: string };
    const repo = markers.get(association.repoKey) as { stream: string; instance: string };
    expect(found?.birth).toEqual({ project: ["workspaces", "project"],
      worktree: { root: id, stream: work.stream, instance: work.instance, nonce },
      repo: { root: id, stream: repo.stream, instance: repo.instance, nonce } });
    markers.set(association.worktreeKey, { ...markers.get(association.worktreeKey) as object, instance: "f".repeat(64) });
    await expect(inspectBoxOrigin(id, box.options)).rejects.toThrow();
  } finally { markers.clear(); process.env.HOME = priorHome; process.env.PI_CODING_AGENT_DIR = priorAgent; }
}, 90_000);
