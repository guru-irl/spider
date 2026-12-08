// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { PANE_REPLY_LIMIT, parsePaneServiceWireReply } from '../../../herdr/src/panes/codec.js';
import { PANE_SERVICE_BUILD_PROBE } from '../../../herdr/src/panes/types.js';
import type { DoctorFailure, DoctorInformation } from '../../../herdr/src/setup/doctor.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { paneEndpointNeedsSetup } from '../../../herdr/src/panes/bootstrap.js';
import { PANE_INSTALLATION_REFUSALS, PaneInstallationCorruptError, PaneInstallationPermissionsError } from './pane-installation.js';
export async function inspectPaneInstallation(machine: string, probe: () => Promise<void>): Promise<{ failures: DoctorFailure[]; warnings?: DoctorFailure[]; information?: DoctorInformation[] }> {
  try { await probe(); return { failures: [] }; }
  catch (error) {
    const code = error instanceof HerdrError ? error.code : '';
    if (code === 'pane-installation-managed') return { failures: [], information: [{ item: 'pane-installation', code, message: error instanceof HerdrError ? error.message : '' }] };
    if (code === 'pane-endpoint-stale') return { failures: [], warnings: [{ item: 'pane-installation', code, message: `Pane endpoint on ${machine} differs from the installed build.`, repair: `rerun spider herdr setup on ${machine}` }] };
    if (error instanceof PaneInstallationCorruptError) return { failures: [{ item: 'pane-installation', code, message: `Pane endpoint on ${machine} has an incorrect digest.`, repair: error.repair }] };
    if (error instanceof PaneInstallationPermissionsError) return { failures: [{ item: 'pane-installation', code, message: `Pane endpoint on ${machine} has writable package permissions.`, repair: error.repair }] };
    if (PANE_INSTALLATION_REFUSALS.includes(code as never)) return { failures: [{ item: 'pane-installation', code, message: `Pane endpoint on ${machine} is unavailable or incompatible.`, repair: paneEndpointNeedsSetup(code) ? `rerun spider herdr setup on ${machine}` : `redeploy spider on ${machine}` }] };
    return { failures: [], warnings: [{ item: 'pane-installation', code: 'pane-endpoint-inspection-unavailable', message: `Pane endpoint on ${machine} could not be inspected; compatibility is unknown.`, repair: `redeploy spider on ${machine}` }] };
  }
}

// This is an existing read-only request: old services answer without the optional field.
function probeService(root: string): Promise<string | undefined> {
  return new Promise(resolve => {
    const socket = connect(join(root, 'service.sock'));
    let bytes = Buffer.alloc(0), done = false;
    const finish = (answer?: string) => { if (done) return; done = true; socket.destroy(); resolve(answer); };
    socket.setTimeout(1500, () => finish());
    socket.on('error', () => finish());
    socket.on('end', () => finish());
    socket.on('connect', () => socket.write(JSON.stringify({ version: 1, op: 'ready-outcome', operationId: PANE_SERVICE_BUILD_PROBE, presentationId: PANE_SERVICE_BUILD_PROBE }) + '\n'));
    socket.on('data', chunk => {
      if (bytes.length + chunk.length > PANE_REPLY_LIMIT) return finish('invalid');
      bytes = Buffer.concat([bytes, chunk]);
      const end = bytes.indexOf(10);
      if (end >= 0) finish(bytes.subarray(0, end).toString('utf8'));
    });
  });
}
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
export async function inspectPaneServiceBuild(root: string, packageRoot: string): Promise<{ failures: DoctorFailure[]; warnings?: DoctorFailure[] }> {
  const answer = await probeService(root);
  if (answer === undefined) return { failures: [] };
  let entrySha256: string | undefined;
  try { const reply = parsePaneServiceWireReply(JSON.parse(answer)); if (reply.kind === 'outcome') entrySha256 = reply.serviceBuild?.entrySha256; } catch { /* Treat an invalid identity as absent. */ }
  const repair = `Use ps -ax -o pid= -o command= to find exactly one process whose entire command is a path ending in /node followed by ${quote(join(packageRoot, 'dist/herdr/cli.mjs'))} panes serve. Check that lsof -nP -a -U -t ${quote(join(root, 'service.sock'))} returns only that PID; only then run kill -TERM PID (SIGTERM). Herdr relaunches the service on demand.`;
  const warning = (code: string, message: string, fix = repair) => ({ failures: [], warnings: [{ item: 'pane-helper', code, message, repair: fix }] });
  if (!entrySha256) return warning('pane-service-build-unknown', 'The pane service predates the build check; it restarts on the next deploy.');
  let installed: string;
  try { installed = createHash('sha256').update(await readFile(join(packageRoot, 'dist/herdr/cli.mjs'))).digest('hex'); }
  catch { return warning('pane-service-build-inspection-unavailable', 'The installed pane service build could not be read.', 'Reinstall spider and rerun doctor.'); }
  return installed === entrySha256 ? { failures: [] } : warning('pane-service-build-stale', 'The running pane service differs from the installed build.');
}
