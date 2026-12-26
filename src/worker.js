import {
  ACTIVE_GRACE_MS,
  DAY_MS,
  MAX_SESSION_DURATION_MS,
  calculateEffectiveMinutes,
  normalizeRule,
  normalizeSessionTimes,
  periodBounds,
  ruleFormula,
  shanghaiDayKey,
  shanghaiDayStartFromKey,
} from './logic.js';
import {
  DESKTOP_SESSION_ID,
  MAX_DESKTOP_SYNC_SESSIONS,
  desktopSessionChanged,
  normalizeDesktopSession,
} from './sync.js';

const SESSION_TTL_MS = 30 * DAY_MS;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const MAX_NOTE_LENGTH = 300;
const encoder = new TextEncoder();
const SHENZHEN_WEATHER_URL = 'https://api.open-meteo.com/v1/forecast'
  + '?latitude=22.5431&longitude=114.0579'
  + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,is_day,weather_code,wind_speed_10m'
  + '&daily=temperature_2m_max,temperature_2m_min'
  + '&timezone=Asia%2FShanghai&forecast_days=1';

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

function fail(status, error) {
  return json({ error }, status);
}

function bytesToBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function base64UrlToBytes(value) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return base64ToBytes(padded);
}

async function sha256(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

function parseCookies(request) {
  const cookies = {};
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

function cookieHeader(token, request, maxAge = Math.floor(SESSION_TTL_MS / 1000)) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `tb_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

async function readJson(request) {
  const type = request.headers.get('Content-Type') ?? '';
  if (!type.toLowerCase().includes('application/json')) throw new HttpError(415, '请求格式不正确');
  return request.json();
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanText(value, maxLength) {
  return String(value ?? '').trim().replaceAll('\u0000', '').slice(0, maxLength);
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

function publicSession(row) {
  return {
    id: row.id,
    kind: row.kind,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    lastSeenAt: row.last_seen_at,
    note: row.note,
    source: row.source,
  };
}

function publicAdjustment(row) {
  return {
    day: row.day,
    deltaMinutes: row.delta_minutes,
    updatedAt: row.updated_at,
  };
}

function weatherInfo(code, isDay) {
  if (code === 0) return { condition: '晴', glyph: isDay ? '☀' : '☾' };
  if (code === 1) return { condition: '晴间多云', glyph: isDay ? '☀' : '☾' };
  if (code === 2) return { condition: '多云', glyph: '☁' };
  if (code === 3) return { condition: '阴', glyph: '☁' };
  if (code === 45 || code === 48) return { condition: '有雾', glyph: '≋' };
  if ([51, 53, 55, 56, 57].includes(code)) return { condition: '毛毛雨', glyph: '☂' };
  if ([61, 63, 65, 66, 67].includes(code)) return { condition: code >= 63 ? '中到大雨' : '小雨', glyph: '☂' };
  if ([71, 73, 75, 77].includes(code)) return { condition: code >= 73 ? '中到大雪' : '小雪', glyph: '❄' };
  if ([80, 81, 82].includes(code)) return { condition: '阵雨', glyph: '☂' };
  if (code === 85 || code === 86) return { condition: '阵雪', glyph: '❄' };
  if (code === 95 || code === 96 || code === 99) return { condition: '雷阵雨', glyph: 'ϟ' };
  return { condition: '天气变化中', glyph: '◌' };
}

async function shenzhenWeather() {
  let upstream;
  try {
    upstream = await fetch(SHENZHEN_WEATHER_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'shizuo-timebook/1.0' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    console.error('Weather request failed', error);
    return fail(503, '天气暂时无法获取');
  }
  if (!upstream.ok) return fail(503, '天气暂时无法获取');
  let data;
  try {
    data = await upstream.json();
  } catch {
    return fail(503, '天气数据格式不正确');
  }
  const current = data.current;
  if (!current || !Number.isFinite(Number(current.temperature_2m))) return fail(503, '天气数据不完整');
  const code = Number(current.weather_code);
  const isDay = Number(current.is_day) === 1;
  const condition = weatherInfo(code, isDay);
  const maybeNumber = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  return json({
    city: '深圳',
    temperature: maybeNumber(current.temperature_2m),
    apparentTemperature: maybeNumber(current.apparent_temperature),
    humidity: maybeNumber(current.relative_humidity_2m),
    windSpeed: maybeNumber(current.wind_speed_10m),
    isDay,
    code,
    ...condition,
    high: maybeNumber(data.daily?.temperature_2m_max?.[0]),
    low: maybeNumber(data.daily?.temperature_2m_min?.[0]),
    observedAt: current.time ?? null,
    source: 'Open-Meteo',
  }, 200, { 'Cache-Control': 'public, max-age=600' });
}

async function authenticate(request, env) {
  const token = parseCookies(request).tb_session;
  if (!token) return null;
  const tokenHash = await sha256(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.created_at
     FROM auth_sessions a
     JOIN users u ON u.id = a.user_id
     WHERE a.token_hash = ? AND a.expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first();
  return row ?? null;
}

async function requireUser(request, env) {
  const user = await authenticate(request, env);
  if (!user) throw new HttpError(401, '请先登录或注册');
  return user;
}

async function createAuthSession(env, userId, now) {
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = bytesToBase64Url(tokenBytes);
  const tokenHash = await sha256(token);
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).bind(tokenHash, userId, now, expiresAt),
  ]);
  return token;
}

async function getRule(env, userId) {
  const row = await env.DB.prepare(
    `SELECT screen_percent, game_percent, minimum_session_minutes, daily_cap_minutes
     FROM rules WHERE user_id = ?`,
  )
    .bind(userId)
    .first();
  return normalizeRule(row ?? {});
}

async function settleStaleTimers(env, userId, now) {
  const cutoff = now - HEARTBEAT_TIMEOUT_MS;
  const stale = await env.DB.prepare(
    `SELECT id, started_at, last_seen_at
     FROM sessions
     WHERE user_id = ? AND ended_at IS NULL AND last_seen_at < ?`,
  )
    .bind(userId, cutoff)
    .all();
  const statements = [];
  for (const row of stale.results ?? []) {
    const end = Math.min(now, Math.max(row.started_at + 1000, row.last_seen_at + ACTIVE_GRACE_MS));
    statements.push(
      env.DB.prepare(
        'UPDATE sessions SET ended_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND ended_at IS NULL',
      ).bind(end, now, row.id, userId),
    );
  }
  if (statements.length) await env.DB.batch(statements);
}

async function listUserSessions(env, userId) {
  const result = await env.DB.prepare(
    `SELECT id, kind, started_at, ended_at, last_seen_at, note, source
     FROM sessions WHERE user_id = ? ORDER BY started_at DESC LIMIT 5000`,
  )
    .bind(userId)
    .all();
  return (result.results ?? []).map(publicSession);
}

async function listAdjustments(env, userId) {
  const result = await env.DB.prepare(
    `SELECT day, delta_minutes, updated_at
     FROM daily_adjustments WHERE user_id = ? ORDER BY day ASC`,
  )
    .bind(userId)
    .all();
  return (result.results ?? []).map(publicAdjustment);
}

async function accountPayload(env, userRow) {
  const [rule, sessions, adjustments] = await Promise.all([
    getRule(env, userRow.id),
    listUserSessions(env, userRow.id),
    listAdjustments(env, userRow.id),
  ]);
  return {
    user: publicUser(userRow),
    rule,
    formula: ruleFormula(rule),
    sessions,
    adjustments,
    serverTime: Date.now(),
  };
}

async function register(request, env) {
  const body = await readJson(request);
  const username = cleanText(body.username, 24).toLowerCase();
  const displayName = cleanText(body.displayName, 24);
  const password = String(body.password ?? '');
  if (!/^[a-z0-9_]{3,24}$/.test(username)) throw new HttpError(400, '用户名需为 3—24 位字母、数字或下划线');
  if (!displayName) throw new HttpError(400, '请填写排行榜昵称');
  if (password.length < 8 || password.length > 128) throw new HttpError(400, '密码长度需为 8—128 位');

  const duplicate = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
  if (duplicate) throw new HttpError(409, '这个用户名已被使用');

  const now = Date.now();
  const userId = crypto.randomUUID();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, username, display_name, password_hash, password_salt, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(userId, username, displayName, bytesToBase64(hash), bytesToBase64(salt), now, now),
      env.DB.prepare(
        `INSERT INTO rules (user_id, screen_percent, game_percent, minimum_session_minutes, daily_cap_minutes, updated_at)
         VALUES (?, 100, 100, 0, 0, ?)`,
      ).bind(userId, now),
    ]);
    const token = await createAuthSession(env, userId, now);
    const userRow = { id: userId, username, display_name: displayName, created_at: now };
    return json(await accountPayload(env, userRow), 201, { 'Set-Cookie': cookieHeader(token, request) });
  } catch (error) {
    if (String(error).toLowerCase().includes('unique')) throw new HttpError(409, '这个用户名已被使用');
    throw error;
  }
}

async function login(request, env) {
  const body = await readJson(request);
  const username = cleanText(body.username, 24).toLowerCase();
  const password = String(body.password ?? '');
  const row = await env.DB.prepare(
    `SELECT id, username, display_name, created_at, password_hash, password_salt
     FROM users WHERE username = ?`,
  )
    .bind(username)
    .first();
  if (!row) throw new HttpError(401, '用户名或密码不正确');
  const expected = base64ToBytes(row.password_hash);
  const actual = await hashPassword(password, base64ToBytes(row.password_salt));
  if (!constantTimeEqual(actual, expected)) throw new HttpError(401, '用户名或密码不正确');
  const now = Date.now();
  const token = await createAuthSession(env, row.id, now);
  return json(await accountPayload(env, row), 200, { 'Set-Cookie': cookieHeader(token, request) });
}

async function logout(request, env) {
  const token = parseCookies(request).tb_session;
  if (token) {
    await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  }
  return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader('', request, 0) });
}

async function saveRule(request, env, user) {
  const body = await readJson(request);
  const rule = {
    screenPercent: Number(body.screenPercent),
    gamePercent: Number(body.gamePercent),
    minimumSessionMinutes: Number(body.minimumSessionMinutes),
    dailyCapMinutes: Number(body.dailyCapMinutes),
  };
  if (!Object.values(rule).every(Number.isInteger)) throw new HttpError(400, '规则数值必须为整数');
  if (rule.screenPercent < 0 || rule.screenPercent > 200) throw new HttpError(400, '屏幕计入比例需为 0—200%');
  if (rule.gamePercent < 0 || rule.gamePercent > 200) throw new HttpError(400, '游戏扣除比例需为 0—200%');
  if (rule.minimumSessionMinutes < 0 || rule.minimumSessionMinutes > 240) {
    throw new HttpError(400, '单段最短时长需为 0—240 分钟');
  }
  if (rule.dailyCapMinutes < 0 || rule.dailyCapMinutes > 1440) {
    throw new HttpError(400, '每日上限需为 0—1440 分钟');
  }
  await env.DB.prepare(
    `UPDATE rules
     SET screen_percent = ?, game_percent = ?, minimum_session_minutes = ?, daily_cap_minutes = ?, updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(
      rule.screenPercent,
      rule.gamePercent,
      rule.minimumSessionMinutes,
      rule.dailyCapMinutes,
      Date.now(),
      user.id,
    )
    .run();
  return json({ rule, formula: ruleFormula(rule) });
}

async function startTimer(request, env, user) {
  const body = await readJson(request);
  const kind = body.kind;
  if (!['screen', 'game'].includes(kind)) throw new HttpError(400, '计时类型不正确');
  const note = cleanText(body.note, MAX_NOTE_LENGTH);
  const now = Date.now();
  await settleStaleTimers(env, user.id, now);
  const existing = await env.DB.prepare(
    `SELECT id, kind, started_at, ended_at, last_seen_at, note, source
     FROM sessions WHERE user_id = ? AND kind = ? AND ended_at IS NULL LIMIT 1`,
  )
    .bind(user.id, kind)
    .first();
  if (existing) return json({ session: publicSession(existing), existing: true });
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO sessions
     (id, user_id, kind, started_at, ended_at, last_seen_at, note, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 'timer', ?, ?)`,
  )
    .bind(id, user.id, kind, now, now, note, now, now)
    .run();
  return json(
    {
      session: {
        id,
        kind,
        startedAt: now,
        endedAt: null,
        lastSeenAt: now,
        note,
        source: 'timer',
      },
    },
    201,
  );
}

async function heartbeatTimer(request, env, user, id) {
  const now = Date.now();
  await settleStaleTimers(env, user.id, now);
  const result = await env.DB.prepare(
    'UPDATE sessions SET last_seen_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND ended_at IS NULL',
  )
    .bind(now, now, id, user.id)
    .run();
  if (!result.meta.changes) throw new HttpError(404, '这个计时已经结束');
  return json({ id, lastSeenAt: now });
}

async function stopTimer(request, env, user, id) {
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT id, kind, started_at, ended_at, last_seen_at, note, source
     FROM sessions WHERE id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first();
  if (!row) throw new HttpError(404, '找不到这段计时');
  if (row.ended_at != null) return json({ session: publicSession(row) });
  const end = Math.max(row.started_at, now);
  await env.DB.prepare(
    'UPDATE sessions SET ended_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND ended_at IS NULL',
  )
    .bind(end, now, id, user.id)
    .run();
  const ended = { ...row, ended_at: end };
  return json({ session: publicSession(ended) });
}

function parseEpoch(value, label) {
  const epoch = typeof value === 'number' ? value : new Date(value).getTime();
  if (!Number.isFinite(epoch)) throw new HttpError(400, `${label}时间不正确`);
  return Math.round(epoch);
}

async function addManualSession(request, env, user) {
  const body = await readJson(request);
  const kind = body.kind;
  if (!['screen', 'game'].includes(kind)) throw new HttpError(400, '记录类型不正确');
  const start = parseEpoch(body.startedAt, '开始');
  const end = parseEpoch(body.endedAt, '结束');
  const now = Date.now();
  if (end <= start) throw new HttpError(400, '结束时间需晚于开始时间');
  if (end - start < 60_000) throw new HttpError(400, '单段记录至少 1 分钟');
  if (end - start > MAX_SESSION_DURATION_MS) throw new HttpError(400, '单段记录不能超过 7 天');
  if (start > now + 60_000 || end > now + 60_000) throw new HttpError(400, '不能记录未来的时间');
  const note = cleanText(body.note, MAX_NOTE_LENGTH);
  await settleStaleTimers(env, user.id, now);
  const overlap = await env.DB.prepare(
    `SELECT id FROM sessions
     WHERE user_id = ? AND kind = ?
       AND started_at < ?
       AND COALESCE(ended_at, last_seen_at + ?) > ?
     LIMIT 1`,
  )
    .bind(user.id, kind, end, ACTIVE_GRACE_MS, start)
    .first();
  if (overlap) throw new HttpError(409, '这段记录与已有同类型记录重叠');
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO sessions
     (id, user_id, kind, started_at, ended_at, last_seen_at, note, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
  )
    .bind(id, user.id, kind, start, end, end, note, now, now)
    .run();
  return json(
    {
      session: { id, kind, startedAt: start, endedAt: end, lastSeenAt: end, note, source: 'manual' },
    },
    201,
  );
}

async function deleteSession(request, env, user, id) {
  const row = await env.DB.prepare(
    'SELECT id, ended_at FROM sessions WHERE id = ? AND user_id = ?',
  )
    .bind(id, user.id)
    .first();
  if (!row) throw new HttpError(404, '找不到这条记录');
  if (row.ended_at == null) throw new HttpError(409, '请先停止正在进行的计时');
  await env.DB.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return json({ ok: true });
}

async function updateSession(request, env, user, id) {
  const body = await readJson(request);
  const now = Date.now();
  await settleStaleTimers(env, user.id, now);
  const row = await env.DB.prepare(
    `SELECT id, kind, started_at, ended_at, last_seen_at, note, source
     FROM sessions WHERE id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first();
  if (!row) throw new HttpError(404, '找不到这条记录');

  const active = row.ended_at == null;
  const normalized = normalizeSessionTimes(
    { startedAt: body.startedAt, endedAt: body.endedAt },
    { active, now },
  );
  if (normalized.error) throw new HttpError(400, normalized.error);

  const candidateEnd = active ? now + ACTIVE_GRACE_MS : normalized.endedAt;
  const overlap = await env.DB.prepare(
    `SELECT id FROM sessions
     WHERE user_id = ? AND kind = ? AND id <> ?
       AND started_at < ?
       AND COALESCE(ended_at, last_seen_at + ?) > ?
     LIMIT 1`,
  )
    .bind(user.id, row.kind, id, candidateEnd, ACTIVE_GRACE_MS, normalized.startedAt)
    .first();
  if (overlap) throw new HttpError(409, '修改后的时段与另一条同类型记录重叠');

  if (active) {
    const lastSeenAt = Math.max(row.last_seen_at, Math.min(normalized.startedAt, now));
    await env.DB.prepare(
      `UPDATE sessions
       SET started_at = ?, last_seen_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND ended_at IS NULL`,
    )
      .bind(normalized.startedAt, lastSeenAt, now, id, user.id)
      .run();
    return json({
      session: publicSession({ ...row, started_at: normalized.startedAt, last_seen_at: lastSeenAt }),
    });
  }

  await env.DB.prepare(
    `UPDATE sessions
     SET started_at = ?, ended_at = ?, last_seen_at = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  )
    .bind(normalized.startedAt, normalized.endedAt, normalized.endedAt, now, id, user.id)
    .run();
  return json({
    session: publicSession({
      ...row,
      started_at: normalized.startedAt,
      ended_at: normalized.endedAt,
      last_seen_at: normalized.endedAt,
    }),
  });
}

async function updateAdjustment(request, env, user) {
  const body = await readJson(request);
  const day = cleanText(body.day, 10);
  const dayStart = shanghaiDayStartFromKey(day);
  if (!Number.isFinite(dayStart)) throw new HttpError(400, '日期格式不正确');
  const now = Date.now();
  if (day > shanghaiDayKey(now)) throw new HttpError(400, '不能调整未来日期');
  const minutes = Number(body.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    throw new HttpError(400, '增减时长需为 1—1440 分钟的整数');
  }
  if (!['add', 'subtract'].includes(body.direction)) throw new HttpError(400, '请选择增加或减少');
  const signedMinutes = body.direction === 'add' ? minutes : -minutes;

  const [rule, sessions, existing] = await Promise.all([
    getRule(env, user.id),
    listUserSessions(env, user.id),
    env.DB.prepare('SELECT delta_minutes FROM daily_adjustments WHERE user_id = ? AND day = ?')
      .bind(user.id, day)
      .first(),
  ]);
  const dayEnd = dayStart + DAY_MS;
  const logicSessions = sessions.map((session) => ({
    kind: session.kind,
    started_at: session.startedAt,
    ended_at: session.endedAt,
    last_seen_at: session.lastSeenAt,
  }));
  const baseMinutes = calculateEffectiveMinutes(logicSessions, rule, dayStart, dayEnd, now);
  const maximum = rule.dailyCapMinutes > 0 ? rule.dailyCapMinutes : Math.max(1440, baseMinutes);
  const storedDelta = Number(existing?.delta_minutes ?? 0);
  const currentMinutes = existing
    ? Math.min(maximum, Math.max(0, baseMinutes + storedDelta))
    : baseMinutes;
  const effectiveMinutes = Math.min(maximum, Math.max(0, currentMinutes + signedMinutes));
  if (effectiveMinutes === currentMinutes) {
    throw new HttpError(
      409,
      signedMinutes > 0 ? '这一天已经达到当前规则允许的时长上限' : '这一天已经是 0 分钟，无法继续减少',
    );
  }
  const deltaMinutes = effectiveMinutes - baseMinutes;
  if (deltaMinutes === 0) {
    await env.DB.prepare('DELETE FROM daily_adjustments WHERE user_id = ? AND day = ?')
      .bind(user.id, day)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO daily_adjustments (user_id, day, delta_minutes, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET
         delta_minutes = excluded.delta_minutes,
         updated_at = excluded.updated_at`,
    )
      .bind(user.id, day, deltaMinutes, now)
      .run();
  }
  return json({
    day,
    adjustment: deltaMinutes === 0 ? null : { day, deltaMinutes, updatedAt: now },
    baseMinutes,
    effectiveMinutes,
    appliedMinutes: effectiveMinutes - currentMinutes,
  });
}

