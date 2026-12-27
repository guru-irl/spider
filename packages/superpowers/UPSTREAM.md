# Superpowers skill port

The released baseline for the 14 bundled [Superpowers skills](https://github.com/obra/superpowers/tree/v7.1.0/skills) remains `v7.1.0` (`522986dabe61efd8bee711a6ffe30df679cf6195`). The previous release port was `v6.4.2` (`8ca22dba9a94f28898bbce59f2537ff4d87c747d`). Spider also reviewed selected unreleased `dev` changes through `42a6c37ec9ed9cc05fb68186188886d5de3a0421`.

For the next `dev` check, compare `42a6c37ec9ed9cc05fb68186188886d5de3a0421` with the new `dev` tip. For the next stable release, compare its tag with `v7.1.0` and account for the selected `dev` changes below. Revisit the holds even if their files do not change. This is a selective port, not a repository-wide watch or installation record.

| Dev commit | Selection |
|---|---|
| `1c696dab1e465dcd1cffddb70053ec8639b94595` | Preserve durable companion sessions. Spider uses project scratch rather than upstream temporary paths, so cleanup now matches only a direct generated scratch session. |
| `b0f2b8d305f74d6992eeeb4d02b14d1f7f47b0c7` | Keep the companion available after file errors, write startup metadata before announcing readiness, and escape launcher error JSON. |
| `0ed2bdea1934610d6a54e230d2b1201ec7495630`, `61cfd61e3da3bd38f89e18c295ec7c8074614ecc` | Record explicit choices and prevent metadata from replacing the selection. |
| `e3076d759293432a0f7733fa784b4d009a197595` | Include shared plan context in task briefs and preserve a phase-titled plan header while excluding phase introductions. |
| `2c6a1a3fc30fcd459eb1f860a579b0fce46f2889` | Separate applicable lists, labels, examples and template fields in the skills Spider ships. Omit changes to unshipped files or content Spider has replaced. |
| `fd2e6aa`, `8de0ff8`, `fe4a5dd`, `cb7032186be3bfb72efb0aab135c9a405f1c2ee6` | Not taken. These change upstream-only tests or packaging, not shipped skills. |

| Skill | What Spider takes | What stays local or deferred |
|---|---|---|
| `brainstorming` | Check the project before asking questions. Rank decisions a builder cannot make from the spec. Preserve literal mockup text and resolve relative project directories before startup. | Keep the existing spec check, approvals and planner handoff. Do not start implementation directly. Keep Pi startup and shutdown. Defer keyboard and card layout changes until browser checks cover focus, selection and image sizing. |
| `executing-plans` | Check the branch, require a base commit, record test exits and logs, and run closing checks outside task briefs. | Read the saved plan first. Spider replaces upstream progress files, claim markers, adoption, cleanup and completion wrappers with parent Ledger steps, git evidence and explicit artifact destinations. Do not reimport the separate progress workflow. |
| `finishing-a-development-branch` | Check uncommitted and ignored files before cleanup. Carry deferred items into the PR. | Repository archive and removal rules take priority. Keep the branch and worktree on refusal. |
| `requesting-code-review` | Match the template placeholders and avoid duplicate task reviews. | Keep fresh Spider reviewers and project review cadence. |
| `subagent-driven-development` | Include shared plan context in briefs. Exclude closing checks, protect the previous brief on extraction failure and preserve project ignore rules. | Keep numeric tasks, the saved plan, worker routing, escalation, and task and whole-branch review gates. Do not recover from a deleted plan, switch repositories implicitly or reuse stale briefs. Use parent Ledger steps, git evidence and explicit artifact destinations. Do not reimport progress files, claim markers, adoption, cleanup or completion wrappers. Defer alternate task IDs and Windows path conversion. |
| `systematic-debugging` | Report environment presence without printing values. Fix the phase reference, wait example and path imports. | Retain the local pressure exercises and creation history. |
| `using-git-worktrees` | Verify the base and location, check the selected ignore path, and detect Poetry projects. | Stop on a mismatch rather than moving a branch automatically. |
| `writing-plans` | Use stable file paths and a plain commit example. Define task and closing headings. | The planner returns a saved plan. The parent chooses how to execute it. |
| `writing-skills` | Split guidance into references. Check names and descriptions. Recognize CRLF diagrams and report rendering failures. | Keep Pi discovery, the local instruction example and Ledger tracking. |

`using-superpowers` keeps only the Pi tool map. `diagnosing-superpowers` remains outside the bundled set. Spider owns `upstream-watch` and the separate `spider-skills` directory.

See [the license notice](../../NOTICE.md#superpowers).
