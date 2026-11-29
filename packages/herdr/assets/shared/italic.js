// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

/** TextView supports italic marks on every supported Herdr release. */
export function italicName(TextView, id, name, color) {
  const escaped = String(name).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const view = TextView.html(id, `<i>${escaped}</i>`).selectable(false).scrollable(false).min_w(0).whitespace_nowrap().overflow_hidden();
  return color ? view.text_color(color) : view;
}
