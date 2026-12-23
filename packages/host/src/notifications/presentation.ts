import { agentDisplayName } from "../../../herdr/assets/shared/feed.js";
import { cleanNotificationText } from "./action.js";

export function notificationAuthor(name: string | null | undefined, cwd: string): string {
  const label = cleanNotificationText(agentDisplayName(name?.trim(), null, cwd));
  const chars = Array.from(label);
  return chars.length <= 140 ? label : `${chars.slice(0, 139).join("")}…`;
}

export function statusNoticeTitle(author: string): string {
  return `${author} posted a status update`;
}
