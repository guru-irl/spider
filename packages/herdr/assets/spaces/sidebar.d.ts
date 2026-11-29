// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

export const SPACE_SLOT: number;
export const SPACE_ROW: number;
export const SPACES_TOP: number;
export const SPACES_BOTTOM: number;

interface SidebarNode {
  id: string;
  children?: SidebarNode[];
  hidden?: boolean;
  min?: number;
  size?: { px?: number; weight?: number };
}

export function syncSidebar(sidebar: SidebarNode | null, options: {
  collapsed: boolean;
  rows: number;
  viewport?: number;
  lastPx?: number;
  run: (command: string, args: { id: string; px?: number; weight?: number }) => unknown;
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
}): number | undefined;
