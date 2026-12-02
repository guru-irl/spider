import { configStateRoot, configValues, type ConfigProject } from "./control.js";

/** Build a config reloader: reload() re-reads the merged (flat dotted-key) config and hands it
 *  to `apply` to re-apply live toggles. Restart-flagged fields (embedding model/dim) are not
 *  hot-applied by the caller. Only a project provider re-resolves on reload. */
export function makeConfigReloader(project: ConfigProject | (() => ConfigProject), apply: (merged: unknown) => void): { reload(): void } {
	const localRoot = typeof project === "function" ? undefined : configStateRoot(project);
	return {
		reload(): void {
			const merged = configValues(typeof project === "function" ? project() : project, localRoot).config;
			apply(merged);
		},
	};
}
