// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

export const SPACE_SLOT = 44;
export const SPACE_ROW = 30;
export const SPACES_TOP = 4;
export const SPACES_BOTTOM = 8;

// The override belongs to Herdr's layout state. Reset it by changing the
// native span, so Herdr drops just that saved size, not the rest of the state.
export function syncSidebar(sidebar, { collapsed, rows, viewport, lastPx, run, storage }) {
  const child = (id) => sidebar?.children?.find(node => node.id === id);
  const lists = child("sidebar-lists");
  const agents = lists?.children?.find(node => node.id === "agents");
  if (!agents || !lists.children.some(node => node.id === "spaces")) return lastPx;
  if (typeof agents.size?.px === "number") run("layout.resize", { id: "agents", weight: 1 });

  const key = "spider.sidebar.rail";
  let saved;
  try { saved = JSON.parse(storage.getItem(key) ?? "null"); } catch {}
  const wasFolded = saved?.folded === true;
  const userHidden = Array.isArray(saved?.userHidden) ? saved.userHidden : [];
  const brand = child("brand"), footer = child("sidebar-footer");
  let chromePx = 0;
  for (const node of [brand, footer]) {
    if (!node) continue;
    const restore = wasFolded && saved.version !== 2 && !userHidden.includes(node.id);
    if (restore && node.hidden) run("layout.show", { id: node.id });
    if (restore || !node.hidden) chromePx += node.size?.px ?? 0;
  }
  const hideAgents = wasFolded ? userHidden.includes("agents") : Boolean(agents.hidden && (saved || !collapsed));
  const hidden = collapsed || hideAgents;
  if (Boolean(agents.hidden) !== hidden) run(hidden ? "layout.hide" : "layout.show", { id: "agents" });
  if (saved?.version !== 2 || wasFolded !== collapsed) {
    storage.setItem(key, JSON.stringify({ version: 2, folded: collapsed, userHidden: hideAgents ? ["agents"] : [] }));
  }

  if (!Number.isFinite(viewport) || viewport <= 0) return lastPx;
  const content = SPACES_TOP + rows * SPACE_ROW + SPACES_BOTTOM + 1;
  // Reserve the same span in both widths, so folding doesn't shift a scrolled list.
  const cap = Math.max(1, Math.floor(viewport - chromePx - (hideAgents ? 0 : agents.min ?? 0)));
  const px = Math.min(content, cap);
  if (lastPx !== px) run("layout.resize", { id: "spaces", px });
  return px;
}
