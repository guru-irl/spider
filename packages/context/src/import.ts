import { scrubSecrets, type Db } from "@spider/db-core";
import { stageWrite, approvePending, type MemoryCategory } from "@spider/memory";
import { readTranscript, selectSessionFiles } from "./transcript";
import { defaultDigest, type SessionDigest } from "./digest";
import { ContentStore } from "./content-store";

export interface ImportCtx {
  db: Db;         // worktree DB: sessions, content
  repoDb: Db;     // repo DB: memory, skills
  cwd: string;
  sessionId: string;
  sessionDirectory?: string;
  sessionDirectoryCwd?: string;
  project?: unknown;
  auxModel?: string;
}

export interface ImportOpts {
  session?: string;
  sessions?: string[];
  select?: { project?: string; all?: boolean; since?: number; glob?: string };
  commit?: boolean;
  sourceMode?: "pi" | "hermes-db" | "todos-db" | "context-db";
}

export interface ImportSummary {
  imported: number;
  skipped: number;
  staged: number;
  committed: number;
  perSession: Array<{
    sessionId: string;
    status: "imported" | "skipped-duplicate" | "failed";
    candidates: number;
    chunks: number;
    error?: string;
  }>;
}

export async function importSessions(
  ctx: ImportCtx,
  opts: ImportOpts,
  digest: SessionDigest = defaultDigest,
): Promise<ImportSummary> {
  if (opts.sourceMode && opts.sourceMode !== "pi") {
    throw new Error(`source mode '${opts.sourceMode}' not yet implemented`);
  }

  const files: string[] = opts.session
    ? [opts.session]
    : opts.sessions
      ? opts.sessions
      : opts.select
        ? selectSessionFiles({ ...opts.select, cwd: ctx.cwd, sessionDirectory: ctx.sessionDirectory, sessionDirectoryCwd: ctx.sessionDirectoryCwd })
        : [];

  const summary: ImportSummary = { imported: 0, skipped: 0, staged: 0, committed: 0, perSession: [] };

  for (const [index, fp] of files.entries()) {
    let sessionId = `file ${index + 1}`;
    let failure = "Could not import transcript.";
    try {
      if (scrubSecrets(fp).text !== fp) throw new Error("Unsafe import identity");
      sessionId = fp;
      const dup = ctx.db.prepare("SELECT id FROM sessions WHERE imported_from = ?").get(fp) as
        | { id: string }
        | undefined;
      if (dup) {
        summary.skipped++;
        summary.perSession.push({ sessionId: dup.id, status: "skipped-duplicate", candidates: 0, chunks: 0 });
        continue;
      }

      const t = readTranscript(fp);
      if (t.readError) {
        failure = "Could not read transcript.";
        throw new Error(failure);
      }
      if (scrubSecrets(t.sessionId).text !== t.sessionId) throw new Error("Unsafe import identity");
      sessionId = t.sessionId;
      t.messages = t.messages.map(m => ({ role: scrubSecrets(m.role).text, text: scrubSecrets(m.text).text }));
      const joined = scrubSecrets(t.messages.map(m => `${m.role}: ${m.text}`).join("\n")).text;
      const d = await digest(t, { auxModel: ctx.auxModel });
      const sessionSummary = d.summary === undefined ? undefined : scrubSecrets(d.summary).text;
      const sessionName = d.suggestedName === undefined ? undefined : scrubSecrets(d.suggestedName).text;
      // Older digest implementations may still return retired task candidates.
      const candidates = d.candidates.filter((c) => c.kind === "memory" || c.kind === "skill");
      const res = new ContentStore(ctx.db).indexContent({ content: joined, source: "session:" + t.sessionId });

      for (const c of candidates) {
        const cat = (c.kind === "skill" ? "convention" : (c.category ?? "insight")) as MemoryCategory;
        const r = stageWrite(ctx.repoDb, "repo", {
          category: cat,
          content: c.content,
          link: c.link ?? null,
          source: "import",
        });
        if (r.status === "staged") {
          summary.staged++;
          if (opts.commit && r.uuid) {
            approvePending(ctx.repoDb, "repo", r.uuid);
            summary.committed++;
          }
        }
      }

      const sid = "import:" + t.sessionId;
      ctx.db
        .prepare("INSERT OR IGNORE INTO sessions (id, imported_from, summary, started_at) VALUES (?,?,?,?)")
        .run(sid, fp, sessionSummary ?? null, Date.now());
      ctx.db
        .prepare("INSERT INTO sessions_fts (id, name, summary, content) VALUES (?,?,?,?)")
        .run(sid, sessionName ?? null, sessionSummary ?? "", joined.slice(0, 2000));

      summary.imported++;
      summary.perSession.push({ sessionId: t.sessionId, status: "imported", candidates: candidates.length, chunks: res.chunkCount });
    } catch (error) {
      if (error instanceof RangeError) failure = "Transcript exceeds the inspection limit.";
      summary.perSession.push({ sessionId, status: "failed", candidates: 0, chunks: 0, error: failure });
    }
  }

  return summary;
}
