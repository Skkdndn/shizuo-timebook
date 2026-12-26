import { MAX_SESSION_DURATION_MS } from './logic.js';

export const MAX_DESKTOP_SYNC_SESSIONS = 5000;
export const DESKTOP_SESSION_ID = /^desktop-[A-Za-z0-9-]{8,90}-\d{1,3}$/;

function cleanNote(value) {
  return String(value ?? '').trim().replaceAll('\u0000', '').slice(0, 300);
}

export function normalizeDesktopSession(value, now = Date.now()) {
  if (!value || typeof value !== 'object') return { error: '桌面计时记录格式不正确' };
  const id = String(value.id ?? '');
  if (!DESKTOP_SESSION_ID.test(id)) return { error: '桌面计时记录编号不正确' };
  if (!['screen', 'game'].includes(value.kind)) return { error: '桌面计时类型不正确' };
  const startedAt = Number(value.startedAt);
  const endedAt = Number(value.endedAt);
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt)) {
    return { error: '桌面计时时间不正确' };
  }
  if (startedAt <= 0 || startedAt > now + 60_000) return { error: '桌面计时开始时间不正确' };
  if (endedAt < startedAt) return { error: '桌面计时结束时间早于开始时间' };
  if (endedAt > now + 60_000) return { error: '桌面计时结束时间晚于现在' };
  if (endedAt - startedAt > MAX_SESSION_DURATION_MS) return { error: '桌面单段计时不能超过 7 天' };
  return {
    session: {
      id,
      kind: value.kind,
      startedAt,
      endedAt,
      lastSeenAt: endedAt,
      note: cleanNote(value.note),
      source: 'manual',
    },
  };
}

export function desktopSessionChanged(existing, incoming) {
  if (!existing) return true;
  return existing.kind !== incoming.kind
    || Number(existing.started_at) !== incoming.startedAt
    || Number(existing.ended_at) !== incoming.endedAt
    || Number(existing.last_seen_at) !== incoming.lastSeenAt
    || String(existing.note ?? '') !== incoming.note
    || existing.source !== incoming.source;
}
