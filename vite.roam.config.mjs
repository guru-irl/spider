import { defineConfig } from "vite";
import { builtinModules } from "node:module";
import entries from "./scripts/roam-entries.json" with { type: "json" };
import { isExactBoxPiPin, pruneOrphanChunksPlugin } from "./scripts/build-id.mjs";
import { forbiddenRoamDependency } from "./scripts/check-roam-bundle.mjs";
import manifest from "./package.json" with { type: "json" };
import { archiveMaps, sourcemap } from "./scripts/selection/build-maps.mjs";

const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const native = ["better-sqlite3", "sqlite-vec"];
const piPin = manifest.devDependencies?.["@earendil-works/pi-coding-agent"];

export default defineConfig(({ mode }) => {
  if (!Object.hasOwn(entries, mode)) throw new Error("Unknown roaming build entry");
  if (!isExactBoxPiPin(piPin)) throw new Error("The roaming build requires an exact pi pin (x.y.z) in devDependencies");
  const entry = entries[mode];
  return {
    define: {
      "import.meta.spiderIntercomBrokerRelative": JSON.stringify("../intercom/broker.mjs"),
      "import.meta.spiderBoxPiPin": JSON.stringify(`spider-box-pi-pin:${piPin}`),
    },
    plugins: [{
      name: "roam-dependency-boundary",
      enforce: "pre",
      resolveId(source, importer) {
        if (source.startsWith("@earendil-works/pi-")) throw new Error(`Roaming cannot import pi packages: ${source} from ${importer}`);
        if (forbiddenRoamDependency(source)) throw new Error(`Roaming cannot import ${source} from ${importer}`);
      },
    }, pruneOrphanChunksPlugin(), ...archiveMaps('roam')],
    ssr: { target: "node", noExternal: true },
    build: {
      target: "node22", outDir: "dist/roam", emptyOutDir: mode === "cli",
      minify: false, sourcemap, ssr: entry,
      rollupOptions: {
        external: id => builtins.has(id) || native.some(name => id === name || id.startsWith(`${name}/`)) ||
          mode === "cli" && (id === "./cli-main.mjs" || id === "./intercom-helper.mjs"),
        output: {
          format: "es", entryFileNames: `${mode}.mjs`, codeSplitting: false,
          banner: "#!/usr/bin/env node",
        },
      },
    },
  };
});
