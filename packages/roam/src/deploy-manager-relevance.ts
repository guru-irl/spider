export type ManagerPlatform = 'darwin'|'linux';

/** A policy-listed unit is relevant even when it does not use Spider's prefix. */
export function relevantManager(platform:ManagerPlatform,id:string,policy:ReadonlySet<string>):boolean {
  return policy.has(id) || id.startsWith(platform==='darwin'?'com.spider.':'spider-');
}
