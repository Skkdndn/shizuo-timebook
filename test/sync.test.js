import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopSessionChanged, normalizeDesktopSession } from '../src/sync.js';

const NOW = Date.parse('2026-12-26T16:00:00Z');
const RECORD_ID = 'desktop-fe092dc7871554df0339d599b2fc0d5c-0';

test('desktop sync accepts completed screen segments and bounds notes', () => {
  const result = normalizeDesktopSession({
    id: RECORD_ID,
    kind: 'screen',
    startedAt: NOW - 90 * 60_000,
    endedAt: NOW - 30_000,
    note: `  阅读\u0000${'x'.repeat(400)}  `,
  }, NOW);
  assert.equal(result.error, undefined);
  assert.equal(result.session.source, 'manual');
  assert.equal(result.session.note.length, 300);
  assert.equal(result.session.note.includes('\u0000'), false);
  assert.equal(result.session.endedAt, result.session.lastSeenAt);
});

test('desktop sync rejects foreign ids, future ends and overlong segments', () => {
  const base = { kind: 'screen', startedAt: NOW - 60_000, endedAt: NOW };
  assert.match(normalizeDesktopSession({ ...base, id: 'other-session-0' }, NOW).error, /编号/);
  assert.match(normalizeDesktopSession({ ...base, id: RECORD_ID, endedAt: NOW + 120_000 }, NOW).error, /晚于现在/);
  assert.match(normalizeDesktopSession({ ...base, id: RECORD_ID, startedAt: NOW - 8 * 86_400_000 }, NOW).error, /7 天/);
  assert.match(normalizeDesktopSession({ ...base, id: RECORD_ID, endedAt: NOW - 120_000 }, NOW).error, /早于/);
});

test('only a changed active tail or edited segment is uploaded again', () => {
  const normalized = normalizeDesktopSession({
    id: RECORD_ID,
    kind: 'screen',
    startedAt: NOW - 60_000,
    endedAt: NOW,
    note: '',
  }, NOW).session;
  const existing = {
    kind: 'screen',
    started_at: normalized.startedAt,
    ended_at: normalized.endedAt,
    last_seen_at: normalized.lastSeenAt,
    note: '',
    source: 'manual',
  };
  assert.equal(desktopSessionChanged(existing, normalized), false);
  assert.equal(desktopSessionChanged(existing, { ...normalized, endedAt: NOW + 15_000, lastSeenAt: NOW + 15_000 }), true);
  assert.equal(desktopSessionChanged({ ...existing, note: '网页上补写的备注' }, normalized), true);
  assert.equal(desktopSessionChanged(existing, { ...normalized, startedAt: normalized.startedAt - 60_000 }), true);
});
