import { readV14Readiness, readV14Stream, readV14Statuses } from "../../packages/roam/src/deploy-v14-streams.ts";
import { captureV14Selection, configureV14Native, verifyV14Native } from "./v14-neutral-loader.mjs";
import { checkV14Cohort, checkV14Handler, classifyV14Changes, readV14Health, runV14Sync } from "./v14-sync-entry.mjs";

/** The caller authenticates the policy and installed-tree pin before passing them here. */
export function loadV14Helper(options) {
  const { machine } = options;
  const context = configureV14Native(options), peers = new Set(context.installedBuilds.map(site => site.machine));
  function invoke(fn, args) {
    verifyV14Native();
    try { return fn(...args); } finally { captureV14Selection(); }
  }
  return Object.freeze({
    async runV14Sync(...args) {
      verifyV14Native();
      if (!Array.isArray(args[1]) || args[1].some(machine => !peers.has(machine))) throw new Error("v14-peer-pin-required");
      try { return await runV14Sync(...args); } finally { captureV14Selection(); }
    },
    readV14Health: (root, hub) => invoke(readV14Health, [root, machine, hub]),
    readV14Readiness: (files, journal) => invoke(() => readV14Readiness(files, machine, journal), []),
    readV14Statuses: (files, windows) => invoke(() => {
      if (windows.length !== peers.size - 1 || windows.some(row => !peers.has(row.machine))) throw new Error("v14-peer-pin-required");
      return readV14Statuses(files, machine, windows);
    }, []),
    readV14Streams: files => invoke(() => files.map(file => readV14Stream(file, machine)), []),
    checkV14Cohort: (...args) => invoke(checkV14Cohort, args),
    checkV14Handler: (...args) => invoke(checkV14Handler, args),
    classifyV14Changes: (...args) => invoke(classifyV14Changes, args),
  });
}
