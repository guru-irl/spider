import { SPACE_ICON_CATALOG } from './catalog.js';

type IconCatalog = typeof SPACE_ICON_CATALOG;
type Spaces = readonly { id: string }[];
type Machines = readonly { name: string | null; layout: string }[];
export const GRID_COLUMNS: 8;
export function filterSpaceIcons(catalog: IconCatalog, query: string): IconCatalog;
export function moveGridIndex(current: number, key: 'left' | 'right' | 'up' | 'down', total: number, columns?: number): number;
export function pruneSpaceIcons(currentMap: unknown, spaces: Spaces, machines: Machines, validIds: ReadonlySet<string>): Record<string, string>;
export function applySpaceIconSelection(currentMap: unknown, spaceId: string, iconId: string | null, spaces: Spaces, machines: Machines, validIds: ReadonlySet<string>): Record<string, string>;
