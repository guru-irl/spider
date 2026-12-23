// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
const LIFETIME_MS = 7 * 86400000;
const SOUND_RECENCY_MS = 15000;

/** The built-in Herdr sound for one intentional occurrence. */
export function notificationSound(urgency) { return urgency === 'low' ? 'done' : 'blocked'; }

/** Carry the producer heartbeat with each occurrence for both sound consumers. */
export function soundNotifications(feeds, now) {
  const items = new Map();
  for (const feed of [...feeds].sort((a, b) => b.updatedAt - a.updatedAt)) for (const notice of feed.notifications ?? []) {
    if (notice.kind !== 'intentional') continue;
    const age = feed.updatedAt - notice.createdAt;
    if (!Number.isFinite(age)) continue;
    const key = `intentional:${feed.sessionId}:${notice.id}`;
    if (!items.has(key)) items.set(key, { ...notice, key, feedUpdatedAt: feed.updatedAt, expiresAt: now + LIFETIME_MS - Math.max(0, age) });
  }
  return [...items.values()];
}

/** Observe once, including while muted; initial history is always silent. */
function observeArrivals(notices, previous, now, mountedAt) {
  const valid = previous && Number.isFinite(previous.baselineAt) && previous.baselineAt <= now && Array.isArray(previous.observed);
  const baselineAt = valid ? previous.baselineAt : now;
  const seen = new Map();
  if (valid) for (const entry of previous.observed) {
    if (entry && typeof entry.token === 'string' && entry.token && Number.isFinite(entry.createdAt)
      && entry.createdAt <= now && now - entry.createdAt < LIFETIME_MS) seen.set(entry.token, entry.createdAt);
  }
  const arrivals = [];
  for (const notice of notices) {
    if (notice?.kind !== 'intentional' || typeof notice.key !== 'string' || !notice.key
      || !['attention', 'urgent', 'low'].includes(notice.urgency) || !Number.isFinite(notice.createdAt)
      || !Number.isFinite(notice.feedUpdatedAt) || seen.has(notice.key)) continue;
    const age = notice.feedUpdatedAt - notice.createdAt;
    if (age < 0 || age >= LIFETIME_MS) continue;
    const localCreatedAt = now - age;
    seen.set(notice.key, localCreatedAt);
    if (valid && localCreatedAt >= baselineAt && localCreatedAt >= mountedAt && age <= SOUND_RECENCY_MS) arrivals.push(notice);
  }
  return { state: { baselineAt, observed: [...seen].map(([token, createdAt]) => ({ token, createdAt })) }, arrivals };
}

export function observeNotificationSounds(notices, previous, enabled, now, mountedAt = -Infinity) {
  const { state, arrivals } = observeArrivals(notices, previous, now, mountedAt);
  return { state, sounds: enabled ? arrivals.map(notice => notificationSound(notice.urgency)) : [] };
}

/** Both views claim a new decision or report before displaying it. Never replay old feed history. */
export function createDecisionToasts({ shared, setShared, notify, report }) {
  const key = 'spider.notifications.toasted';
  const mountedAt = Date.now();
  let ready = false;
  return {
    observe(snapshot) {
      if (snapshot.errors.some(error => error.source === 'sessions')) return;
      try {
        const now = Date.now();
        const notices = soundNotifications(snapshot.feeds, now).filter(n => n.source === 'decision' || n.source === 'status');
        const saved = shared(key);
        // Observe the first snapshot but don't replay its history. If another view
        // is already serving notices, don't claim its first arrivals from here.
        if (!ready && saved) { ready = true; return; }
        const { state, arrivals } = observeArrivals(notices, saved, now, mountedAt);
        if (JSON.stringify(saved) !== JSON.stringify(state)) setShared(key, state);
        if (ready) for (const notice of arrivals) {
          notify({ title: notice.title, ...(notice.body ? { body: notice.body } : {}), level: notice.source === 'decision' ? 'warning' : 'info' });
        }
        ready = true;
      } catch { report('Decision and status toasts are unavailable'); }
    },
  };
}

/** Each Agents mount ignores its initial history and claims later arrivals synchronously. */
export function createNotificationSound({ shared, setShared, playSound, props, report }) {
  const key = 'spider.notifications.sounded';
  const problem = message => {
    try { setShared('spider.notifications.soundProblem', { at: Date.now(), message }); } catch { /* The sidebar still reports the failure. */ }
    report(message);
  };
  let history = null, mountedAt = Date.now();
  return {
    observe(snapshot) {
      if (snapshot.errors.some(error => error.source === 'sessions')) return;
      try {
        const now = Date.now(), notices = soundNotifications(snapshot.feeds, now);
        if (!history) {
          history = new Set(notices.map(notice => notice.key));
          if (!shared(key)) setShared(key, { baselineAt: now, observed: [] });
          return;
        }
        const config = props()?.notifications;
        const enabled = config === undefined ? true : config && typeof config === 'object' && !Array.isArray(config) && typeof config.sound === 'boolean' ? config.sound : null;
        if (enabled === null) problem('Invalid notification sound setting');
        const saved = shared(key);
        const result = observeNotificationSounds(notices.filter(notice => !history.has(notice.key)), saved, enabled === true, now, mountedAt);
        if (JSON.stringify(saved) !== JSON.stringify(result.state)) setShared(key, result.state);
        const sound = result.sounds.includes('blocked') ? 'blocked' : result.sounds[0];
        if (sound) {
          try { playSound(sound); } catch { problem('Notification sound unavailable'); }
        }
      } catch { problem('Notification sound unavailable'); }
    },
  };
}
