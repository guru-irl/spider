# Superpowers skill port

The comparison point for the 14 bundled [Superpowers skills](https://github.com/obra/superpowers/tree/v7.1.0/skills) is `v7.1.0` (`522986dabe61efd8bee711a6ffe30df679cf6195`). The previous port was `v6.4.2` (`8ca22dba9a94f28898bbce59f2537ff4d87c747d`). Compare the next stable tag against this one and revisit the holds below even if those files do not change. This is a selective port, not a repository-wide watch or installation record.

| Skill | What Spider takes | What stays local or deferred |
|---|---|---|
| `brainstorming` | Check the project before asking questions. Rank decisions a builder cannot make from the spec. Preserve literal mockup text and resolve relative project directories before startup. | Keep the existing spec check, approvals and planner handoff. Do not start implementation directly. Keep Pi startup and shutdown. Defer keyboard and card layout changes until browser checks cover focus, selection and image sizing. |
| `executing-plans` | Check the branch, require a base commit, record test exits and logs, and run closing checks outside task briefs. | Read the saved plan first. Keep the Spider Ledger separate from plan progress. |
| `finishing-a-development-branch` | Check uncommitted and ignored files before cleanup. Carry deferred items into the PR. | Repository archive and removal rules take priority. Keep the branch and worktree on refusal. |
| `requesting-code-review` | Match the template placeholders and avoid duplicate task reviews. | Keep fresh Spider reviewers and project review cadence. |
| `subagent-driven-development` | Include global constraints in briefs. Exclude closing checks, protect the previous brief on extraction failure and preserve project ignore rules. | Keep numeric tasks, the saved plan, worker routing, escalation and ownership checks. Do not recover from a deleted plan, switch repositories implicitly or reuse stale briefs. Keep the process guidance inline. Defer alternate task IDs, concurrent workspace claims and Windows path conversion until the plan tools support them together. |
| `systematic-debugging` | Report environment presence without printing values. Fix the phase reference, wait example and path imports. | Retain the local pressure exercises and creation history. |
| `using-git-worktrees` | Verify the base and location, check the selected ignore path, and detect Poetry projects. | Stop on a mismatch rather than moving a branch automatically. |
| `writing-plans` | Use stable file paths and a plain commit example. Define task and closing headings. | The planner returns a saved plan. The parent chooses how to execute it. |
| `writing-skills` | Split guidance into references. Check names and descriptions. Recognize CRLF diagrams and report rendering failures. | Keep Pi discovery, the local instruction example and Ledger tracking. |

`using-superpowers` keeps only the Pi tool map. Upstream changed other hosts' maps. `dispatching-parallel-agents`, `receiving-code-review`, `test-driven-development` and `verification-before-completion` had no changes in this range. No new skill was added upstream. `diagnosing-superpowers` remains outside the bundled set. Spider owns `upstream-watch` and the separate `spider-skills` directory.

See [the license notice](../../NOTICE.md#superpowers).
