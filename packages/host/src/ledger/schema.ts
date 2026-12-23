export const ledgerOperations = [
  "list", "view", "history", "steps", "evidence", "field",
  "add", "update", "record", "block", "pause", "resume", "deliver", "abandon", "reopen",
] as const;

const text = { type: "string", maxLength: 2000, pattern: "\\S" } as const;

type Described<T, D extends string> = T & { readonly description: D };
type ClosedObject<RequiredKeys extends readonly string[], Properties> = Readonly<{
  type: "object";
  additionalProperties: false;
  required: RequiredKeys;
  properties: Properties;
}>;

type StepsSchema = Readonly<{ type: "array"; items: typeof text; maxItems: 100 }>;

const steps: StepsSchema = { type: "array", items: text, maxItems: 100 } as const;

type ReferenceSchema = ClosedObject<readonly ["kind", "destination", "label"], Readonly<{ kind: typeof text; destination: typeof text; label: typeof text; state: typeof text }>>;

const reference: ReferenceSchema = {
  type: "object", additionalProperties: false, required: ["kind", "destination", "label"],
  properties: { kind: text, destination: text, label: text, state: text },
} as const;

type ProposalSchema = Readonly<{
  goal: Described<typeof text, "Describe the outcome in one line of about 70 characters.">;
  doneWhen: typeof text;
  steps: typeof steps;
  operationId: Described<typeof text, "Reuse for retries. Writes default to the tool call ID.">;
  references: Readonly<{ type: "array"; items: typeof reference; maxItems: 100 }>;
  dependency: ClosedObject<readonly ["owner", "outcome", "reference"], Readonly<{ owner: typeof text; outcome: typeof text; reference: typeof reference }>>;
}>;

const proposal: ProposalSchema = {
  goal: { ...text, description: "Describe the outcome in one line of about 70 characters." },
  doneWhen: text, steps,
  operationId: { ...text, description: "Reuse for retries. Writes default to the tool call ID." },
  references: { type: "array", items: reference, maxItems: 100 },
  dependency: {
    type: "object", additionalProperties: false, required: ["owner", "outcome", "reference"],
    properties: { owner: text, outcome: text, reference },
  },
} as const;

type StringArraySchema = Readonly<{ type: "array"; items: { readonly type: "string" } }>;

type LedgerProperties = typeof proposal & Readonly<{
  cursor: Readonly<{ type: "string"; minLength: 1; maxLength: 4096; description: "Ledger, status or search: request one more page with the original operation, selector, query and filters. Never follow automatically." }>;
  sessionId: Described<typeof text, "Ledger work reads only: narrow to an authorized session.">;
  state: Readonly<{ type: "string"; enum: readonly ["active", "all", "next", "ongoing", "blocked", "paused", "delivered", "abandoned"]; description: "Ledger list defaults to active." }>;
  since: Described<typeof text, "Ledger list/history: inclusive UTC timestamp ending in Z.">;
  until: Described<typeof text, "Ledger list/history: exclusive UTC timestamp ending in Z.">;
  eventId: typeof text;
  stepId: typeof text;
  referenceId: typeof text;
  field: Readonly<{ type: "string"; description: "Read one field of the work or select one eventId, stepId or referenceId."; enum: readonly ["goal", "doneWhen", "next", "checkpoint", "reason", "waitingFor", "resumeWhen", "outcome", "warning", "decision", "evidence", "result", "stepFacts", "requiredResult", "label", "destination", "kind", "state", "dependencyOwner", "requiredOutcome"] }>;
  expectedRevision: Described<PositiveIntegerSchema, "Last observed revision of the work.">;
  addSteps: typeof steps;
  dispositions: Readonly<{
    type: "array";
    maxItems: 100;
    items: Readonly<{
      anyOf: readonly [
        ClosedObject<readonly ["stepId", "disposition", "result"], Readonly<{ stepId: typeof text; disposition: Readonly<{ type: "string"; enum: readonly ["completed"] }>; result: typeof text }>>,
        ClosedObject<readonly ["stepId", "disposition", "reason"], Readonly<{ stepId: typeof text; disposition: Readonly<{ type: "string"; enum: readonly ["removed"] }>; reason: typeof text }>>,
      ];
    }>;
  }>;
  checkpoint: typeof text;
  milestone: Readonly<{ type: "boolean" }>;
  waitingFor: typeof text;
  resumeWhen: typeof text;
  outcome: typeof text;
  verification: typeof reference;
  replacement: typeof reference;
  next: Readonly<{ description: "Ledger: one next action."; anyOf: readonly [typeof text, StringArraySchema] }>;
}>;

