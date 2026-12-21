import {
  ACTIVE_GRACE_MS,
  DAY_MS,
  calculateEffectiveMinutes,
  normalizeRule,
  periodBounds,
  ruleFormula,
} from './logic.js';

const SESSION_TTL_MS = 30 * DAY_MS;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const MAX_NOTE_LENGTH = 300;
const MAX_MANUAL_SESSION_MS = 7 * DAY_MS;
const encoder = new TextEncoder();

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

async function accountPayload(env, userRow) {
  const [rule, sessions] = await Promise.all([
    getRule(env, userRow.id),
    listUserSessions(env, userRow.id),
  ]);
  return {
    user: publicUser(userRow),
    rule,
    formula: ruleFormula(rule),
    sessions,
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
  if (end - start > MAX_MANUAL_SESSION_MS) throw new HttpError(400, '单段记录不能超过 7 天');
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
  const byUser = new Map();
  for (const session of sessions.results ?? []) {
    if (!byUser.has(session.user_id)) byUser.set(session.user_id, []);
    byUser.get(session.user_id).push(session);
  }
  const ranked = (users.results ?? []).map((row) => {
    const rule = normalizeRule(row);
    const minutes = calculateEffectiveMinutes(byUser.get(row.id) ?? [], rule, bounds.start, bounds.end, now);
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

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (request.method === 'GET' && pathname === '/api/health') return json({ ok: true, time: Date.now() });
  if (request.method === 'POST' && pathname === '/api/auth/register') return register(request, env);
  if (request.method === 'POST' && pathname === '/api/auth/login') return login(request, env);
  if (request.method === 'POST' && pathname === '/api/auth/logout') return logout(request, env);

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
  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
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
