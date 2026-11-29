import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function verifyRegistryShrinkwrap(name, version, {
  request = fetch, signal = AbortSignal.timeout(120_000), pollInterval = 5_000,
} = {}) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  let lastRead = 'no registry response';
  while (!signal.aborted) {
    try {
      const response = await request(url, {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
        cache: 'no-cache',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (response.ok) {
        const flag = (await response.json())?.versions?.[version]?._hasShrinkwrap;
        if (flag === true && !signal.aborted) return;
        lastRead = flag === false ? '_hasShrinkwrap was false' : 'no usable _hasShrinkwrap flag';
      } else {
        lastRead = `HTTP ${response.status}`;
        await response.body?.cancel();
      }
    } catch {
      if (!signal.aborted) lastRead = 'registry request or JSON read failed';
    }
    try {
      await delay(pollInterval, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  throw new Error(`npm did not confirm _hasShrinkwrap: true for ${name}@${version} (${lastRead}). Did not move latest. Inspect npm's dist-tags (especially on a first release), and deprecate this version if the flag is absent or false. Do not retry npm publish for this version.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name, version] = process.argv.slice(2);
  if (!name || !version) throw new Error('Usage: verify-registry-shrinkwrap.mjs <package> <version>');
  try {
    await verifyRegistryShrinkwrap(name, version);
    console.log(`npm advertises _hasShrinkwrap: true for ${name}@${version}`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