export const ledgerProperties: LedgerProperties = {
  cursor: { type: "string", minLength: 1, maxLength: 4096, description: "Ledger, status or search: request one more page with the original operation, selector, query and filters. Never follow automatically." },
  sessionId: { ...text, description: "Ledger work reads only: narrow to an authorized session." },
  state: { type: "string", enum: ["active", "all", "next", "ongoing", "blocked", "paused", "delivered", "abandoned"], description: "Ledger list defaults to active." },
  since: { ...text, description: "Ledger list/history: inclusive UTC timestamp ending in Z." },
  until: { ...text, description: "Ledger list/history: exclusive UTC timestamp ending in Z." },
  eventId: text, stepId: text, referenceId: text,
  field: {
    type: "string", description: "Read one field of the work or select one eventId, stepId or referenceId.",
    enum: ["goal", "doneWhen", "next", "checkpoint", "reason", "waitingFor", "resumeWhen", "outcome",
      "warning", "decision", "evidence", "result", "stepFacts", "requiredResult", "label", "destination", "kind", "state", "dependencyOwner", "requiredOutcome"],
  },
  ...proposal,
  expectedRevision: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Last observed revision of the work." },
  addSteps: steps,
  dispositions: {
    type: "array", maxItems: 100, items: { anyOf: [
      { type: "object", additionalProperties: false, required: ["stepId", "disposition", "result"],
        properties: { stepId: text, disposition: { type: "string", enum: ["completed"] }, result: text } },
      { type: "object", additionalProperties: false, required: ["stepId", "disposition", "reason"],
        properties: { stepId: text, disposition: { type: "string", enum: ["removed"] }, reason: text } },
    ] },
  },
  checkpoint: text, milestone: { type: "boolean" }, waitingFor: text, resumeWhen: text,
  outcome: text, verification: reference, replacement: reference,
  next: { description: "Ledger: one next action.", anyOf: [text, { type: "array", items: { type: "string" } }] },
} as const;

const statusText = { type: "string", pattern: "^(?=[^\\u0000]*\\S)[^\\u0000]*$" } as const;

type StatusCursorSchema = typeof statusText & Readonly<{ minLength: 1; maxLength: 4096 }>;

const statusCursor: StatusCursorSchema = { ...statusText, minLength: 1, maxLength: 4096 } as const;

type PositiveIntegerSchema = Readonly<{ type: "integer"; minimum: 1; maximum: typeof Number.MAX_SAFE_INTEGER }>;

const revision: PositiveIntegerSchema = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;

type OverviewSchema = ClosedObject<readonly ["kind", "text", "unresolvedReviewCount"], Readonly<{
  kind: { readonly const: "overview" };
  text: Described<typeof statusText, "Short report overview.">;
  unresolvedReviewCount: Readonly<{ type: "integer"; minimum: 0; maximum: typeof Number.MAX_SAFE_INTEGER; description: "Copy the snapshot count, normally zero." }>;
}>>;

const overview: OverviewSchema = {
  type: "object", additionalProperties: false, required: ["kind", "text", "unresolvedReviewCount"],
  properties: { kind: { const: "overview" }, text: { ...statusText, description: "Short report overview." },
    unresolvedReviewCount: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
      description: "Copy the snapshot count, normally zero." } },
} as const;

type SectionSchema = ClosedObject<readonly ["kind", "id", "sourceRevision", "text", "referenceIds"], Readonly<{
  kind: { readonly const: "section" };
  id: Described<typeof statusText, "Stable work ID, not a display number.">;
  sourceRevision: Described<typeof revision, "Observed revision of this work.">;
  text: Described<typeof statusText, "Report text for this work.">;
  referenceIds: Readonly<{ type: "array"; items: typeof statusText; description: "Full list of evidence IDs, or [] if none. Do not use 'all'." }>;
}>>;

