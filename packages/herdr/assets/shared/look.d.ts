export function identityPill(name: string, theme: Record<string, string>, session?: { labels?: Readonly<Record<string, string>>; sessionId?: string }): { background: string; text: string } | null;
export function assignSpaceIdentities(spaces: readonly { id: string; name: string }[]): Map<string, { shape: string }>;
export function threadKeylines(div: () => any, lines: string[], height?: number, options?: { start?: number; x?: number; first?: number }): any[];
export const SPACE_ICON_IDS: ReadonlySet<string>;
export function customSpaceIcon(spaceId: string, customIcons?: unknown): string | null;
export function spaceIconPath(spaceId: string, identities: ReadonlyMap<string, { shape: string }>, customIcons?: unknown, options?: { fallbackMod?: string }): string;
