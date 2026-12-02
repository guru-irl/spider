const CREDENTIAL_WORDS = new Set([
  "password", "passwd", "passphrase", "pwd", "pass", "secret", "token", "credential", "credentials", "auth", "cookie", "sig",
]);
const KEY_QUALIFIERS = new Set([
  "api", "access", "secret", "private", "signing", "client", "auth", "account", "master", "encryption", "subscription", "storage", "shared",
]);

export const ASSIGNMENT_MARKER = "[REDACTED:assignment]";

export function isCredentialName(name: string): boolean {
  const lower = name.toLowerCase();
  // DATABASE_URL may contain an entire connection string, not just a password.
  if (lower === "apikey" || lower === "accountkey" || lower === "database_url") return true;
  const words = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[_.-]/);
  const last = words.at(-1)!;
  const previous = words.at(-2) ?? "";
  return CREDENTIAL_WORDS.has(last) ||
    (last === "key" && KEY_QUALIFIERS.has(previous)) ||
    (last === "header" && (previous === "auth" || previous === "authorization"));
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

const CREDENTIAL_TRIGGER = new RegExp(`[=:]|-----BEGIN |--|-p|-u|login|bearer|eyJ|${TOKEN_RULES.map(([prefix]) => prefix).join("|")}`, "i");
const PREFIXED_TOKEN = new RegExp(String.raw`(?<![\w$-])(?:${TOKEN_RULES.map(([prefix, body, kind]) =>
  `(?<${kind}>${prefix}${body})`).join("|")})(?![\w-])`, "g");
