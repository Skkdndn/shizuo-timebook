import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY_MS,
  MINUTE_MS,
  calculateEffectiveMinutes,
  formatMinutes,
  normalizeSessionTimes,
  periodBounds,
  ruleFormula,
  shanghaiDayKey,
  shanghaiDayStartFromKey,
} from '../src/logic.js';

const shanghai = (iso) => Date.parse(iso);

function session(kind, start, end, extra = {}) {
  return { kind, started_at: start, ended_at: end, last_seen_at: end, ...extra };
}

test('default rule computes screen time minus game time', () => {
  const screen = session('screen', shanghai('2026-12-21T01:00:00Z'), shanghai('2026-12-21T03:00:00Z'));
  const game = session('game', shanghai('2026-12-21T01:30:00Z'), shanghai('2026-12-21T02:00:00Z'));
  assert.equal(calculateEffectiveMinutes([screen, game], {}, 0, Date.now()), 90);
});

test('custom percentages, minimum duration and daily cap are applied', () => {
  const screen = session('screen', shanghai('2026-12-21T01:00:00Z'), shanghai('2026-12-21T05:00:00Z'));
  const game = session('game', shanghai('2026-12-21T02:00:00Z'), shanghai('2026-12-21T03:00:00Z'));
  const short = session('screen', shanghai('2026-12-21T05:00:00Z'), shanghai('2026-12-21T05:20:00Z'));
  const rule = {
    screenPercent: 150,
    gamePercent: 50,
    minimumSessionMinutes: 30,
    dailyCapMinutes: 200,
  };
  assert.equal(calculateEffectiveMinutes([screen, game, short], rule, 0, Date.now()), 200);
  assert.match(ruleFormula(rule), /150%/);
  assert.match(ruleFormula(rule), /单日最多 200 分钟/);
});

test('a session crossing midnight is split into Shanghai calendar days', () => {
  const start = shanghai('2026-12-21T15:30:00Z');
  const end = start + 60 * MINUTE_MS;
  const crossed = session('screen', start, end);
  const rule = { screenPercent: 100, gamePercent: 100, dailyCapMinutes: 30 };
  assert.equal(calculateEffectiveMinutes([crossed], rule, start - DAY_MS, end + DAY_MS), 60);
});

test('active sessions stop at heartbeat grace and never count until now indefinitely', () => {
  const now = shanghai('2026-12-21T08:00:00Z');
  const start = now - 20 * MINUTE_MS;
  const active = session('screen', start, null, { last_seen_at: now - 10 * MINUTE_MS });
  assert.equal(calculateEffectiveMinutes([active], {}, 0, now, now), 10);
});

test('daily adjustments can increase and decrease one selected date without affecting another', () => {
  const day = shanghai('2026-12-21T01:00:00Z');
  const nextDay = day + DAY_MS;
  const minutes = 45 * MINUTE_MS;
  const sessions = [
    session('screen', day, day + minutes),
    session('screen', nextDay, nextDay + minutes),
  ];
  const key = shanghaiDayKey(day);
  const rangeStart = shanghaiDayStartFromKey(key);
  const rangeEnd = rangeStart + DAY_MS;

  assert.equal(calculateEffectiveMinutes(sessions, {}, rangeStart, rangeEnd, rangeEnd, []), 45);
  assert.equal(calculateEffectiveMinutes(
    sessions, {}, rangeStart, rangeEnd, rangeEnd, [{ day: key, delta_minutes: 30 }],
  ), 75);
  assert.equal(calculateEffectiveMinutes(
    sessions, {}, rangeStart, rangeEnd, rangeEnd, [{ day: key, delta_minutes: -75 }],
  ), 0);
  assert.equal(calculateEffectiveMinutes(
    sessions, {}, rangeStart, rangeEnd, rangeEnd, [{ day: shanghaiDayKey(nextDay), delta_minutes: 30 }],
  ), 45);
});

