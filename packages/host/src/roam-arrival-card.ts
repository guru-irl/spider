import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { intercomTerminalText } from "@spider/intercom/terminal-text";
import { cachedLines, cardDetailIndent, type IconStyle } from "@spider/ui";
import { createHalfBox } from "./input-band/box.js";
import { cardTitleSeparator, renderCardTitle } from "./input-band/card-title.js";
import { renderIntercomPill } from "./intercom-pill.js";

export const ROAM_ARRIVAL_MESSAGE_TYPE = "spider-roam-arrival";

// Match the complete note from relocate/transfer.ts. A path may contain spaces,
// periods, or " in "; take the first separator that starts an absolute path.
const arrivalNote = /^Moved to ([^\p{Cc}\u2028\u2029]+?) in ((?:\/|[A-Za-z]:[\\/]|\\\\)[^\p{Cc}\u2028\u2029]*)\. (Only the session and Spider context moved\. Workspace files stayed on the previous machine\.(?: The destination folder may be empty or contain different files\.)?(?: See the box agent instructions before setting up the workspace\.)?(?: Open questions do not move with you\. Run ask list and post again any question you still need answered\.)?)(?![\s\S])/u;

const MAX_STRUCTURED_ARRIVAL_LENGTH = 4096;

function parseArrival(text: string) {
  if (text.length > MAX_STRUCTURED_ARRIVAL_LENGTH) return undefined;
  const [, machine, folder, explanation] = arrivalNote.exec(text) ?? [];
  if (!machine || machine !== machine.trim() || !folder || !explanation) return undefined;
  return { machine, folder, explanation };
}

function pathTail(path: string, width: number): string {
  if (width <= 0) return "";
  const length = visibleWidth(path);
  return length <= width ? path : `…${sliceByColumn(path, length - width + 1, width - 1, true)}`;
}

export function roamArrivalRenderer(iconStyle: () => IconStyle): MessageRenderer {
  return (message, options, theme) => {
    const text = typeof message.content === "string" ? message.content
      : message.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
    const plain = intercomTerminalText(text);
    const arrival = plain === text ? parseArrival(text) : undefined;
    const style = iconStyle();
    const background = "customMessageBg";
    const dim = (value: string) => theme.fg("dim", value);
    const indent = cardDetailIndent().slice(1);
    const box = createHalfBox(options.outputPad ?? 1, value => theme.bg(background, value), dim, true);
    const heading = renderCardTitle(theme, "spider", arrival ? "moved" : "Arrival note", style,
      { action: "moved", color: "dim", background });
    const lead = arrival ? heading.title + cardTitleSeparator(heading.pill)
      + renderIntercomPill(theme, background, arrival.machine, { name: arrival.machine }) : heading.title;

    box.addChild(cachedLines(width => {
      if (width <= 0) return [];
      const folder = arrival ? pathTail(arrival.folder, width - visibleWidth(lead) - 1) : "";
      const title = truncateToWidth(lead + (folder ? " " + dim(folder) : ""), width, "");
      const prefix = indent.slice(0, width - 1);
      const bodyWidth = width - prefix.length;
      const body = arrival ? wrapTextWithAnsi(arrival.explanation, bodyWidth).map(dim)
        : plain.trim() ? wrapTextWithAnsi(plain, bodyWidth) : [];
      return [title, ...body.map(line => prefix + line)];
    }));
    const renderBox = box.render.bind(box);
    box.render = width => width > 0 ? renderBox(width) : [];
    return box;
  };
}
