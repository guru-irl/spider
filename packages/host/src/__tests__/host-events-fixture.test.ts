import { expect, it } from 'vitest';
import { createHostSessionFixture, createPiEvents, hostUnitPorts } from './fixtures/pi-events';
it('the shared pi events fixture subscribes, emits, and unsubscribes', () => {
  const events = createPiEvents(), seen: unknown[] = [];
  const stop = events.on('fixture', value => seen.push(value));
  events.emit('fixture', 'first'); stop(); events.emit('fixture', 'second');
  expect(seen).toEqual(['first']);
}, 5000);
it('the shared host session fixture records physical intercom entries and can model a drop', async () => {
  const f = createHostSessionFixture({ cwd: '/fixture', sessionId: 'target', sessionFile: '/fixture/session.jsonl' });
  const observed: unknown[] = [];
  f.pi.on('message_end', event => observed.push({ event, entryIds: f.ctx.sessionManager.getEntries().map(entry => entry.id) }));
  const message = { customType: 'intercom_message', content: 'Delivered text', display: false,
    details: { message: { id: 'one' }, intercom: { sessionId: 'target', activationEpoch: 'active' } } };
  const delivered = { entryIds: ['physical-entry-1'], event: {
    type: 'message_end', message: { ...message, role: 'custom', timestamp: expect.any(Number) },
  } };
  f.pi.sendMessage(message); await Promise.resolve();
  expect(f.ctx.sessionManager.getEntries()).toEqual([{ ...message, type: 'custom_message', id: 'physical-entry-1' }]);
  expect(observed).toEqual([delivered]);
  f.setPersistMessages(false); f.pi.sendMessage(message); await Promise.resolve();
  expect(f.sent).toHaveLength(2); expect(f.ctx.sessionManager.getEntries()).toHaveLength(1);
  expect(observed).toEqual([delivered, delivered]);
}, 5000);
it('the host unit broker port never starts a connection', async () => {
  let connected = false;
  await hostUnitPorts.intercomBroker(async () => { connected = true; });
  expect(connected).toBe(false);
}, 5000);