const JWT = /(?<![\w$-])eyJ[\w-]+\.[\w-]+\.[\w-]*(?![\w-])/g;
const BARE_BEARER = /(?<![\w-])(bearer[\t ]+)([A-Za-z0-9._~+/=\-]+)/gi;
const URL_PASSWORD = /(?<![\w+.-])([a-z][\w+.-]*:\/\/[^:\s/@?#"'<>\\]*:)[^\s/@?#"'<>\\]+@/gi;
const PEM_MARKER = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----/g;
const BLANK_LINE = /(?:\r?\n|\\n)[\t ]*(?=\r?\n|\\n)/g;
const END_OF_PEM_LINE = /[\t ]*(?=\r?\n|\\(?:r\\)?n|["']|$)/y;
const HEADER = /(?<![\w.-])((?:proxy-)?authorization|x-api-key|api-key|x-auth-token|set-cookie|cookie):[\t ]*/gi;
const AUTH_SCHEME = /(?:Basic|Bearer|Token)(?=[\s"']|$)[\t ]*/iy;
const HEADER_VALUE = /[^\r\n]*/y;
const PAIR = /(?<![\w.-])(?:"([\w.-]+)"|'([\w.-]+)'|([\w.-]+))[\t ]*[=:][\t ]*/g;
const COMMAND = /(?<separator>[;&|\r\n])|(?<!\\)(?<quote>["'])|(?<![\w.-])(?<client>mysql(?:dump|admin)?|mariadb|curl)(?![\w.-])|(?<![\w-])(?:--(?<flag>[\w-]+)(?:=|[\t ]+)[\t ]*|(?<mysql>-p)|(?<curl>-u)[\t ]+)|\blogin[\t ]+\S+[\t ]+password[\t ]+/gi;
const SECRET_FLAG = /(?:password|passwd|secret|token|api-key|apikey)$/i;
const UNQUOTED_VALUE = /[^\s"',;&}\])]+/y;
const EXISTING_MARKER = /\[REDACTED:[a-z_]+\](?![^\s"',;&}\])])/y;

interface Span { start: number; end: number }
interface Replacement extends Span { value: string }

function replaceSpans(text: string, pattern: RegExp, matchSpan: (match: RegExpExecArray, end: number) => Replacement | undefined): string {
  const matches = new RegExp(pattern);
  const parts: string[] = [];
  let kept = 0;
  for (let match = matches.exec(text); match; match = matches.exec(text)) {
    const replacement = matchSpan(match, matches.lastIndex);
    if (!replacement) continue;
    parts.push(text.slice(kept, replacement.start), replacement.value);
    kept = replacement.end;
    matches.lastIndex = kept;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(kept));
  return parts.join("");
}

function stickyEnd(text: string, pattern: RegExp, start: number): number {
  pattern.lastIndex = start;
  return pattern.test(text) ? pattern.lastIndex : start;
}

function closingQuote(text: string, start: number, quote: string, singleLine = false): number {
  let i = start;
  for (; i < text.length && text[i] !== quote; i++) {
    if (singleLine && (text[i] === "\r" || text[i] === "\n")) break;
    if (text[i] === "\\" && i + 1 < text.length) i++;
  }
  return i;
}

function valueSpan(text: string, start: number): Span {
  const quote = text[start];
  if (quote === '"' || quote === "'") {
    return { start: start + 1, end: closingQuote(text, start + 1, quote) };
  }
  const markerEnd = stickyEnd(text, EXISTING_MARKER, start);
  return { start, end: markerEnd > start ? markerEnd : stickyEnd(text, UNQUOTED_VALUE, start) };
}

function hideValue(text: string, span: Span, value: string): Replacement | undefined {
  if (span.start === span.end || /^\[REDACTED:[a-z_]+\]$/.test(text.slice(span.start, span.end))) return undefined;
  return { ...span, value };
}

function redactPrivateKeys(text: string): string {
  if (!text.includes("-----BEGIN ")) return text;
  // Index the last END of each type so absent ENDs never cause a tail search
  // per BEGIN. Successful searches consume disjoint spans.
  const lastEnds = new Map<string, number>();
  const endLines = new Set<number>();
  if (text.includes("-----END ")) {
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
  }
  const blankLines = new RegExp(BLANK_LINE);
  return replaceSpans(text, PEM_MARKER, (match, after) => {
    if (match[1] !== "BEGIN") return undefined;
    const type = match[2]!;
    const endMarker = `-----END ${type}-----`;
    let end: number;
    if ((lastEnds.get(type) ?? -1) >= after) {
      let next = after;
      do {
        next = text.indexOf(endMarker, next);
        end = next + endMarker.length;
        if (endLines.has(next)) break;
        next = end;
      } while (true);
    } else {
      blankLines.lastIndex = after;
      end = blankLines.exec(text)?.index ?? text.length;
    }
    return { start: match.index, end, value: "[REDACTED:private_key_block]" };
  });
}

function redactHeaders(text: string): string {
  return replaceSpans(text, HEADER, (match, after) => {
    const name = match[1]!.toLowerCase();
    const isAuth = name.endsWith("authorization");
    const start = isAuth ? stickyEnd(text, AUTH_SCHEME, after) : after;
    const quote = text[match.index - 1];
    const end = quote === '"' || quote === "'" ? closingQuote(text, start, quote, true) : stickyEnd(text, HEADER_VALUE, start);
    if (start === end) return undefined;
    const kind = isAuth ? "authorization" : name.endsWith("cookie") ? "cookie_header" : "key_header";
    return { start, end, value: `[REDACTED:${kind}]` };
  });
}

function redactCommandValues(text: string): string {
  let client = "";
  let quote = "";
  return replaceSpans(text, COMMAND, (match, after) => {
    const { separator, quote: delimiter, client: executable, flag, mysql, curl } = match.groups!;
    if (delimiter) {
      if (client && (!quote || quote === delimiter)) quote = quote ? "" : delimiter;
      return undefined;
    }
    if (separator || executable) {
      if (!quote) client = executable?.toLowerCase() ?? "";
      return undefined;
    }
    const isUser = (curl && client === "curl") || flag?.toLowerCase() === "user";
    if (!isUser && ((mysql && (!client || client === "curl")) || curl || (flag && !SECRET_FLAG.test(flag)))) return undefined;
    const span = valueSpan(text, after);
    if (isUser) {
      const colon = text.slice(span.start, span.end).indexOf(":");
      if (colon < 0) return undefined;
      span.start += colon + 1;
    }
    const redaction = hideValue(text, span, isUser ? "[REDACTED:cli_password]" : "[REDACTED:cli_secret_value]");
    // Skip both quotes of a replaced value so neither changes command context.
    const wrapper = text[after];
    if (redaction && (wrapper === '"' || wrapper === "'") && text[span.end] === wrapper) {
      return { ...redaction, end: span.end + 1, value: redaction.value + wrapper };
    }
    return redaction;
  });
}

export function redactCredentials(text: string): string {
  if (!CREDENTIAL_TRIGGER.test(text)) return text;
  let out = redactPrivateKeys(text);
  out = redactHeaders(out);
  out = out.replace(URL_PASSWORD, "$1[REDACTED:url_password]@");
  out = redactCommandValues(out);
  out = replaceSpans(out, PAIR, (match, after) => {
    const name = match[1] ?? match[2] ?? match[3]!;
    if (!isCredentialName(name)) return undefined;
    const span = valueSpan(out, after);
    if (/^(?:true|false|null|\$.*|process\.env\..*)$/s.test(out.slice(span.start, span.end))) return undefined;
    return hideValue(out, span, ASSIGNMENT_MARKER);
  });
  return out
    .replace(BARE_BEARER, (full, prefix: string, value: string) =>
      value.length >= 32 || (value.length >= 16 && /[0-9._~+/=\-]/.test(value))
        ? `${prefix}[REDACTED:bearer_auth_token]` : full)
    .replace(JWT, "[REDACTED:jwt]")
    .replace(PREFIXED_TOKEN, (...args: unknown[]) => {
      const groups = args.at(-1) as Record<string, string | undefined>;
      const kind = TOKEN_RULES.find(([, , id]) => groups[id] !== undefined)![2];
      return `[REDACTED:${kind}]`;
    });
}
