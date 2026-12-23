const CREDENTIAL_WORD = /^(?:pg|my|db|admin|root)?(?:password|passwd|passphrase|pwd|pass|secret|token|credential|credentials|auth|authorization|cookie|sig)s?\d*$/i;
const KEY_QUALIFIERS = new Set([
  "api", "access", "secret", "private", "signing", "client", "auth", "account", "master", "encryption", "subscription", "storage", "shared", "app", "hmac",
]);
const HARMLESS_SUFFIXES = new Set([
  "name", "id", "ids", "file", "path", "dir", "hash", "type", "kind", "url", "uri", "length", "count", "ref", "arn", "mode", "method",
  "scheme", "provider", "endpoint", "host", "domain", "realm", "flow", "strategy", "version", "enabled", "required", "timeout", "ttl",
  "expiry", "expires", "policy", "format", "field", "prefix", "header", "limit",
]);
const COUNTING_PREFIXES = new Set(["max", "min", "num", "total", "input", "output", "prompt", "completion", "cached", "reasoning"]);

export const ASSIGNMENT_MARKER = "[REDACTED:assignment]";
const PRIVATE_KEY_MARKER = "[REDACTED:private_key_block]";

export function isCredentialName(name: string): boolean {
  const lower = name.toLowerCase();
  // DATABASE_URL may contain an entire connection string, not just a password.
  if (lower === "apikey" || lower === "accountkey" || lower === "database_url") return true;
  const words = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_.-]|(?<!\d)(?=\d)/);
  const last = words.at(-1)!;
  const previous = words.at(-2) ?? "";
  if (words.some((word, i) => /^tokens?$/.test(word) && COUNTING_PREFIXES.has(words[i - 1] ?? ""))) return false;
  if (last === "key" && KEY_QUALIFIERS.has(previous)) return true;
  if (last === "header" && (previous === "auth" || previous === "authorization")) return true;
  return !HARMLESS_SUFFIXES.has(last) && words.some(word => CREDENTIAL_WORD.test(word));
}

// Keep the shared scanner's established kinds for the standalone shapes it
// detects, but match only token characters so JSON and shell delimiters survive.
const TOKEN_RULES = [
  ["sk-ant-api", "[A-Za-z0-9_-]{10,}", "anthropic_api_key"],
  ["sk-or-v1-", "[A-Za-z0-9_-]{10,}", "openrouter_api_key"],
  ["sk-", "[A-Za-z0-9_-]{20,}", "openai_api_key"],
  ["AKIA", "[A-Z0-9]{16}", "aws_access_key"],
  ["ghp_", "[A-Za-z0-9_]{10,}", "github_personal_token"],
  ["ghu_", "[A-Za-z0-9_]{10,}", "github_user_token"],
  ["(?:gh[osr]_|github_pat_)", "[A-Za-z0-9_]{10,}", "github_token"],
  ["npm_", "[A-Za-z0-9_]{10,}", "npm_token"],
  ["xoxb-", "[A-Za-z0-9_-]{10,}", "slack_bot_token"],
  ["xapp-", "[A-Za-z0-9_-]{10,}", "slack_app_token"],
  ["ntn_", "[A-Za-z0-9_]{10,}", "notion_token"],
  ["[rs]k_(?:live|test)_", "[A-Za-z0-9]{16,}", "stripe_key"],
  ["AIza", "[A-Za-z0-9_-]{35}", "google_api_key"],
  ["xox[aprse]-", "[A-Za-z0-9_-]{10,}", "slack_token"],
  ["glpat-", "[A-Za-z0-9_-]{20,}", "gitlab_token"],
  ["hf_", "[A-Za-z0-9]{30,}", "huggingface_token"],
] as const;

const CREDENTIAL_TRIGGER = new RegExp(`[=:]|-----BEGIN |--|-p|-u|machine|basic|bearer|token|eyJ|${TOKEN_RULES.map(([prefix]) => prefix).join("|")}`, "i");
const PREFIXED_TOKEN = new RegExp(String.raw`(?<![\w$-])(?:${TOKEN_RULES.map(([prefix, body, kind]) =>
  `(?<${kind}>${prefix}${body})`).join("|")})(?![\w-])`, "g");
