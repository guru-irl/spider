---
name: how
description: "Use for \"how does X work\", code walkthroughs before changing something, and placement / ownership / layering questions (\"where should this live\", \"which package owns this\", \"is this the right layer\"). Explains subsystem architecture, runtime flow, onboarding mental models. Use why for motivation."
---

# How

Explore the codebase to answer "how does X work?" questions. Produce architectural explanations at the level of a senior engineer onboarding onto a subsystem, enough to build a working mental model, not so much that it reads like annotated source code.

Use `spider run` with `agent: "researcher"` for explorers and explainers. Give every child `context: "fresh"` and instructions not to edit files.

If the scope is ambiguous, state your interpretation and explore. The user can redirect.

Give one researcher the question and [explainer brief](references/explainer-prompt.md). Have them trace the code and explain it in one pass. If delegation is unavailable or forbidden, use the same brief inline. Present the explanation with light edits for clarity and conversation context.

## Output format

The explanation uses the sections defined in `references/explainer-prompt.md`, dropping any that do not apply: Overview, Key Concepts, How It Works, Where Things Live, Gotchas.

## Models

Use the configured researcher model and thinking level unless the user requests an override. Reserve `agent: "scout"` for cheap lookups that need no analysis. Check assignments with `spider control models`.
