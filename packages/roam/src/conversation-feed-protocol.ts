import { CONVERSATION_PAGE_BYTES, CONVERSATION_WIRE_BYTES } from "@spider/db-core/roam/conversation-feed-limits";
import { isConversationGeneration, type ConversationFeedIdentity, type ConversationFeedPosition } from "@spider/db-core/roam/conversation-feed";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import type { Journal } from "./contracts";
import { fields, object, parseMoveId, text } from "./relocate/journal";
import type { RelocateId, SessionId } from "./relocate/types";

export type ConversationFeedOffer = ConversationFeedIdentity & {
  storeKey: `repo:${string}`; sessionId: SessionId; moveId: RelocateId; epoch: number; artifactId: string;
};
type FeedRequest = { version: 1; kind: "conversation-feed"; sourceMachine: string };
export type ConversationFeedRequest = FeedRequest & (
  { action: "offer"; offer: ConversationFeedOffer } |
  { action: "apply"; artifactId: string; after: number; byteLength: number; sha256: string; rawBytes: number; rawSha256: string }
);

const size = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const isConversationArtifact = (id: unknown): id is string =>
  typeof id === "string" && id.startsWith("conversation-") && isRoamUuid(id.slice("conversation-".length));
export const conversationTransferId = (id: string): string => `receive-${id}`;

export function parseConversationFeedRequest(input: unknown): ConversationFeedRequest {
  const request = object(input);
  if (request.version !== 1 || request.kind !== "conversation-feed" || !isRoamUuid(request.sourceMachine)) throw new Error("Invalid conversation feed request");
  if (request.action === "offer") {
    fields(request, "version", "kind", "sourceMachine", "action", "offer");
    const o = fields(request.offer, "storeKey", "sessionId", "moveId", "epoch", "artifactId", "scope", "sourceStream", "targetStream", "generation", "head");
    text(o.sessionId); text(o.storeKey); parseMoveId(o.moveId);
    if (storeScope(o.storeKey) !== "repo" || (o.scope !== null && o.scope !== o.sessionId) || !size(o.epoch, 1) ||
        !isConversationArtifact(o.artifactId) || !isRoamUuid(o.sourceStream) || !isRoamUuid(o.targetStream) ||
        !isConversationGeneration(o.generation) || !size(o.head, 0)) throw new Error("Invalid conversation feed offer");
  } else if (request.action === "apply") {
    fields(request, "version", "kind", "sourceMachine", "action", "artifactId", "after", "byteLength", "sha256", "rawBytes", "rawSha256");
    if (!isConversationArtifact(request.artifactId) || !size(request.after, 0) || !size(request.byteLength, 1, CONVERSATION_WIRE_BYTES) ||
        !digest(request.sha256) || !size(request.rawBytes, 1, CONVERSATION_PAGE_BYTES) || !digest(request.rawSha256))
      throw new Error("Invalid conversation feed artifact");
  } else throw new Error("Invalid conversation feed action");
  return input as ConversationFeedRequest;
}

export function parseConversationFeedPosition(value: unknown, head: number): ConversationFeedPosition {
  const row = fields(value, "cursor", "head", "collision");
  if (row.head !== head || !size(row.cursor, 0, head)) throw new Error("Invalid conversation feed cursor");
  if (row.collision === null) return { cursor: row.cursor, head, collision: null };
  const collision = fields(row.collision, "seq", "through");
  if (!size(collision.through, row.cursor + 1, head) || !size(collision.seq, row.cursor + 1, collision.through))
    throw new Error("Invalid conversation feed collision range");
  return { cursor: row.cursor, head, collision: { seq: collision.seq, through: collision.through } };
}

// The repo transaction is the sole durable receipt. Staging already binds the
// manifest to its immutable transfer ID. A retry starts from the box's cursor,
// so neither endpoint needs a second per-page journal to resume.
export const conversationArtifactJournal: Journal = {
  begin: () => ({ kind: "new", result: null }),
  record() {},
  read: () => [],
};