import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { strictFleetJson } from "./deploy-wire";
import { installedBytes, sha } from "./deploy-site-physical";
import type { SyncGrant } from "./deploy-sync-provision";

// Keep native selection in a clean process. Supply the exact hashed source to
// Node's loader, retaining the module URL for relative native resolution.
const reader = `
  import { createHash } from 'node:crypto';
  import { readFileSync } from 'node:fs';
  import { registerHooks } from 'node:module';
  import { pathToFileURL } from 'node:url';
  const { grant, copies } = JSON.parse(readFileSync(0, 'utf8'));
  const url = pathToFileURL(grant.file).href;
  const source = readFileSync(grant.file);
  if (createHash('sha256').update(source).digest('hex') !== grant.sha256) throw Error('sync-helper-changed');
  const hook = registerHooks({load(id, ctx, next) {
    return id === url ? {format:'module', source, shortCircuit:true} : next(id, ctx);
  }});
  const { loadV14Helper } = await import(url);
  hook.deregister();
  const result = loadV14Helper(grant.options).readV14Streams(copies);
  process.stdout.write(JSON.stringify(result));
`;

export function readPinnedStreams(grant:SyncGrant,copies:readonly string[]):unknown {
  const {nodePath,nodeSha256}=grant.options;
  if (nodePath!==realpathSync(process.execPath) || sha(installedBytes(nodePath,512*1024*1024))!==nodeSha256 ||
      sha(installedBytes(grant.file))!==grant.sha256) throw Error("sync-helper-changed");
  const result=spawnSync(nodePath,["--input-type=module","-e",reader],{
    input:JSON.stringify({grant,copies}),env:{},maxBuffer:64*1024*1024,timeout:120000,killSignal:"SIGKILL",
  });
  if (result.error || result.signal || result.status!==0) throw Error("delivery-reader-failed");
  return strictFleetJson(result.stdout);
}
