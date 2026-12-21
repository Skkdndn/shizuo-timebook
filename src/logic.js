export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;
export const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
export const ACTIVE_GRACE_MS = 15_000;

export const DEFAULT_RULE = {
  screenPercent: 100,
  gamePercent: 100,
  minimumSessionMinutes: 0,
  dailyCapMinutes: 0,
};

export function normalizeRule(row = {}) {
  return {
    screenPercent: Number.isFinite(Number(row.screen_percent ?? row.screenPercent))
      ? Number(row.screen_percent ?? row.screenPercent)
      : 100,
    gamePercent: Number.isFinite(Number(row.game_percent ?? row.gamePercent))
      ? Number(row.game_percent ?? row.gamePercent)
      : 100,
    minimumSessionMinutes: Number.isFinite(Number(row.minimum_session_minutes ?? row.minimumSessionMinutes))
      ? Number(row.minimum_session_minutes ?? row.minimumSessionMinutes)
      : 0,
    dailyCapMinutes: Number.isFinite(Number(row.daily_cap_minutes ?? row.dailyCapMinutes))
      ? Number(row.daily_cap_minutes ?? row.dailyCapMinutes)
      : 0,
  };
}

export function sessionEnd(session, now = Date.now()) {
  if (session.ended_at != null) return session.ended_at;
  const heartbeat = Math.max(
    session.started_at,
    session.last_seen_at ?? session.started_at,
  );
  return Math.min(now, heartbeat + ACTIVE_GRACE_MS);
}

export function shanghaiDayKey(epochMs) {
  return new Date(epochMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function nextShanghaiDayStart(epochMs) {
  const shifted = epochMs + SHANGHAI_OFFSET_MS;
  const start = Math.floor(shifted / DAY_MS) * DAY_MS;
  return start + DAY_MS - SHANGHAI_OFFSET_MS;
}

export function periodBounds(period, now = Date.now()) {
  if (period === 'all') return { start: 0, end: now + 1 };
  const shifted = new Date(now + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const dayStart = Date.UTC(year, month, day) - SHANGHAI_OFFSET_MS;
  if (period === 'day') return { start: dayStart, end: dayStart + DAY_MS };
  if (period === 'month') {
    return {
      start: Date.UTC(year, month, 1) - SHANGHAI_OFFSET_MS,
      end: Date.UTC(year, month + 1, 1) - SHANGHAI_OFFSET_MS,
    };
  }
  const weekday = new Date(Date.UTC(year, month, day)).getUTCDay();
  const daysSinceMonday = (weekday + 6) % 7;
  const start = dayStart - daysSinceMonday * DAY_MS;
  return { start, end: start + 7 * DAY_MS };
}

export function ruleFormula(ruleInput) {
  const rule = normalizeRule(ruleInput);
  const cap = rule.dailyCapMinutes ? `，单日最多 ${rule.dailyCapMinutes} 分钟` : '';
  const minimum = rule.minimumSessionMinutes
    ? `，单段至少 ${rule.minimumSessionMinutes} 分钟才计入`
    : '';
  return `每日有效分钟 = max(0, 屏幕时间 × ${rule.screenPercent}% − 游戏时间 × ${rule.gamePercent}%)${cap}${minimum}`;
}

export function calculateEffectiveMinutes(sessions, ruleInput, start, end, now = Date.now()) {
  const rule = normalizeRule(ruleInput);
  const days = new Map();
  const minimumMs = rule.minimumSessionMinutes * MINUTE_MS;

  for (const session of sessions) {
    if (session.kind !== 'screen' && session.kind !== 'game') continue;
    const completeEnd = sessionEnd(session, now);
    const completeDuration = Math.max(0, completeEnd - session.started_at);
    if (completeDuration < minimumMs || completeDuration <= 0) continue;

    let cursor = Math.max(session.started_at, start);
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

  let totalMinutes = 0;
  for (const { screenMs, gameMs } of days.values()) {
    const countedScreen = Math.floor((screenMs * rule.screenPercent) / 100 / MINUTE_MS);
    const deductedGame = Math.floor((gameMs * rule.gamePercent) / 100 / MINUTE_MS);
    let dayMinutes = Math.max(0, countedScreen - deductedGame);
    if (rule.dailyCapMinutes > 0) dayMinutes = Math.min(dayMinutes, rule.dailyCapMinutes);
    totalMinutes += dayMinutes;
  }
  return totalMinutes;
}

export function calculateTotalRawSeconds(sessions, now = Date.now()) {
  return sessions.reduce((total, session) => {
    const end = sessionEnd(session, now);
    return total + Math.max(0, end - session.started_at);
  }, 0);
}

export function formatMinutes(minutes) {
  const safe = Math.max(0, Math.floor(minutes));
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  if (!hours) return `${rest} 分钟`;
  if (!rest) return `${hours} 小时`;
  return `${hours} 小时 ${rest} 分钟`;
}
