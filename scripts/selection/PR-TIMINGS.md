# PR timing calibration

`pr-timings.json` contains `[PR console median, selection map span]` in milliseconds for each file. The snapshot uses full-selection PR runs 46375231877, 46368950311, 46367125984, 46364226644, and 46362574642, and selection-map run 46358595972. The snapshot comes from x64 runs with three workers; a refresh needs full-selection ARM runs at the current `prWorkers` on one selection map. The five PR runs had failing tests, and their file durations are observations of those runs, not evidence that the suite passed. Files reported as entirely skipped have no console duration and are not calibrated.

The console duration includes file hooks but excludes import and transform time. The selection-map value is a span between case endpoints from the instrumented recorder, not complete file wall time. The recorder also traces subprocesses. For map spans of at least one second, the median ratio of the PR file median to the recorded span was 0.727 across 595 files. These different runs do not establish why their timings differ. The selector uses 0.73 for files without a per-file calibration and blends each available per-file correction with that overall ratio. A newer map scales the historical component by its new-to-old span ratio, bounded between 0.5 and 2, and supplies the remainder through the overall ratio. The bound preserves a hook contribution when a case span collapses. Missing map entries use the PR median, then the existing fallback durations and median.

The calibration is a snapshot, not a guarantee of later balance. Refresh it when, on a full-selection PR run, the slowest `Test selected group` step is more than 60 seconds above the mean of the five steps. Compare the next full-selection PR's slowest group and group spread with the recorded baseline. Keep the same worker counts and selected files when comparing grouping changes.

## Regenerate

1. Find full-selection PR runs whose selector summary reads `Selection: N of N files`. Choose runs that all use the same selection map. Save each run's `gh run view RUN --json databaseId,headSha,jobs` output as a JSON file.
2. Save the selector and each of the five group logs with `gh run view RUN --job JOB --log`. Name each log `RUN-JOB.log` in one input directory.
3. Download the selection-map artifact with `gh run download RUN -n selection-map`, using the map's run ID. Confirm the map matches the recorded assignments before using it. The generator does not check map ancestry or identity.
4. Run `node scripts/selection/collect-pr-timings.mjs LOG_DIRECTORY RUN_JSON... > observations.json`.
5. Run `node scripts/selection/update-pr-timings.mjs observations.json selection-map.json > pr-timings.json` and review the new file before replacing the checked-in snapshot.

The collector checks full selection counts, group counts, phase counts, and duplicate files. The generator rejects incomplete records and reports the median of available console durations. Neither tool can recover import time or a skipped file's omitted duration.
