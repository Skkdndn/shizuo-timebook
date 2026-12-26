import {
  DAY_MS,
  MINUTE_MS,
  SHANGHAI_OFFSET_MS,
  effectiveMinutes,
  formatDuration,
  formatMinutes,
  periodBounds,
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
  leaderboardPeriod: 'week',
  leaderboard: null,
  leaderboardLoading: false,
  calendarYear: Number(shanghaiDayKey(Date.now()).slice(0, 4)),
  calendarCentered: false,
  selectedDay: null,
  editingSessionId: null,
  sessionEditBusy: false,
  weather: null,
  weatherLoading: false,
  weatherError: false,
  weatherFetchedAt: 0,
  adjustBusy: false,
  refreshing: null,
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

function shanghaiInputValue(epoch) {
  return new Date(epoch + SHANGHAI_OFFSET_MS).toISOString().slice(0, 16);
}

function parseShanghaiInputValue(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(value))) return Number.NaN;
  const epoch = Date.parse(`${value}:00+08:00`);
  return Number.isFinite(epoch) && shanghaiInputValue(epoch) === value ? epoch : Number.NaN;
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

function currentAdjustments() {
  return state.account?.adjustments ?? [];
}

function adjustmentForDay(dayKey) {
  return currentAdjustments().find((item) => item.day === dayKey)?.deltaMinutes ?? 0;
}

