import { onTestFinished } from "vitest";
import type { Db } from "../../db";
import {
  applyConversationPage, beginConversationFeed, conversationFeedHead, decodeConversationPage, exportConversationPage,
  type ConversationFeedIdentity, type ConversationFeedPosition,
} from "../../roam/conversation-feed";
import { createReplica } from "../roam-fixture";

export const legacyFeedCases = [
  { name: "legacy sequence collision", divergence: "sequence", rejectedAt: 7 },
  { name: "legacy row key at a different sequence", divergence: "row-key", rejectedAt: 7 },
  { name: "exact legacy restore", divergence: null, rejectedAt: null },
  { name: "divergence after an exact legacy restore", divergence: "payload", rejectedAt: 7 },
] as const;

export const legacySession = "session-fixture";
export const siblingSession = "session-sibling";
const at = "2000-01-01T00:00:00.000Z";
const hubId = "00000000-0000-4000-8000-000000000001";
const ownerId = "00000000-0000-4000-8000-000000000002";
const sourceStream = "00000000-0000-4000-8000-000000000021";
const targetStream = "00000000-0000-4000-8000-000000000022";
const generation = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function insert(db: Db, seq: number, entry: string, text: string, session: string = legacySession) {
  const { lastInsertRowid } = db.prepare(`INSERT INTO conversation_messages
    (seq,row_key,session_id,entry_at,entry_id,part,kind,label,text) VALUES (?,?,?,?,?,0,'user',NULL,?)`)
    .run(seq, `${at}:${entry}:0`, session, at, entry, text);
  db.prepare("INSERT INTO conversation_fts(rowid,text) VALUES (?,?)").run(lastInsertRowid, text);
}

type PreBackfillConversations = {
  hub: Db; owner: Db; prefix: ConversationFeedIdentity; next: ConversationFeedIdentity;
  page(identity: ConversationFeedIdentity, after: number): ReturnType<typeof decodeConversationPage>;
  receive(identity: ConversationFeedIdentity): ConversationFeedPosition;
  contentHits(): unknown[];
};

/** Scaled-down store-wide legacy copies, before a session-scoped receiver runs. */
export function preBackfillConversations(divergence: typeof legacyFeedCases[number]["divergence"]): PreBackfillConversations {
  const replica = (scope: "repo" | "worktree", machine: string) => {
    const store = createReplica(scope, machine);
    onTestFinished(() => store.close());
    // Use real commits but don't flush fixture setup to disk.
    store.db.pragma("synchronous = OFF");
    return store.db;
  };
  const hub = replica("repo", hubId), owner = replica("repo", ownerId), content = replica("worktree", ownerId);
  for (const [db, stream] of [[hub, sourceStream], [owner, targetStream]] as const) {
    db.raw.transaction(() => {
      db.prepare("UPDATE roam_meta SET store_key='repo:fixture',stream_id=?").run(stream);
      db.prepare("UPDATE conversation_meta SET generation=?").run(generation);
      db.prepare("INSERT INTO conversation_sessions VALUES (?,2,?,'Synthetic conversation',NULL)").run(legacySession, at);
      insert(db, 1, "first", "spruce legacy");
      insert(db, 3, "second", "cedar legacy");
      insert(db, 4, "sibling", "spruce sibling", siblingSession);
    })();
  }
  content.raw.transaction(() => {
    const { lastInsertRowid } = content.prepare(`INSERT INTO content(source,path,chunk,created_at)
      VALUES ('synthetic-content',NULL,'nebula chunk',1)`).run();
    content.prepare("INSERT INTO content_fts(rowid,source,chunk) VALUES (?,'synthetic-content','nebula chunk')").run(lastInsertRowid);
  })();
  const offer = (): ConversationFeedIdentity => ({ sourceStream, targetStream, scope: legacySession, ...conversationFeedHead(hub, legacySession) });
  const prefix = offer();
  hub.raw.transaction(() => {
    insert(hub, 5, "next", "fern uncovered");
    insert(hub, 6, "middle", "moss uncovered");
    insert(hub, 7, "seven", "violet source");
    insert(hub, 8, "eight", "iris source");
    insert(hub, 9, "not-shared", "spruce foreign", siblingSession);
  })();
  owner.raw.transaction(() => {
    if (divergence === "sequence") {
      insert(owner, 7, "local", "poppy owner");
      insert(owner, 18, "eight", "iris source");
    } else if (divergence === "row-key") {
      insert(owner, 18, "seven", "violet source");
      insert(owner, 8, "local", "poppy owner");
    } else if (divergence === "payload") {
      // The base restore was exact. Add a later synthetic disagreement.
      insert(owner, 7, "seven", "poppy owner");
    }
  })();
  const next = offer();
  const page = (identity: ConversationFeedIdentity, after: number) =>
    decodeConversationPage(exportConversationPage(hub, identity, after).bytes, identity, after);
  const receive = (identity: ConversationFeedIdentity) => {
    const position = beginConversationFeed(owner, identity);
    return applyConversationPage(owner, identity, page(identity, position.cursor));
  };
  const contentHits = () => content.prepare(`SELECT c.id,c.path,c.chunk FROM content_fts
    JOIN content c ON c.id=content_fts.rowid WHERE content_fts MATCH 'nebula'`).all();
  return { hub, owner, prefix, next, page, receive, contentHits };
}
