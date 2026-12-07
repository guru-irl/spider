import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDbAt, setGlobalDbPathForTests } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { catalogReplica, replicaPath, resolveSessionReplica } from "@spider/db-core/roam/catalog";
import { makeTodo } from "../actions";
import { addTodo } from "../store";

const machine = "11111111-1111-4111-8111-111111111111";
const fixtures: ReturnType<typeof createReplica>[] = [];
afterEach(() => { setGlobalDbPathForTests(null); for (const f of fixtures.splice(0)) f.close(); });

function hub() {
  const global = createReplica("global", machine), local = createReplica("worktree", machine);
  fixtures.push(global, local);
  setGlobalDbPathForTests(global.db.raw.name);
  const key = "worktree:fixture-repo:fixture-workspace" as const;
  mkdirSync(join(global.root, "roam", "stores"), { recursive: true, mode: 0o700 });
  const source = openDbAt(replicaPath(global.db, key), "worktree", { allowRoamStoreCreation: true });
  source.prepare("UPDATE roam_meta SET store_key = ? WHERE id = 1").run(key);
  return { global, local, source, key };
}

it("hub reads box-created session without a checkout", async () => {
  const { global, local, source, key } = hub();
  try {
    source.exec("INSERT INTO sessions(id,name,started_at) VALUES ('remote-session','Remote',1)");
    const todo = addTodo(source, "remote-session", "remote todo");
    catalogReplica(global.db, key, source);
    const read = resolveSessionReplica(global.db, "remote-session")!;
    expect(read.db.raw.readonly).toBe(true);
    read.db.close();
    const result = await makeTodo({ projectDb: local.db, getSessionId: () => "local" })({ op: "view", session: "remote-session" }, { globalDb: global.db });
    expect(result.isError).not.toBe(true);
    expect(result.details).toEqual([{ session: "remote-session", name: "Remote", current: false, todos: [todo], done: 0 }]);
    expect(local.db.prepare("SELECT count(*) AS n FROM todos").get()).toEqual({ n: 0 });
  } finally { source.close(); }
}, 5000);

it("hub shows a box session's open todos and counts the completed ones it leaves out", async () => {
  const { global, local, source, key } = hub();
  try {
    source.exec("INSERT INTO sessions(id,name,started_at) VALUES ('remote-session','Remote',1), ('finished-session','Finished',1)");
    addTodo(source, "remote-session", "still open");
    addTodo(source, "remote-session", "already done");
    addTodo(source, "finished-session", "all done");
    source.exec("UPDATE todos SET done = 1 WHERE text IN ('already done', 'all done')");
    catalogReplica(global.db, key, source);
    const todo = makeTodo({ projectDb: local.db, getSessionId: () => "local" });
    const mixed = await todo({ op: "view", session: "remote-session" }, { globalDb: global.db });
    expect(mixed.details).toMatchObject([{ session: "remote-session", todos: [{ seq: 1, text: "still open" }], done: 1 }]);
    const finished = await todo({ op: "view", session: "finished-session" }, { globalDb: global.db });
    expect(finished.isError).not.toBe(true);
    expect(finished.details).toMatchObject([{ session: "finished-session", todos: [], done: 1 }]);
  } finally { source.close(); }
}, 5000);