const JWT = /(?<![\w$-])eyJ[\w-]+\.[\w-]+\.[\w-]*(?![\w-])/g;
const BARE_BEARER = /(?<![\w-])(bearer[\t ]+)([A-Za-z0-9._~+/=\-]+)/gi;
const TOOL_AUTH = /^(Basic|Bearer|Token)([\t ]+)(\S{8,})$/i;
const URL_USERINFO = /(?<![\w+.-])([a-z][\w+.-]*:\/\/)([^\s/@?#"'<>\\]+)@/gi;
const PEM_MARKER = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----/g;
const END_OF_PEM_LINE = /[\t ]*(?=\r?\n|\\(?:r\\)?n|["']|$)/y;
const PUTTY_BEGIN = /PuTTY-User-Key-File-\d+:/g;
const PUTTY_MAC = /(?:\n|\\n)Private-MAC:[^\r\n\\"]*/g;
const HEADER_NAME = String.raw`(?:proxy-)?authorization|x-api-key|api-key|x-auth-token|set-cookie|cookie`;
const HEADER = new RegExp(String.raw`(?<![\w.-])(${HEADER_NAME}):[\t ]*`, "gi");
const IS_HEADER = new RegExp(`^(?:${HEADER_NAME})$`, "i");
const AUTH_SCHEME = /^(?:Basic|Bearer|Token)[\t ]+/i;
const AUTHORIZATION_NAME = /^(?:proxy-)?authorization$/i;
const PAIR = /(?<![\w.-])(?<wrapper>\\"|["'])?(?<name>[\w.-]+)(?:\k<wrapper>)[\t ]*(?<separator>[=:])(?<space>[\t ]*)/g;
const COMMAND = /(?<separator>[;&|\r\n])|(?<!\\)(?<quote>["'])|(?<![\w.-])(?<client>mysql(?:dump|admin)?|mariadb|sshpass|curl|(?:docker|az)[\t ]+login)(?![\w.-])|(?<![\w-])(?:--(?<flag>[\w-]+)(?:=|[\t ]+)[\t ]*|(?<shortPassword>-p)[\t ]*|(?<curl>-u)[\t ]+)/g;
const SECRET_FLAG_SUFFIX = new RegExp(`(?:apikey|(?:${[...KEY_QUALIFIERS].join("|")})-key)$`, "i");
const NETRC_MACHINE = /^[\t ]*machine\s+\S+/gm;
const NETRC_FIELD = /\s+(login|account|password)\s+/y;
const WHITE_SPACE = /\s+/y;
const LINE_END = /[^\r\n]*/y;
const INDENT = /[\t ]*/y;
const INLINE_YAML_PAIR = /,[\t ]*[\w.-]+[\t ]*:[\t ]+/y;
const NEXT_SHELL_ASSIGNMENT = /[\t ]+[A-Za-z_]\w*=/y;
const UNQUOTED_VALUE = /[^\s"',;&}\])]+/y;
const BRACED_REFERENCE = /\$\{[A-Za-z_]\w*\}/y;
const EXISTING_MARKER = /\[REDACTED:[a-z_]+\](?![^\s"',;&}\])])/y;
const ORDINARY_VALUE = /^(?:true|false|null|none|off|on|yes|no|required|optional|string|number|boolean|undefined|unknown|any|never|void|bigint|symbol|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[*_]+)$/;
// Unbraced references must look like variable names: UPPER_SNAKE, lower_snake or camelCase without digits.
// A mixed-case run with digits after `$` is more likely a value than a variable.
const VARIABLE_REFERENCE = /^(?:\$\{[A-Za-z_]\w*\}|\$(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_]*|[a-z]+(?:[A-Z][a-z]+)*)|process\.env\.[A-Za-z_]\w*)$/;
// `key` and `code` mean credentials only in a query string, and only for token-like values.
const QUERY_CREDENTIAL = /([?&](?:key|code)=)([A-Za-z0-9_-]{16,})(?![A-Za-z0-9_.~%+/=-])/gi;
const MAX_BRACKET_SCAN = 4096;

interface Span { start: number; end: number }
interface Replacement extends Span { value: string }
interface ValueSpan extends Span { next: number }

function replaceSpans(text: string, pattern: RegExp, matchSpan: (match: RegExpExecArray, matches: RegExp) => Replacement | undefined): string {
  const matches = new RegExp(pattern);
  const parts: string[] = [];
  let kept = 0;
  for (let match = matches.exec(text); match; match = matches.exec(text)) {
    const replacement = matchSpan(match, matches);
    if (!replacement) continue;
    parts.push(text.slice(kept, replacement.start), replacement.value);
    kept = replacement.end;
    matches.lastIndex = Math.max(matches.lastIndex, kept);
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(kept));
  return parts.join("");
}

function stickyEnd(text: string, pattern: RegExp, start: number): number {
  pattern.lastIndex = start;
  return pattern.test(text) ? pattern.lastIndex : start;
}

function tokenEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && !/[\s"']/.test(text[end]!)) {
    if (text[end] === "\\" && end + 1 < text.length) end++;
    end++;
  }
  return end;
}

function quoteAt(text: string, start: number): string {
  const char = text[start];
  if (char === '"' || char === "'") return char;
  return char === "\\" && text[start + 1] === '"' ? '\\"' : "";
}

function quotedSpan(text: string, start: number, quote: string, limit = text.length): ValueSpan {
  let end = start;
  for (; end < limit; end++) {
    if (end + quote.length <= limit && text.startsWith(quote, end) && (quote.length === 1 || text[end - 1] !== "\\")) {
      return { start, end, next: end + quote.length };
    }
    if (text[end] === "\\" && end + 1 < limit) end++;
  }
  return { start, end, next: end };
}

function valueSpan(text: string, start: number, wholeLine = false): ValueSpan {
  const quote = quoteAt(text, start);
  if (quote) return quotedSpan(text, start + quote.length, quote);
  const markerEnd = stickyEnd(text, EXISTING_MARKER, start);
  const referenceEnd = !wholeLine && text.startsWith("${", start) ? stickyEnd(text, BRACED_REFERENCE, start) : start;
  let end = markerEnd > start ? markerEnd : stickyEnd(text, wholeLine ? LINE_END : UNQUOTED_VALUE, referenceEnd);
  const next = end;
  if (wholeLine) while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return { start, end, next };
}

function hideValue(text: string, span: Span, value: string): Replacement | undefined {
  if (span.start === span.end || /^\[REDACTED:[a-z_]+\]$/.test(text.slice(span.start, span.end))) return undefined;
  return { ...span, value };
}

function redactPrivateKeys(text: string): string {
  if (text.includes("PuTTY-User-Key-File-")) {
    const mac = new RegExp(PUTTY_MAC);
    text = replaceSpans(text, PUTTY_BEGIN, (match, matches) => {
      mac.lastIndex = matches.lastIndex;
      const end = mac.exec(text);
      return { start: match.index, end: end ? mac.lastIndex : text.length, value: PRIVATE_KEY_MARKER };
    });
  }
  if (!text.includes("-----BEGIN ")) return text;
  // Index valid END lines so a missing one never costs a tail search per BEGIN.
  const lastEnds = new Map<string, number>();
  const endLines = new Set<number>();
  for (const match of text.matchAll(PEM_MARKER)) {
    if (match[1] !== "END") continue;
    let start = match.index;
    while (text[start - 1] === " " || text[start - 1] === "\t") start--;
    if (start > 0 && text[start - 1] !== "\n" && text.slice(start - 2, start) !== "\\n") continue;
    END_OF_PEM_LINE.lastIndex = match.index + match[0].length;
    if (!END_OF_PEM_LINE.test(text)) continue;
    lastEnds.set(match[2]!, match.index);
    endLines.add(match.index);
  }
  return replaceSpans(text, PEM_MARKER, (match, matches) => {
    if (match[1] !== "BEGIN") return undefined;
    const type = match[2]!;
    const endMarker = `-----END ${type}-----`;
    let end = text.length;
    const after = matches.lastIndex;
    if ((lastEnds.get(type) ?? -1) >= after) {
      let next = after;
      do {
        next = text.indexOf(endMarker, next);
        end = next + endMarker.length;
        if (endLines.has(next)) break;
        next = end;
      } while (true);
    }
    return { start: match.index, end, value: PRIVATE_KEY_MARKER };
  });
}

function headerReplacement(text: string, name: string, span: Span): Replacement | undefined {
  const raw = text.slice(span.start, span.end).trimEnd();
  if (name.endsWith("authorization")) {
    const scheme = AUTH_SCHEME.exec(raw)?.[0];
    if (!scheme && (!/^\S{8,}$/.test(raw) || !/[^a-z]/i.test(raw))) return undefined;
    return hideValue(text, { start: span.start + (scheme?.length ?? 0), end: span.start + raw.length }, "[REDACTED:authorization]");
  }
  if (name.endsWith("cookie") && !raw.includes("=")) return undefined;
  return hideValue(text, { start: span.start, end: span.start + raw.length }, name.endsWith("cookie") ? "[REDACTED:cookie_header]" : "[REDACTED:key_header]");
}

function redactHeaders(text: string): string {
  return replaceSpans(text, HEADER, (match, matches) => {
    const after = matches.lastIndex;
    const outerQuote = text[match.index - 1];
    const span = outerQuote === '"' || outerQuote === "'" ? quotedSpan(text, after, outerQuote) : valueSpan(text, after, true);
    matches.lastIndex = span.next;
    return headerReplacement(text, match[1]!.toLowerCase(), span);
  });
}

function redactNetrc(text: string): string {
  return replaceSpans(text, NETRC_MACHINE, (_match, matches) => {
    const after = matches.lastIndex;
    let next = after;
    const parts: string[] = [];
    let kept = after;
    while (next < text.length) {
      NETRC_FIELD.lastIndex = next;
      const field = NETRC_FIELD.exec(text);
      if (!field) break;
      const span = valueSpan(text, NETRC_FIELD.lastIndex);
      if (span.next === NETRC_FIELD.lastIndex) break;
      next = span.next;
      if (field[1] === "login") continue;
      const replacement = hideValue(text, span, "[REDACTED:cli_secret_value]");
      if (!replacement) continue;
      parts.push(text.slice(kept, replacement.start), replacement.value);
      kept = replacement.end;
    }
    matches.lastIndex = next;
    if (!parts.length) return undefined;
    parts.push(text.slice(kept, next));
    return { start: after, end: next, value: parts.join("") };
  });
}

function redactCommandValues(text: string): string {
  let client = "";
  let quote = "";
  return replaceSpans(text, COMMAND, (match, matches) => {
    const { separator, quote: delimiter, client: executable, flag, shortPassword, curl } = match.groups!;
    if (delimiter) {
      if (client && (!quote || quote === delimiter)) quote = quote ? "" : delimiter;
      return undefined;
    }
    if (separator || executable) {
      if (!quote) client = executable ?? "";
      return undefined;
    }
    const flagName = flag?.toLowerCase();
    const isUser = (curl && client === "curl") || flagName === "user";
    if (!isUser && ((shortPassword && (!client || client === "curl")) || curl ||
      (flag && (flagName!.startsWith("no-") || !(isCredentialName(flag) || SECRET_FLAG_SUFFIX.test(flag)))))) return undefined;
    const span = valueSpan(text, matches.lastIndex);
    // A following option isn't the password of a flag with a missing argument.
    const followingFlag = /[\t ]$/.test(match[0]) && !match[0].includes("=");
    if (followingFlag && span.start === matches.lastIndex && /^-[\w-]/.test(text.slice(span.start, span.start + 2))) return undefined;
    matches.lastIndex = span.next;
    if (isUser) {
      const colon = text.slice(span.start, span.end).indexOf(":");
      if (colon < 0) return undefined;
      span.start += colon + 1;
    }
    return hideValue(text, span, isUser ? "[REDACTED:cli_password]" : "[REDACTED:cli_secret_value]");
  });
}

function lineIndent(text: string, at: number, allowExport: boolean): number {
  let start = at;
  while (text[start - 1] === " " || text[start - 1] === "\t") start--;
  if (allowExport && start < at && text.slice(start - 6, start) === "export") {
    at = start -= 6;
    while (text[start - 1] === " " || text[start - 1] === "\t") start--;
  }
  return start === 0 || text[start - 1] === "\n" || text[start - 1] === "\r" ? at - start : -1;
}

function yamlBlock(text: string, start: number, indent: number): Replacement | undefined {
  const headerEnd = stickyEnd(text, LINE_END, start);
  if (!/^[|>][-+]?[\t ]*$/.test(text.slice(start, headerEnd))) return undefined;
  let end = headerEnd;
  let next = end;
  while (text[next] === "\r" || text[next] === "\n") {
    const line = next + (text.startsWith("\r\n", next) ? 2 : 1);
    const content = stickyEnd(text, INDENT, line);
    next = stickyEnd(text, LINE_END, content);
    if (content === next) continue;
    if (content - line <= indent) break;
    end = next;
  }
  return { start, end, value: ASSIGNMENT_MARKER };
}

function redactBracket(text: string, start: number): Replacement | undefined {
  const limit = Math.min(start + MAX_BRACKET_SCAN, text.length);
  const closing: string[] = [];
  const parts: string[] = [];
  let kept = start;
  let end = start;
  while (end < limit) {
    const char = text[end]!;
    const quote = quoteAt(text, end);
    if (quote) {
      const span = quotedSpan(text, end + quote.length, quote, limit);
      const replacement = hideValue(text, span, ASSIGNMENT_MARKER);
      if (replacement) {
        parts.push(text.slice(kept, span.start), replacement.value);
        kept = span.end;
      }
      end = span.next;
    } else {
      end++;
      if (char === "{" || char === "[") closing.push(char === "{" ? "}" : "]");
      else if (char === closing.at(-1)) {
        closing.pop();
        if (!closing.length) break;
      }
    }
  }
  // A bounded scan cannot establish where this credential ends.
  if (closing.length && limit < text.length) throw new Error("Credential structure could not be fully inspected");
  if (closing.length) return { start, end: text.length, value: ASSIGNMENT_MARKER };
  if (!parts.length) return undefined;
  parts.push(text.slice(kept, end));
  return { start, end, value: parts.join("") };
}

function redactPairs(text: string): string {
  return replaceSpans(text, PAIR, (match, matches) => {
    const { name, wrapper, separator, space } = match.groups!;
    if (!name || name.startsWith("--")) return undefined;
    const header = separator === ":" && IS_HEADER.test(name);
    if ((!wrapper && header) || !isCredentialName(name)) return undefined;
    const indent = wrapper ? -1 : lineIndent(text, match.index, separator === "=");
    let after = matches.lastIndex;
    const yaml = indent >= 0 && separator === ":" && (!!space || /[\r\n]/.test(text[after] ?? ""));
    if (yaml && (text[after] === "|" || text[after] === ">")) {
      const block = yamlBlock(text, after, indent);
      if (block) return block;
    }
    if (separator === ":" && (wrapper || yaml) && /[\r\n]/.test(text[after] ?? "")) {
      after = stickyEnd(text, WHITE_SPACE, after);
      // A following property is not this property's value.
      if (!quoteAt(text, after) && text[after] !== "{" && text[after] !== "[") return undefined;
    }
    if ((text[after] === "{" || text[after] === "[") && stickyEnd(text, EXISTING_MARKER, after) === after) {
      return redactBracket(text, after);
    }
    // Inline scalar lists are not YAML lines. Leave their delimiters intact.
    const inline = valueSpan(text, after);
    const yamlList = yaml && stickyEnd(text, INLINE_YAML_PAIR, inline.next) > inline.next;
    // A shell environment prefix can contain multiple separate assignments.
    // A reference followed by another assignment is a complete shell value.
    const shellReference = indent >= 0 && separator === "=" && stickyEnd(text, NEXT_SHELL_ASSIGNMENT, inline.next) > inline.next &&
      VARIABLE_REFERENCE.test(text.slice(inline.start, inline.end));
    const span = indent >= 0 && !shellReference && (separator === "=" || (yaml && !yamlList)) ? valueSpan(text, after, true) : inline;
    matches.lastIndex = span.next;
    if (header && AUTHORIZATION_NAME.test(name)) return headerReplacement(text, name.toLowerCase(), span);
    const value = text.slice(span.start, span.end);
    if (ORDINARY_VALUE.test(value) || VARIABLE_REFERENCE.test(value) || /\((?:\))?$/.test(value)) return undefined;
    return hideValue(text, span, ASSIGNMENT_MARKER);
  });
}

export function redactToolString(text: string): string {
  return text.replace(TOOL_AUTH, "$1$2[REDACTED:authorization]");
}

export function redactToolCredential(name: string, value: unknown): string {
  const scheme = AUTHORIZATION_NAME.test(name) && typeof value === "string" ? AUTH_SCHEME.exec(value)?.[0] : undefined;
  return scheme ? `${scheme}[REDACTED:authorization]` : ASSIGNMENT_MARKER;
}

function redactStructured(text: string): string {
  if (!CREDENTIAL_TRIGGER.test(text)) return text;
  let out = redactPrivateKeys(text);
  out = redactHeaders(out);
  out = out.replace(URL_USERINFO, (full, scheme: string, userinfo: string) => {
    const colon = userinfo.indexOf(":");
    if (colon >= 0) return colon === userinfo.length - 1 ? full : `${scheme}${userinfo.slice(0, colon + 1)}[REDACTED:url_password]@`;
    return userinfo.length >= 20 && /[a-z]/i.test(userinfo) && /\d/.test(userinfo) ? `${scheme}[REDACTED:url_token]@` : full;
  });
  out = out.replace(QUERY_CREDENTIAL, (full, name: string, value: string) =>
    /[a-z]/i.test(value) && /\d/.test(value) ? `${name}[REDACTED:url_query_credential]` : full);
  if (out.includes("machine")) out = redactNetrc(out);
  out = redactCommandValues(out);
  out = redactPairs(out);
  out = replaceSpans(out, BARE_BEARER, (match, matches) => {
    const value = match[2]!;
    if (/^[a-z]+(?:-[a-z]+)+$/.test(value) || !(value.length >= 32 || (value.length >= 16 && /[0-9._~+/=\-]/.test(value)))) return undefined;
    return { start: match.index + match[1]!.length, end: tokenEnd(out, matches.lastIndex), value: "[REDACTED:bearer_auth_token]" };
  });
  out = out.replace(JWT, "[REDACTED:jwt]");
  return replaceSpans(out, PREFIXED_TOKEN, (match, matches) => {
    const groups = match.groups!;
    const kind = TOKEN_RULES.find(([, , id]) => groups[id] !== undefined)![2];
    let end = tokenEnd(out, matches.lastIndex);
    // URL passwords have already been hidden; preserve the URL after its username.
    const offset = out.slice(matches.lastIndex, end).indexOf(":[REDACTED:url_password]@");
    if (offset !== -1 && /:\/\/[^\s/@]*$/.test(out.slice(Math.max(0, match.index - 256), match.index))) end = matches.lastIndex + offset;
    return { start: match.index, end, value: `[REDACTED:${kind}]` };
  });
}

/**
 * Secret detection patterns — credentials, API keys, tokens, and env-var
 * leaks. Verbatim port of `SECRET_PATTERNS` in
 * pi-hermes-memory/src/store/content-scanner.ts. Run in every scan mode.
 */
export const SECRET_PATTERNS: Array<{ pattern: RegExp; id: string; severity: "high" | "medium" }> = [
  // API keys
  { pattern: /\bsk-ant-api\S{10,}\b/, id: "anthropic_api_key", severity: "high" },
  { pattern: /\bsk-or-v1-\S{10,}\b/, id: "openrouter_api_key", severity: "high" },
  { pattern: /\bsk-\S{20,}\b/, id: "openai_api_key", severity: "high" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/, id: "aws_access_key", severity: "high" },
  // Tokens
  { pattern: /\bghp_\S{10,}\b/, id: "github_personal_token", severity: "high" },
  { pattern: /\bghu_\S{10,}\b/, id: "github_user_token", severity: "high" },
  { pattern: /\bxoxb-\S{10,}\b/, id: "slack_bot_token", severity: "high" },
  { pattern: /\bxapp-\S{10,}\b/, id: "slack_app_token", severity: "high" },
  { pattern: /\bntn_\S{10,}\b/, id: "notion_token", severity: "high" },
  { pattern: /\bBearer\s+\S{20,}\b/, id: "bearer_auth_token", severity: "high" },
  // SSH keys
  { pattern: /-----BEGIN\s+(?:RSA\s+)?PRIVATE\sKEY-----/, id: "private_key_block", severity: "high" },
  // Environment variable names that indicate secrets
  { pattern: /\bANTHROPIC_API_KEY\b/, id: "env_anthropic_key", severity: "medium" },
  { pattern: /\bOPENAI_API_KEY\b/, id: "env_openai_key", severity: "medium" },
  { pattern: /\bOPENROUTER_API_KEY\b/, id: "env_openrouter_key", severity: "medium" },
  { pattern: /\bGITHUB_TOKEN\b/, id: "env_github_token", severity: "medium" },
  { pattern: /\bAWS_SECRET_ACCESS_KEY\b/, id: "env_aws_secret", severity: "medium" },
  { pattern: /\bDATABASE_URL\b/, id: "env_database_url", severity: "medium" },
  // Inline secret assignments (likely accidental paste)
  { pattern: /\bpassword\s*[=:]\s*\S{6,}\b/i, id: "password_assignment", severity: "medium" },
  { pattern: /\bsecret\s*[=:]\s*\S{6,}\b/i, id: "secret_assignment", severity: "medium" },
  { pattern: /\btoken\s*[=:]\s*\S{10,}\b/i, id: "token_assignment", severity: "medium" },
];


// A shell word may join bare, escaped, and quoted segments. Keep quoted spaces
// together so a preview cannot expose the tail of a password.
const SECRET_WORD = String.raw`(?:[^\s"'\\;&|<>()]+|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+`;
const ENV_ASSIGNMENT = new RegExp(String.raw`\b([A-Za-z_][A-Za-z0-9_]*)=${SECRET_WORD}`, "g");
const SECRET_FLAG = new RegExp(String.raw`(^|[\s;&|()])(--(?:password|passwd|token|secret|api-key)(?:=|\s+))${SECRET_WORD}`, "gi");



/** Maximum UTF-8 bytes accepted or returned by a complete credential check. */
export const MAX_SCRUB_BYTES: number = 4 * 1024 * 1024;
/** Use for a derived copy when the full source cannot be inspected. */
export const SCRUB_OMITTED = "[omitted: unable to inspect text]";

const MARKER = /\[REDACTED:[a-z_]+\]/g;
function maskMarkers(text: string): string {
  return text.replace(MARKER, marker => " ".repeat(marker.length));
}

/** Mask markers for matching; a match spanning one must hide its entire tail. */
function replaceUnmarked(text: string, masked: string, pattern: RegExp, replacement: (match: RegExpExecArray, overlapsMarker: boolean) => string): string {
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
  if (!re.test(masked)) return text;
  re.lastIndex = 0;
  const parts: string[] = [];
  const markers = [...text.matchAll(MARKER)].map(match => ({ start: match.index, end: match.index + match[0].length }));
  let marker = 0;
  let kept = 0;
  for (let match = re.exec(masked); match; match = re.exec(masked)) {
    while (marker < markers.length && markers[marker]!.end <= match.index) marker++;
    const end = match.index + match[0].length;
    const overlapsMarker = marker < markers.length && markers[marker]!.start < end;
    if (overlapsMarker) {
      let last = marker;
      while (last + 1 < markers.length && markers[last + 1]!.start < end) last++;
      const tail = masked.slice(markers[last]!.end, end).trimStart();
      if (/^["']?[;,}\])]/.test(tail) || !/[A-Za-z0-9_]/.test(tail)) continue;
    }
    parts.push(text.slice(kept, match.index), replacement(match, overlapsMarker));
    kept = match.index + match[0].length;
  }
  if (!parts.length) return text;
  parts.push(text.slice(kept));
  return parts.join("");
}

/**
 * Inspect the complete input, applying structured redaction before remaining
 * memory credential rules. Throws if input or output exceeds 4 MiB UTF-8,
 * or if inspection fails. A caller must reject the input or omit the entire
 * derived copy on any exception; a prefix is never returned.
 */
export function scrubSecrets(text: string): { text: string; flagged: string[] } {
  if (Buffer.byteLength(text, "utf8") > MAX_SCRUB_BYTES) throw new RangeError("Credential input exceeds 4 MiB");
  const flagged = new Set<string>();
  const original = maskMarkers(text);
  for (const { pattern, id } of SECRET_PATTERNS) if (pattern.test(original)) flagged.add(id);
  for (const match of original.matchAll(ENV_ASSIGNMENT)) {
    if (/(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY)/i.test(match[1]!)) flagged.add("env_secret_value");
  }
  if (new RegExp(SECRET_FLAG.source, SECRET_FLAG.flags).test(original)) flagged.add("cli_secret_value");

  const untailed = replaceSpans(text, MARKER, (match, matches) => {
    const next = text[matches.lastIndex];
    if (!next || /[\s"',;&}\])]/.test(next)) return undefined;
    const inUrl = /:\/\/[^\s/@]*$/.test(text.slice(Math.max(0, match.index - 256), match.index));
    if (inUrl && (next === "@" || text.startsWith(":[REDACTED:url_password]@", matches.lastIndex))) return undefined;
    return { start: match.index, end: tokenEnd(text, matches.lastIndex), value: match[0] };
  });
  let out = redactStructured(untailed);
  if (Buffer.byteLength(out, "utf8") > MAX_SCRUB_BYTES) throw new RangeError("Credential result exceeds 4 MiB");
  // If structured redaction changed anything, its output markers carry the
  // finding IDs. This also handles a value that contained an older marker.
  if (out !== text) for (const match of out.matchAll(MARKER)) flagged.add(match[0].slice(10, -1));
  let masked = maskMarkers(out);
  const apply = (pattern: RegExp, replacement: (match: RegExpExecArray, overlapsMarker: boolean) => string): void => {
    const next = replaceUnmarked(out, masked, pattern, replacement);
    if (next !== out) { out = next; masked = maskMarkers(out); }
  };
  apply(ENV_ASSIGNMENT, (match, overlapsMarker) => {
    const name = match[1]!;
    const value = match[0].slice(name.length + 1).replace(/^(["'])(.*)\1$/, "$2");
    if (!/(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY)/i.test(name)) return out.slice(match.index, match.index + match[0].length);
    if (!overlapsMarker && (VARIABLE_REFERENCE.test(value) || ORDINARY_VALUE.test(value) ||
        (!isCredentialName(name) && /^\d+$/.test(value)))) return match[0];
    flagged.add("env_secret_value");
    return `${name}=[REDACTED:env_secret_value]`;
  });
  apply(SECRET_FLAG, match => {
    flagged.add("cli_secret_value");
    return `${match[1]}${match[2]}[REDACTED:cli_secret_value]`;
  });
  for (const { pattern, id } of SECRET_PATTERNS) {
    const current = out;
    apply(pattern, (match, overlapsMarker) => {
      if (!overlapsMarker && id.endsWith("_assignment")) {
        const separator = match[0].search(/[=:]/);
        const start = stickyEnd(current, WHITE_SPACE, match.index + separator + 1);
        const span = valueSpan(current, start);
        const value = current.slice(span.start, span.end);
        if (VARIABLE_REFERENCE.test(value) || ORDINARY_VALUE.test(value) ||
            (value.endsWith("(") && current[span.next] === ")")) return match[0];
      }
      flagged.add(id);
      return `[REDACTED:${id}]`;
    });
  }
  if (Buffer.byteLength(out, "utf8") > MAX_SCRUB_BYTES) throw new RangeError("Credential result exceeds 4 MiB");
  return { text: out, flagged: [...flagged] };
}
