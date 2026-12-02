---
name: security-review
description: Use when reviewing a code change or a whole component for exploitable security vulnerabilities, such as before merging changes that touch sockets, IPC, file paths, subprocesses, credentials, remote execution or data from other machines, or when asked for a security audit.
---

# Security review

Adapted from Anthropic's [claude-code-security-review](https://github.com/anthropics/claude-code-security-review) audit prompt (MIT). Find **high-confidence, exploitable** vulnerabilities. This is not a general code review: skip style, correctness and theory.

## Pick the mode

- **Diff mode:** review only the security implications a change adds. Don't report existing problems.
- **Component mode:** review a named component's current code as a whole, including how input reaches it. Existing problems in scope count.

## Phase 0: write the threat model first

Before deep reading, write down:

- **Assets:** what the code protects. Examples: credentials, transcripts and workspaces, code execution on a machine, message integrity, the user's repositories.
- **Entry points:** every way input arrives. Examples: CLI arguments, environment variables, files (and who can write them), sockets and HTTP servers (path or port, mode, who can connect), IPC frames, subprocess output, data synced from another machine.
- **Trust boundaries and attackers:** say which apply:
  1. another local user on a shared machine;
  2. another process of the same user, such as a malicious dependency or a browser page reaching a localhost server;
  3. a compromised or malicious remote machine or peer;
  4. a malicious repository, file or message the user opens or receives;
  5. a network attacker on the transport.

## Categories to examine

**From the upstream audit:**

- **Input validation:** SQL, NoSQL, command, template and XXE injection; path traversal in file operations.
- **Authentication and authorization:** bypass logic, privilege escalation, session management, token handling, authorization checks.
- **Crypto and secrets:** hardcoded keys or tokens, weak algorithms, key storage, weak randomness, certificate validation bypass.
- **Injection and code execution:** unsafe deserialization, eval or dynamic code, YAML or similar loaders, XSS (reflected, stored, DOM).
- **Data exposure:** sensitive data in logs, errors or debug output; leaks through APIs or replies.

**Local-first additions:**

- **Sockets and servers:**
  - Unix socket and parent directory modes;
  - peer credential checks;
  - localhost HTTP reachable by any browser tab (DNS rebinding, missing Host or Origin checks, CSRF, guessable or leaked tokens).
- **Filesystem races:** time-of-check to time-of-use gaps, symlinks and hard links (missing `O_NOFOLLOW` or `lstat`), predictable temp paths, umask and modes.
- **Process launch:**
  - shell strings versus argv, quoting, `sh -c`;
  - command strings sent to remote machines;
  - inherited or injected environment such as `PATH`, `NODE_OPTIONS` and `LD_PRELOAD`;
  - secrets in argv, which `ps` shows.
- **Data from other machines:** a remote reply, synced row, transcript, archive, git bundle or config used as a path, command, SQL, HTML or prompt on this machine. Archives and git data deserve special care: symlink entries, `..` entries, hooks and repo config that runs commands.
- **Credentials:** tokens in argv, environment, logs, errors or crash output; files with group or other bits; credentials copied to another machine without explicit consent.
- **Message protocols:** sender identity that is claimed rather than authenticated; replay; missing scope checks that allow delivery across sessions, repos or machines; untrusted text injected into an agent's prompt, where it can steer tool use.
- **Loading code or instructions:** running or loading code, skills or prompts from locations an attacker can write, including the opened repository, without integrity checks or consent.

## Method

1. **Context:** find the security model, helpers and patterns the codebase already uses, such as private-file helpers, peer checks and parsers.
2. **Comparison:** look for code that deviates from those patterns or adds attack surface.
3. **Assessment:** trace data from each entry point to each sensitive sink, and check every boundary crossing.
4. **Exploit scenario:** for each candidate, write it step by step: who the attacker is, what they control, the exact input, the code path with `file:line`, and the impact. If you can't write it, drop the candidate.
5. **Proof where it's cheap and safe:** a small reproduction in an isolated copy or scratch directory. Never test against shared or production machines.

## Rules

- **Minimize false positives.** Report only findings with confidence 0.8 or higher. List candidates between 0.7 and 0.8 separately under "needs verification", with the check that would settle each. Don't report below 0.7.
- **Severity:**
  - **HIGH:** directly exploitable, leading to code execution, a data breach, credential theft or an authorization bypass.
  - **MEDIUM:** needs specific conditions, with significant impact.
  - **LOW:** defense in depth. Give one line each.
- **A local-only exploit can still be HIGH.** So can one that needs a compromised remote machine, when it crosses into another machine's privileges.
- **Don't report:**
  - denial of service, resource exhaustion or rate limiting;
  - missing validation on fields with no security impact;
  - secrets at rest that another system manages.

  Secrets that this code writes are in scope when their mode or location exposes them to another user or machine.

## Output

Write the report the request names. In component mode, start with the threat model and a list of the files you reviewed. Then give findings as JSON in this schema:

```json
{
  "findings": [
    {
      "file": "path/to/file.ts",
      "line": 42,
      "severity": "HIGH",
      "category": "command_injection",
      "description": "Remote reply used as a shell argument without quoting",
      "exploit_scenario": "A compromised box returns a name containing $(...), which the hub runs in sh -c at file.ts:42",
      "recommendation": "Pass argv to spawn without a shell, or validate against the allowed pattern",
      "confidence": 0.9
    }
  ],
  "needs_verification": [],
  "analysis_summary": { "files_reviewed": 0, "high_severity": 0, "medium_severity": 0, "low_severity": 0, "review_completed": true }
}
```

Better to miss a theoretical issue than to bury real ones in noise. Each finding should be one a security engineer would raise with confidence.
