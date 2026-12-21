# Upstream provenance

All 33 bundled pstack skills come from [Lauren Tan's official plugin](https://github.com/cursor/plugins/tree/37a77f767cd0a409a746e00bff005f6a9166d218/pstack) in `cursor/plugins`, commit `37a77f767cd0a409a746e00bff005f6a9166d218`. Paths below are relative to `pstack/skills/` upstream and `skills/` here.

Use the official plugin for every update, including `show-me-your-work` and `unslop`. Follow upstream when a workflow gets shorter or drops files. Translate tool calls to Spider and use Spider subagents where the original delegates. Keep local paths and commands usable in Pi. The Ledger reporter reads the bundled writing guides directly.

## Bundled files

`kept` means identical bytes. `changed` includes Pi discovery metadata. Only `ketchup` and `ketchup-video` keep the manual invocation flag. `original` identifies Spider's own skill.

| File | Status | Adaptation |
|---|---|---|
| `bro/SKILL.md` | changed | Pi discovery metadata only. |
| `how/SKILL.md` | changed | Run one fresh, read-only researcher with `spider run`. Keep the inline brief. |
| `ketchup/SKILL.md` | changed | Use the Pi command, Spider status and decisions, local charts and file paths for media. |
| `ketchup-video/SKILL.md` | changed | Use the Pi command, an ignored scratch directory and a file path for the video. |
| `principle-attack-the-premise/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-boundary-discipline/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-build-the-lever/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-encode-lessons-in-structure/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-exhaust-the-design-space/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-experience-first/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-explain-the-number/SKILL.md` | changed | Omit a link to the separate benchmark checklist, which Spider does not bundle. |
| `principle-fix-root-causes/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-foundational-thinking/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-guard-the-context-window/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-laziness-protocol/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-make-operations-idempotent/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-migrate-callers-then-delete-legacy-apis/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-minimize-reader-load/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-model-the-domain/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-never-block-on-the-human/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-outcome-oriented-execution/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-prove-it-works/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-redesign-from-first-principles/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-separate-before-serializing-shared-state/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-sequence-verifiable-units/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-subtract-before-you-add/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-test-behavior-not-implementation/SKILL.md` | changed | Pi discovery metadata only. |
| `principle-type-system-discipline/SKILL.md` | changed | Omit the reference to the unbundled TypeScript skill. |
| `show-me-your-work/SKILL.md` | changed | Use the Pi command, the current session file, a Spider reviewer and the local log helper. |
| `show-me-your-work/references/decision-log-template.tsv` | kept |  |
| `show-me-your-work/scripts/log.sh` | changed | Use the existing Spider helper. It confines logs to project scratch, handles shell differences and quotes spreadsheet cells. |
| `teach/SKILL.md` | changed | Use image generation when the tool is available. |
| `technical-writing/SKILL.md` | changed | Use the Pi command and refer to run logs. |
| `unslop/SKILL.md` | changed | Pi discovery metadata only. |
| `why/SKILL.md` | changed | Pi discovery metadata only. |
| `status-report/SKILL.md` | original | Draft a status report from the parent's Ledger snapshot. |
