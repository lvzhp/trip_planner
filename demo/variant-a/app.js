/* ============================================================
   方案 A · 对话主线（Chat-led）— 交互逻辑
   普通 <script>，无模块、无构建，file:// 直接可跑。
   数据来自 TP / 地图来自 TPMap / 气泡工具来自 TPChat。
   ============================================================ */
(function () {
  'use strict';

  /* ---------------- 小工具 ---------------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  const esc = s => TPChat.esc(s);
  const num = n => Number(n);

  const STATUS = {
    confirmed: { label: '已确认', cls: 'ok', dot: 'ok' },
    proposed: { label: '待确认', cls: 'warn', dot: 'warn' },
    draft: { label: '待细化', cls: 'draft', dot: '' },
  };
  const CONFLICT_STOP = { 'c-d2': 'd2-4', 'c-d3': 'd3-1' };
  const CONFLICT_RESOLVED = {
    'c-d2': '打车点改到才村北入口，17:15 出发，能赶上 18:52 的日落。',
    'c-d3': '玉带路挪到上午，索道 15:30 前一定下山。',
  };

  /* ---------------- state ---------------- */
  const days = TP.days.map(d => ({
    index: d.index,
    date: d.date,
    weekday: d.weekday,
    theme: d.theme,
    status: d.status,
    summary: d.summary,
    stops: d.stops.map(s => Object.assign({}, s)),
  }));

  const state = {
    activeDay: 2,
    tripTab: 'itinerary',
    selectedStop: null,
    context: null,
    chat: [],
    typing: false,
    busy: false,
    suggestions: true,
    resolved: new Set(),
    tripOpen: false,
    mobileTab: 'chat',
    notesOpen: false,
    detailId: null,
  };

  let uid = 0;
  const nextId = () => 'm' + (++uid);

  const isMobileView = () => window.matchMedia('(max-width: 1023px)').matches;
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const dayModel = n => days.find(d => d.index === n) || null;
  const dayColor = n => 'var(--day-' + (((n - 1) % 12) + 1) + ')';
  const dotClass = status => (STATUS[status] || STATUS.draft).dot;
  const confirmedCount = () => days.filter(d => d.status === 'confirmed').length;
  const dayLabel = d => 'Day ' + d.index;
  const dateShort = d => d.date.replace('月', '/').replace('日', '');
  const timeSpan = d => d.stops.length ? d.stops[0].start + '–' + d.stops[d.stops.length - 1].end : '';
  const shortStop = title => String(title).split(/\s*·\s*/)[0].trim();

  function findStop(id) {
    for (const d of days) {
      const s = d.stops.find(x => x.id === id);
      if (s) return { day: d, stop: s };
    }
    return null;
  }

  function latestPatch(dayIndex) {
    let found = null;
    state.chat.forEach(m => {
      if (m.diff && m.diff.day === dayIndex && !m.diff.undone) found = m;
    });
    return found;
  }

  function captureTimes(dayIndex) {
    const d = dayModel(dayIndex);
    const snap = {};
    if (d) d.stops.forEach(s => { snap[s.id] = [s.start, s.end]; });
    return snap;
  }

  function snapshotTimes(dayIndex, patchTimes) {
    const before = {};
    const changed = [];
    if (!patchTimes) return { before, changed };
    Object.keys(patchTimes).forEach(id => {
      const hit = findStop(id);
      if (!hit) return;
      const pair = patchTimes[id];
      before[id] = [hit.stop.start, hit.stop.end];
      if (hit.stop.start !== pair[0] || hit.stop.end !== pair[1]) changed.push(id);
      hit.stop.start = pair[0];
      hit.stop.end = pair[1];
    });
    return { before, changed };
  }

  /* ---------------- DOM ---------------- */
  const els = {};
  function cacheEls() {
    els.app = $('#app');
    els.chatCol = $('#chatCol');
    els.chatScroll = $('#chatScroll');
    els.chatInner = $('#chatInner');
    els.stickyDays = $('#stickyDays');
    els.spNum = $('#spNum');
    els.spBars = $('#spBars');
    els.stickyProgress = $('.sticky-progress');
    els.ta = $('#ta');
    els.sendBtn = $('.send-btn');
    els.ctxRow = $('#ctxRow');
    els.ctxLabel = $('#ctxLabel');
    els.composer = $('#composer');
    els.tripPanel = $('#tripPanel');
    els.panelDays = $('#panelDays');
    els.panelProgD = $('#panelProgD');
    els.panelProgM = $('#panelProgM');
    els.panelDayHint = $('#panelDayHint');
    els.itineraryView = $('#itineraryView');
    els.mapView = $('#mapView');
    els.mapDayPill = $('#mapDayPill');
    els.mapMini = $('#mapMini');
    els.panelFoot = $('#panelFoot');
    els.meView = $('#meView');
    els.meProgress = $('#meProgress');
    els.tabbar = $('#tabbar');
    els.tabBtns = $$('.tab-btn');
    els.moreMenu = $('#moreMenu');
    els.moreBtn = $('[data-act="more"]');
    els.sheet = $('#detailSheet');
    els.sheetScrim = $('#sheetScrim');
    els.sheetTitle = $('#sheetTitle');
    els.sheetSub = $('#sheetSub');
    els.sheetBody = $('#sheetBody');
    els.sheetFoot = $('#sheetFoot');
    els.notes = $('#notes');
    els.notesScrim = $('#notesScrim');
    els.noteToggle = $('#noteToggle');
    els.toastHost = $('#toastHost');
    els.segButtons = $$('.panel-toolbar .segmented button');
  }

  let map = null;

  /* ---------------- 渲染：对话 ---------------- */

  function bubbleText(lines) {
    return esc((lines || []).join('\n\n'));
  }

  function statusPill(status) {
    const meta = STATUS[status] || STATUS.draft;
    return '<span class="st-pill ' + meta.cls + '">' + meta.label + '</span>';
  }

  function typeTag(type, label) {
    const mapCls = { visit: 'visit', meal: 'meal', stay: 'stay', transit: 'transit', free: 'free', shop: 'shop' };
    return '<span class="tag ' + (mapCls[type] || '') + '">' + esc(label || type) + '</span>';
  }

  function conflictTitle(c) {
    return c.id === 'c-d2' ? '生态廊道限行' : '索道末班时间';
  }

  function conflictBlock(dayIndex) {
    const list = TP.conflicts.filter(c => c.day === dayIndex);
    if (!list.length) return '';
    const c = list[0];
    if (state.resolved.has(c.id)) {
      return (
        '<div class="conflict-box done">' +
          '<div class="cf-head">' +
            '<span class="cf-ic">' + TPIcon('check', 14) + '</span>' +
            '<span class="cf-title">已处理 · ' + esc(conflictTitle(c)) + '</span>' +
          '</div>' +
          '<p class="cf-msg">' + esc(CONFLICT_RESOLVED[c.id] || '已在对话中处理。') + '</p>' +
        '</div>'
      );
    }
    return (
      '<div class="conflict-box">' +
        '<div class="cf-head">' +
          '<span class="cf-ic">' + TPIcon('warn', 14) + '</span>' +
          '<span class="cf-title">' + esc(c.type) + ' · ' + esc(conflictTitle(c)) + '</span>' +
          '<button class="cf-ai" type="button" data-act="conflict" data-day="' + dayIndex + '">让 AI 处理</button>' +
        '</div>' +
        '<p class="cf-msg">' + esc(c.message) + '</p>' +
        '<p class="cf-sug">建议：' + esc(c.suggestion) + '</p>' +
      '</div>'
    );
  }

  function diffNoteFor(msg, stopId) {
    if (!msg.diff || msg.diff.undone) return '';
    if (!msg.diff.marked.includes(stopId)) return '';
    const before = msg.diff.before[stopId];
    const hit = findStop(stopId);
    if (!before || !hit) return '已调整';
    const os = before[0], oe = before[1];
    const s = hit.stop.start, e = hit.stop.end;
    if (os !== s && oe !== e) return '原 ' + os + '–' + oe;
    if (os !== s) return '原 ' + os + ' 出发';
    if (oe !== e) return '原 ' + oe + ' 结束';
    return '已调整';
  }

  function stopRow(opts) {
    const stop = opts.stop;
    const time = opts.time || [stop.start, stop.end];
    const changed = !!opts.changed;
    const note = opts.note || '';
    return (
      '<div class="dc-row' + (changed ? ' is-changed' : '') + '">' +
        '<div class="dc-time num">' + esc(time[0]) + '<i>' + esc(time[1]) + '</i></div>' +
        '<div class="dc-main">' +
          '<div class="dc-rowtitle"><b>' + esc(stop.title) + '</b>' + typeTag(stop.type, stop.typeLabel) + '</div>' +
          '<div class="dc-rowmeta">' + esc(stop.poi) + ' · ' + esc(stop.meta) + '</div>' +
          (changed && note ? '<div class="dc-diff">' + esc(note) + '</div>' : '') +
        '</div>' +
      '</div>'
    );
  }

  function chatDayCard(msg) {
    const day = dayModel(msg.cardDay);
    if (!day) return '';
    const isPreview = !!msg.opening;
    const diff = msg.diff && !msg.diff.undone ? msg.diff : null;
    const marked = new Set(diff ? diff.marked : []);
    const superseded = isPreview && !!latestPatch(day.index);
    const snap = isPreview && msg.snap ? msg.snap : null;
    const first = day.stops[0];
    const rows = day.stops.map(s => {
      const t = snap && snap[s.id] ? snap[s.id] : [s.start, s.end];
      return stopRow({
        stop: s,
        time: t,
        changed: marked.has(s.id),
        note: diff ? diffNoteFor(msg, s.id) : '',
      });
    }).join('');

    let pill;
    if (day.status === 'confirmed') pill = statusPill('confirmed');
    else if (isPreview) pill = '<span class="st-pill preview">初稿</span>';
    else pill = statusPill(day.status);

    const right = '<div class="dc-right">' + pill +
      (diff ? '<span class="dc-badge">' + TPIcon('refresh', 11) + ' ' + diff.marked.length + ' 处改动</span>' : '') +
      (superseded ? '<span class="dc-superseded">已被更新</span>' : '') +
      '</div>';

    const foot = isPreview
      ? '<button class="btn" type="button" data-act="open-book" data-day="' + day.index + '">' + TPIcon('book', 16) + '查看完整行程书</button>'
      : '<button class="btn" type="button" data-act="open-book" data-day="' + day.index + '">查看行程书</button>' +
        (day.status === 'confirmed'
          ? '<span class="dc-ok">' + TPIcon('check', 15) + '这一天已确认</span>'
          : '<button class="btn btn-primary" type="button" data-act="confirm-day" data-day="' + day.index + '">确认这一天</button>');

    return (
      '<section class="day-card' + (isPreview ? ' is-preview' : '') + '" aria-label="Day ' + day.index + ' 当天卡">' +
        '<div class="dc-head">' +
          '<span class="dc-day" style="--dc:' + dayColor(day.index) + '">Day ' + day.index + '</span>' +
          '<div class="dc-title"><b>' + esc(day.theme) + '</b><span>' + esc(day.date) + ' · ' + esc(day.weekday) + '</span></div>' +
          right +
        '</div>' +
        '<div class="dc-stats">' +
          '<span>' + day.stops.length + ' 站</span><i></i>' +
          '<span>' + esc(first ? first.start : '') + ' 出发</span><i></i>' +
          '<span>' + TP.trip.people + ' 人</span>' +
        '</div>' +
        '<div class="dc-stops">' + rows + '</div>' +
        conflictBlock(day.index) +
        '<div class="dc-foot">' + foot + '</div>' +
      '</section>'
    );
  }

  function diffBar(msg, compact) {
    if (!msg || !msg.diff) return '';
    const day = dayModel(msg.diff.day);
    const label = day ? 'Day ' + day.index : '';
    if (msg.diff.undone) {
      return (
        '<div class="diff-bar undone" data-diff="' + msg.id + '">' +
          '<span class="db-ic">' + TPIcon('undo', 14) + '</span>' +
          '<span class="db-txt">已撤销 · ' + esc(label) + ' 恢复原时间</span>' +
        '</div>'
      );
    }
    const count = msg.diff.marked.length || (msg.diff.before ? Object.keys(msg.diff.before).length : 0);
    return (
      '<div class="diff-bar" data-diff="' + msg.id + '">' +
        '<span class="db-ic">' + TPIcon('check', 14) + '</span>' +
        '<span class="db-txt">已更新 ' + esc(label) + ' · <b>' + count + ' 处改动</b></span>' +
        '<button class="db-undo" type="button" data-act="undo-patch" data-msg="' + msg.id + '">撤销</button>' +
      '</div>'
    );
  }

  function chatDayCap(m) {
    const d = dayModel(m.cardDay);
    if (!d) return '';
    const meta = STATUS[d.status] || STATUS.draft;
    return (
      '<div class="chat-day-cap m-only">' +
        '<span class="dot ' + meta.dot + '"></span>' +
        '<span class="cdc-main">Day ' + d.index + ' · ' + meta.label + ' · ' + d.stops.length + ' 站</span>' +
        '<span class="cdc-prog num">已确认 ' + confirmedCount() + '/' + days.length + '</span>' +
      '</div>'
    );
  }

  function suggestionsBlock() {
    return (
      '<div class="suggest">' +
        '<div class="suggest-cap">' + TPIcon('sparkle', 13) + '接着可以这样说</div>' +
        '<div class="suggest-row">' +
          TP.suggestions.map(t =>
            '<button class="suggest-chip" type="button" data-act="suggest" data-text="' + esc(t) + '">' +
              '<span class="si-ic">' + TPIcon('sparkle', 13) + '</span>' +
              '<span class="si-txt">' + esc(t) + '</span>' +
            '</button>'
          ).join('') +
        '</div>' +
      '</div>'
    );
  }

  function userMessage(m) {
    const ctx = m.context
      ? '<div class="bubble-ctx">@Day ' + m.context.day + ' · ' + esc(m.context.stopLabel) + '</div>'
      : '';
    return (
      '<div class="msg user">' +
        '<div class="u-wrap">' +
          '<div class="bubble">' + ctx + esc(m.text) + '</div>' +
          '<div class="msg-time">' + esc(m.time) + '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function aiMessage(m) {
    const showSuggest = m.opening && state.suggestions;
    return (
      '<div class="msg ai">' +
        '<span class="avatar">' + TPIcon('sparkle', 15) + '</span>' +
        '<div class="ai-wrap">' +
          '<div class="bubble">' + bubbleText(m.lines) + '</div>' +
          (showSuggest ? suggestionsBlock() : '') +
          (m.cardDay ? chatDayCap(m) : '') +
          (m.cardDay ? chatDayCard(m) : '') +
          (m.diff ? diffBar(m) : '') +
          '<div class="msg-time">' + esc(m.time || TPChat.now()) + '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function renderChat() {
    if (!els.chatInner) return;
    const top = els.chatScroll.scrollTop;
    const divider = '<div class="day-divider"><span>今天 · ' + esc(TP.seedChat[0].time) + '</span></div>';
    els.chatInner.innerHTML = divider +
      state.chat.map(m => (m.role === 'user' ? userMessage(m) : aiMessage(m))).join('') +
      (state.typing ? TPChat.typing() : '');
    els.chatScroll.scrollTop = top;
  }

  function scrollChatToBottom(smooth) {
    const scroller = els.chatScroll;
    if (!scroller) return;
    const behavior = smooth && !reducedMotion() ? 'smooth' : 'auto';
    requestAnimationFrame(() => {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: behavior });
    });
  }

  /* ---------------- 渲染：sticky 导航 ---------------- */

  function renderSticky() {
    const count = confirmedCount();
    if (els.spNum) els.spNum.textContent = count + '/' + days.length;
    if (els.spBars) {
      els.spBars.innerHTML = days.map((d, i) => '<i class="' + (i < count ? 'on' : '') + '"></i>').join('');
    }
    if (els.stickyDays) {
      els.stickyDays.innerHTML = days.map(d =>
        '<button class="day-chip" type="button" role="tab" data-act="open-book" data-day="' + d.index + '"' +
          ' aria-selected="' + (state.activeDay === d.index) + '"' +
          ' aria-label="Day ' + d.index + '，' + esc(d.date) + '，' + (STATUS[d.status] || STATUS.draft).label + '">' +
          '<span>Day ' + d.index + '</span>' +
          '<i class="dot ' + dotClass(d.status) + '"></i>' +
        '</button>'
      ).join('');
    }
  }

  /* ---------------- 渲染：行程书 ---------------- */

  function dayTabsHTML() {
    return days.map(d =>
      '<button class="day-tab" type="button" role="tab" data-act="panel-day" data-day="' + d.index + '"' +
        ' aria-selected="' + (state.activeDay === d.index) + '"' +
        ' aria-label="Day ' + d.index + '，' + esc(d.date) + '，' + (STATUS[d.status] || STATUS.draft).label + '">' +
        '<b>Day ' + d.index + '</b>' +
        '<span class="dt-sub"><i class="dot ' + dotClass(d.status) + '"></i>' + dateShort(d) + '</span>' +
      '</button>'
    ).join('');
  }

  function stopConflictChip(dayIndex, stopId) {
    const c = TP.conflicts.find(x => x.day === dayIndex && CONFLICT_STOP[x.id] === stopId);
    if (!c || state.resolved.has(c.id)) return '';
    return '<span class="sc-warn">' + TPIcon('warn', 11) + '有冲突</span>';
  }

  function stopCardHTML(day, stop, patch) {
    const changed = !!(patch && patch.diff.marked.includes(stop.id));
    const note = patch && changed ? diffNoteFor(patch, stop.id) : '';
    const selected = state.selectedStop === stop.id;
    return (
      '<div class="tl-item' + (changed ? ' is-changed' : '') + '" style="--dc:' + dayColor(day.index) + '">' +
        '<div class="tl-rail">' +
          '<span class="tl-dot"></span>' +
          '<span class="tl-start num">' + esc(stop.start) + '</span>' +
          '<span class="tl-end num">' + esc(stop.end) + '</span>' +
        '</div>' +
        '<div class="stop-card' + (selected ? ' is-sel' : '') + (changed ? ' is-changed' : '') + '"' +
          ' data-act="select-stop" data-stop="' + stop.id + '" role="group" aria-label="' + esc(stop.title) + '">' +
          '<div class="sc-head">' +
            '<span class="sc-title">' + esc(stop.title) + '</span>' +
            '<button class="edit-btn" type="button" data-act="edit-stop" data-stop="' + stop.id + '">' +
              TPIcon('edit', 13) + '改这里' +
            '</button>' +
          '</div>' +
          '<div class="sc-poi">' + esc(stop.poi) + ' · ' + esc(stop.meta) + '</div>' +
          '<div class="sc-foot">' +
            typeTag(stop.type, stop.typeLabel) +
            stopConflictChip(day.index, stop.id) +
            (changed && note ? '<span class="sc-diff">' + TPIcon('refresh', 11) + esc(note) + '</span>' : '') +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function itineraryHTML() {
    const day = dayModel(state.activeDay);
    if (!day) return '';
    const patch = latestPatch(day.index);
    const dc = dayColor(day.index);
    const openConflicts = TP.conflicts.filter(c => c.day === day.index && !state.resolved.has(c.id)).length;
    return (
      '<div class="day-hero" style="--dc:' + dc + '">' +
        '<div class="dh-kicker">' +
          '<span class="dc-day" style="--dc:' + dc + '">Day ' + day.index + '</span>' +
          '<span class="dh-date">' + esc(day.date) + ' · ' + esc(day.weekday) + '</span>' +
          statusPill(day.status) +
        '</div>' +
        '<h2>' + esc(day.theme) + '</h2>' +
        '<p class="dh-meta">' + day.stops.length + ' 站 · ' + esc(timeSpan(day)) + ' · ' + TP.trip.people + ' 人</p>' +
        '<p class="day-summary">「' + esc(day.summary) + '」</p>' +
      '</div>' +
      (patch ? diffBar(patch, true) : '') +
      conflictBlock(day.index) +
      '<div class="timeline">' + day.stops.map(s => stopCardHTML(day, s, patch)).join('') + '</div>' +
      (openConflicts ? '' : '') +
      '<div class="day-ai-hint">' +
        '<span>' + TPIcon('sparkle', 13) + '想改哪一段，点卡片上的「改这里」在对话里说。</span>' +
      '</div>'
    );
  }

  function footHTML() {
    const day = dayModel(state.activeDay);
    if (!day) return '';
    const openConflicts = TP.conflicts.filter(c => c.day === day.index && !state.resolved.has(c.id));
    if (day.status === 'confirmed') {
      return (
        '<div class="confirmed-strip">' + TPIcon('check', 16) +
          'Day ' + day.index + ' 已确认' +
          '<span class="num">' + confirmedCount() + '/' + days.length + '</span>' +
        '</div>'
      );
    }
    return (
      (openConflicts.length
        ? '<div class="foot-note">' + TPIcon('warn', 12) + '还有 ' + openConflicts.length + ' 处冲突，可以先让 AI 处理</div>'
        : '') +
      '<button class="btn btn-primary btn-block" type="button" data-act="confirm-day" data-day="' + day.index + '">' +
        TPIcon('check', 16) + '确认这一天' +
      '</button>'
    );
  }

  function renderMapMini() {
    if (!els.mapMini) return;
    if (!state.selectedStop) { els.mapMini.innerHTML = ''; return; }
    const hit = findStop(state.selectedStop);
    if (!hit || hit.day.index !== state.activeDay) { els.mapMini.innerHTML = ''; return; }
    const day = hit.day;
    const stop = hit.stop;
    const idx = day.stops.indexOf(stop) + 1;
    els.mapMini.innerHTML =
      '<div class="map-mini">' +
        '<div class="mm-top">' +
          '<span class="dc-day" style="--dc:' + dayColor(day.index) + '">Day ' + day.index + '</span>' +
          '<span class="tiny faint">第 ' + idx + ' 站</span>' +
          '<button class="mm-close" type="button" data-act="clear-selection" aria-label="关闭地点卡">' +
            TPIcon('x', 15) +
          '</button>' +
        '</div>' +
        '<h4>' + esc(stop.title) + '</h4>' +
        '<div class="mm-time num">' + esc(stop.start) + '–' + esc(stop.end) + '</div>' +
        '<div class="mm-meta">' + esc(stop.poi) + ' · ' + esc(stop.meta) + '</div>' +
        '<div class="mm-actions">' +
          '<button class="btn" type="button" data-act="nav-stop">' + TPIcon('pin', 15) + '导航</button>' +
          '<button class="btn btn-primary" type="button" data-act="edit-stop" data-stop="' + stop.id + '">' +
            TPIcon('edit', 15) + '改这里' +
          '</button>' +
        '</div>' +
      '</div>';
  }

  function renderPanel() {
    const day = dayModel(state.activeDay);
    if (!day) return;
    const count = confirmedCount();
    if (els.panelDays) els.panelDays.innerHTML = dayTabsHTML();
    [els.panelProgD, els.panelProgM].forEach(el => {
      if (el) el.textContent = '已确认 ' + count + '/' + days.length;
    });
    if (els.panelDayHint) els.panelDayHint.textContent = 'Day ' + day.index + ' · ' + day.stops.length + ' 站';
    els.segButtons.forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === state.tripTab)));

    const mapOn = state.tripTab === 'map';
    if (els.itineraryView) {
      els.itineraryView.hidden = mapOn;
      if (!mapOn) {
        const top = els.itineraryView.scrollTop;
        els.itineraryView.innerHTML = itineraryHTML();
        els.itineraryView.scrollTop = top;
      }
    }
    if (els.mapView) els.mapView.hidden = !mapOn;
    if (map) {
      map.setDay(day.index);
      map.select(state.selectedStop);
    }
    if (els.mapDayPill) els.mapDayPill.textContent = 'Day ' + day.index + ' · ' + day.stops.length + ' 站';
    if (els.panelFoot) els.panelFoot.innerHTML = footHTML();
    if (mapOn) renderMapMini();
  }

  /* ---------------- 渲染：我的 ---------------- */

  function renderMe() {
    if (els.meProgress) els.meProgress.textContent = confirmedCount() + '/' + days.length;
  }

  function renderContext() {
    if (!els.ctxRow) return;
    const ctx = state.context;
    if (ctx) {
      els.ctxRow.hidden = false;
      els.ctxLabel.textContent = '@Day ' + ctx.day + ' · ' + ctx.stopLabel;
      els.ta.placeholder = isMobileView()
        ? '想怎么改「' + ctx.stopLabel + '」…'
        : '说说想怎么改『' + ctx.stopLabel + '』…';
    } else {
      els.ctxRow.hidden = true;
      els.ta.placeholder = '对这份行程说点什么…';
    }
    TPChat.autoGrow(els.ta, isMobileView() ? 108 : 120);
  }

  function renderAll() {
    renderChat();
    renderSticky();
    renderContext();
    renderPanel();
    renderMe();
  }

  /* ---------------- 视图控制 ---------------- */

  function setActiveDay(n) {
    if (!dayModel(n)) return;
    state.activeDay = n;
    state.selectedStop = null;
    renderSticky();
    renderPanel();
  }

  function openTrip(day) {
    if (day && dayModel(day)) setActiveDay(day);
    if (isMobileView()) {
      setMobileTab('trip');
    } else {
      state.tripOpen = true;
      els.app.classList.add('trip-open');
      els.tripPanel.inert = false;
      els.tripPanel.setAttribute('aria-hidden', 'false');
    }
    closeMore();
    renderPanel();
  }

  function closeTrip() {
    if (isMobileView()) { setMobileTab('chat'); return; }
    state.tripOpen = false;
    els.app.classList.remove('trip-open');
    els.tripPanel.inert = true;
    els.tripPanel.setAttribute('aria-hidden', 'true');
  }

  function setTripTab(tab) {
    if (tab !== 'itinerary' && tab !== 'map') return;
    state.tripTab = tab;
    if (tab === 'map' && map) { map.setDay(state.activeDay); map.select(state.selectedStop); }
    renderPanel();
  }

  function setMobileTab(tab) {
    state.mobileTab = tab;
    els.app.setAttribute('data-mtab', tab);
    els.tabBtns.forEach(b => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    });
    const onTrip = tab === 'trip';
    const onMe = tab === 'me';
    els.tripPanel.inert = !onTrip;
    els.tripPanel.setAttribute('aria-hidden', String(!onTrip));
    els.meView.inert = !onMe;
    els.meView.setAttribute('aria-hidden', String(!onMe));
    els.chatCol.inert = tab !== 'chat';
    if (onTrip) renderPanel();
    if (onMe) renderMe();
    closeMore();
  }

  /* ---------------- 详情 sheet ---------------- */

  function openDetail(stopId) {
    if (!isMobileView()) return;
    const hit = findStop(stopId);
    if (!hit) return;
    const day = hit.day;
    const stop = hit.stop;
    const idx = day.stops.indexOf(stop) + 1;
    state.detailId = stopId;
    state.selectedStop = stopId;
    els.sheetTitle.textContent = stop.title;
    els.sheetSub.textContent = 'Day ' + day.index + ' · 第 ' + idx + ' 站 · ' + day.date;
    const c = TP.conflicts.find(x => x.day === day.index && CONFLICT_STOP[x.id] === stopId);
    els.sheetBody.innerHTML =
      '<div class="dt-time num">' + esc(stop.start) + '–' + esc(stop.end) + '<span>' + esc(stop.typeLabel) + '</span></div>' +
      '<div class="dt-row"><span class="dt-ic">' + TPIcon('pin', 16) + '</span><span class="dt-k">地点</span><span class="dt-v">' + esc(stop.poi) + '</span></div>' +
      '<div class="dt-row"><span class="dt-ic">' + TPIcon('info', 16) + '</span><span class="dt-k">说明</span><span class="dt-v">' + esc(stop.meta) + '</span></div>' +
      (c && !state.resolved.has(c.id)
        ? '<div class="dt-round"><span class="cf-ic">' + TPIcon('warn', 15) + '</span><span>' + esc(c.message) + '</span></div>'
        : '') +
      '<div class="dt-row"><span class="dt-ic">' + TPIcon('clock', 16) + '</span><span class="dt-k">安排</span><span class="dt-v">' + esc(day.theme) + ' · 共 ' + day.stops.length + ' 站</span></div>';
    els.sheetFoot.innerHTML =
      '<button class="btn" type="button" data-act="nav-stop">' + TPIcon('pin', 16) + '导航</button>' +
      '<button class="btn btn-primary" type="button" data-act="edit-stop" data-stop="' + stop.id + '">' + TPIcon('edit', 16) + '改这里</button>';
    els.sheet.classList.add('open');
    els.sheet.inert = false;
    els.sheet.setAttribute('aria-hidden', 'false');
    els.sheetScrim.classList.add('open');
    els.sheet.querySelector('.sheet-body').scrollTop = 0;
  }

  function closeDetail() {
    if (!els.sheet) return;
    els.sheet.classList.remove('open');
    els.sheet.inert = true;
    els.sheet.setAttribute('aria-hidden', 'true');
    els.sheetScrim.classList.remove('open');
    state.detailId = null;
  }

  /* ---------------- 改这里 ---------------- */

  function focusComposer() {
    if (!els.ta) return;
    try { els.ta.focus({ preventScroll: true }); } catch (e) { els.ta.focus(); }
    TPChat.autoGrow(els.ta, isMobileView() ? 108 : 120);
  }

  function startEdit(stopId) {
    const hit = findStop(stopId);
    if (!hit) return;
    state.selectedStop = stopId;
    state.context = {
      day: hit.day.index,
      stopId: stopId,
      stopLabel: shortStop(hit.stop.title),
    };
    closeDetail();
    if (isMobileView()) setMobileTab('chat');
    else closeTrip();
    renderContext();
    const wait = isMobileView() ? 290 : 40;
    setTimeout(() => {
      renderPanel();
      focusComposer();
      scrollChatToBottom(false);
    }, wait);
    showToast('已引用「' + shortStop(hit.stop.title) + '」· 说一句想怎么改', { icon: 'edit' });
  }

  function clearContext() {
    state.context = null;
    renderContext();
    focusComposer();
  }

  /* ---------------- 冲突 ---------------- */

  function handleConflict(dayIndex) {
    const c = TP.conflicts.find(x => x.day === dayIndex);
    if (!c) return;
    const draft = dayIndex === 2
      ? '生态廊道的限行怎么绕？我想保住 18:52 的日落。'
      : '索道 15:30 停运，怎么排才不会超时？';
    const stop = CONFLICT_STOP[c.id];
    state.context = {
      day: dayIndex,
      stopId: stop,
      stopLabel: conflictTitle(c),
    };
    closeDetail();
    if (isMobileView()) setMobileTab('chat');
    else closeTrip();
    els.ta.value = draft;
    TPChat.autoGrow(els.ta, isMobileView() ? 108 : 120);
    renderContext();
    setTimeout(focusComposer, isMobileView() ? 290 : 40);
    showToast('已把这条冲突放进对话 · 按发送交给 AI', { icon: 'warn' });
  }

  /* ---------------- 发送 ---------------- */

  function submit() {
    const text = (els.ta.value || '').trim();
    if (!text) {
      showToast('先写一句想改的地方，比如「下午想睡个午觉」', { icon: 'info' });
      focusComposer();
      return;
    }
    if (state.busy) {
      showToast('等 AI 回完这一条，再继续改', { icon: 'clock' });
      return;
    }
    sendText(text);
  }

  function sendText(text) {
    if (state.busy) {
      showToast('等 AI 回完这一条，再继续改', { icon: 'clock' });
      return;
    }
    const clean = String(text || '').trim();
    if (!clean) return;
    const context = state.context ? Object.assign({}, state.context) : null;
    state.busy = true;
    state.suggestions = false;

    state.chat.push({
      id: nextId(),
      role: 'user',
      text: clean,
      time: TPChat.now(),
      context: context,
    });
    state.context = null;
    els.ta.value = '';
    TPChat.autoGrow(els.ta, isMobileView() ? 108 : 120);
    renderContext();
    renderChat();
    scrollChatToBottom(true);

    const reply = TP.replyTo(clean);
    state.typing = true;
    renderChat();
    scrollChatToBottom(true);

    window.setTimeout(() => {
      state.typing = false;
      const msg = {
        id: nextId(),
        role: 'ai',
        lines: (reply.lines || []).slice(),
        time: TPChat.now(),
        cardDay: reply.patchDay || null,
      };
      if (reply.patchDay) {
        const snap = snapshotTimes(reply.patchDay, reply.patchTimes);
        const marked = (reply.patchTimes ? snap.changed : (reply.changed || [])).filter(id => !!findStop(id));
        msg.diff = {
          day: reply.patchDay,
          before: snap.before,
          marked: marked,
          undone: false,
          resolved: [],
        };
        TP.conflicts
          .filter(c => c.day === reply.patchDay && !state.resolved.has(c.id))
          .forEach(c => {
            state.resolved.add(c.id);
            msg.diff.resolved.push(c.id);
          });
      }
      state.chat.push(msg);
      state.busy = false;
      renderAll();
      scrollChatToBottom(true);
      if (reply.confirmDay) {
        setTimeout(() => confirmDay(reply.confirmDay), 120);
      }
    }, Math.max(300, reply.delay || 900));
  }

  function undoPatch(msgId) {
    const msg = state.chat.find(m => m.id === msgId);
    if (!msg || !msg.diff || msg.diff.undone) return;
    Object.keys(msg.diff.before).forEach(id => {
      const hit = findStop(id);
      if (!hit) return;
      const pair = msg.diff.before[id];
      hit.stop.start = pair[0];
      hit.stop.end = pair[1];
    });
    (msg.diff.resolved || []).forEach(id => state.resolved.delete(id));
    msg.diff.undone = true;
    renderAll();
    showToast('已撤销 Day ' + msg.diff.day + ' 的改动 · 时间已恢复', { icon: 'undo' });
  }

  /* ---------------- 确认 ---------------- */

  function confirmDay(n) {
    const day = dayModel(n);
    if (!day) return;
    if (day.status === 'confirmed') {
      showToast('Day ' + n + ' 已经是已确认了', { icon: 'check' });
      return;
    }
    const prev = day.status;
    day.status = 'confirmed';
    renderAll();
    const count = confirmedCount();
    showToast('Day ' + n + ' 已确认 · 进度 ' + count + '/' + days.length, {
      icon: 'check',
      duration: 6000,
      actionLabel: '撤销',
      onAction: () => {
        day.status = prev;
        renderAll();
        showToast('已撤销确认 · Day ' + n + ' 回到' + (STATUS[prev] || STATUS.draft).label, { icon: 'undo' });
      },
    });
  }

  /* ---------------- 更多菜单 ---------------- */

  function toggleMore() {
    const open = !els.moreMenu.classList.contains('open');
    els.moreMenu.classList.toggle('open', open);
    if (els.moreBtn) els.moreBtn.setAttribute('aria-expanded', String(open));
  }

  function closeMore() {
    if (!els.moreMenu) return;
    els.moreMenu.classList.remove('open');
    if (els.moreBtn) els.moreBtn.setAttribute('aria-expanded', 'false');
  }

  /* ---------------- 设计说明 ---------------- */

  function openNotes(noteIndex) {
    state.notesOpen = true;
    els.notes.classList.add('open');
    els.notes.inert = false;
    els.notes.setAttribute('aria-hidden', 'false');
    els.notesScrim.classList.add('open');
    closeMore();
    if (noteIndex) {
      const item = document.getElementById('note-' + noteIndex);
      if (item) {
        setTimeout(() => {
          item.scrollIntoView({ block: 'center' });
          item.classList.remove('is-focus');
          void item.offsetWidth;
          item.classList.add('is-focus');
          setTimeout(() => item.classList.remove('is-focus'), 1500);
        }, 280);
      }
    }
  }

  function closeNotes() {
    state.notesOpen = false;
    els.notes.classList.remove('open');
    els.notes.inert = true;
    els.notes.setAttribute('aria-hidden', 'true');
    els.notesScrim.classList.remove('open');
  }

  /* ---------------- Toast ---------------- */

  let toastTimer = null;
  function hideToast() {
    if (!els.toastHost) return;
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    const node = els.toastHost.firstElementChild;
    if (!node) return;
    node.classList.remove('show');
    window.setTimeout(() => {
      if (node.parentNode === els.toastHost) els.toastHost.innerHTML = '';
    }, 220);
  }

  function showToast(message, opts) {
    opts = opts || {};
    if (!els.toastHost) return;
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    els.toastHost.innerHTML = '';
    const icon = opts.icon ? '<span class="toast-ic">' + TPIcon(opts.icon, 16) + '</span>' : '';
    const action = opts.actionLabel
      ? '<button class="toast-act" type="button">' + esc(opts.actionLabel) + '</button>'
      : '';
    els.toastHost.innerHTML =
      '<div class="toast">' + icon +
        '<span class="toast-msg">' + esc(message) + '</span>' +
        action +
      '</div>';
    const node = els.toastHost.firstElementChild;
    requestAnimationFrame(() => node.classList.add('show'));
    const act = node.querySelector('.toast-act');
    if (act && opts.onAction) {
      act.addEventListener('click', () => {
        hideToast();
        opts.onAction();
      });
    }
    toastTimer = setTimeout(() => {
      toastTimer = null;
      hideToast();
    }, opts.duration || 5200);
  }

  /* ---------------- 事件 ---------------- */

  function handleAct(el) {
    const act = el.dataset.act;
    switch (act) {
      case 'back':
        showToast('返回行程列表 · 原型中略', { icon: 'back' });
        break;
      case 'share':
        showToast('分享链接已生成 · 原型演示', { icon: 'share' });
        break;
      case 'more':
        toggleMore();
        break;
      case 'more-toast':
        showToast(el.dataset.msg || '原型演示', { icon: 'info' });
        closeMore();
        break;
      case 'open-book':
        openTrip(el.dataset.day ? num(el.dataset.day) : null);
        break;
      case 'close-trip':
        closeTrip();
        break;
      case 'm-back-chat':
        setMobileTab('chat');
        break;
      case 'panel-day':
        setActiveDay(num(el.dataset.day));
        break;
      case 'seg':
        setTripTab(el.dataset.tab);
        break;
      case 'select-stop': {
        const id = el.dataset.stop;
        if (!id) break;
        state.selectedStop = id;
        if (map) map.select(id);
        renderPanel();
        if (isMobileView()) openDetail(id);
        break;
      }
      case 'clear-selection':
        state.selectedStop = null;
        if (map) map.select(null);
        renderPanel();
        break;
      case 'edit-stop':
        startEdit(el.dataset.stop);
        break;
      case 'confirm-day':
        confirmDay(num(el.dataset.day));
        break;
      case 'undo-patch':
        undoPatch(el.dataset.msg);
        break;
      case 'suggest':
        if (isMobileView()) closeDetail();
        sendText(el.dataset.text || '');
        break;
      case 'conflict':
        handleConflict(num(el.dataset.day));
        break;
      case 'send':
        submit();
        break;
      case 'mic':
        showToast('语音输入在原型中略 · 先用输入框试试', { icon: 'mic' });
        break;
      case 'clear-ctx':
        clearContext();
        break;
      case 'notes':
        openNotes(el.dataset.note ? num(el.dataset.note) : 0);
        break;
      case 'notes-close':
        closeNotes();
        break;
      case 'close-sheet':
        closeDetail();
        break;
      case 'nav-stop':
        showToast('已唤起导航 · 原型演示', { icon: 'pin' });
        break;
      case 'mtab':
        setMobileTab(el.dataset.tab);
        break;
      case 'toast':
        showToast(el.dataset.msg || '原型演示', { icon: 'info' });
        break;
      default:
        break;
    }
  }

  function bindEvents() {
    document.addEventListener('click', e => {
      const actEl = e.target.closest('[data-act]');
      if (actEl) handleAct(actEl);
      if (els.moreMenu.classList.contains('open')) {
        const inMenu = e.target.closest('#moreMenu');
        const isMoreBtn = actEl && actEl.dataset.act === 'more';
        if (!inMenu && !isMoreBtn) closeMore();
      }
    });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (els.moreMenu.classList.contains('open')) { closeMore(); return; }
        if (els.sheet.classList.contains('open')) { closeDetail(); return; }
        if (els.notes.classList.contains('open')) { closeNotes(); return; }
        if (isMobileView()) {
          if (state.mobileTab !== 'chat') setMobileTab('chat');
          return;
        }
        if (state.tripOpen) closeTrip();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && document.activeElement === els.ta) {
        if (e.isComposing) return;
        e.preventDefault();
        submit();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        if (document.activeElement === els.ta) {
          e.preventDefault();
          submit();
        }
      }
    });

    els.ta.addEventListener('input', () => TPChat.autoGrow(els.ta, isMobileView() ? 108 : 120));

    window.addEventListener('resize', onResize);
  }

  let modeIsMobile = null;
  function onResize() {
    const mobileNow = isMobileView();
    if (mobileNow !== modeIsMobile) {
      modeIsMobile = mobileNow;
      closeDetail();
      if (mobileNow) {
        // 桌面侧页 -> 移动全屏页
        if (state.tripOpen) {
          state.tripOpen = false;
          els.app.classList.remove('trip-open');
          els.tripPanel.inert = false;
          setMobileTab('trip');
        } else {
          setMobileTab('chat');
        }
      } else {
        // 移动 -> 桌面
        const wasTrip = state.mobileTab === 'trip';
        els.tripPanel.inert = !wasTrip;
        state.tripOpen = wasTrip;
        els.app.classList.toggle('trip-open', wasTrip);
        els.tripPanel.setAttribute('aria-hidden', String(!wasTrip));
        els.app.setAttribute('data-mtab', 'chat');
        state.mobileTab = 'chat';
        els.chatCol.inert = false;
        els.meView.inert = true;
        els.tabBtns.forEach(b => {
          const on = b.dataset.tab === 'chat';
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-selected', String(on));
        });
        renderChat();
      }
      renderContext();
      renderPanel();
    }
  }

  /* ---------------- 初始化 ---------------- */

  function init() {
    cacheEls();

    // 静态图标插槽
    $$('[data-icon]').forEach(el => {
      el.innerHTML = TPIcon(el.getAttribute('data-icon'), num(el.getAttribute('data-size')) || 18);
    });

    // 起始对话：AI 给出初稿，等待用户拍板
    state.chat.push({
      id: nextId(),
      role: 'ai',
      lines: [TP.seedChat[0].text],
      time: TP.seedChat[0].time || '09:12',
      opening: true,
      cardDay: 2,
      snap: captureTimes(2),
    });

    // 地图
    map = TPMap.create($('#tripMap'), {
      onStop: id => {
        state.selectedStop = id;
        if (map) map.select(id);
        renderPanel();
      },
      onBlank: () => {
        if (!state.selectedStop) return;
        state.selectedStop = null;
        if (map) map.select(null);
        renderPanel();
      },
    });

    modeIsMobile = isMobileView();
    setMobileTab(state.mobileTab);
    els.moreMenu.classList.remove('open');
    bindEvents();
    renderAll();
    if (map) { map.setDay(state.activeDay); map.select(null); }
    renderContext();
  }

  init();
})();