function showAuth(mode = 'login') {
  state.account = null;
  state.selectedDay = null;
  state.editingSessionId = null;
  state.calendarCentered = false;
  state.calendarYear = Number(shanghaiDayKey(Date.now()).slice(0, 4));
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

function applyAccount(account) {
  state.account = account;
  if (state.selectedDay == null) state.selectedDay = shanghaiDayStart(Date.now());
  const { user } = account;
  $('auth-view').hidden = true;
  $('app-view').hidden = false;
  $('account-bar').hidden = false;
  $('account-name').textContent = user.displayName;
  $('user-avatar').textContent = [...user.displayName][0]?.toUpperCase() ?? '时';
  renderAll();
  loadWeather();
}

function renderAll() {
  if (!state.account) return;
  renderDateHeader();
  renderWeather();
  renderMetrics();
  renderCalendar();
  renderAverages();
  renderRecords();
  renderLeaderboard();
}

function renderDateHeader(now = Date.now()) {
  $('today-date').textContent = formatHeroDate(now);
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

function averageBreakdown(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const adjustments = currentAdjustments();
  const starts = [
    ...sessions.map((session) => shanghaiDayStart(session.startedAt)),
    ...adjustments.map((adjustment) => shanghaiDayStartFromKey(adjustment.day)).filter(Number.isFinite),
  ];
  if (!starts.length) return null;

  const first = Math.min(...starts);
  const today = shanghaiDayStart(now);
  const overallDays = Math.max(1, Math.round((today + DAY_MS - first) / DAY_MS));
  const overallMinutes = effectiveMinutes(sessions, rule, first, today + DAY_MS, now, adjustments);
  const currentMonth = monthStartShanghai(today);
  const currentMonthEnd = Math.min(nextMonthShanghai(currentMonth), today + DAY_MS);
  const monthDays = Math.max(1, Math.round((currentMonthEnd - currentMonth) / DAY_MS));
  const monthMinutes = effectiveMinutes(sessions, rule, currentMonth, currentMonthEnd, now, adjustments);
  return {
    first,
    today,
    overallDays,
    overallMinutes,
    overallAverage: overallMinutes / overallDays,
    currentMonth,
    currentMonthEnd,
    monthDays,
    monthMinutes,
    monthAverage: monthMinutes / monthDays,
  };
}

function renderMetrics(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const adjustments = currentAdjustments();
  const today = periodBounds('day', now);
  const week = periodBounds('week', now);
  const averages = averageBreakdown(now);
  $('metric-today').textContent = formatMinutes(effectiveMinutes(sessions, rule, today.start, today.end, now, adjustments));
  $('metric-week').textContent = formatMinutes(effectiveMinutes(sessions, rule, week.start, week.end, now, adjustments));
  $('metric-month-avg').textContent = formatMinutes(averages?.monthAverage ?? 0);
  $('metric-all-avg').textContent = formatMinutes(averages?.overallAverage ?? 0);
  const screen = rawMinutes(sessions, 'screen', today.start, today.end, now);
  const game = rawMinutes(sessions, 'game', today.start, today.end, now);
  $('metric-today-detail').textContent = `今日屏幕 ${formatMinutes(screen)} · 游戏 ${formatMinutes(game)}`;
}

async function refreshAccount({ leaderboard = true } = {}) {
  if (state.refreshing) return state.refreshing;
  state.refreshing = (async () => {
    try {
      const account = await api('/api/me');
      applyAccount(account);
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
  const focusDay = state.calendarYear === currentYear ? today : state.selectedDay;
  if (!state.calendarCentered && focusDay != null && centerCalendarDay(focusDay)) {
    state.calendarCentered = true;
  }
  if (state.selectedDay != null) renderCalendarCaption(state.selectedDay, now);
  else $('calendar-detail').textContent = '每个方块代表一天的有效时长，点击可在下方查看该日期的时长。';
}

function centerCalendarDay(dayEpoch) {
  const scroller = document.querySelector('.heatmap-scroll');
  const layout = document.querySelector('.heatmap-layout');
  const targetCell = $('heatmap-cells').querySelector(`[data-day="${dayEpoch}"]`);
  if (!scroller || !layout || !targetCell || !scroller.clientWidth) return false;
  const sidePadding = scroller.clientWidth / 2;
  layout.style.paddingLeft = `${sidePadding}px`;
  layout.style.paddingRight = `${sidePadding}px`;
  const scrollerBox = scroller.getBoundingClientRect();
  const cellBox = targetCell.getBoundingClientRect();
  const cellCenterInContent = scroller.scrollLeft + cellBox.left - scrollerBox.left + cellBox.width / 2;
  scroller.scrollLeft = Math.max(0, cellCenterInContent - scroller.clientWidth / 2);
  return true;
}

function renderCalendarCaption(dayEpoch, now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const end = dayEpoch + DAY_MS;
  const minutes = effectiveMinutes(sessions, rule, dayEpoch, end, now, currentAdjustments());
  $('calendar-detail').textContent = `${formatLongDate(dayEpoch)} · 有效 ${formatMinutes(minutes)}`;
}

function renderAverages(now = Date.now()) {
  if (!state.account) return;
  const { sessions, rule } = state.account;
  const adjustments = currentAdjustments();
  const averages = averageBreakdown(now);
  if (!averages) {
    $('average-cards').innerHTML = '<div class="record-empty">开始记录后，这里会显示统计以来和每月的日均有效时长。</div>';
    return;
  }
  const months = [];
  for (let cursor = monthStartShanghai(averages.first); cursor <= averages.today; cursor = nextMonthShanghai(cursor)) {
    const end = Math.min(nextMonthShanghai(cursor), averages.today + DAY_MS);
    const days = Math.round((end - cursor) / DAY_MS);
    const minutes = effectiveMinutes(sessions, rule, cursor, end, now, adjustments);
    months.push({ cursor, end, days, minutes });
  }
  const overallCard = `<article class="average-card overall"><span>统计以来</span><strong>${formatMinutes(averages.overallAverage)}</strong><small>${formatDateTime(averages.first, { year: 'numeric', hour: undefined, minute: undefined })} — 今天 · ${averages.overallDays} 天</small></article>`;
  const monthCards = months.map((month) => `<article class="average-card"><span>${formatMonth(month.cursor)}</span><strong>${formatMinutes(month.minutes / Math.max(1, month.days))}</strong><small>共 ${month.days} 天${month.cursor === averages.currentMonth ? ' · 截至今天' : ''}</small></article>`).join('');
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
    : ` · 折算后 ${formatMinutes(baseMinutes)}`;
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
    return `<div class="record-row" data-edit-session="${escapeHtml(session.id)}" title="点击修改这段时间">
      <span class="kind-badge ${session.kind}">${session.kind === 'screen' ? '屏幕时间' : '游戏时间'}</span>
      <div class="record-main"><strong>${escapeHtml(startText)} → ${escapeHtml(endText)}</strong><small>${escapeHtml(session.note) || '未填写备注'} · ${session.source === 'manual' ? '补录' : '在线计时'}</small></div>
      <span class="record-duration">${formatDuration(left, right)}</span>
      <div class="record-actions">
        <button class="record-edit" type="button" data-edit-session="${escapeHtml(session.id)}">修改</button>
        ${active ? '' : `<button class="record-delete" type="button" data-delete-session="${escapeHtml(session.id)}">删除</button>`}
      </div>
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
      <div class="leader-person"><strong>${escapeHtml(row.displayName)}${row.isMe ? '（我）' : ''}</strong></div>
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
  if (!confirm('删除这条记录？删除后无法恢复。')) return false;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (state.editingSessionId === id && $('session-dialog').open) $('session-dialog').close();
    await refreshAccount();
    toast('记录已删除');
    return true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}

function findSession(id) {
  return (state.account?.sessions ?? []).find((session) => session.id === id) ?? null;
}

function openSessionEditor(id) {
  const session = findSession(id);
  if (!session) return;
  const active = session.endedAt == null;
  state.editingSessionId = id;
  const kind = $('session-edit-kind');
  kind.className = `kind-badge ${session.kind}`;
  kind.textContent = session.kind === 'screen' ? '屏幕时间' : '游戏时间';
  $('session-edit-note').textContent = `${session.note || '未填写备注'} · ${session.source === 'manual' ? '补录' : '在线计时'}`;
  $('session-start').value = shanghaiInputValue(session.startedAt);
  $('session-end').value = active ? '' : shanghaiInputValue(session.endedAt);
  $('session-end').disabled = active;
  $('session-end').required = !active;
  $('session-edit-hint').textContent = active
    ? '这段计时正在进行中，目前只能修改开始时间；结束时间会在计时结束后自动记录。'
    : '时间按北京时间填写。跨天时段会按自然日分别统计。';
  $('session-delete').hidden = active;
  $('session-edit-error').textContent = '';
  $('session-save').disabled = false;
  $('session-dialog').showModal();
  requestAnimationFrame(() => $('session-start').focus());
}

function closeSessionEditor() {
  if (state.sessionEditBusy) return;
  state.editingSessionId = null;
  $('session-dialog').close();
}

async function saveSessionEdit(event) {
  event.preventDefault();
  if (state.sessionEditBusy) return;
  const session = findSession(state.editingSessionId);
  if (!session) {
    $('session-edit-error').textContent = '找不到这条记录，请关闭后刷新页面';
    return;
  }
  const active = session.endedAt == null;
  const startValue = $('session-start').value;
  const endValue = $('session-end').value;
  const originalStartValue = shanghaiInputValue(session.startedAt);
  const originalEndValue = active ? '' : shanghaiInputValue(session.endedAt);
  const startedAt = startValue === originalStartValue ? session.startedAt : parseShanghaiInputValue(startValue);
  const endedAt = active ? null : (endValue === originalEndValue ? session.endedAt : parseShanghaiInputValue(endValue));
  const now = Date.now();
  let message = '';
  if (!Number.isFinite(startedAt)) message = '请填写有效的开始时间';
  else if (startedAt > now + 60_000) message = '开始时间不能晚于现在';
  else if (active && now - startedAt > 7 * DAY_MS) message = '正在进行的记录不能超过 7 天';
  else if (!active && !Number.isFinite(endedAt)) message = '请填写有效的结束时间';
  else if (!active && endedAt <= startedAt) message = '结束时间需晚于开始时间';
  else if (!active && endedAt > now + 60_000) message = '结束时间不能晚于现在';
  else if (!active && endedAt - startedAt > 7 * DAY_MS) message = '单段记录不能超过 7 天';
  if (message) {
    $('session-edit-error').textContent = message;
    return;
  }

  $('session-edit-error').textContent = '';
  state.sessionEditBusy = true;
  $('session-save').disabled = true;
  $('session-delete').disabled = true;
  $('session-cancel').disabled = true;
  $('session-close').disabled = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(session.id)}`, {
      method: 'PATCH',
      body: { startedAt, endedAt },
    });
    state.editingSessionId = null;
    $('session-dialog').close();
    await refreshAccount();
    toast('这段时间已更新');
  } catch (error) {
    $('session-edit-error').textContent = error.message;
    if (error.status === 404) await refreshAccount();
  } finally {
    state.sessionEditBusy = false;
    $('session-save').disabled = false;
    $('session-delete').disabled = false;
    $('session-cancel').disabled = false;
    $('session-close').disabled = false;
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
    await refreshAccount({ leaderboard: false });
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
    await refreshAccount({ leaderboard: false });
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
    toast('账号已创建，可以开始记录时间了');
  } catch (error) {
    $('register-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('logout-button').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* local logout still clears UI */ }
  showAuth();
});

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
  state.calendarCentered = false;
  const selectedYear = state.selectedDay == null ? null : Number(shanghaiDayKey(state.selectedDay).slice(0, 4));
  if (selectedYear !== state.calendarYear) {
    const today = shanghaiDayStart(Date.now());
    const currentYear = Number(shanghaiDayKey(today).slice(0, 4));
    state.selectedDay = state.calendarYear === currentYear
      ? today
      : shanghaiDayStartFromKey(`${state.calendarYear}-01-01`);
  }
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
  renderCalendarCaption(state.selectedDay);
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
  renderCalendar();
  renderRecords();
});

$('manual-button').addEventListener('click', openManualDialog);
$('manual-close').addEventListener('click', () => $('manual-dialog').close());
$('manual-form').addEventListener('submit', saveManualSession);
$('session-close').addEventListener('click', closeSessionEditor);
$('session-cancel').addEventListener('click', closeSessionEditor);
$('session-delete').addEventListener('click', () => {
  if (state.editingSessionId) deleteSession(state.editingSessionId);
});
$('session-edit-form').addEventListener('submit', saveSessionEdit);
$('session-dialog').addEventListener('cancel', (event) => {
  if (state.sessionEditBusy) event.preventDefault();
});
$('day-adjust-form').addEventListener('submit', saveDayAdjustment);
$('clear-adjustment').addEventListener('click', clearDayAdjustment);
$('record-list').addEventListener('click', (event) => {
  const deleteButton = event.target.closest('[data-delete-session]');
  if (deleteButton) {
    deleteSession(deleteButton.dataset.deleteSession);
    return;
  }
  const row = event.target.closest('[data-edit-session]');
  if (row) openSessionEditor(row.dataset.editSession);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.account) refreshAccount();
});

setInterval(() => {
  if (state.account) renderMetrics();
}, 1000);

setInterval(() => {
  if (state.account && !document.hidden && !document.querySelector('dialog[open]')) {
    refreshAccount();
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
