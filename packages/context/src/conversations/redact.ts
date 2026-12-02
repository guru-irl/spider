import { scrubSecrets } from "@spider/memory";

// Cheap necessary conditions for both the shared scanner and the rules below.
const CREDENTIAL_TRIGGER = /sk-|AKIA|gh[pousr]_|github_pat_|npm_|xoxb-|xapp-|ntn_|Bearer|-----BEGIN|eyJ|:\/\/|password|passwd|token|secret|credential|[a-z_-]key|DATABASE_URL/i;
const PRIVATE_KEY = /-----BEGIN\s+((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END\s+\1-----/g;
const JWT = /(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]*(?![\w-])/g;
const ADDITIONAL_TOKEN = /\b(gho_|ghs_|ghr_|github_pat_|npm_)[a-zA-Z0-9_]{10,}\b/g;

const JSON_FIELD = String.raw`(?<json>(?<!\\)"(?=[^"\\]*(?:token|secret|password|passwd|credential|[a-z_-]key))[^"\\]*"\s*:\s*)"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"`;
const URL_PASSWORD = String.raw`(?<scheme>(?<![\w+.-])[a-z][\w+.-]*:\/\/)(?<username>[^:\s/@?#"'<>\\]*):[^\s/@?#"'<>\\]+@`;
const ASSIGNMENT = String.raw`(?<assignment>\b(?:\w*_KEY|\w*CREDENTIAL\w*)[\t ]*=[\t ]*)(?:[^\s"'\\;&|<>()]+|\\[\s\S]|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*')+`;
const STRUCTURED_CREDENTIAL = new RegExp(`${JSON_FIELD}|${URL_PASSWORD}|${ASSIGNMENT}`, "gi");

export function redactCredentials(text: string): string {
  if (!CREDENTIAL_TRIGGER.test(text)) return text;
  const withoutKeys = text.replace(PRIVATE_KEY, "[REDACTED:private_key_block]");

  // Scan around structured credentials. The shared scanner's bare-token
  // matches can otherwise eat JSON delimiters or the host after a password.
  let out = "";
  let start = 0;
  for (const match of withoutKeys.matchAll(STRUCTURED_CREDENTIAL)) {
    out += scrubSecrets(withoutKeys.slice(start, match.index)).text;
    if (match.groups?.json !== undefined) out += `${match.groups.json}"[REDACTED:json_secret_value]"`;
    else if (match.groups?.scheme !== undefined) {
      const username = scrubSecrets(match.groups.username ?? "").text;
      out += `${match.groups.scheme}${username}:[REDACTED:url_password]@`;
    }
    else out += `${match.groups?.assignment}[REDACTED:env_secret_value]`;
    start = match.index + match[0].length;
  }
  out += scrubSecrets(withoutKeys.slice(start)).text;

  return out
    .replace(JWT, "[REDACTED:jwt]")
    .replace(ADDITIONAL_TOKEN, (_match, prefix: string) =>
      prefix === "npm_" ? "[REDACTED:npm_token]" : "[REDACTED:github_token]");
}
