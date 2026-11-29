// SPDX-License-Identifier: MIT
import { afterEach, expect, it, vi } from 'vitest';
import { mountedFixture } from './herdr-wiring-fixture.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('publishes the initial and latest accent on the owning terminal only', async () => {
  const f = await mountedFixture();
  try {
    const { sessionId, terminal } = f.owner!;
    const label = async () => (await f.h.hc.get(terminal.address)).labels['spider.session-accent'];
    expect(await label()).toBe(`${sessionId}:#82aaff`);
    await f.mount.publishSessionAccent!(sessionId, '#bd93f9');
    expect(await label()).toBe(`${sessionId}:#bd93f9`);
    await f.mount.publishSessionAccent!('different-session', '#ff5555');
    expect(await label()).toBe(`${sessionId}:#bd93f9`);
    await f.mount.publishSessionAccent!(sessionId, '#82aaff');
    expect(await label()).toBe(`${sessionId}:#82aaff`);
  } finally { await f.close(); }
});