const section: SectionSchema = {
  type: "object", additionalProperties: false, required: ["kind", "id", "sourceRevision", "text", "referenceIds"],
  properties: { kind: { const: "section" }, id: { ...statusText, description: "Stable work ID, not a display number." },
    sourceRevision: { ...revision, description: "Observed revision of this work." }, text: { ...statusText, description: "Report text for this work." },
    referenceIds: { type: "array", items: statusText, description: "Full list of evidence IDs, or [] if none. Do not use 'all'." } },
} as const;

type PausedSchema = ClosedObject<readonly ["kind", "id", "sourceRevision"], Readonly<{
  kind: { readonly const: "paused" };
  id: Described<typeof statusText, "Stable ID of unchanged paused work.">;
  sourceRevision: Described<typeof revision, "Observed revision of this paused work.">;
}>>;

const paused: PausedSchema = {
  type: "object", additionalProperties: false, required: ["kind", "id", "sourceRevision"],
  properties: { kind: { const: "paused" }, id: { ...statusText, description: "Stable ID of unchanged paused work." },
    sourceRevision: { ...revision, description: "Observed revision of this paused work." } },
} as const;

type PartsSchema = Readonly<{
  type: "array";
  minItems: 1;
  items: Readonly<{ anyOf: readonly [typeof overview, typeof section, typeof paused] }>;
  contains: typeof overview;
  minContains: 1;
  maxContains: 1;
}>;

const parts: PartsSchema = { type: "array", minItems: 1, items: { anyOf: [overview, section, paused] },
  contains: overview, minContains: 1, maxContains: 1 } as const;

const preferenceFields = {
  instructions: { type: "string", description: "status preferences: writing guidance for this session, up to 512 UTF-8 bytes after trimming. Empty clears it." },
  table: { type: "boolean", description: "status preferences: show a summary table in full reports for this session. False turns it off." },
} as const;

const preferenceOperation = {
  properties: { op: { const: "preferences" }, instructions: { type: "string" }, table: { type: "boolean" } },
  propertyNames: { enum: ["action", "op", "instructions", "table"] },
} as const;

type StatusProperties = typeof preferenceFields & Readonly<{
  add: Described<StringArraySchema, "status pr: array of PR numbers as strings from the session's GitHub origin, GitHub URLs or Azure DevOps URLs. At most 20 saved PRs. Omit add and remove to list them.">;
  version: Described<typeof revision, "status view: exact positive report version; omit for latest.">;
  reportId: Described<typeof statusText, "status view: publication ID from a history row.">;
  sectionId: Described<typeof statusText, "status view: section ID from a view row; requires reportId.">;
  ownerRevision: Described<typeof revision, "status set: observed owner revision of the complete draft.">;
  parts: Described<typeof parts, "status set: complete draft. Include exactly one overview with text and unresolvedReviewCount; each section has id, sourceRevision, text and referenceIds; unchanged paused work can use a paused part with id and sourceRevision. Each part must fit 8192 encoded bytes. Use stable IDs and the full evidence list, including [] for none; never use 'all'.">;
  corrects: Described<typeof statusText, "status set: original publication ID when submitting a correction.">;
}>;

export const statusProperties: StatusProperties = {
  ...preferenceFields,
  add: { type: "array", items: { type: "string" }, description: "status pr: array of PR numbers as strings from the session's GitHub origin, GitHub URLs or Azure DevOps URLs. At most 20 saved PRs. Omit add and remove to list them." },
  version: { ...revision, description: "status view: exact positive report version; omit for latest." },
  reportId: { ...statusText, description: "status view: publication ID from a history row." },
  sectionId: { ...statusText, description: "status view: section ID from a view row; requires reportId." },
  ownerRevision: { ...revision, description: "status set: observed owner revision of the complete draft." },
  parts: { ...parts, description: "status set: complete draft. Include exactly one overview with text and unresolvedReviewCount; each section has id, sourceRevision, text and referenceIds; unchanged paused work can use a paused part with id and sourceRevision. Each part must fit 8192 encoded bytes. Use stable IDs and the full evidence list, including [] for none; never use 'all'." },
  corrects: { ...statusText, description: "status set: original publication ID when submitting a correction." },
} as const;

type Requires<K extends string> = { readonly required: readonly [K] };

