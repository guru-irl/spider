import { readFileSync } from "node:fs";
import { Theme } from "@earendil-works/pi-coding-agent";

const shipped = JSON.parse(readFileSync(new URL("../../../../herdr/assets/themes/dracula-plus-glass.json", import.meta.url), "utf8")) as {
  name: string; vars: Record<string, string>; colors: Record<string, string>;
};
const colors = Object.fromEntries(Object.entries(shipped.colors).map(([key, value]) => [key, shipped.vars[value] ?? value]));

export function accentFixtureTheme(): Theme {
  return new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor", { name: shipped.name });
}
