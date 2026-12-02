---
applyTo: "**"
excludeAgent: "cloud-agent"
---

# Security review of pull requests

Review every pull request in this repository with the `security-review` skill in `.github/skills/security-review/SKILL.md`, in diff mode.

- Report the security problems that this pull request adds or exposes. Don't report problems that exist without it.
- Follow the skill's threat model, categories and method. Trace untrusted input from its entry point to the sensitive sink, including through files the pull request doesn't change.
- Report only findings with confidence 0.8 or higher. Put each one in a review comment on the line where the problem starts. Begin the comment with the severity (HIGH, MEDIUM or LOW) and the category. Then name the attacker, the input they control, the path from that input to the sink with file and line, the impact, and a fix.
- In the review summary, list candidates with confidence from 0.7 to 0.8 under "Needs verification", each with the check that would settle it. If nothing meets the bar, say so in one line.
- Review comments replace the skill's JSON report. Don't run the skill's reproduction step.
- This is a security review. Don't comment on style, naming or formatting. Comment on a bug that isn't a security problem only when you're confident it breaks behavior.
- This repository and its review comments are public. Describe each problem well enough to fix it, but don't include working exploit code, attack strings, credentials or secret values.
