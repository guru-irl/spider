// SPDX-License-Identifier: MIT
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function versionedApp(root: string, app: string): Promise<string> {
  const path = join(root, 'versioned-app');
  const quoted = `'${app.replaceAll("'", "'\\''")}'`;
  await writeFile(path, `#!/bin/sh\nif [ "$1" = '--version' ]; then printf '%s\\n' 'herdr-app 0.1.21'; else exec ${quoted} "$@"; fi\n`, { mode: 0o700 });
  return path;
}
