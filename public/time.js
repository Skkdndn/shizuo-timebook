export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;
export const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
export const ACTIVE_GRACE_MS = 15_000;

export function sessionEnd(session, now = Date.now()) {
  if (session.endedAt != null) return session.endedAt;
  const heartbeat = Math.max(session.startedAt, session.lastSeenAt ?? session.startedAt);
  return Math.min(now, heartbeat + ACTIVE_GRACE_MS);
}

export function shanghaiDayKey(epochMs) {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function shanghaiDayStartFromKey(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) return Number.NaN;
  const start = Date.parse(`${day}T00:00:00+08:00`);
  return Number.isFinite(start) && shanghaiDayKey(start) === day ? start : Number.NaN;
}

export function nextShanghaiDayStart(epochMs) {
  const shifted = epochMs + SHANGHAI_OFFSET_MS;
  const start = Math.floor(shifted / DAY_MS) * DAY_MS;
  return start + DAY_MS - SHANGHAI_OFFSET_MS;
}

export function shanghaiDayStart(epochMs) {
  const shifted = epochMs + SHANGHAI_OFFSET_MS;
  return Math.floor(shifted / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

export function periodBounds(period, now = Date.now()) {
  if (period === 'all') return { start: 0, end: now + 1 };
  const shifted = new Date(now + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const dayStart = Date.UTC(year, month, day) - SHANGHAI_OFFSET_MS;
  if (period === 'day') return { start: dayStart, end: dayStart + DAY_MS };
  if (period === 'week') {
    const weekday = new Date(Date.UTC(year, month, day)).getUTCDay();
    const start = dayStart - ((weekday + 6) % 7) * DAY_MS;
    return { start, end: start + 7 * DAY_MS };
  }
  return {
    start: Date.UTC(year, month, 1) - SHANGHAI_OFFSET_MS,
    end: Date.UTC(year, month + 1, 1) - SHANGHAI_OFFSET_MS,
  };
}

export function effectiveMinutes(sessions, rule, start, end, now = Date.now(), adjustments = []) {
  const days = new Map();
  const minimumMs = (rule.minimumSessionMinutes ?? 0) * MINUTE_MS;
  for (const session of sessions) {
    if (session.kind !== 'screen' && session.kind !== 'game') continue;
    const completeEnd = sessionEnd(session, now);
    const duration = Math.max(0, completeEnd - session.startedAt);
    if (duration <= 0 || duration < minimumMs) continue;
    let cursor = Math.max(session.startedAt, start);
    const clippedEnd = Math.min(completeEnd, end);
    while (cursor < clippedEnd) {
      const boundary = Math.min(nextShanghaiDayStart(cursor), clippedEnd);
      const key = shanghaiDayKey(cursor);
      const bucket = days.get(key) ?? { screenMs: 0, gameMs: 0 };
      if (session.kind === 'screen') bucket.screenMs += boundary - cursor;
      else bucket.gameMs += boundary - cursor;
      days.set(key, bucket);
      cursor = boundary;
    }
  }
  const deltaByDay = new Map();
  for (const adjustment of adjustments ?? []) {
    const day = String(adjustment.day ?? '');
    const delta = Number(adjustment.delta_minutes ?? adjustment.deltaMinutes ?? 0);
    const dayStart = shanghaiDayStartFromKey(day);
    if (!Number.isInteger(delta) || !Number.isFinite(dayStart)) continue;
    if (dayStart + DAY_MS <= start || dayStart >= end) continue;
    deltaByDay.set(day, (deltaByDay.get(day) ?? 0) + delta);
    if (!days.has(day)) days.set(day, { screenMs: 0, gameMs: 0 });
  }
  let total = 0;
  for (const [dayKey, { screenMs, gameMs }] of days) {
    const screen = Math.floor((screenMs * (rule.screenPercent ?? 100)) / 100 / MINUTE_MS);
    const game = Math.floor((gameMs * (rule.gamePercent ?? 100)) / 100 / MINUTE_MS);
    let daily = Math.max(0, screen - game);
    if (rule.dailyCapMinutes > 0) daily = Math.min(daily, rule.dailyCapMinutes);
    if (deltaByDay.has(dayKey)) {
      const limit = rule.dailyCapMinutes > 0 ? rule.dailyCapMinutes : 1440;
      daily = Math.min(Math.max(0, daily + deltaByDay.get(dayKey)), limit);
    }
    total += daily;
  }
  return total;
}

export function formatMinutes(minutes) {
  const value = Math.max(0, Math.floor(minutes));
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  if (!hours) return `${rest} 分钟`;
  if (!rest) return `${hours} 小时`;
  return `${hours} 小时 ${rest} 分钟`;
}

export function formatDuration(start, end) {
  const minutes = Math.max(0, Math.floor((end - start) / MINUTE_MS));
  return formatMinutes(minutes);
}

export function ruleFormula(rule) {
  const cap = rule.dailyCapMinutes ? `，单日最多 ${rule.dailyCapMinutes} 分钟` : '';
  const minimum = rule.minimumSessionMinutes
    ? `，单段至少 ${rule.minimumSessionMinutes} 分钟才计入`
    : '';
  return `每日有效分钟 = max(0, 屏幕时间 × ${rule.screenPercent}% − 游戏时间 × ${rule.gamePercent}%)${cap}${minimum}`;
}
