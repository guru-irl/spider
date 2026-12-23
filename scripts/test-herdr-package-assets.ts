// Files required for the finished Herdr mods and space-icon views.
export const herdrPackageAssets: string[] = [
  ...["agents", "spaces", "pane", "tabs", "chrome", "menu", "new-menu"].flatMap(name => [`packages/herdr/assets/mods/spider-${name}/main.js`, `packages/herdr/assets/mods/spider-${name}/mod.json`]),
  "packages/herdr/assets/space-icons/main.js",
  "packages/herdr/assets/space-icons/mod.json",
  "packages/herdr/assets/space-icons/LICENSE-LUCIDE.txt",
  "packages/herdr/assets/shared/pane-service-state.js",
];
