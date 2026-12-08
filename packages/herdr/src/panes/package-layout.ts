// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

export const PANE_PACKAGE_FILES: readonly string[] = Object.freeze([
  'dist/herdr/pane-endpoint.mjs',
  'dist/herdr/remote-runtime.mjs',
  'dist/herdr/viewer-pi.mjs',
  'dist/herdr/viewer.mjs',
  'package.json',
]);

export const PANE_ROAM_RELEASE_LAYOUT: RegExp = /^((\/.+)\/spider-releases\/[a-f0-9]{64})\/node_modules\/@guru-irl\/spider$/;