test('daily adjustments respect the rule cap and cannot make a day negative', () => {
  const day = shanghai('2026-12-21T01:00:00Z');
  const start = day - 8 * 60 * MINUTE_MS;
  const end = start + 2 * DAY_MS;
  const sessions = [session('screen', day, day + 40 * MINUTE_MS)];
  const rule = { screenPercent: 100, gamePercent: 100, dailyCapMinutes: 60 };
  const key = shanghaiDayKey(day);
  assert.equal(calculateEffectiveMinutes(
    sessions, rule, start, end, end, [{ day: key, delta_minutes: 90 }],
  ), 60);
  assert.equal(calculateEffectiveMinutes(
    sessions, rule, start, end, end, [{ day: key, delta_minutes: -90 }],
  ), 0);
});

test('selected date keys round-trip at Shanghai midnight', () => {
  const start = shanghaiDayStartFromKey('2026-12-26');
  assert.equal(new Date(start).toISOString(), '2026-12-25T16:00:00.000Z');
  assert.equal(shanghaiDayKey(start), '2026-12-26');
  assert.equal(Number.isNaN(shanghaiDayStartFromKey('2026-02-30')), true);
});

test('Shanghai week and month bounds are stable', () => {
  const now = shanghai('2026-12-21T04:00:00Z');
  const week = periodBounds('week', now);
  const month = periodBounds('month', now);
  assert.equal(new Date(week.start).toISOString(), '2026-12-20T16:00:00.000Z');
  assert.equal(new Date(week.end).toISOString(), '2026-12-27T16:00:00.000Z');
  assert.equal(new Date(month.start).toISOString(), '2026-11-30T16:00:00.000Z');
  assert.equal(new Date(month.end).toISOString(), '2026-12-31T16:00:00.000Z');
});

test('formatting produces readable Chinese durations', () => {
  assert.equal(formatMinutes(0), '0 分钟');
  assert.equal(formatMinutes(59), '59 分钟');
  assert.equal(formatMinutes(60), '1 小时');
  assert.equal(formatMinutes(347), '5 小时 47 分钟');
});

test('session edits accept an earlier start and later end within the same day', () => {
  const now = shanghai('2026-12-26T12:00:00Z');
  const result = normalizeSessionTimes({
    startedAt: shanghai('2026-12-26T01:15:00Z'),
    endedAt: shanghai('2026-12-26T03:45:00Z'),
  }, { now });
  assert.equal(result.error, null);
  assert.equal(result.startedAt, shanghai('2026-12-26T01:15:00Z'));
  assert.equal(result.endedAt, shanghai('2026-12-26T03:45:00Z'));
});

test('session edits reject reversed, future, missing or overlong ranges', () => {
  const now = shanghai('2026-12-26T12:00:00Z');
  const start = shanghai('2026-12-26T01:00:00Z');
  assert.match(normalizeSessionTimes({ startedAt: start, endedAt: start }, { now }).error, /晚于/);
  assert.match(normalizeSessionTimes({ startedAt: start, endedAt: now + 2 * MINUTE_MS }, { now }).error, /晚于现在/);
  assert.match(normalizeSessionTimes({ startedAt: start }, { now }).error, /结束时间不正确/);
  assert.match(normalizeSessionTimes({
    startedAt: now - 8 * DAY_MS,
    endedAt: now - 30 * MINUTE_MS,
  }, { now }).error, /7 天/);
});

test('an ongoing segment only changes its start time', () => {
  const now = shanghai('2026-12-26T12:00:00Z');
  const result = normalizeSessionTimes({
    startedAt: now - 30 * MINUTE_MS,
    endedAt: now + 10 * MINUTE_MS,
  }, { active: true, now });
  assert.equal(result.error, null);
  assert.equal(result.startedAt, now - 30 * MINUTE_MS);
  assert.equal(result.endedAt, null);
  assert.match(normalizeSessionTimes({
    startedAt: now - 8 * DAY_MS,
    endedAt: null,
  }, { active: true, now }).error, /7 天/);
});
