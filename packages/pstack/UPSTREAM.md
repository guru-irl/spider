# Upstream provenance

- **Upstream:** https://github.com/michael-denyer/pstack-claude
- **Commit:** `ef14a979d2c0769e98d11ec2d45ac0a41ceaea6c` (plugin 1.0.0)
- **Path:** `plugins/pstack/skills/<skill>/...`, copied to `skills/<skill>/...`

Status: **kept** means byte-identical to upstream, **changed** means adapted in place or retained from a prior upstream commit, **removed** means not shipped. When upstream changes a file, diff it against this commit and carry the change over with the same adaptations.

| Upstream file | Status | Adaptation |
|---|---|---|
| `bro/SKILL.md` | changed | Description names pi's `/skill:bro` command. |
| `how/SKILL.md` | changed | One pass through `spider run` (researcher, `context: "fresh"`, no edits); model roles instead of model ids; platform-mapping lines, model override sheet, and effort-agent section removed. |
| `how/references/explainer-prompt.md` | changed | Removed upstream at `ef14a979`, where the brief moved into `how/SKILL.md`. Spider keeps the `046341e` brief for its single researcher, with `read`, `spider search`, and `rg` through `spider exec`. |
| `how/references/explorer-prompt.md` | removed | The explainer now traces the code directly. |
| `principle-attack-the-premise/SKILL.md` | changed | `user-invocable` frontmatter key dropped. |
| `principle-boundary-discipline/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-build-the-lever/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-encode-lessons-in-structure/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-exhaust-the-design-space/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-experience-first/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-explain-the-number/SKILL.md` | changed | `user-invocable` dropped; the link to the unshipped benchmark checklist skill is replaced by its key checks (tuning, hardware limits, 5 alternating runs, end-to-end effect). |
| `principle-fix-root-causes/SKILL.md` | changed | `user-invocable` dropped. Keep the restart check. |
| `principle-foundational-thinking/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-guard-the-context-window/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-laziness-protocol/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-make-operations-idempotent/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-migrate-callers-then-delete-legacy-apis/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-minimize-reader-load/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-model-the-domain/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-never-block-on-the-human/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-outcome-oriented-execution/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-prove-it-works/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-redesign-from-first-principles/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-separate-before-serializing-shared-state/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-sequence-verifiable-units/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-subtract-before-you-add/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-test-behavior-not-implementation/SKILL.md` | changed | `user-invocable` dropped. |
| `principle-type-system-discipline/SKILL.md` | changed | `user-invocable` dropped; pointer to the unshipped TypeScript skill removed. |
| `show-me-your-work/SKILL.md` | changed | Log lives under `.spider/scratch/`; `log.sh` runs through `spider exec`; transcript audit reads pi's session file instead of another host's transcript directory; cross-model reviewer dispatched with `spider run`; platform-mapping line removed; description names `/skill:show-me-your-work`. Retained from `046341e3`: the status reporter embeds this text, so an update needs its own prompt check. |
| `show-me-your-work/references/decision-log-template.tsv` | kept | |
| `show-me-your-work/scripts/log.sh` | changed | Re-executes under bash when run by zsh or sh; resolves a relative log path under `<repo root>/.spider/scratch/` and refuses absolute paths outside it and `..` components. Keep the existing ignored directory instead of editing Git excludes. |
| `teach/SKILL.md` | changed | Platform-mapping lines removed; image generation used "when one is available". |
| `technical-writing/SKILL.md` | changed | Description names pi's `/skill:technical-writing` command. Refer to run logs without assuming a separate orchestration tool. |
| `unslop/SKILL.md` | changed | Retained from `046341e3`: the status reporter embeds this text, so an update needs its own prompt check. |
| `why/SKILL.md` | changed | Four evidence categories spider can reach (git and codebase, GitHub issues via `gh`, past sessions and memory via `spider search`, web pages via `spider fetch`) replace connector discovery; unreachable sources become named gaps; dispatch through `spider run`; model roles instead of model ids; platform-mapping lines, model override sheet, and effort-agent section removed. |
| `why/references/epistemics.md` | changed | Removed upstream at `ef14a979`. Retain the prior confidence guide. |
| `why/references/investigator-prompt.md` | changed | Removed upstream at `ef14a979`. Playbook comes from `source-playbook.md`; source list and citation kinds match the four categories. |
| `why/references/source-playbook.md` | changed | Removed upstream at `ef14a979`. Rewritten as the index and playbooks for the four reachable sources; connector rows removed. |
| `why/references/sources/code-archaeology.md` | changed | Removed upstream at `ef14a979`. Retain the prior git guide. |
| `why/references/sources/databricks.md` | removed | Analytics warehouse connector, not reachable from spider. |
| `why/references/sources/datadog.md` | removed | Observability connector, not reachable from spider. |
| `why/references/sources/incident-postmortem.md` | changed | Removed upstream at `ef14a979`. Ticket and chat bullets point to GitHub issues and past sessions. |
| `why/references/sources/linear.md` | removed | Issue tracker connector, not reachable from spider; GitHub issues covered in `source-playbook.md`. |
| `why/references/sources/notion.md` | removed | Docs connector, not reachable from spider. |
| `why/references/sources/sentry.md` | removed | Error tracking connector, not reachable from spider. |
| `why/references/sources/slack.md` | removed | Team chat connector, not reachable from spider. |
| `why/references/synthesizer-prompt.md` | changed | Removed upstream at `ef14a979`. Source list, citation kinds, spot-check tools, and Sources Consulted lines match the four categories plus an out-of-reach line. |

The commits here mark the comparison points for the pinned skills, not whole plugin imports. Compare additions independently. Omit host metadata. Keep the Pi source guides for `why` and the `how` explainer brief from `046341e3aaf2405083973a37f860d0d2ea98e18a` even though upstream now omits the references. Use this source alone for `show-me-your-work`, `unslop` and `bro`. Keep the Ledger and status check at each landing.

## Official pstack plugin

- **Upstream:** https://github.com/cursor/plugins
- **Commit:** `37a77f767cd0a409a746e00bff005f6a9166d218`
- **Path:** `pstack/skills/<skill>/...`, copied to `skills/<skill>/...`

| Upstream file | Status | Adaptation |
|---|---|---|
| `ketchup/SKILL.md` | changed | Pi command names; charts rendered with a script instead of an unshipped command; file paths when chat cannot show media. |
| `ketchup-video/SKILL.md` | changed | Pi command names; video written under git-ignored `.spider/scratch/`; file path when chat cannot show video. |

## Spider originals

| Skill file | Status | Purpose |
|---|---|---|
| `status-report/SKILL.md` | original | Draft a report from the parent’s Ledger snapshot. |

Other files added by spider, with no upstream counterpart: `package.json`, `README.md`, `UPSTREAM.md`, `src/__tests__/*`. `LICENSE` is upstream's, verbatim.