type StatusConstraints = Readonly<{
  if: Readonly<{ required: readonly ["action"]; properties: Readonly<{ action: { readonly const: "status" } }> }>;
  then: Readonly<{
    required: readonly ["op"];
    oneOf: readonly [
      typeof preferenceOperation,
      Readonly<{
        properties: Readonly<{ op: { readonly const: "view" }; cursor: typeof statusCursor; version: typeof revision; reportId: typeof statusText; sectionId: typeof statusText }>;
        propertyNames: Readonly<{ enum: readonly ["action", "op", "cursor", "version", "reportId", "sectionId"] }>;
        oneOf: readonly [
          Readonly<{ not: Readonly<{ anyOf: readonly [Requires<"version">, Requires<"reportId">, Requires<"sectionId">] }> }>,
          Readonly<{ required: readonly ["version"]; not: Readonly<{ anyOf: readonly [Requires<"reportId">, Requires<"sectionId">] }> }>,
          Readonly<{ required: readonly ["reportId"]; not: Requires<"version"> }>,
        ];
      }>,
      Readonly<{ properties: Readonly<{ op: { readonly const: "history" }; cursor: typeof statusCursor }>; propertyNames: Readonly<{ enum: readonly ["action", "op", "cursor"] }> }>,
      Readonly<{ properties: Readonly<{ op: { readonly const: "refresh" } }>; propertyNames: Readonly<{ enum: readonly ["action", "op"] }> }>,
      Readonly<{
        properties: Readonly<{ op: { readonly const: "set" }; ownerRevision: typeof revision; parts: typeof parts; corrects: typeof statusText }>;
        required: readonly ["ownerRevision", "parts"];
        propertyNames: Readonly<{ enum: readonly ["action", "op", "ownerRevision", "parts", "corrects"] }>;
      }>,
      Readonly<{ properties: Readonly<{ op: { readonly const: "pr" } }> }>,
    ];
  }>;
}>;

export const statusConstraints: StatusConstraints = {
  if: { required: ["action"], properties: { action: { const: "status" } } },
  then: {
    required: ["op"],
    oneOf: [
      preferenceOperation,
      {
        properties: { op: { const: "view" }, cursor: statusCursor, version: revision, reportId: statusText, sectionId: statusText },
        propertyNames: { enum: ["action", "op", "cursor", "version", "reportId", "sectionId"] },
        oneOf: [
          { not: { anyOf: [{ required: ["version"] }, { required: ["reportId"] }, { required: ["sectionId"] }] } },
          { required: ["version"], not: { anyOf: [{ required: ["reportId"] }, { required: ["sectionId"] }] } },
          { required: ["reportId"], not: { required: ["version"] } },
        ],
      },
      { properties: { op: { const: "history" }, cursor: statusCursor }, propertyNames: { enum: ["action", "op", "cursor"] } },
      { properties: { op: { const: "refresh" } }, propertyNames: { enum: ["action", "op"] } },
      { properties: { op: { const: "set" }, ownerRevision: revision, parts, corrects: statusText },
        required: ["ownerRevision", "parts"], propertyNames: { enum: ["action", "op", "ownerRevision", "parts", "corrects"] } },
      // PR tracking retains its existing shared fields and validation.
      { properties: { op: { const: "pr" } } },
    ],
  },
} as const;

type LedgerConstraints = Readonly<{
  if: Readonly<{ properties: Readonly<{ action: { readonly const: "ledger" } }> }>;
  then: Readonly<{
    required: readonly ["op"];
    propertyNames: Readonly<{ enum: readonly ["action", "op", "id", "reason", "limit", ...string[]] }>;
    properties: Readonly<{ op: Readonly<{ enum: typeof ledgerOperations }>; limit: PositiveIntegerSchema; next: Readonly<{ type: "string" }> }>;
  }>;
  else: Readonly<{ properties: Readonly<{ next: Readonly<{ type: "array" }> }> }>;
}>;

// Pi coerces a lone string to an array for array-only schemas. Keep both
// shapes above, then check the action without converting a valid value.
export const ledgerConstraints: LedgerConstraints = {
  if: { properties: { action: { const: "ledger" } } },
  then: {
    required: ["op"],
    propertyNames: { enum: ["action", "op", "id", "reason", "limit", ...Object.keys(ledgerProperties)] },
    properties: {
      op: { enum: ledgerOperations }, limit: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      next: { type: "string" },
    },
  },
  else: { properties: { next: { type: "array" } } },
} as const;