async function clearAdjustment(request, env, user, rawDay) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawDay);
  } catch {
    throw new HttpError(400, '日期格式不正确');
  }
  const day = cleanText(decoded, 10);
  if (!Number.isFinite(shanghaiDayStartFromKey(day))) throw new HttpError(400, '日期格式不正确');
  await env.DB.prepare('DELETE FROM daily_adjustments WHERE user_id = ? AND day = ?')
    .bind(user.id, day)
    .run();
  return json({ ok: true, day });
}

async function leaderboard(request, env, user, url) {
  const period = url.searchParams.get('period') ?? 'week';
  if (!['week', 'month', 'all'].includes(period)) throw new HttpError(400, '排行榜周期不正确');
  const now = Date.now();
  const bounds = periodBounds(period, now);
  const users = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name,
            r.screen_percent, r.game_percent, r.minimum_session_minutes, r.daily_cap_minutes
     FROM users u JOIN rules r ON r.user_id = u.id
     ORDER BY u.created_at ASC`,
  ).all();
  const sessions = await env.DB.prepare(
    `SELECT user_id, kind, started_at, ended_at, last_seen_at
     FROM sessions
     WHERE COALESCE(ended_at, last_seen_at + ?) > ?`,
  )
    .bind(ACTIVE_GRACE_MS, bounds.start)
    .all();
  const adjustments = await env.DB.prepare(
    `SELECT user_id, day, delta_minutes
     FROM daily_adjustments
     WHERE day >= ? AND day <= ?`,
  )
    .bind(shanghaiDayKey(bounds.start), shanghaiDayKey(bounds.end - 1))
    .all();
  const byUser = new Map();
  for (const session of sessions.results ?? []) {
    if (!byUser.has(session.user_id)) byUser.set(session.user_id, []);
    byUser.get(session.user_id).push(session);
  }
  const adjustmentsByUser = new Map();
  for (const adjustment of adjustments.results ?? []) {
    if (!adjustmentsByUser.has(adjustment.user_id)) adjustmentsByUser.set(adjustment.user_id, []);
    adjustmentsByUser.get(adjustment.user_id).push(adjustment);
  }
  const ranked = (users.results ?? []).map((row) => {
    const rule = normalizeRule(row);
    const minutes = calculateEffectiveMinutes(
      byUser.get(row.id) ?? [],
      rule,
      bounds.start,
      bounds.end,
      now,
      adjustmentsByUser.get(row.id) ?? [],
    );
    return {
      id: row.id,
      displayName: row.display_name,
      minutes,
      isMe: row.id === user.id,
      ruleSummary: ruleFormula(rule),
    };
  });
  ranked.sort((left, right) => right.minutes - left.minutes || left.displayName.localeCompare(right.displayName, 'zh-CN'));
  const rows = ranked.slice(0, 100).map((row, index) => ({ rank: index + 1, ...row }));
  return json({ period, rows, generatedAt: now, timezone: 'Asia/Shanghai' });
}

async function authenticateDesktop(request, env) {
  const authorization = request.headers.get('Authorization') ?? '';
  const match = authorization.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/);
  if (!match) throw new HttpError(401, '桌面同步授权无效，请重新配置同步令牌');
  const tokenHash = await sha256(match[1]);
  const now = Date.now();
  const device = await env.DB.prepare(
    `SELECT d.id AS device_id, d.last_used_at, u.id, u.username, u.display_name, u.created_at
     FROM desktop_devices d
     JOIN users u ON u.id = d.user_id
     WHERE d.token_hash = ?`,
  )
    .bind(tokenHash)
    .first();
  if (!device) throw new HttpError(401, '桌面同步授权无效，请重新配置同步令牌');
  if (!device.last_used_at || now - device.last_used_at > 60 * 60_000) {
    await env.DB.prepare('UPDATE desktop_devices SET last_used_at = ? WHERE id = ?')
      .bind(now, device.device_id)
      .run()
      .catch(() => {});
  }
  return device;
}

async function syncDesktopSessions(request, env) {
  // Bearer 令牌只绑定到一台桌面设备对应的账号，不接受网页登录 Cookie。
  const device = await authenticateDesktop(request, env);
  const body = await readJson(request);
  if (!body || typeof body !== 'object' || !Array.isArray(body.sessions)) {
    throw new HttpError(400, '桌面同步内容格式不正确');
  }
  if (body.sessions.length > MAX_DESKTOP_SYNC_SESSIONS) throw new HttpError(413, '一次同步的记录过多');
  const deletedIds = body.deletedIds == null ? [] : body.deletedIds;
  if (!Array.isArray(deletedIds) || deletedIds.length > MAX_DESKTOP_SYNC_SESSIONS
    || deletedIds.some((id) => typeof id !== 'string' || !DESKTOP_SESSION_ID.test(id))) {
    throw new HttpError(400, '桌面同步删除列表不正确');
  }
  const now = Date.now();
  const incoming = [];
  for (const raw of body.sessions) {
    const normalized = normalizeDesktopSession(raw, now);
    if (normalized.error) throw new HttpError(400, normalized.error);
    incoming.push(normalized.session);
  }
  const incomingIds = new Set(incoming.map((session) => session.id));
  if (incomingIds.size !== incoming.length) throw new HttpError(400, '桌面同步列表中存在重复记录');

  const result = await env.DB.prepare(
    `SELECT id, kind, started_at, ended_at, last_seen_at, note, source
     FROM sessions WHERE user_id = ? AND id LIKE 'desktop-%'`,
  )
    .bind(device.id)
    .all();
  const existing = new Map((result.results ?? []).map((row) => [row.id, row]));
  const statements = [];
  let upserted = 0;
  let unchanged = 0;
  const upsertSql = `INSERT INTO sessions
      (id, user_id, kind, started_at, ended_at, last_seen_at, note, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      started_at = excluded.started_at,
      ended_at = excluded.ended_at,
      last_seen_at = excluded.last_seen_at,
      note = excluded.note,
      updated_at = excluded.updated_at
    WHERE sessions.user_id = excluded.user_id`;
  for (const session of incoming) {
    if (!desktopSessionChanged(existing.get(session.id), session)) {
      unchanged += 1;
      continue;
    }
    statements.push(
      env.DB.prepare(upsertSql).bind(
        session.id,
        device.id,
        session.kind,
        session.startedAt,
        session.endedAt,
        session.lastSeenAt,
        session.note,
        now,
        now,
      ),
    );
    upserted += 1;
  }
  let deleted = 0;
  for (const id of new Set(deletedIds)) {
    if (incomingIds.has(id) || !existing.has(id)) continue;
    statements.push(
      env.DB.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').bind(id, device.id),
    );
    deleted += 1;
  }
  // D1 对单次 batch 的语句数有上限，分块写入可避免首次全量同步触顶。
  for (let offset = 0; offset < statements.length; offset += 100) {
    await env.DB.batch(statements.slice(offset, offset + 100));
  }
  return json({ ok: true, upserted, unchanged, deleted, serverTime: now });
}

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (request.method === 'GET' && pathname === '/api/health') return json({ ok: true, time: Date.now() });
  if (request.method === 'GET' && pathname === '/api/weather') return shenzhenWeather();
  if (request.method === 'POST' && pathname === '/api/auth/register') return register(request, env);
  if (request.method === 'POST' && pathname === '/api/auth/login') return login(request, env);
  if (request.method === 'POST' && pathname === '/api/auth/logout') return logout(request, env);
  if (request.method === 'POST' && pathname === '/api/desktop/sync') return syncDesktopSessions(request, env);

  if (request.method === 'GET' && pathname === '/api/me') {
    const user = await requireUser(request, env);
    await settleStaleTimers(env, user.id, Date.now());
    return json(await accountPayload(env, user));
  }
  if (request.method === 'PUT' && pathname === '/api/rules') {
    const user = await requireUser(request, env);
    return saveRule(request, env, user);
  }
  if (request.method === 'POST' && pathname === '/api/timer/start') {
    const user = await requireUser(request, env);
    return startTimer(request, env, user);
  }
  if (request.method === 'POST' && pathname === '/api/timer/heartbeat') {
    const user = await requireUser(request, env);
    const body = await readJson(request);
    return heartbeatTimer(request, env, user, String(body.id ?? ''));
  }
  if (request.method === 'POST' && pathname === '/api/timer/stop') {
    const user = await requireUser(request, env);
    const body = await readJson(request);
    return stopTimer(request, env, user, String(body.id ?? ''));
  }
  if (request.method === 'POST' && pathname === '/api/sessions') {
    const user = await requireUser(request, env);
    return addManualSession(request, env, user);
  }
  if (request.method === 'POST' && pathname === '/api/adjustments') {
    const user = await requireUser(request, env);
    return updateAdjustment(request, env, user);
  }
  const adjustmentMatch = pathname.match(/^\/api\/adjustments\/([^/]+)$/);
  if (request.method === 'DELETE' && adjustmentMatch) {
    const user = await requireUser(request, env);
    return clearAdjustment(request, env, user, adjustmentMatch[1]);
  }
  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (request.method === 'PATCH' && sessionMatch) {
    const user = await requireUser(request, env);
    return updateSession(request, env, user, decodeURIComponent(sessionMatch[1]));
  }
  if (request.method === 'DELETE' && sessionMatch) {
    const user = await requireUser(request, env);
    return deleteSession(request, env, user, decodeURIComponent(sessionMatch[1]));
  }
  if (request.method === 'GET' && pathname === '/api/leaderboard') {
    const user = await requireUser(request, env);
    return leaderboard(request, env, user, url);
  }
  throw new HttpError(404, '接口不存在');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      if (!env.ASSETS) return fail(404, '页面不存在');
      return env.ASSETS.fetch(request);
    }
    if (!['GET', 'HEAD'].includes(request.method) && !sameOrigin(request)) {
      return fail(403, '仅允许本站页面提交数据');
    }
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return fail(error.status, error.message);
      if (error instanceof SyntaxError) return fail(400, '请求内容不是有效的 JSON');
      console.error(error);
      return fail(500, '服务器暂时无法处理，请稍后重试');
    }
  },
};
