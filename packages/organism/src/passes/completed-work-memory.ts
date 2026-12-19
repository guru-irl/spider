import { isSupportedMemoryCandidate } from "../memory-candidate.js";
import type { DigestMsg } from "@spider/memory";
import type { DigestBundle, DigestModel, DigestResult } from "../types.js";
import { capMemory, emptyResult } from "../types.js";
import { parseCandidates } from "../aux-model.js";

const SYSTEM = `You are the memory digest for an autonomous coding agent's completed work.
Review the completed work below and surface durable memory candidates
(category one of: preference, convention, tool-quirk, failure, correction, insight)
that capture verified recurring conventions or insights useful to future agents. Default to zero memory candidates: a completed item or task progress is not itself evidence of a standing rule. For each candidate supply scope (global only when true in every repo, else repo), justification (durability, utility to other agents, and scope), and evidence (current file:line or command output). Do not invent evidence.
Respond with a JSON object: { "memory": [{ "category": string, "content": string, "scope": "global" | "repo", "justification": string, "evidence": string }], "skills": [] }.
If there is nothing worth recording, respond with "Nothing to save."`;

export async function completedWorkMemoryPass(bundle: DigestBundle, model: DigestModel, maxMemoryProposals = 3): Promise<DigestResult> {
  const completed = bundle.completedWork;
  if (completed.length === 0) return emptyResult();

  const userMsg: DigestMsg = { role: "user", content: ["Completed work:", ...completed.map(text => `- ${text}`)].join("\n") };
  const raw = await model.complete(SYSTEM, [userMsg]);
  const parsed = parseCandidates(raw, { strict: true });
  return capMemory({
    ...parsed,
    memory: parsed.memory.filter((m) => !/^User(?: said)?:/i.test(m.evidence?.trim() ?? "") && isSupportedMemoryCandidate(m)),
    skills: [],
  }, maxMemoryProposals);
}
