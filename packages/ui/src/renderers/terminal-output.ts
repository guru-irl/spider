function visibleSgr(csi: string): string {
  const params = csi.slice(2).split(";");
  const kept: string[] = [];
  for (let i = 0; i < params.length; i++) {
    const part = params[i];
    const code = Number(part.split(":")[0]);
    if (part !== "" && code === 8) continue;
    kept.push(part);
    // Extended colors use semicolon parameters as data, not separate SGR codes.
    if ((code === 38 || code === 48 || code === 58) && !part.includes(":")) {
      const mode = params[i + 1];
      const count = mode === "2" ? 4 : mode === "5" ? 2 : 0;
      if (count && params.length - i - 1 < count) return "";
      for (let j = 0; j < count; j++) kept.push(params[++i]);
    }
  }
  return kept.length ? `\x1b[${kept.join(";")}m` : "";
}

/** Filter output before splitting or clipping it. Incomplete controls are discarded. */
export function terminalOutput(text: string, keepSgr = true): string {
  // Based on the transcript sanitizer's state machine, with an SGR-only allowlist.
  let state: "text" | "escape" | "csi" | "string" | "string-escape" = "text";
  let csi = "";
  let osc = false;
  let output = "";
  let lineStart = 0;
  // Treat CRLF as a single newline before interpreting bare carriage returns.
  for (const char of text.replace(/\r\n/g, "\n")) {
    const code = char.codePointAt(0)!;
    switch (state) {
      case "string":
        if (char === "\x9c" || (osc && char === "\x07")) state = "text";
        else if (char === "\x1b") state = "string-escape";
        break;
      case "string-escape":
        if (char === "\\" || char === "\x9c" || (osc && char === "\x07")) state = "text";
        else if (char !== "\x1b") state = "string";
        break;
      case "csi":
        if (char === "\x1b") { state = "escape"; break; }
        if (code >= 0x40 && code <= 0x7e) {
          if (keepSgr && char === "m" && /^\x1b\[[0-9;:]*$/.test(csi)) output += visibleSgr(csi);
          state = "text";
        } else csi += char;
        break;
      case "escape":
        if (char === "[") { state = "csi"; csi = "\x1b["; }
        else if ("]PX^_".includes(char)) { state = "string"; osc = char === "]"; }
        else if (code >= 0x30 && code <= 0x7e) state = "text";
        else if (char === "\x1b") state = "escape";
        else if (code < 0x20 || code >= 0x7f) {
          state = "text";
          if (char === "\n" || char === "\t" || code > 0x9f) {
            output += char;
            if (char === "\n") lineStart = output.length;
          }
        }
        break;
      case "text":
        if (char === "\x1b") state = "escape";
        else if (char === "\x9b") { state = "csi"; csi = ""; }
        else if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(code)) { state = "string"; osc = code === 0x9d; }
        else if (char === "\r") output = output.slice(0, lineStart);
        else if (char === "\n" || char === "\t" || (code >= 0x20 && !(code >= 0x7f && code <= 0x9f))) {
          output += char;
          if (char === "\n") lineStart = output.length;
        }
        break;
    }
  }
  return output;
}
