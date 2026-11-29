import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cachedLines, foregroundFromBackground, icon, type IconStyle } from "@spider/ui";
import { renderSentBand } from "../input-band/transcript";
import { DECISION_MESSAGE_TYPE } from "./delivery";
import { decisionObject, decisionText } from "./store";

function readDisplayDetails(value: unknown): { title: string; answer: string; note?: string } | undefined {
  try {
    const details = decisionObject(value, "decision");
    const title = decisionText(details.title, "title", { singleLine: true });
    const choice = decisionObject(details.answer, "answer");
    const answer = choice.kind === "custom" ? decisionText(choice.text, "answer")
      : choice.kind === "options" && Array.isArray(choice.labels) && choice.labels.length > 0
        ? choice.labels.map(label => decisionText(label, "answer", { singleLine: true })).join(", ")
        : undefined;
    if (answer === undefined) return undefined;
    const note = details.note === undefined ? undefined : decisionText(details.note, "note");
    return { title, answer, note };
  } catch { return undefined; } // Let Pi paint the original message content.
}

export function registerDecisionAnswerBand(
  pi: Pick<ExtensionAPI, "registerMessageRenderer">,
  options: { iconStyle(): IconStyle; inputBand(): boolean },
): void {
  pi.registerMessageRenderer(DECISION_MESSAGE_TYPE, (message, _renderOptions, theme) => {
    const details = readDisplayDetails(message.details);
    if (!details) return undefined;
    const caret = theme.fg("accent", icon(options.iconStyle(), "decision"));
    const caretWidth = visibleWidth(caret);
    const bandCaret = ` ${caret}`;
    const bandCaretWidth = caretWidth + 1;
    const bg = theme.getBgAnsi("userMessageBg");
    const ink = foregroundFromBackground(bg);
    const band = options.inputBand();
    const titleAndAnswer = theme.fg("dim", `${details.title}:`) + " " + theme.fg("userMessageText", details.answer);
    const content = details.note === undefined ? titleAndAnswer : `${titleAndAnswer}\n${theme.fg("dim", `Note: ${details.note}`)}`;
    return cachedLines(width => {
      if (width <= 0) return [];
      if (band && ink && width >= bandCaretWidth + 6) {
        const rows = wrapTextWithAnsi(content, width - bandCaretWidth - 3).map(line => ` ${line}`);
        return renderSentBand({ width, rows, colors: { bg, ink }, bar: glyph => theme.fg("accent", glyph), caret: bandCaret, osc: false });
      }
      const indent = Math.min(caretWidth + 1, Math.max(0, width - 2));
      return wrapTextWithAnsi(content, width - indent).map((line, i) =>
        truncateToWidth((i === 0 ? `${caret} ` : " ".repeat(indent)) + line, width, ""));
    });
  });
}
