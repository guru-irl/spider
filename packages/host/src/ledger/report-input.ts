import { readSnapshotPage, type Snapshot, type ToolReply } from "@spider/ledger";

type Row = ToolReply["details"]["rows"][number];
type Facts = Record<string, unknown>;
interface Group {
  id: string;
  sourceRevision: number;
  state: string;
  goal: string;
  changed: boolean;
  blocker?: string;
  agentWillDoNext?: string;
  input: {
    work: Facts;
    changed: boolean;
    events: Facts[];
    steps: Facts[];
    references: Facts[];
    previous?: { state: string; text: string };
    previousOmitted?: true;
    omittedOlderProgressRecords?: number;
  };
}
type SectionInput = Omit<Group, "input"> & (
  | { prompt: string; olderProgressOmitted: boolean }
  | { checkpoint: string | null }
  | { completion: string }
);

// A projection may span several pages. Only the last work fragment is complete.
function* rows(snapshot: Snapshot, check: () => void): Generator<Row> {
  let cursor: string | undefined;
  let pending: Row | undefined;
  let total = 0, bytes = 0, pages = 0;
  do {
    check();
    if (++pages > 256) throw Error("Too many report pages");
    const page = readSnapshotPage(snapshot, cursor, true);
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

// Events are read in ID order, not revision order. A checkpoint that changed
// state, carries a step fact, or owns a reference is not just progress.
function omitOldProgress(group: Group): void {
  const { input, sourceRevision } = group;
  const referenced = new Set(input.references.map(ref => {
    if (typeof ref.eventId !== "string") throw Error("Invalid report reference");
    return ref.eventId;
  }));
  const ordered = [...input.events];
  for (const event of ordered) {
    if (typeof event.id !== "string" || typeof event.phase !== "string" ||
        typeof event.revision !== "number" || !Number.isSafeInteger(event.revision) ||
        event.revision < 1 || event.revision > sourceRevision) throw Error("Invalid report event");
  }
  ordered.sort((a, b) => (a.revision as number) - (b.revision as number));
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i - 1].revision === ordered[i].revision) throw Error("Conflicting report event revisions");
  }
  let newest = 0;
  for (const event of ordered) if (event.phase === "record") newest = event.revision as number;
  let state: string | undefined;
  const progressFields = new Set(["id", "revision", "ownerRevision", "phase", "stepId", "late", "time",
    "decision", "reason", "result", "stepFacts"]);
  const omitted = new Set<Facts>();
  for (const event of ordered) {
    switch (event.phase) {
      case "add": state = "next"; break;
      case "record":
        if (state === "ongoing" && event.result === "ongoing" && event.revision !== newest &&
            event.stepId === undefined && event.stepFacts === "" && event.reason === "" && event.late === 0 &&
            typeof event.decision === "string" && typeof event.time === "string" &&
            typeof event.ownerRevision === "number" && Number.isSafeInteger(event.ownerRevision) && event.ownerRevision > 0 &&
            Object.keys(event).every(key => progressFields.has(key)) && !referenced.has(event.id as string)) omitted.add(event);
        state = "ongoing";
        break;
      case "block": state = "blocked"; break;
      case "pause": state = "paused"; break;
      case "resume": case "reopen": state = "ongoing"; break;
      case "deliver": state = "delivered"; break;
      case "abandon": state = "abandoned"; break;
      case "update": case "refine": case "assign": case "result": case "blocker": break;
      default: state = undefined;
    }
  }
  if (omitted.size) {
    input.events = input.events.filter(event => !omitted.has(event));
    input.omittedOlderProgressRecords = omitted.size;
  }
}

export function collectInputs(snapshot: Snapshot, check: () => void): SectionInput[] {
  const groups = new Map<string, Group>();
  for (const { id, info, text } of rows(snapshot, check)) {
    if (!info?.kind && (id === "report" || id === "previous:0")) continue;
    const value: Facts = JSON.parse(text, (_, field) => field === null ? undefined : field);
    if (!info?.kind && id.startsWith("previous:")) {
      const group = typeof value.id === "string" && groups.get(value.id);
      if (group && group.state !== "next" && value.kind === "section" && typeof value.state === "string" && typeof value.text === "string") {
        group.input.previous = { state: value.state, text: value.text };
      }
      continue;
    }
    if (!info) throw Error("Unbound report row");
    const { kind, workId, sourceRevision, state, changed } = info;
    if (kind === "work") {
      if (info.complete !== true || workId !== id || groups.has(id) || groups.size >= snapshot.proseWorkCount ||
          typeof sourceRevision !== "number" || value.revision !== sourceRevision || value.kind !== kind ||
          typeof state !== "string" || value.state !== state || typeof changed !== "boolean" ||
          typeof value.goal !== "string" || typeof value.doneWhen !== "string") throw Error("Invalid report work");
      delete value.kind;
      const next = typeof value.next === "string" ? value.next : undefined;
      const agentWillDoNext = state !== "paused" ? next : undefined;
      delete value.next;
      if (next) value.agentWillDoNext = next;
      groups.set(id, { id, sourceRevision, state, goal: value.goal, changed,
        blocker: state === "blocked" && typeof value.reason === "string" ? value.reason : undefined,
        agentWillDoNext, input: { work: value, changed, events: [], steps: [], references: [] } });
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
      // A pending step for Next work is a plan, not a result or evidence that work has started.
      if (kind === "step" && group.state === "next" && value.disposition === "pending") continue;
      const facts = kind === "event" ? group.input.events : group.input.steps;
      facts.push({ id, ...value });
    } else throw Error("Invalid report fact");
  }
  if (groups.size !== snapshot.proseWorkCount) throw Error("Missing report work");
  return Array.from(groups.values(), group => {
    const { input, ...binding } = group;
    if (group.state === "next" && !input.work.checkpoint && !input.work.outcome && !input.work.lastWorker && !input.work.recentWorker &&
        !input.steps.some(step => step.disposition === "completed") &&
        !input.events.some(event => event.phase === "result" || event.phase === "blocker")) {
      return { ...binding, completion: input.work.doneWhen as string };
    }
    let prompt = JSON.stringify(input);
    if (Buffer.byteLength(prompt) > 8192 && input.previous) {
      delete input.previous;
      input.previousOmitted = true;
      prompt = JSON.stringify(input);
    }
    if (Buffer.byteLength(prompt) > 8192) {
      omitOldProgress(group);
      prompt = JSON.stringify(input);
      if (Buffer.byteLength(prompt) > 8192) {
        const checkpoint = input.work.checkpoint ?? input.work.outcome;
        if (checkpoint !== undefined && typeof checkpoint !== "string") throw Error("Invalid report checkpoint");
        return { ...binding, checkpoint: checkpoint ?? null };
      }
    }
    return { ...binding, prompt, olderProgressOmitted: input.omittedOlderProgressRecords !== undefined };
  });
}
