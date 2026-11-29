# Resume a Pi session by name

This optional patch is for Pi 1.5.2. Installing or updating Spider does not apply it. Stock Pi opens a picker for `--resume` and treats a following word as a prompt.

From a Spider checkout, set `dist` to the `dist` directory of the Pi installation you run. For a global npm install:

```sh
dist="$(npm root -g)/@earendil-works/pi-coding-agent/dist"
python3 scripts/patch-pi-resume-by-name.py --check --root "$dist"
```

If the check reports `NOT FOUND`, stop. The patch does not recognize that installation. Otherwise, stop Pi and apply the patch with a new backup directory:

```sh
backup="$HOME/pi-resume-backup-$(date +%Y%m%d-%H%M%S)"
python3 scripts/patch-pi-resume-by-name.py --root "$dist" --backup-dir "$backup"
```

Run `pi --resume "Session name"` or `pi -r "Session name"`. Pi looks for an exact display name, ignoring case. One match in the current folder wins. If there are no matches in the current folder, Pi opens a unique match elsewhere in the configured session store.

If the name is missing or ambiguous, the picker opens with the name in its search box. You can edit the search or press Tab to include other folders. Pi does not submit the name as a prompt. Plain `pi --resume` still opens the unfiltered picker. To pass an explicit prompt, put it after `--`, as in `pi --resume "Session name" -- "Continue the review"`. Use the picker for names that start with `-` or `@`.

To undo the patch on the same Pi installation, stop Pi and restore the backed-up files with `cp -Rp "$backup/." "$dist/"`. Do not copy the backup into a newer version. After updating Pi, run `--check` again before applying the patch.
