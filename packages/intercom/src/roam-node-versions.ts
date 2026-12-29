/** The oldest tested release of each supported major. Later releases of the same major count too:
 * Node ships security updates every few weeks, and an update must not cut the link between machines. */
const OLDEST_TESTED: readonly (readonly [number, number, number])[] = [[22, 23, 4], [26, 4, 0]];

/** The broker catalog and box inventory must accept the same releases. */
export function supportsRoamNode(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return OLDEST_TESTED.some(oldest => major === oldest[0] && (minor > oldest[1] || minor === oldest[1] && patch >= oldest[2]));
}
