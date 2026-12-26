import {
  DAY_MS,
  MINUTE_MS,
  SHANGHAI_OFFSET_MS,
  effectiveMinutes,
  formatDuration,
  formatMinutes,
  periodBounds,
  ruleFormula,
  sessionEnd,
  shanghaiDayKey,
  shanghaiDayStart,
  shanghaiDayStartFromKey,
} from '/time.js';

const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

const state = {
  account: null,
  selectedKind: 'screen',
  leaderboardPeriod: 'week',
  leaderboard: null,
  leaderboardLoading: false,
  calendarYear: new Date().getFullYear(),
  selectedDay: null,
  weather: null,
  weatherLoading: false,
  weatherError: false,
  weatherFetchedAt: 0,
  adjustBusy: false,
  timerBusy: false,
  refreshing: null,
  heartbeatBusy: false,
  toastTimer: null,
};

async function api(path, options = {}) {
  const init = { credentials: 'same-origin', ...options };
  if (options.body && typeof options.body !== 'string') {
    init.body = JSON.stringify(options.body);
    init.headers = { 'Content-Type': 'application/json', ...(options.headers ?? {}) };
  }
  const response = await fetch(path, init);
  let payload = null;
  try { payload = await response.json(); } catch { /* empty response */ }
  if (!response.ok) {
    const error = new Error(payload?.error ?? `请求失败（${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function toast(message, error = false) {
  const element = $('toast');
  element.textContent = message;
  element.classList.toggle('error', error);
  element.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => element.classList.remove('show'), 3200);
}

function formatClock(milliseconds) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

function formatDateTime(epoch, options = {}) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    ...options,
  }).format(new Date(epoch));
}

function formatTime(epoch) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(epoch));
}

function formatLongDate(epoch) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(new Date(epoch));
}

function formatHeroDate(epoch) {
  const date = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'long',
    day: 'numeric',
  }).format(new Date(epoch));
  const weekday = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    weekday: 'long',
  }).format(new Date(epoch));
  return `${date} · ${weekday}`;
}

function formatShortDate(epoch) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  }).format(new Date(epoch));
}

function formatSignedMinutes(minutes) {
  if (!minutes) return '0 分钟';
  return `${minutes > 0 ? '+' : '−'}${formatMinutes(Math.abs(minutes))}`;
}

function formatMonth(epoch) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
  }).format(new Date(epoch));
}

function localInputValue(epoch) {
  const date = new Date(epoch);
  return new Date(epoch - date.getTimezoneOffset() * MINUTE_MS).toISOString().slice(0, 16);
}

function monthStartShanghai(epoch) {
  const shifted = new Date(epoch + SHANGHAI_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1) - SHANGHAI_OFFSET_MS;
}

function nextMonthShanghai(epoch) {
  const shifted = new Date(epoch + SHANGHAI_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 1) - SHANGHAI_OFFSET_MS;
}

function weekdayShanghai(epoch) {
  return new Date(epoch + SHANGHAI_OFFSET_MS).getUTCDay();
}

function weekStartShanghai(epoch) {
  return shanghaiDayStart(epoch) - ((weekdayShanghai(epoch) + 6) % 7) * DAY_MS;
}

function rawMinutes(sessions, kind, start, end, now = Date.now()) {
  const milliseconds = sessions
    .filter((session) => session.kind === kind)
    .reduce((total, session) => {
      const left = Math.max(session.startedAt, start);
      const right = Math.min(sessionEnd(session, now), end);
      return total + Math.max(0, right - left);
    }, 0);
  return Math.floor(milliseconds / MINUTE_MS);
}

function activeSessions() {
  return (state.account?.sessions ?? []).filter((session) => session.endedAt == null);
}

function currentAdjustments() {
  return state.account?.adjustments ?? [];
}

function adjustmentForDay(dayKey) {
  return currentAdjustments().find((item) => item.day === dayKey)?.deltaMinutes ?? 0;
}

function showAuth(mode = 'login') {
  state.account = null;
  $('app-view').hidden = true;
  $('auth-view').hidden = false;
  $('account-bar').hidden = true;
  document.querySelectorAll('[data-auth-mode]').forEach((button) => {
    button.classList.toggle('selected', button.dataset.authMode === mode);
  });
  $('login-form').hidden = mode !== 'login';
  $('register-form').hidden = mode !== 'register';
  const form = mode === 'login' ? $('login-form') : $('register-form');
  form.querySelector('input')?.focus();
}

function applyAccount(account, preserveRuleForm = false) {
  state.account = account;
  if (state.selectedDay == null) state.selectedDay = shanghaiDayStart(Date.now());
  const { user } = account;
  $('auth-view').hidden = true;
  $('app-view').hidden = false;
  $('account-bar').hidden = false;
  $('account-name').textContent = user.displayName;
  $('user-avatar').textContent = [...user.displayName][0]?.toUpperCase() ?? '时';
  if (!preserveRuleForm) fillRuleForm(account.rule);
  renderAll();
  loadWeather();
}

function fillRuleForm(rule) {
  const form = $('rule-form');
  for (const name of ['screenPercent', 'gamePercent', 'minimumSessionMinutes', 'dailyCapMinutes']) {
    form.elements[name].value = rule[name];
  }
  form.elements.screenPercentRange.value = Math.min(200, rule.screenPercent);
  form.elements.gamePercentRange.value = Math.min(200, rule.gamePercent);
  renderFormulaPreview();
}

function renderFormulaPreview() {
  const form = $('rule-form');
  const rule = {
    screenPercent: Number(form.elements.screenPercent.value) || 0,
    gamePercent: Number(form.elements.gamePercent.value) || 0,
    minimumSessionMinutes: Number(form.elements.minimumSessionMinutes.value) || 0,
    dailyCapMinutes: Number(form.elements.dailyCapMinutes.value) || 0,
  };
  $('formula-preview').textContent = ruleFormula(rule);
}

function renderAll() {
  if (!state.account) return;
  renderDateHeader();
  renderWeather();
  renderLive();
  renderCalendar();
  renderAverages();
  renderRecords();
  renderLeaderboard();
}

function renderDateHeader(now = Date.now()) {
  $('today-date').textContent = formatHeroDate(now);
  const year = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(new Date(now));
  $('today-caption').textContent = `${year} 年 · 每个自然日按你的规则计算，榜单按北京时间更新`;
}

function renderWeather() {
  if (!state.account) return;
  if (state.weather) {
    const weather = state.weather;
    $('weather-card').classList.remove('unavailable');
    $('weather-glyph').textContent = weather.glyph;
    $('weather-temperature').textContent = `${Math.round(weather.temperature)}°`;
    $('weather-condition').textContent = weather.condition;
    const range = weather.high != null && weather.low != null
      ? `今日 ${Math.round(weather.low)}°–${Math.round(weather.high)}°`
      : '实时天气';
    const apparent = weather.apparentTemperature != null
      ? ` · 体感 ${Math.round(weather.apparentTemperature)}°`
      : '';
    $('weather-range').textContent = `${range}${apparent}`;
    $('weather-card').title = `深圳实时天气 · 数据来自 ${weather.source ?? 'Open-Meteo'}`;
  } else if (state.weatherError) {
    $('weather-card').classList.add('unavailable');
    $('weather-glyph').textContent = '◌';
    $('weather-temperature').textContent = '--°';
    $('weather-condition').textContent = '深圳天气暂不可用';
    $('weather-range').textContent = '稍后会自动重试';
  }
}

async function loadWeather(force = false) {
  if (!state.account || state.weatherLoading) return;
  if (!force && state.weather && Date.now() - state.weatherFetchedAt < 10 * 60_000) return;
  state.weatherLoading = true;
  state.weatherError = false;
  try {
    state.weather = await api('/api/weather');
    state.weatherFetchedAt = Date.now();
  } catch {
    state.weatherError = true;
  } finally {
    state.weatherLoading = false;
    renderWeather();
  }
}

function renderMetrics(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const adjustments = currentAdjustments();
  const today = periodBounds('day', now);
  const week = periodBounds('week', now);
  const month = periodBounds('month', now);
  $('metric-today').textContent = formatMinutes(effectiveMinutes(sessions, rule, today.start, today.end, now, adjustments));
  $('metric-week').textContent = formatMinutes(effectiveMinutes(sessions, rule, week.start, week.end, now, adjustments));
  $('metric-month').textContent = formatMinutes(effectiveMinutes(sessions, rule, month.start, month.end, now, adjustments));
  $('metric-all').textContent = formatMinutes(effectiveMinutes(sessions, rule, 0, now + 1, now, adjustments));
  const screen = rawMinutes(sessions, 'screen', today.start, today.end, now);
  const game = rawMinutes(sessions, 'game', today.start, today.end, now);
  $('metric-today-detail').textContent = `今日屏幕 ${formatMinutes(screen)} · 游戏 ${formatMinutes(game)}`;
}

function renderLive(now = Date.now()) {
  if (!state.account) return;
  renderMetrics(now);
  const active = activeSessions();
  const current = active.find((session) => session.kind === state.selectedKind);
  const panel = document.querySelector('.timer-panel');
  panel.classList.toggle('game-mode', state.selectedKind === 'game');
  document.querySelectorAll('#kind-switch [data-kind]').forEach((button) => {
    button.classList.toggle('selected', button.dataset.kind === state.selectedKind);
  });
  $('timer-display').textContent = formatClock(current ? now - current.startedAt : 0);
  const stateBadge = $('timer-state').parentElement;
  stateBadge.classList.remove('running', 'game');
  if (current) {
    stateBadge.classList.add('running');
    if (current.kind === 'game') {
      stateBadge.classList.add('game');
      $('timer-state').textContent = '游戏计时中';
    } else {
      $('timer-state').textContent = '屏幕计时中';
    }
  } else {
    const other = active[0];
    $('timer-state').textContent = other
      ? `${other.kind === 'screen' ? '屏幕' : '游戏'}计时进行中`
      : '准备开始';
  }
  const kindLabel = state.selectedKind === 'screen' ? '屏幕' : '游戏';
  $('timer-toggle').textContent = current ? `停止${kindLabel}计时` : `开始${kindLabel}计时`;
  $('timer-toggle').disabled = state.timerBusy;
  $('timer-note').disabled = Boolean(current);
  $('timer-note').placeholder = current ? '计时进行中，结束后可填写下一条备注' : '正在做什么？备注可选';
  $('active-timers').innerHTML = active.map((session) => {
    const label = session.kind === 'screen' ? '屏幕计时中' : '游戏计时中';
    return `<span class="active-chip ${session.kind === 'game' ? 'game' : ''}"><span>${label} · ${formatClock(now - session.startedAt)}</span><button type="button" data-stop-timer="${escapeHtml(session.id)}" aria-label="停止${label}">×</button></span>`;
  }).join('');
}

async function refreshAccount({ leaderboard = true, preserveRuleForm = false } = {}) {
  if (state.refreshing) return state.refreshing;
  state.refreshing = (async () => {
    try {
      const account = await api('/api/me');
      applyAccount(account, preserveRuleForm);
      if (leaderboard) await loadLeaderboard();
    } catch (error) {
      if (error.status === 401) showAuth();
      else toast(error.message, true);
    } finally {
      state.refreshing = null;
    }
  })();
  return state.refreshing;
}

async function startTimer(kind) {
  if (state.timerBusy) return;
  state.timerBusy = true;
  renderLive();
  try {
    await api('/api/timer/start', {
      method: 'POST',
      body: { kind, note: $('timer-note').value },
    });
    $('timer-note').value = '';
    await refreshAccount({ leaderboard: false });
    toast(kind === 'screen' ? '屏幕计时已开始' : '游戏计时已开始');
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.timerBusy = false;
    renderLive();
  }
}

async function stopTimer(id, quiet = false) {
  if (state.timerBusy) return;
  state.timerBusy = true;
  renderLive();
  try {
    await api('/api/timer/stop', { method: 'POST', body: { id } });
    await refreshAccount({ leaderboard: false });
    await loadLeaderboard();
    if (!quiet) toast('计时已结束并保存');
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.timerBusy = false;
    renderLive();
  }
}

function calendarLevel(minutes) {
  if (minutes <= 0) return 0;
  if (minutes < 120) return 1;
  if (minutes < 300) return 2;
  if (minutes < 540) return 3;
  return 4;
}

function renderCalendar(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const adjustments = currentAdjustments();
  const currentYear = Number(new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Shanghai', year: 'numeric',
  }).format(new Date(now)));
  const years = new Set([currentYear, state.calendarYear]);
  for (const session of sessions) {
    years.add(Number(new Intl.DateTimeFormat('en', {
      timeZone: 'Asia/Shanghai', year: 'numeric',
    }).format(new Date(session.startedAt))));
  }
  for (const adjustment of adjustments) {
    years.add(Number(adjustment.day.slice(0, 4)));
  }
  $('calendar-year').innerHTML = [...years].sort((a, b) => b - a)
    .map((year) => `<option value="${year}" ${year === state.calendarYear ? 'selected' : ''}>${year} 年</option>`).join('');
  const begin = Date.UTC(state.calendarYear, 0, 1) - SHANGHAI_OFFSET_MS;
  const end = Date.UTC(state.calendarYear + 1, 0, 1) - SHANGHAI_OFFSET_MS;
  const gridStart = weekStartShanghai(begin);
  const today = shanghaiDayStart(now);
  const days = [];
  let total = 0;
  let recordedDays = 0;
  for (let cursor = gridStart; cursor < end; cursor += DAY_MS) {
    if (cursor < begin) {
      days.push({ empty: true, epoch: cursor });
      continue;
    }
    const minutes = cursor > today ? 0 : effectiveMinutes(sessions, rule, cursor, cursor + DAY_MS, now, adjustments);
    total += minutes;
    if (minutes > 0) recordedDays += 1;
    days.push({ epoch: cursor, minutes });
  }
  const columns = Math.ceil(days.length / 7);
  $('heatmap-months').style.gridTemplateColumns = `repeat(${columns}, 17px)`;
  $('heatmap-cells').style.gridTemplateColumns = `repeat(${columns}, 17px)`;
  $('heatmap-months').innerHTML = Array.from({ length: 12 }, (_, month) => {
    const epoch = Date.UTC(state.calendarYear, month, 1) - SHANGHAI_OFFSET_MS;
    const index = days.findIndex((day) => day.epoch === epoch);
    return `<span style="grid-column:${Math.floor(index / 7) + 1}">${month + 1}月</span>`;
  }).join('');
  $('heatmap-cells').innerHTML = days.map((day) => {
    if (day.empty) return '<span></span>';
    const future = day.epoch > today;
    const label = formatLongDate(day.epoch);
    const title = future ? `${label} · 尚未到来` : `${label} · ${formatMinutes(day.minutes)}`;
    const level = calendarLevel(day.minutes);
    return `<button type="button" class="calendar-cell ${level ? `l${level}` : ''} ${day.epoch === today ? 'today' : ''} ${day.epoch === state.selectedDay ? 'selected' : ''} ${future ? 'future' : ''}" data-day="${day.epoch}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}" ${future ? 'disabled' : ''}></button>`;
  }).join('');
  $('calendar-summary').textContent = `${state.calendarYear} 年 · 有效 ${recordedDays} 天 · 累计 ${formatMinutes(total)}`;
  if (state.selectedDay != null) renderDayDetail(state.selectedDay, now);
  else $('calendar-detail').textContent = '每个方块代表一天的有效时长，点击可查看当天明细。';
}

function renderDayDetail(dayEpoch, now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const end = dayEpoch + DAY_MS;
  const minutes = effectiveMinutes(sessions, rule, dayEpoch, end, now, currentAdjustments());
  const items = sessions.map((session) => {
    const left = Math.max(session.startedAt, dayEpoch);
    const right = Math.min(sessionEnd(session, now), end);
    return { session, left, right };
  }).filter((item) => item.right > item.left).sort((a, b) => a.left - b.left);
  $('calendar-detail').textContent = `${formatLongDate(dayEpoch)} · 有效 ${formatMinutes(minutes)}`;
  $('day-detail').hidden = false;
  $('day-detail').innerHTML = `<h3>当天原始记录</h3>${items.length ? items.map(({ session, left, right }) => `<div class="day-record"><strong><span class="kind-badge ${session.kind}">${session.kind === 'screen' ? '屏幕' : '游戏'}</span> ${formatTime(left)} — ${session.endedAt == null && right >= end ? '进行中' : formatTime(right)}</strong><span>${escapeHtml(session.note) || '未填写备注'} · ${formatDuration(left, right)}</span></div>`).join('') : '<p class="muted">这一天没有原始记录。</p>'}`;
}

function renderAverages(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const adjustments = currentAdjustments();
  if (!sessions.length && !adjustments.length) {
    $('average-cards').innerHTML = '<div class="record-empty">开始记录后，这里会显示统计以来和每月的日均有效时长。</div>';
    return;
  }
  const starts = [
    ...sessions.map((session) => shanghaiDayStart(session.startedAt)),
    ...adjustments.map((adjustment) => shanghaiDayStartFromKey(adjustment.day)).filter(Number.isFinite),
  ];
  const first = Math.min(...starts);
  const today = shanghaiDayStart(now);
  const overallDays = Math.round((today + DAY_MS - first) / DAY_MS);
  const overallMinutes = effectiveMinutes(sessions, rule, first, today + DAY_MS, now, adjustments);
  const months = [];
  for (let cursor = monthStartShanghai(first); cursor <= today; cursor = nextMonthShanghai(cursor)) {
    const end = Math.min(nextMonthShanghai(cursor), today + DAY_MS);
    const days = Math.round((end - cursor) / DAY_MS);
    const minutes = effectiveMinutes(sessions, rule, cursor, end, now, adjustments);
    months.push({ cursor, end, days, minutes });
  }
  const overallCard = `<article class="average-card overall"><span>统计以来</span><strong>${formatMinutes(overallMinutes / Math.max(1, overallDays))}</strong><small>${formatDateTime(first, { year: 'numeric', hour: undefined, minute: undefined })} — 今天 · ${overallDays} 天</small></article>`;
  const monthCards = months.map((month) => `<article class="average-card"><span>${formatMonth(month.cursor)}</span><strong>${formatMinutes(month.minutes / Math.max(1, month.days))}</strong><small>共 ${month.days} 天${month.cursor === monthStartShanghai(today) ? ' · 截至今天' : ''}</small></article>`).join('');
  $('average-cards').innerHTML = overallCard + monthCards;
}

function renderRecords(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const dayStart = state.selectedDay ?? shanghaiDayStart(now);
  state.selectedDay = dayStart;
  const dayEnd = dayStart + DAY_MS;
  const dayKey = shanghaiDayKey(dayStart);
  const baseMinutes = effectiveMinutes(sessions, rule, dayStart, dayEnd, now);
  const effective = effectiveMinutes(sessions, rule, dayStart, dayEnd, now, currentAdjustments());
  const delta = adjustmentForDay(dayKey);
  const screen = rawMinutes(sessions, 'screen', dayStart, dayEnd, now);
  const game = rawMinutes(sessions, 'game', dayStart, dayEnd, now);
  const isToday = dayStart === shanghaiDayStart(now);
  $('record-date').max = shanghaiDayKey(now);
  $('record-date').value = dayKey;
  $('selected-date-label').textContent = isToday ? `今天 · ${formatShortDate(dayStart)}` : formatLongDate(dayStart);
  $('selected-day-total').textContent = formatMinutes(effective);
  const ruleNote = baseMinutes === Math.max(0, screen - game)
    ? ''
    : ` · 规则折算 ${formatMinutes(baseMinutes)}`;
  $('selected-day-breakdown').textContent = `屏幕 ${formatMinutes(screen)} · 游戏 ${formatMinutes(game)}${ruleNote} · ${delta ? `手动调整 ${formatSignedMinutes(delta)}` : '未手动调整'}`;
  $('clear-adjustment').disabled = state.adjustBusy || delta === 0;
  $('clear-adjustment').textContent = delta ? `清除 ${formatSignedMinutes(delta)} 的调整` : '清除调整';

  const items = sessions.map((session) => {
    const left = Math.max(session.startedAt, dayStart);
    const right = Math.min(sessionEnd(session, now), dayEnd);
    return { session, left, right };
  }).filter((item) => item.right > item.left)
    .sort((left, right) => left.left - right.left);
  $('selected-record-count').textContent = `${items.length} 条`;
  if (!items.length) {
    $('record-list').innerHTML = `<div class="record-empty">${delta ? '这一天没有原始计时，仅包含上方的手动调整。' : '这一天还没有记录，可在上方输入时长并点击增加。'}</div>`;
    return;
  }
  $('record-list').innerHTML = items.map(({ session, left, right }) => {
    const active = session.endedAt == null;
    const startText = formatTime(left);
    const endText = active ? '进行中' : formatTime(right);
    return `<div class="record-row">
      <span class="kind-badge ${session.kind}">${session.kind === 'screen' ? '屏幕时间' : '游戏时间'}</span>
      <div class="record-main"><strong>${escapeHtml(startText)} → ${escapeHtml(endText)}</strong><small>${escapeHtml(session.note) || '未填写备注'} · ${session.source === 'manual' ? '补录' : '在线计时'}</small></div>
      <span class="record-duration">${formatDuration(left, right)}</span>
      ${active ? '<span></span>' : `<button class="record-delete" type="button" data-delete-session="${escapeHtml(session.id)}">删除</button>`}
    </div>`;
  }).join('');
}

function renderLeaderboard() {
  const container = $('leaderboard-list');
  if (state.leaderboardLoading) {
    container.innerHTML = '<div class="leader-empty">正在更新排行榜…</div>';
    return;
  }
  if (!state.leaderboard) return;
  const { rows } = state.leaderboard;
  container.innerHTML = rows.length ? rows.map((row) => `
    <div class="leader-row ${row.isMe ? 'me' : ''}">
      <span class="leader-rank">${row.rank}</span>
      <div class="leader-person"><strong>${escapeHtml(row.displayName)}${row.isMe ? '（我）' : ''}</strong><small title="${escapeHtml(row.ruleSummary)}">${escapeHtml(row.ruleSummary)}</small></div>
      <div class="leader-score"><strong>${formatMinutes(row.minutes)}</strong><small>有效时长</small></div>
    </div>`).join('') : '<div class="leader-empty">还没有人上榜，完成第一条记录即可出现。</div>';
}

async function loadLeaderboard() {
  state.leaderboardLoading = true;
  renderLeaderboard();
  try {
    state.leaderboard = await api(`/api/leaderboard?period=${state.leaderboardPeriod}`);
  } catch (error) {
    if (error.status === 401) showAuth();
    else toast(error.message, true);
  } finally {
    state.leaderboardLoading = false;
    renderLeaderboard();
  }
}

async function saveRule(event) {
  event.preventDefault();
  const form = $('rule-form');
  const body = {
    screenPercent: Number(form.elements.screenPercent.value),
    gamePercent: Number(form.elements.gamePercent.value),
    minimumSessionMinutes: Number(form.elements.minimumSessionMinutes.value),
    dailyCapMinutes: Number(form.elements.dailyCapMinutes.value),
  };
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const result = await api('/api/rules', { method: 'PUT', body });
    state.account.rule = result.rule;
    fillRuleForm(result.rule);
    renderLive();
    renderCalendar();
    renderAverages();
    renderRecords();
    await loadLeaderboard();
    toast('规则已保存，全部时长与排行榜已重算');
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function openManualDialog() {
  const now = Date.now();
  const form = $('manual-form');
  form.reset();
  form.elements.startedAt.value = localInputValue(now - 60 * MINUTE_MS);
  form.elements.endedAt.value = localInputValue(now);
  $('manual-error').textContent = '';
  $('manual-dialog').showModal();
}

async function saveManualSession(event) {
  event.preventDefault();
  const form = $('manual-form');
  const start = new Date(form.elements.startedAt.value).getTime();
  const end = new Date(form.elements.endedAt.value).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    $('manual-error').textContent = '请确认结束时间晚于开始时间';
    return;
  }
  $('manual-error').textContent = '';
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/sessions', {
      method: 'POST',
      body: { kind: form.elements.kind.value, startedAt: start, endedAt: end, note: form.elements.note.value },
    });
    $('manual-dialog').close();
    await refreshAccount();
    toast('记录已添加');
  } catch (error) {
    $('manual-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function deleteSession(id) {
  if (!confirm('删除这条记录？删除后无法恢复。')) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshAccount();
    toast('记录已删除');
  } catch (error) {
    toast(error.message, true);
  }
}

function selectedDayKey() {
  return shanghaiDayKey(state.selectedDay ?? shanghaiDayStart(Date.now()));
}

async function saveDayAdjustment(event) {
  event.preventDefault();
  if (state.adjustBusy) return;
  const form = $('day-adjust-form');
  const direction = event.submitter?.dataset.direction;
  if (!direction) return;
  const hours = Number(form.elements.hours.value || 0);
  const minutes = Number(form.elements.minutes.value || 0);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 24 || minutes < 0 || minutes > 59) {
    $('adjust-error').textContent = '请输入整数小时和 0—59 分钟';
    return;
  }
  const total = hours * 60 + minutes;
  if (total < 1 || total > 1440) {
    $('adjust-error').textContent = '一次可增加或减少 1 分钟至 24 小时';
    return;
  }
  $('adjust-error').textContent = '';
  state.adjustBusy = true;
  $('day-adjust-form').querySelectorAll('button[type="submit"]').forEach((button) => { button.disabled = true; });
  try {
    const result = await api('/api/adjustments', {
      method: 'POST',
      body: { day: selectedDayKey(), direction, minutes: total },
    });
    await refreshAccount({ leaderboard: false, preserveRuleForm: true });
    await loadLeaderboard();
    toast(`${formatShortDate(state.selectedDay)} 有效时长已${direction === 'add' ? '增加' : '减少'} ${formatMinutes(Math.abs(result.appliedMinutes))}`);
  } catch (error) {
    $('adjust-error').textContent = error.message;
  } finally {
    state.adjustBusy = false;
    $('day-adjust-form').querySelectorAll('button[type="submit"]').forEach((button) => { button.disabled = false; });
    renderRecords();
  }
}

async function clearDayAdjustment() {
  if (state.adjustBusy || adjustmentForDay(selectedDayKey()) === 0) return;
  state.adjustBusy = true;
  renderRecords();
  try {
    await api(`/api/adjustments/${encodeURIComponent(selectedDayKey())}`, { method: 'DELETE' });
    await refreshAccount({ leaderboard: false, preserveRuleForm: true });
    await loadLeaderboard();
    toast('已清除这一天的手动调整');
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.adjustBusy = false;
    renderRecords();
  }
}

$('auth-switch').addEventListener('click', (event) => {
  const button = event.target.closest('[data-auth-mode]');
  if (!button) return;
  showAuth(button.dataset.authMode);
});

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await api('/api/auth/login', {
      method: 'POST',
      body: { username: form.elements.username.value, password: form.elements.password.value },
    });
    form.reset();
    applyAccount(account);
    await loadLeaderboard();
  } catch (error) {
    $('login-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('register-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('register-error').textContent = '';
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const account = await api('/api/auth/register', {
      method: 'POST',
      body: {
        displayName: form.elements.displayName.value,
        username: form.elements.username.value,
        password: form.elements.password.value,
      },
    });
    form.reset();
    applyAccount(account);
    await loadLeaderboard();
    toast('账号已创建，默认规则为屏幕时间减去游戏时间');
  } catch (error) {
    $('register-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('logout-button').addEventListener('click', async () => {
  for (const session of activeSessions()) {
    try { await api('/api/timer/stop', { method: 'POST', body: { id: session.id } }); } catch { /* already finished */ }
  }
  try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* local logout still clears UI */ }
  showAuth();
});

$('kind-switch').addEventListener('click', (event) => {
  const button = event.target.closest('[data-kind]');
  if (!button) return;
  state.selectedKind = button.dataset.kind;
  renderLive();
});

$('timer-toggle').addEventListener('click', () => {
  const current = activeSessions().find((session) => session.kind === state.selectedKind);
  if (current) stopTimer(current.id);
  else startTimer(state.selectedKind);
});

$('active-timers').addEventListener('click', (event) => {
  const button = event.target.closest('[data-stop-timer]');
  if (button) stopTimer(button.dataset.stopTimer);
});

$('rule-form').addEventListener('submit', saveRule);
$('rule-form').elements.screenPercentRange.addEventListener('input', (event) => {
  $('rule-form').elements.screenPercent.value = event.target.value;
  renderFormulaPreview();
});
$('rule-form').elements.gamePercentRange.addEventListener('input', (event) => {
  $('rule-form').elements.gamePercent.value = event.target.value;
  renderFormulaPreview();
});
for (const name of ['screenPercent', 'gamePercent', 'minimumSessionMinutes', 'dailyCapMinutes']) {
  $('rule-form').elements[name].addEventListener('input', () => {
    if (name === 'screenPercent' || name === 'gamePercent') {
      $('rule-form').elements[`${name}Range`].value = $('rule-form').elements[name].value;
    }
    renderFormulaPreview();
  });
}

$('leaderboard-period').addEventListener('click', (event) => {
  const button = event.target.closest('[data-period]');
  if (!button || button.dataset.period === state.leaderboardPeriod) return;
  state.leaderboardPeriod = button.dataset.period;
  document.querySelectorAll('#leaderboard-period [data-period]').forEach((item) => {
    item.classList.toggle('selected', item === button);
  });
  loadLeaderboard();
});

$('calendar-year').addEventListener('change', (event) => {
  state.calendarYear = Number(event.target.value);
  const selectedYear = state.selectedDay == null ? null : Number(shanghaiDayKey(state.selectedDay).slice(0, 4));
  if (selectedYear !== state.calendarYear) {
    const today = shanghaiDayStart(Date.now());
    const currentYear = Number(shanghaiDayKey(today).slice(0, 4));
    state.selectedDay = state.calendarYear === currentYear
      ? today
      : shanghaiDayStartFromKey(`${state.calendarYear}-01-01`);
  }
  $('day-detail').hidden = true;
  renderCalendar();
  renderRecords();
});

$('heatmap-cells').addEventListener('click', (event) => {
  const button = event.target.closest('[data-day]');
  if (!button || button.disabled) return;
  state.selectedDay = Number(button.dataset.day);
  document.querySelectorAll('#heatmap-cells .calendar-cell').forEach((cell) => {
    cell.classList.toggle('selected', Number(cell.dataset.day) === state.selectedDay);
  });
  renderDayDetail(state.selectedDay);
  renderRecords();
});

$('record-date').addEventListener('change', (event) => {
  const key = event.target.value;
  const dayStart = shanghaiDayStartFromKey(key);
  if (!Number.isFinite(dayStart)) return;
  if (key > shanghaiDayKey(Date.now())) {
    $('adjust-error').textContent = '不能选择未来日期';
    event.target.value = selectedDayKey();
    return;
  }
  state.selectedDay = dayStart;
  state.calendarYear = Number(key.slice(0, 4));
  $('adjust-error').textContent = '';
  $('day-detail').hidden = true;
  renderCalendar();
  renderRecords();
});

$('manual-button').addEventListener('click', openManualDialog);
$('manual-close').addEventListener('click', () => $('manual-dialog').close());
$('manual-form').addEventListener('submit', saveManualSession);
$('day-adjust-form').addEventListener('submit', saveDayAdjustment);
$('clear-adjustment').addEventListener('click', clearDayAdjustment);
$('record-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-delete-session]');
  if (button) deleteSession(button.dataset.deleteSession);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.account) refreshAccount({ preserveRuleForm: true });
});

window.addEventListener('pagehide', () => {
  for (const session of activeSessions()) {
    navigator.sendBeacon('/api/timer/stop', new Blob([JSON.stringify({ id: session.id })], { type: 'application/json' }));
  }
});

setInterval(() => {
  if (state.account) renderLive();
}, 1000);

setInterval(async () => {
  if (!state.account || document.hidden || state.heartbeatBusy) return;
  const active = activeSessions();
  if (!active.length) return;
  state.heartbeatBusy = true;
  let expired = false;
  await Promise.all(active.map(async (session) => {
    try {
      const result = await api('/api/timer/heartbeat', { method: 'POST', body: { id: session.id } });
      session.lastSeenAt = result.lastSeenAt;
    } catch (error) {
      if (error.status === 404) expired = true;
    }
  }));
  state.heartbeatBusy = false;
  if (expired) await refreshAccount();
}, 10_000);

setInterval(() => {
  if (state.account && !document.hidden && !document.querySelector('dialog[open]')) {
    refreshAccount({ preserveRuleForm: true });
  }
}, 30_000);

(async () => {
  try {
    const account = await api('/api/me');
    applyAccount(account);
    await loadLeaderboard();
  } catch (error) {
    if (error.status === 401) showAuth();
    else {
      showAuth();
      $('login-error').textContent = '暂时无法连接服务器，请稍后刷新重试';
    }
  }
})();
