# @spider/pstack

Spider adapts 33 skills from Lauren Tan's [official pstack plugin](https://github.com/cursor/plugins/tree/main/pstack). [UPSTREAM.md](UPSTREAM.md) records the source commit and the changes for Pi.

## The skills

The package includes Spider’s own `status-report` skill alongside the 33 upstream skills. It drafts an overview from a bounded Ledger snapshot. Spider checks the report before publication.

Nine upstream working skills:

- `bro`: restate the last message in plain language.
- `how`: explain how a subsystem works, with one read-only researcher.
- `ketchup`: catch up on this chat and the calls waiting on you. Run `/skill:ketchup`.
- `ketchup-video`: give the same catch-up as a subtitled video. Run `/skill:ketchup-video`.
- `show-me-your-work`: keep a TSV decision log under `.spider/scratch/` and audit it against the session transcript.
- `teach`: explain a body of work plainly, built on `how` and `why`.
- `technical-writing`: a layered standard for docs, PR descriptions, and commit messages.
- `unslop`: cut AI tells from writing.
- `why`: trace decisions through commits and PR discussions. Cite what the authors wrote and distinguish it from inference.

Twenty-four engineering principles. Each is a short skill that an agent applies when the situation in its description comes up:

`principle-attack-the-premise`, `principle-boundary-discipline`, `principle-build-the-lever`, `principle-encode-lessons-in-structure`, `principle-exhaust-the-design-space`, `principle-experience-first`, `principle-explain-the-number`, `principle-fix-root-causes`, `principle-foundational-thinking`, `principle-guard-the-context-window`, `principle-laziness-protocol`, `principle-make-operations-idempotent`, `principle-migrate-callers-then-delete-legacy-apis`, `principle-minimize-reader-load`, `principle-model-the-domain`, `principle-never-block-on-the-human`, `principle-outcome-oriented-execution`, `principle-prove-it-works`, `principle-redesign-from-first-principles`, `principle-separate-before-serializing-shared-state`, `principle-sequence-verifiable-units`, `principle-subtract-before-you-add`, `principle-test-behavior-not-implementation`, `principle-type-system-discipline`.

## How the copies differ from upstream

The official plugin defines the workflows. Spider translates tool calls and subagent roles for Pi.

- `how` gives one read-only researcher the inline brief through `spider run`. `show-me-your-work` uses a fresh reviewer for its audit.
- Use `spider exec` for commands and `spider run` for subagents. Use the configured roles instead of hard-coded models.
- `why` starts with the decision history. Neither `how` nor `why` requires a separate prompt template or a fixed report format.
- `show-me-your-work` keeps its log under `.spider/scratch/`, and `scripts/log.sh` refuses to write anywhere else.
- Pi can discover the skills by name and description. Only `ketchup` and `ketchup-video` keep `disable-model-invocation: true`, so you invoke those two by command.

The [file list](UPSTREAM.md#bundled-files) distinguishes upstream files from the local report skill.

## Tests

`src/__tests__/skills-guard.test.ts` checks the 33 upstream names, the original `status-report` skill, and each skill's frontmatter. It rejects terms from other hosts, names of pstack skills that spider does not ship, model names, and system temp paths. It also checks that every relative link in the package resolves. `src/__tests__/log-script.test.ts` runs `scripts/log.sh` under bash, zsh, and sh.

## Upstream changes

Use the [upstream-watch skill](../superpowers/skills/upstream-watch/SKILL.md) to find changes under `pstack/` in `cursor/plugins`. Compare the bundled skills against the commit in [UPSTREAM.md](UPSTREAM.md). Follow upstream simplifications and deletions. Translate tool calls for Spider, check the results, and record the new source commit. The watch does not merge changes or create Ledger work.

## License

MIT. [LICENSE](LICENSE) and [NOTICE.md](../../NOTICE.md#pstack) retain the original and port credits.
