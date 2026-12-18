import { readSnapshotPage, type Snapshot, type ToolReply } from "@spider/ledger";

type Row = ToolReply["details"]["rows"][number];
type Facts = Record<string, unknown>;
interface Group {
  id: string;
  sourceRevision: number;
  state: string;
  input: {
    work: Facts;
    changed: boolean;
    events: Facts[];
    steps: Facts[];
    references: Facts[];
    previous?: { state: string; text: string };
    previousOmitted?: true;
  };
}
type SectionInput = Omit<Group, "input"> & { prompt: string };

// A projection may span several pages. Only the last work fragment is complete.
function* rows(snapshot: Snapshot, check: () => void): Generator<Row> {
  let cursor: string | undefined;
  let pending: Row | undefined;
  let total = 0, bytes = 0, pages = 0;
  do {
    check();
    if (++pages > 256) throw Error("Too many report pages");
    const page = readSnapshotPage(snapshot, cursor);
    const { details } = page;
    if (page.isError || details.incomplete || (!details.rows.length && details.cursor !== undefined)) {
      throw Error("Incomplete report page");
    }
    for (const row of details.rows) {
      const { id, info, text } = row;
      if (!text) throw Error("Empty report fragment");
      const length = Buffer.byteLength(text);
      total += length;
      if (total > 2 * 1024 * 1024) throw Error("Report scan too large");
      if (pending && pending.id === id && pending.info?.kind === info?.kind) {
        const prior = pending.info;
        if (prior?.complete || prior?.workId !== info?.workId || prior?.sourceRevision !== info?.sourceRevision ||
            prior?.state !== info?.state || prior?.changed !== info?.changed) throw Error("Conflicting report fragments");
      } else {
        if (pending && pending.text) yield pending;
        pending = { id, info, text: "" };
        bytes = 0;
      }
      pending.info = info;
      bytes += length;
      if (bytes > 64 * 1024) {
        if (info?.kind || !id.startsWith("previous:")) throw Error("Report row too large");
        pending.text = ""; // Consume the rest of this optional prior row without retaining it.
      } else pending.text += text;
    }
    cursor = details.cursor;
  } while (cursor !== undefined);
  if (pending && pending.text) yield pending;
}

export function encodePrompt(value: unknown): string {
  const prompt = JSON.stringify(value);
  if (Buffer.byteLength(prompt) > 8192) throw Error("Report prompt too large");
  return prompt;
}

export function collectInputs(snapshot: Snapshot, check: () => void): SectionInput[] {
  const groups = new Map<string, Group>();
  for (const { id, info, text } of rows(snapshot, check)) {
    if (!info?.kind && (id === "report" || id === "previous:0")) continue;
    const value: Facts = JSON.parse(text, (_, field) => field === null ? undefined : field);
    if (!info?.kind && id.startsWith("previous:")) {
      const group = typeof value.id === "string" && groups.get(value.id);
      if (group && value.kind === "section" && typeof value.state === "string" && typeof value.text === "string") {
        group.input.previous = { state: value.state, text: value.text };
      }
      continue;
    }
    if (!info) throw Error("Unbound report row");
    const { kind, workId, sourceRevision, state, changed } = info;
    if (kind === "work") {
      if (info.complete !== true || workId !== id || groups.has(id) || groups.size >= snapshot.requiredWorkCount ||
          typeof sourceRevision !== "number" || value.revision !== sourceRevision || value.kind !== kind ||
          typeof state !== "string" || value.state !== state || typeof changed !== "boolean" ||
          typeof value.goal !== "string" || typeof value.doneWhen !== "string") throw Error("Invalid report work");
      delete value.kind;
      groups.set(id, { id, sourceRevision, state, input: { work: value, changed, events: [], steps: [], references: [] } });
      continue;
    }
    // The event's own revision can be historical. Bind by the current source revision in row metadata.
    const group = typeof workId === "string" && groups.get(workId);
    if (!group || sourceRevision !== group.sourceRevision || value.workId !== workId) throw Error("Unbound report fact");
    delete value.workId;
    if (kind === "reference") {
      group.input.references.push(value); // kind is the link type, not a routing field.
    } else if ((kind === "event" || kind === "step") && value.kind === kind) {
      delete value.kind;
      // Links name event IDs, and events and worker results name step IDs.
      const facts = kind === "event" ? group.input.events : group.input.steps;
      facts.push({ id, ...value });
    } else throw Error("Invalid report fact");
  }
  if (groups.size !== snapshot.requiredWorkCount) throw Error("Missing report work");
  return Array.from(groups.values(), ({ input, ...binding }) => {
    if (input.previous && Buffer.byteLength(JSON.stringify(input)) > 8192) {
      delete input.previous;
      input.previousOmitted = true;
    }
    return { ...binding, prompt: encodePrompt(input) };
  });
}
