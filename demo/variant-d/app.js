/* ============================================================
   方案 D · 单主线工作台
   ------------------------------------------------------------
   状态源：db（TP.days 的本地副本）+ statuses + patch
   链接：正文卡片 / 地图 marker / 目录天 / 右侧上下文 共用 state
   ============================================================ */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  var esc = TPChat.esc;
  var PEOPLE = TP.trip.people;

  var STATUS = {
    confirmed: { label: '已确认', cls: 'confirmed', dot: 'ok' },
    proposed: { label: '待确认', cls: 'proposed', dot: 'warn' },
    draft: { label: '待细化', cls: 'draft', dot: '' }
  };

  var CONFLICT_TITLE = { 'c-d2': '生态廊道限行', 'c-d3': '苍山索道末班' };

  var db = TP.days.map(function (d) {
    return {
      index: d.index, date: d.date, weekday: d.weekday, theme: d.theme,
      status: d.status, summary: d.summary,
      stops: d.stops.map(function (s) { return Object.assign({}, s); })
    };
  });

  var state = {
    day: 2,
    statuses: {},
    selected: null,
    threadOpen: false,
    threadUnread: 0,
    mapOpen: false,
    view: 'itinerary',
    chip: null,
    messages: TP.seedChat.map(function (m) { return Object.assign({}, m); }),
    typing: false,
    patch: null,
    diffDismissed: false,
    conflicts: {},
    bookings: {},
    prefs: { slow: true, nap: true, fewer: true },
    mSheet: 'peek',
    chatOpen: false,
    notesOpen: false,
    modal: null,
    pop: null,
    collapsed: false,
    hintsMuted: false,
    toastAction: null,
    toastTimer: null,
    replyTimer: null,
    sheetDrag: null
  };

  db.forEach(function (d) { state.statuses[d.index] = d.status; });
  TP.conflicts.forEach(function (c) { state.conflicts[c.id] = 'open'; });
  TP.bookingItems.forEach(function (b) { state.bookings[b.id] = !!b.done; });

  var desktopMap = null;
  var mobileMap = null;

  /* ============================================================
     基础工具
     ============================================================ */
  function icon(name, size) { return TPIcon(name, size); }
  function dayByIndex(n) { for (var i = 0; i < db.length; i++) if (db[i].index === n) return db[i]; return null; }
  function currentDay() { return dayByIndex(state.day) || db[0]; }
  function dayLabel(n) { return 'Day ' + n; }
  function shortDate(d) { return d.date.replace('月', '/').replace('日', ''); }
  function dayColor(n) { return 'var(--day-' + (((n - 1) % 12) + 1) + ')'; }
  function statusOf(n) { return STATUS[state.statuses[n]] || STATUS.draft; }

  function findStop(id) {
    for (var i = 0; i < db.length; i++) {
      var d = db[i];
      for (var j = 0; j < d.stops.length; j++) {
        if (d.stops[j].id === id) return { day: d, stop: d.stops[j], index: j };
      }
    }
    return null;
  }
  function shortName(stop) { return stop.title.split(' · ')[0]; }
  function confirmedCount() {
    return db.filter(function (d) { return state.statuses[d.index] === 'confirmed'; }).length;
  }
  function openConflicts(dayIndex) {
    return TP.conflicts.filter(function (c) {
      return (dayIndex == null || c.day === dayIndex) && state.conflicts[c.id] === 'open';
    });
  }
  function conflictsForDay(dayIndex) {
    return TP.conflicts.filter(function (c) {
      return c.day === dayIndex && state.conflicts[c.id] !== 'ignored';
    });
  }
  function conflictTitle(c) { return CONFLICT_TITLE[c.id] || c.type; }
  function budgetOf(day) {
    var sum = 0;
    day.stops.forEach(function (s) {
      var meta = s.meta || '';
      var m = meta.match(/人均\s*¥([\d,]+)/);
      if (m) { sum += Number(m[1].replace(/,/g, '')) * PEOPLE; return; }
      m = meta.match(/¥([\d,]+)\s*\/\s*人/);
      if (m) { sum += Number(m[1].replace(/,/g, '')) * PEOPLE; return; }
      m = meta.match(/¥([\d,]+)/);
      if (m) sum += Number(m[1].replace(/,/g, ''));
    });
    return sum;
  }
  function transferInfo(a, b) {
    var dx = b.x - a.x, dy = b.y - a.y;
    var dist = Math.sqrt(dx * dx + dy * dy) * 0.3;
    var km = Math.max(0.3, Math.round(dist * 10) / 10);
    var min = Math.max(5, Math.round(dist / 0.35));
    return { km: km, min: min, walk: km < 1.3 };
  }
  function isDesktop() { return window.matchMedia('(min-width: 1100px)').matches; }
  function prefersReduced() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
  function smoothBehavior() { return prefersReduced() ? 'auto' : 'smooth'; }

  /* ============================================================
     渲染：顶栏 / 目录 / 正文
     ============================================================ */
  function renderProgress() {
    var on = confirmedCount();
    var meter = '';
    for (var i = 0; i < 5; i++) meter += '<i class="' + (i < on ? 'on' : '') + '"></i>';
    $('#meterSlots').innerHTML = meter;
    $('#progressText').textContent = on + '/5';
    var label = $('[data-act="progress"]');
    if (label) label.setAttribute('aria-label', '已确认 ' + on + ' / 5 天，查看确认进度');
  }

  function renderDirectory() {
    $('#dayList').innerHTML = db.map(function (d) {
      var st = statusOf(d.index);
      var cur = d.index === state.day;
      return '' +
        '<button class="day-item" data-act="day" data-day="' + d.index + '" aria-current="' + cur + '" ' +
          'title="Day ' + d.index + ' · ' + esc(d.theme) + '">' +
          '<span class="day-num">' + d.index + '</span>' +
          '<span class="day-main">' +
            '<span class="day-line"><b>Day ' + d.index + '</b>' +
              '<span class="day-date num">' + shortDate(d) + '</span>' +
              '<span class="day-state"><i class="dot ' + st.dot + '"></i>' + st.label + '</span>' +
            '</span>' +
            '<span class="day-theme">' + esc(d.theme) + '</span>' +
          '</span>' +
        '</button>';
    }).join('');

    var undone = TP.bookingItems.filter(function (b) { return !state.bookings[b.id]; }).length;
    var open = openConflicts().length;
    $('#dirLinks').innerHTML = '' +
      '<button class="dir-link" data-act="modal" data-modal="todos">' +
        icon('list', 15) + '<span class="link-text">行前待办</span>' +
        '<span class="count quiet">' + TP.bookingItems.length + '</span>' +
        '<span class="chev">' + icon('right', 12) + '</span>' +
      '</button>' +
      '<button class="dir-link" data-act="modal" data-modal="conflicts">' +
        icon('warn', 15) + '<span class="link-text">冲突提醒</span>' +
        '<span class="count ' + (open ? 'warn' : 'quiet') + '">' + open + '</span>' +
        '<span class="chev">' + icon('right', 12) + '</span>' +
      '</button>' +
      '<button class="dir-link" data-act="modal" data-modal="version">' +
        icon('layers', 15) + '<span class="link-text">版本历史</span>' +
        '<span class="count quiet">v' + TP.trip.version + '</span>' +
        '<span class="chev">' + icon('right', 12) + '</span>' +
      '</button>';

    var on = confirmedCount();
    var bars = '';
    for (var i = 0; i < 5; i++) bars += '<i class="' + (i < on ? 'on' : '') + '"></i>';
    $('#overviewBars').innerHTML = bars;
    $('#overviewTitle').textContent = '大理 5 天 · ' + TP.trip.places + ' 个地点';
  }

  function statHTML(k, v) {
    return '<div class="stat"><div class="stat-k">' + k + '</div><div class="stat-v num">' + v + '</div></div>';
  }

  function diffBannerHTML() {
    var p = state.patch;
    var day = currentDay();
    if (!p || p.accepted || p.day !== day.index || state.diffDismissed) return '';
    var n = p.ids.length || 1;
    var sub = p.times ? (n + ' 处时间调整') : (n + ' 处建议改动');
    var pending = state.statuses[p.day] === 'proposed';
    return '' +
      '<div class="diffbar" role="status">' +
        '<span class="diff-ico">' + icon('refresh', 15) + '</span>' +
        '<span class="diffbar-text"><b>' + dayLabel(p.day) + ' 已更新</b><span>' + sub + (pending ? ' · 待你确认' : '') + '</span></span>' +
        '<button class="undo-btn" data-act="undo-patch">' + icon('undo', 12) + '撤销</button>' +
        '<button class="icon-btn sm" data-act="dismiss-diff" aria-label="收起更新提示">' + icon('x', 14) + '</button>' +
      '</div>';
  }

  function dayHeadHTML(day) {
    var st = statusOf(day.index);
    var open = openConflicts(day.index).length;
    var start = day.stops[0] ? day.stops[0].start : '—';
    var end = day.stops.length ? day.stops[day.stops.length - 1].end : '—';
    return '' +
      '<div class="doc-topline">' +
        '<span class="doc-stage">' + icon('book', 14) + ' 行程书 · v' + TP.trip.version +
          '<button class="hotspot" data-act="note-jump" data-note="1" aria-label="查看设计说明第 1 条" title="为什么是行程书？见设计说明 1">1</button>' +
        '</span>' +
        '<span class="doc-autosave">' + icon('clock', 12) + ' 自动保存 09:18</span>' +
      '</div>' +
      '<div class="day-head">' +
        '<p class="doc-kicker"><span class="k-day">DAY ' + day.index + '</span><span>' + day.date + ' · ' + day.weekday + '</span></p>' +
        '<h2 class="day-title">' + esc(day.theme) + '</h2>' +
        '<div class="day-sub">' +
          '<span class="status-pill ' + st.cls + '"><i class="dot ' + st.dot + '"></i>' + st.label + '</span>' +
          '<span>' + esc(day.summary) + '</span>' +
          (open ? '<button class="mini-alert" data-act="jump-conflict">' + icon('warn', 11) + open + ' 条提醒</button>' : '') +
        '</div>' +
        '<div class="statstrip">' +
          statHTML('停留', day.stops.length + ' 站') +
          statHTML('开始', start) +
          statHTML('结束', end) +
          statHTML('当日预算', TP.fmtMoney(budgetOf(day))) +
        '</div>' +
      '</div>';
  }

  function transferHTML(a, b) {
    var t = transferInfo(a, b);
    return '' +
      '<div class="transfer">' +
        '<div></div>' +
        '<div class="transfer-rail"></div>' +
        '<div class="transfer-text">' + icon('route', 12) +
          '<span>' + (t.walk ? '步行' : '打车') + '约 <span class="num">' + t.min + '</span> 分钟 · <span class="num">' + t.km.toFixed(1) + '</span> km</span>' +
        '</div>' +
      '</div>';
  }

  function stopHTML(day, stop, i) {
    var selected = state.selected === stop.id;
    var p = state.patch;
    var patched = !!(p && p.day === day.index && p.ids.indexOf(stop.id) !== -1);
    var old = patched && p.old ? p.old[stop.id] : null;
    var timeChanged = !!(old && (old.start !== stop.start || old.end !== stop.end));
    var warn = day.index === 2 && stop.id === 'd2-4' && state.conflicts['c-d2'] === 'open';
    var hotspot = (day.index === 2 && i === 0)
      ? '<button class="hotspot" data-act="note-jump" data-note="5" aria-label="查看设计说明第 5 条" title="「改这里」为什么常驻？见设计说明 5">5</button>'
      : '';
    return '' +
      '<article class="stop' + (selected ? ' is-selected' : '') + '" data-stopcard="' + stop.id + '">' +
        '<div class="stop-time">' + stop.start +
          '<span class="end">' + stop.end + '</span>' +
        '</div>' +
        '<div class="stop-rail"><span class="stop-num">' + (i + 1) + '</span></div>' +
        '<div class="stop-card">' +
          '<button class="stop-main" data-act="select" data-stop="' + stop.id + '" aria-label="选中 ' + esc(stop.title) + '">' +
            '<span class="stop-line1">' +
              '<span class="stop-tag ' + stop.type + '">' + esc(stop.typeLabel) + '</span>' +
              (patched ? '<span class="diff-tag">' + icon('refresh', 10) + (timeChanged ? '已调整' : 'AI 建议') + '</span>' : '') +
            '</span>' +
            '<span class="stop-title">' + esc(stop.title) + '</span>' +
            '<span class="stop-meta"><span class="poi">' + esc(stop.poi) + '</span><span>·</span><span>' + esc(stop.meta) + '</span></span>' +
            (timeChanged ? '<span class="diff-note">' + icon('refresh', 11) + '<s>' + old.start + '–' + old.end + '</s>→ ' + stop.start + '–' + stop.end + '</span>' : '') +
            (warn ? '<span class="stop-warn">' + icon('warn', 11) + '18:00 后生态廊道限行 · 已有绕行方案</span>' : '') +
          '</button>' +
          '<div class="stop-actions">' +
            '<button class="link-btn" data-act="edit" data-stop="' + stop.id + '">' + icon('edit', 12) + '改这里</button>' +
            hotspot +
            '<span class="grow"></span>' +
            '<button class="stop-sec" data-act="detail" data-stop="' + stop.id + '">详情</button>' +
            '<button class="stop-sec" data-act="nav" data-stop="' + stop.id + '">导航</button>' +
          '</div>' +
        '</div>' +
      '</article>';
  }

  function timelineHTML(day) {
    var html = '<div class="timeline" style="--dayc:' + dayColor(day.index) + '">';
    day.stops.forEach(function (stop, i) {
      if (i > 0) {
        var prev = day.stops[i - 1];
        if (prev.type !== 'transit' && stop.type !== 'transit') html += transferHTML(prev, stop);
      }
      html += stopHTML(day, stop, i);
    });
    html += '</div>';
    return html;
  }

  function conflictHTML(c) {
    var st = state.conflicts[c.id];
    if (st === 'ignored') return '';
    var mitigated = st === 'mitigated';
    var sev = c.severity === 'error' ? 'error' : '';
    return '' +
      '<div class="conflict ' + sev + (mitigated ? ' mitigated' : '') + '" id="conflict-' + c.id + '">' +
        '<div class="conflict-head">' +
          '<span class="conflict-ico">' + icon(mitigated ? 'check' : 'warn', 15) + '</span>' +
          '<b>' + esc(conflictTitle(c)) + '</b>' +
          '<span class="conflict-type">' + (mitigated ? '已缓解' : esc(c.type)) + '</span>' +
        '</div>' +
        '<p>' + esc(c.message) + '</p>' +
        (mitigated
          ? '<div class="conflict-sugg"><b>已处理</b><span>AI 已给出绕行方案，并把它写进当天时间线。</span></div>' +
            '<div class="conflict-actions"><button class="ghost-link" data-act="undo-patch">撤销这次改动</button></div>'
          : '<div class="conflict-sugg"><b>建议</b><span>' + esc(c.suggestion) + '</span></div>' +
            '<div class="conflict-actions">' +
              '<button class="btn btn-sm" data-act="resolve-conflict" data-id="' + c.id + '">' + icon('sparkle', 13) + '让 AI 处理</button>' +
              '<button class="ghost-link" data-act="ignore-conflict" data-id="' + c.id + '">忽略</button>' +
            '</div>') +
      '</div>';
  }

  function afterTimelineHTML(day) {
    var list = conflictsForDay(day.index);
    if (!list.length) {
      return '<p class="doc-endnote">这一天没有待处理提醒 · 时间线可直接执行</p>';
    }
    return list.map(conflictHTML).join('') +
      '<p class="doc-endnote">行程书由 Trace 生成 · 改动会留下痕迹并可撤销</p>';
  }

  function docFootHTML(day) {
    var st = state.statuses[day.index];
    if (st === 'confirmed') {
      return '' +
        '<div class="doc-foot-inner">' +
          '<div class="foot-left">' +
            '<span class="foot-ok">' + icon('check', 14) + '这一天已确认</span>' +
            '<span class="foot-hint">进度 <b class="num">' + confirmedCount() + '/5</b> · 再次修改会退回待确认</span>' +
          '</div>' +
          '<button class="foot-btn-ghost" data-act="unconfirm" data-day="' + day.index + '">撤回确认</button>' +
        '</div>';
    }
    var open = openConflicts(day.index).length;
    var left = open
      ? '<button class="foot-btn-ghost" data-act="resolve-day">' + icon('sparkle', 13) + '让 AI 处理冲突' +
        '<span class="count warn">' + open + '</span></button>'
      : '<span class="foot-hint">确认后进度将变成 <b class="num">' + (confirmedCount() + 1) + '/5</b>，可随时撤回</span>';
    return '' +
      '<div class="doc-foot-inner">' +
        '<div class="foot-left">' + left + '</div>' +
        '<button class="btn btn-primary" data-act="confirm" data-day="' + day.index + '">' + icon('check', 15) + '确认这一天</button>' +
      '</div>';
  }

  function renderDoc(opts) {
    opts = opts || {};
    var day = currentDay();
    var scroll = $('#docScroll');
    var top = opts.resetScroll ? 0 : scroll.scrollTop;
    $('#docInner').innerHTML = diffBannerHTML() + dayHeadHTML(day) + timelineHTML(day) + afterTimelineHTML(day);
    $('#docFoot').innerHTML = docFootHTML(day);
    scroll.scrollTop = top;
  }

  /* ============================================================
     渲染：右侧上下文
     ============================================================ */
  function renderContextPane() {
    var day = currentDay();
    $('#ctxDayLabel').textContent = 'Day ' + day.index;
    renderThreadUnread();

    var chip = $('#mapDayChip');
    chip.style.setProperty('--dayc', dayColor(day.index));
    chip.innerHTML = '<span class="daypill">Day ' + day.index + '</span><span>' + esc(day.theme) +
      '</span><span class="meta">· ' + day.stops.length + ' 站</span>';

    var mchip = $('#mMapChip');
    if (mchip) {
      mchip.style.setProperty('--dayc', dayColor(day.index));
      mchip.innerHTML = '<b>Day ' + day.index + '</b><span>' + esc(day.theme) +
        '</span><span>· ' + day.stops.length + ' 站</span>';
    }

    var hint = $('#mapHint');
    var card = $('#mapSelCard');
    var found = state.selected ? findStop(state.selected) : null;

    hint.hidden = !!found;
    if (!found) {
      card.hidden = true;
      card.innerHTML = '';
      return;
    }
    var stop = found.stop;
    var idx = found.day.stops.indexOf(stop) + 1;
    card.hidden = false;
    card.style.setProperty('--dayc', dayColor(found.day.index));
    card.innerHTML = '' +
      '<div class="mapsel-top">' +
        '<span class="num-tag">' + idx + '</span>' +
        '<span>Day ' + found.day.index + '</span>' +
        '<span>·</span>' +
        '<span>' + stop.start + '–' + stop.end + '</span>' +
        '<button class="close" data-act="clear-select" aria-label="取消选中">' + icon('x', 15) + '</button>' +
      '</div>' +
      '<div class="mapsel-title">' + esc(stop.title) + '</div>' +
      '<div class="mapsel-meta">' + esc(stop.poi) + ' · ' + esc(stop.meta) + '</div>' +
      '<div class="mapsel-actions">' +
        '<button class="btn btn-sm btn-primary" data-act="edit" data-stop="' + stop.id + '">' + icon('edit', 12) + '改这里</button>' +
        '<button class="btn btn-sm" data-act="detail" data-stop="' + stop.id + '">详情</button>' +
        '<button class="btn btn-sm btn-ghost" data-act="nav" data-stop="' + stop.id + '">导航</button>' +
      '</div>';
  }

  function renderThreadUnread() {
    $$('.thread-unread').forEach(function (el) {
      if (state.threadUnread > 0) {
        el.hidden = false;
        el.textContent = state.threadUnread > 9 ? '9+' : state.threadUnread;
      } else {
        el.hidden = true;
        el.textContent = '';
      }
    });
  }

  function openThreadDrawer() {
    state.threadOpen = true;
    state.threadUnread = 0;
    var d = $('#threadDrawer');
    d.classList.add('open');
    d.setAttribute('aria-hidden', 'false');
    renderThreadUnread();
    renderThreads(true);
  }

  function closeThreadDrawer() {
    state.threadOpen = false;
    var d = $('#threadDrawer');
    d.classList.remove('open');
    d.setAttribute('aria-hidden', 'true');
  }

  /* ============================================================
     渲染：会话
     ============================================================ */
  function messageHTML(m) {
    var mine = m.role === 'user';
    var actions = '';
    if (m.actions && m.actions.length) {
      actions = '<div class="msg-actions">' + m.actions.map(function (a) {
        return '<button class="msg-action" data-act="jump-day" data-day="' + a.day + '" data-stop="' + (a.stop || '') + '">' +
          esc(a.label) + icon('arrowRight', 12) + '</button>';
      }).join('') + '</div>';
    }
    return '' +
      '<div class="msg ' + (mine ? 'user' : 'ai') + '">' +
        (mine ? '' : '<span class="avatar">' + icon('sparkle', 15) + '</span>') +
        '<div class="msg-body">' +
          (m.context ? '<span class="msg-context">' + icon('pin', 10) + esc(m.context) + '</span>' : '') +
          '<div class="bubble">' + esc(m.text) + '</div>' +
          (m.time ? '<div class="msg-time">' + esc(m.time) + '</div>' : '') +
          actions +
        '</div>' +
      '</div>';
  }

  function threadHTML() {
    var html = '<div class="thread-day">' + icon('sparkle', 11) + '今天 · 与 Trace 的对话</div>';
    state.messages.forEach(function (m) { html += messageHTML(m); });
    if (state.typing) html += TPChat.typing();
    return html;
  }

  function renderThreads(scrollBottom) {
    var t1 = $('#desktopThread');
    var t2 = $('#mChatThread');
    var top1 = t1.scrollTop;
    var top2 = t2.scrollTop;
    t1.innerHTML = threadHTML();
    t2.innerHTML = threadHTML();
    if (scrollBottom) {
      t1.scrollTop = t1.scrollHeight;
      t2.scrollTop = t2.scrollHeight;
    } else {
      t1.scrollTop = top1;
      t2.scrollTop = top2;
    }
  }
  function scrollThreads() {
    ['#desktopThread', '#mChatThread'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.scrollTop = el.scrollHeight;
    });
  }

  /* ============================================================
     渲染：指令栏 / 提示
     ============================================================ */
  function chipHTML(chip) {
    return '' +
      '<button class="ctx-chip" data-act="clear-chip" aria-label="移除上下文 ' + esc(chip.label) + '">' +
        '<span class="at">@</span><span>Day ' + chip.day + ' · ' + esc(chip.label) + '</span>' +
        '<span class="chip-x">' + icon('x', 12) + '</span>' +
      '</button>';
  }

  function renderComposer() {
    var day = currentDay();
    var chip = state.chip;
    var desktop = $('#desktopCtx');
    var html;
    if (chip) html = chipHTML(chip);
    else {
      html = '<span class="composer-context">' + icon('calendar', 13) + '<span>Day ' + day.index + ' · ' + esc(day.theme) + '</span></span>';
    }
    desktop.innerHTML = html;

    var placeholder = chip ? ('说说想怎么改「' + chip.label + '」…') : '对这份行程说点什么…';
    $('#desktopInput').setAttribute('placeholder', placeholder);
    $('#mobileInput').setAttribute('placeholder', placeholder);

    // 移动端对话上下文条
    $('#mChatContext').innerHTML = chip
      ? chipHTML(chip)
      : '<span class="composer-context">' + icon('calendar', 13) + '<span>Day ' + day.index + ' · ' + esc(day.theme) + '</span></span>';

    $('#mComposerText').textContent = chip
      ? ('继续改「' + chip.label + '」…')
      : '对这份行程说点什么…';

    updateSendState();
  }

  function updateSendState() {
    var d = $('#desktopInput');
    var m = $('#mobileInput');
    var dSend = $('#desktopSend');
    var mSend = $('#mobileSend');
    if (dSend) dSend.disabled = state.typing || !(d.value || '').trim();
    if (mSend) mSend.disabled = state.typing || !(m.value || '').trim();
  }

  function hintsHTML() {
    return '<span class="hints-label">' + icon('sparkle', 12) + '试试</span>' +
      TP.suggestions.map(function (s) {
        return '<button class="hint-chip" data-act="suggest" data-text="' + esc(s) + '">' + esc(s) + '</button>';
      }).join('');
  }

  function renderHints() {
    var d = $('#desktopInput');
    var m = $('#mobileInput');
    var dShow = document.activeElement === d && !(d.value || '').trim() && !state.typing && !state.hintsMuted;
    var mShow = state.chatOpen && !(m.value || '').trim() && !state.typing && !state.hintsMuted;
    $('#desktopHints').classList.toggle('show', dShow);
    $('#mobileHints').classList.toggle('show', mShow);
  }

  /* ============================================================
     渲染：移动端行程 / 我的 / 地图 sheet
     ============================================================ */
  function mobileDaybarHTML() {
    var day = currentDay();
    var st = statusOf(day.index);
    var open = openConflicts(day.index).length;
    var tabs = '<div class="m-daytabs">' + db.map(function (d) {
      var s = statusOf(d.index);
      return '<button class="m-daytab" data-act="day" data-day="' + d.index + '" aria-current="' + (d.index === state.day) + '">' +
        '<b>Day ' + d.index + '</b><span>' + shortDate(d) + '</span><i class="dot ' + s.dot + '"></i>' +
      '</button>';
    }).join('') + '</div>';

    var meta = '' +
      '<div class="m-daymeta">' +
        '<div class="m-daymeta-text">' +
          '<div class="m-daymeta-top">' +
            '<span class="status-pill ' + st.cls + '"><i class="dot ' + st.dot + '"></i>' + st.label + '</span>' +
            '<span>· ' + day.stops.length + ' 站</span>' +
            (open ? '<span class="mini-alert">' + icon('warn', 10) + open + ' 条提醒</span>' : '') +
          '</div>' +
          '<div class="m-daymeta-sub">' + day.stops[0].start + '–' + day.stops[day.stops.length - 1].end +
            ' · ' + TP.fmtMoney(budgetOf(day)) + ' · ' + esc(day.summary) + '</div>' +
        '</div>' +
        '<div class="m-daymeta-actions">' +
          '<button class="m-map-btn" data-act="map-open" aria-label="打开当天全屏地图">' +
            icon('map', 14) + '<span>地图</span>' +
          '</button>' +
          (state.statuses[day.index] === 'confirmed'
            ? '<span class="m-confirmed-mini">' + icon('check', 13) + '已确认</span>'
            : '<button class="m-confirm-mini" data-act="confirm" data-day="' + day.index + '">' +
                icon('check', 13) + '确认这一天</button>') +
        '</div>' +
      '</div>';
    return tabs + meta;
  }

  function mobileDocHeadHTML(day) {
    return '' +
      '<div class="m-doc-head">' +
        '<p class="doc-kicker"><span class="k-day">DAY ' + day.index + '</span><span>' + day.date + ' · ' + day.weekday + '</span></p>' +
        '<h2 class="day-title">' + esc(day.theme) + '</h2>' +
        '<div class="m-statrow">' +
          statHTML('停留', day.stops.length + ' 站') +
          statHTML('时间窗', day.stops[0].start + '–' + day.stops[day.stops.length - 1].end) +
          statHTML('预算', TP.fmtMoney(budgetOf(day))) +
        '</div>' +
      '</div>';
  }

  function mobileEndHTML(day) {
    var confirmed = state.statuses[day.index] === 'confirmed';
    return '' +
      '<div class="m-end-actions">' +
        (confirmed
          ? '<div class="m-end-confirmed">' + icon('check', 15) + '这一天已确认 · 进度 ' + confirmedCount() + '/5</div>' +
            '<button class="btn btn-block" data-act="unconfirm" data-day="' + day.index + '">撤回确认</button>'
          : '<button class="btn btn-primary btn-block" data-act="confirm" data-day="' + day.index + '">' + icon('check', 15) + '确认这一天</button>') +
        '<p class="m-end-note">确认后进度更新并可撤销；再改这里会退回待确认。</p>' +
      '</div>';
  }

  function renderMobile(opts) {
    opts = opts || {};
    var day = currentDay();
    var scroll = $('#mScroll');
    var top = opts.resetScroll ? 0 : scroll.scrollTop;
    $('#mDaybar').innerHTML = mobileDaybarHTML();
    $('#mDoc').innerHTML = diffBannerHTML() + mobileDocHeadHTML(day) + timelineHTML(day) + afterTimelineHTML(day) + mobileEndHTML(day);
    scroll.scrollTop = top;

    // 当前天 tab 居中
    var tabs = $('#mDaybar .m-daytabs');
    if (tabs) {
      var active = tabs.querySelector('[aria-current="true"]');
      if (active) tabs.scrollLeft = Math.max(0, active.offsetLeft - (tabs.clientWidth - active.offsetWidth) / 2);
    }

    renderMine();
    renderSheet();
  }

  function renderMine() {
    var on = confirmedCount();
    var done = TP.bookingItems.filter(function (b) { return state.bookings[b.id]; }).length;
    var active = openConflicts().length;
    var bars = '';
    for (var i = 0; i < 5; i++) bars += '<i class="' + (i < on ? 'on' : '') + '"></i>';
    function pref(key, label, ic) {
      return '<button class="pref-chip' + (state.prefs[key] ? ' on' : '') + '" data-act="pref" data-pref="' + key + '">' +
        (state.prefs[key] ? icon('check', 12) : icon(ic, 12)) + label + '</button>';
    }
    var html = '' +
      '<div class="mine-hero">' +
        '<span class="mine-avatar">' + icon('user', 21) + '</span>' +
        '<div class="grow">' +
          '<div class="mine-name">大理 5 天带爸妈慢游</div>' +
          '<div class="mine-sub">10/24–28 · 3 人同行 · 慢节奏 · 已确认 ' + on + '/5</div>' +
          '<div class="mine-progress" aria-hidden="true">' + bars + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="mine-section">' +
        '<h3>行程偏好</h3>' +
        '<div class="mine-card"><div class="pref-wrap">' +
          pref('slow', '慢节奏，少赶路', 'clock') +
          pref('nap', '午休必须留住', 'clock') +
          pref('fewer', '少走路', 'pin') +
        '</div></div>' +
      '</div>' +
      '<div class="mine-section">' +
        '<h3>这份行程</h3>' +
        '<div class="mine-card">' +
          '<button class="mine-row" data-act="modal" data-modal="overview">' + icon('book', 17) +
            '<span>行程概览</span><span class="mine-row-sub">已确认 ' + on + '/5</span>' + icon('right', 14) + '</button>' +
          '<button class="mine-row" data-act="map-open">' + icon('map', 17) +
            '<span>打开当天地图</span><span class="mine-row-sub">全屏 · 三档</span>' + icon('right', 14) + '</button>' +
          '<button class="mine-row" data-act="modal" data-modal="todos">' + icon('list', 17) +
            '<span>行前待办</span><span class="mine-row-sub">' + done + '/' + TP.bookingItems.length + ' 已订</span>' + icon('right', 14) + '</button>' +
          '<button class="mine-row" data-act="modal" data-modal="conflicts">' + icon('warn', 17) +
            '<span>冲突提醒</span><span class="mine-row-sub">' + active + ' 条</span>' + icon('right', 14) + '</button>' +
          '<button class="mine-row" data-act="modal" data-modal="version">' + icon('layers', 17) +
            '<span>版本历史</span><span class="mine-row-sub">v' + TP.trip.version + '</span>' + icon('right', 14) + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="mine-section">' +
        '<h3>对话与帮助</h3>' +
        '<div class="mine-card">' +
          '<button class="mine-row" data-act="chat-open">' + icon('chat', 17) +
            '<span>与 Trace 的对话</span><span class="mine-row-sub">' + state.messages.length + ' 条</span>' + icon('right', 14) + '</button>' +
          '<button class="mine-row" data-act="notes">' + icon('info', 17) +
            '<span>设计说明</span><span class="mine-row-sub">8 条</span>' + icon('right', 14) + '</button>' +
          '<button class="mine-row" data-act="toast" data-toast="帮助中心在原型中略">' + icon('compass', 17) +
            '<span>帮助与反馈</span><span class="mine-row-sub">原型略</span>' + icon('right', 14) + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="mine-section">' +
        '<div class="mine-card">' +
          '<button class="mine-row" data-act="reset">' + icon('refresh', 17) +
            '<span>重置演示数据</span><span class="mine-row-sub">恢复初始状态</span>' + icon('right', 14) + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="mine-foot">Trace Planner · 交互原型 · 方案 D「单主线工作台」<br>演示数据为大理 5 天样例，仅供方案对比</div>';
    $('#mMine').innerHTML = html;
  }

  function renderSheet() {
    var day = currentDay();
    var st = statusOf(day.index);
    var sheet = $('#mSheet');
    var body = $('#mSheetBody');
    var scroll = body ? body.scrollTop : 0;
    sheet.style.setProperty('--dayc', dayColor(day.index));
    $('#mSheetNum').textContent = day.index;
    $('#mSheetTitle').textContent = day.theme;
    $('#mSheetMeta').textContent = day.stops.length + ' 站 · ' + st.label +
      (openConflicts(day.index).length ? ' · ' + openConflicts(day.index).length + ' 条提醒' : '');

    $('#mSheetTabs').innerHTML = db.map(function (d) {
      var s = statusOf(d.index);
      return '<button class="m-daytab" data-act="day" data-day="' + d.index + '" aria-current="' + (d.index === state.day) + '">' +
        '<b>Day ' + d.index + '</b><span>' + shortDate(d) + '</span><i class="dot ' + s.dot + '"></i>' +
      '</button>';
    }).join('');

    var found = state.selected ? findStop(state.selected) : null;
    var selHTML = '';
    if (found) {
      var idx = found.day.stops.indexOf(found.stop) + 1;
      selHTML = '' +
        '<div class="m-sheet-sel" style="--dayc:' + dayColor(found.day.index) + '">' +
          '<div class="sel-top">' +
            '<span class="sel-num">' + idx + '</span>' +
            '<span>Day ' + found.day.index + '</span><span>·</span><span class="num">' + found.stop.start + '–' + found.stop.end + '</span>' +
            '<button class="icon-btn sm" data-act="clear-select" aria-label="取消选中">' + icon('x', 14) + '</button>' +
          '</div>' +
          '<div class="sel-title">' + esc(found.stop.title) + '</div>' +
          '<div class="sel-meta">' + esc(found.stop.poi) + ' · ' + esc(found.stop.meta) + '</div>' +
          '<div class="sel-actions">' +
            '<button class="btn btn-sm btn-primary" data-act="edit" data-stop="' + found.stop.id + '">' + icon('edit', 12) + '改这里</button>' +
            '<button class="btn btn-sm" data-act="detail" data-stop="' + found.stop.id + '">详情</button>' +
            '<button class="btn btn-sm" data-act="nav" data-stop="' + found.stop.id + '">导航</button>' +
          '</div>' +
        '</div>';
    }

    var rows = day.stops.map(function (s, i) {
      return '<button class="sheet-row' + (state.selected === s.id ? ' is-selected' : '') + '" data-act="select" data-stop="' + s.id + '">' +
        '<span class="row-time num">' + s.start + '</span>' +
        '<span class="row-num">' + (i + 1) + '</span>' +
        '<span class="row-main"><span class="row-title">' + esc(s.title) + '</span>' +
          '<span class="row-meta">' + esc(s.poi) + ' · ' + esc(s.meta) + '</span></span>' +
        '<span class="chev" aria-hidden="true">' + icon('right', 14) + '</span>' +
      '</button>';
    }).join('');

    body.innerHTML = selHTML + rows + '' +
      '<div class="m-sheet-cta">' +
        (state.statuses[day.index] === 'confirmed'
          ? '<div class="m-end-confirmed">' + icon('check', 15) + '这一天已确认</div>' +
            '<button class="btn" data-act="unconfirm" data-day="' + day.index + '">撤回确认</button>'
          : '<button class="btn btn-primary" data-act="confirm" data-day="' + day.index + '">' + icon('check', 15) + '确认这一天</button>') +
        '<button class="btn" data-act="chat-open">' + icon('chat', 15) + '对这份行程说点什么</button>' +
      '</div>';
    body.scrollTop = scroll;
  }

  function renderAll(opts) {
    opts = opts || {};
    renderProgress();
    renderDirectory();
    renderDoc({ resetScroll: !!opts.resetScroll });
    renderContextPane();
    renderMobile({ resetScroll: !!opts.resetScroll });
    renderComposer();
    syncMaps();
  }

  /* ============================================================
     地图
     ============================================================ */
  function wireMaps() {
    var opts = {
      onStop: function (id) { selectStop(id, { fromMap: true }); },
      onBlank: function () { clearSelection(); }
    };
    desktopMap = TPMap.create($('#desktopMap'), opts);
    mobileMap = TPMap.create($('#mobileMap'), opts);
    mobileMap.setDay(state.day);
  }

  function syncMaps() {
    [desktopMap, mobileMap].forEach(function (map) {
      if (!map) return;
      map.setDay(state.day);
      if (state.selected) map.select(state.selected);
      else map.clearSelect();
    });
  }

  function selectStop(id, opts) {
    opts = opts || {};
    var found = findStop(id);
    if (!found) return;
    if (found.day.index !== state.day) {
      state.day = found.day.index;
      state.selected = id;
      state.chip = null;
      renderAll({ resetScroll: false });
    } else {
      state.selected = id;
      paintSelection();
      renderContextPane();
      renderSheet();
      syncMaps();
    }
    if (!isDesktop() && state.mapOpen) {
      if (state.mSheet === 'peek') applySheetPos('half', true);
      requestAnimationFrame(function () { scrollSheetRow(id); });
    } else if (opts.fromMap) {
      scrollDocToStop(id);
    }
  }

  function clearSelection() {
    if (!state.selected) return;
    state.selected = null;
    paintSelection();
    renderContextPane();
    renderSheet();
    syncMaps();
  }

  function paintSelection() {
    $$('[data-stopcard]').forEach(function (el) {
      el.classList.toggle('is-selected', el.dataset.stopcard === state.selected);
    });
    $$('.sheet-row').forEach(function (el) {
      el.classList.toggle('is-selected', el.dataset.stop === state.selected);
    });
  }

  function scrollDocToStop(id) {
    requestAnimationFrame(function () {
      var scope = isDesktop() ? '#docInner' : '#mDoc';
      var el = document.querySelector(scope + ' [data-stopcard="' + id + '"]');
      if (el) el.scrollIntoView({ block: 'center', behavior: smoothBehavior() });
    });
  }

  function scrollSheetRow(id) {
    var body = $('#mSheetBody');
    if (!body) return;
    var row = body.querySelector('.sheet-row[data-stop="' + id + '"]');
    if (!row) return;
    var delta = row.getBoundingClientRect().top - body.getBoundingClientRect().top;
    body.scrollTo({ top: body.scrollTop + delta - 12, behavior: smoothBehavior() });
  }

  /* ============================================================
     天 / 上下文 chip / 改这里
     ============================================================ */
  function setDay(n) {
    if (!dayByIndex(n)) return;
    state.day = n;
    state.selected = null;
    state.chip = null;
    renderAll({ resetScroll: true });
    renderComposer();
  }

  function editStop(id) {
    var found = findStop(id);
    if (!found) return;
    closeModal();
    closePopover();
    if (found.day.index !== state.day) {
      state.day = found.day.index;
      state.selected = id;
      state.chip = { stopId: id, day: found.day.index, label: shortName(found.stop) };
      renderAll({ resetScroll: false });
    } else {
      state.selected = id;
      state.chip = { stopId: id, day: found.day.index, label: shortName(found.stop) };
      paintSelection();
      renderContextPane();
      renderSheet();
      syncMaps();
    }
    renderComposer();
    if (isDesktop()) {
      $('#desktopInput').focus();
    } else {
      openChatSheet({ focus: true });
    }
  }

  function clearChip() {
    state.chip = null;
    renderComposer();
    if (isDesktop()) $('#desktopInput').focus();
    else if (state.chatOpen) $('#mobileInput').focus();
  }

  /* ============================================================
     发送 / 脚本回复 / patch / 撤销
     ============================================================ */
  function send(text, opts) {
    opts = opts || {};
    text = (text || '').trim();
    if (!text || state.typing) return;

    var chip = state.chip;
    var context = opts.conflictCtx || (chip ? ('Day ' + chip.day + ' · ' + chip.label) : null);

    state.messages.push({ role: 'user', text: text, time: TPChat.now(), context: context });
    state.chip = null;
    state.hintsMuted = true;
    $('#desktopInput').value = '';
    $('#mobileInput').value = '';
    TPChat.autoGrow($('#desktopInput'));
    TPChat.autoGrow($('#mobileInput'));
    state.typing = true;

    if (isDesktop()) {
      openThreadDrawer();
    } else {
      openChatSheet({ focus: false });
    }
    renderComposer();
    renderContextPane();
    renderThreads(true);
    renderHints();
    updateSendState();
    setTimeout(function () {
      if (isDesktop()) $('#desktopInput').focus();
      else if (state.chatOpen) $('#mobileInput').focus();
    }, 0);

    var reply = TP.replyTo(text);
    clearTimeout(state.replyTimer);
    state.replyTimer = setTimeout(function () {
      state.typing = false;
      var msg = { role: 'ai', text: reply.lines.join('\n\n'), time: TPChat.now() };
      if (reply.patchDay && reply.changed && reply.changed.length) {
        msg.actions = [{ label: '查看 Day ' + reply.patchDay + ' 的改动', day: reply.patchDay, stop: reply.changed[0] }];
      }
      state.messages.push(msg);
      if (isDesktop() && !state.threadOpen) state.threadUnread += 1;

      if (reply.patchDay) applyPatch(reply);
      if (reply.confirmDay) confirmDay(reply.confirmDay);

      renderAll({ resetScroll: !!reply.patchDay });
      renderThreads(true);
      renderHints();
      updateSendState();

      if (reply.patchDay && !isDesktop()) {
        var n = (state.patch && state.patch.ids.length) || 0;
        toast(dayLabel(reply.patchDay) + ' 已更新 · ' + n + ' 处改动', {
          actionLabel: '撤销',
          action: undoPatch,
          duration: 6000
        });
      }
    }, reply.delay || 900);
  }

  function applyPatch(reply) {
    var day = dayByIndex(reply.patchDay);
    if (!day) return;
    var old = {};
    if (reply.patchTimes) {
      Object.keys(reply.patchTimes).forEach(function (id) {
        var stop = null;
        day.stops.forEach(function (s) { if (s.id === id) stop = s; });
        if (!stop) return;
        old[id] = { start: stop.start, end: stop.end };
        stop.start = reply.patchTimes[id][0];
        stop.end = reply.patchTimes[id][1];
      });
    }
    var prevStatus = state.statuses[day.index];
    if (prevStatus === 'confirmed' || prevStatus === 'draft') state.statuses[day.index] = 'proposed';

    state.patch = {
      day: day.index,
      ids: (reply.changed || []).filter(function (id) {
        return day.stops.some(function (s) { return s.id === id; });
      }),
      old: old,
      times: !!reply.patchTimes,
      prevStatus: prevStatus,
      accepted: false
    };
    state.diffDismissed = false;

    TP.conflicts.forEach(function (c) {
      if (c.day === day.index && state.conflicts[c.id] === 'open') state.conflicts[c.id] = 'mitigated';
    });
  }

  function undoPatch() {
    var p = state.patch;
    if (!p) return;
    var day = dayByIndex(p.day);
    if (day) {
      Object.keys(p.old).forEach(function (id) {
        var stop = null;
        day.stops.forEach(function (s) { if (s.id === id) stop = s; });
        if (!stop) return;
        stop.start = p.old[id].start;
        stop.end = p.old[id].end;
      });
      state.statuses[day.index] = p.prevStatus;
    }
    TP.conflicts.forEach(function (c) {
      if (c.day === p.day && state.conflicts[c.id] === 'mitigated') state.conflicts[c.id] = 'open';
    });
    state.patch = null;
    state.diffDismissed = false;
    renderAll({ resetScroll: false });
    renderMine();
    hideToast();
    toast('已撤销 ' + dayLabel(p.day) + ' 的改动');
  }

  /* ============================================================
     确认 / 撤回
     ============================================================ */
  function confirmDay(n) {
    var day = dayByIndex(n);
    if (!day) return;
    if (state.statuses[n] === 'confirmed') {
      toast(dayLabel(n) + ' 已经是已确认状态');
      return;
    }
    var prev = state.statuses[n];
    state.statuses[n] = 'confirmed';
    if (state.patch && state.patch.day === n) {
      state.patch.accepted = true;
      state.diffDismissed = true;
    }
    renderAll({ resetScroll: false });
    var count = confirmedCount();
    toast(dayLabel(n) + ' 已确认 · 进度 ' + count + '/5', {
      actionLabel: '撤销',
      action: function () {
        state.statuses[n] = prev;
        renderAll({ resetScroll: false });
        toast('已撤销确认 · 进度 ' + confirmedCount() + '/5');
      },
      duration: 6000
    });
  }

  function unconfirmDay(n) {
    if (state.statuses[n] !== 'confirmed') return;
    state.statuses[n] = 'proposed';
    renderAll({ resetScroll: false });
    toast(dayLabel(n) + ' 已撤回为待确认 · 进度 ' + confirmedCount() + '/5', {
      actionLabel: '撤销',
      action: function () {
        state.statuses[n] = 'confirmed';
        renderAll({ resetScroll: false });
        toast('已恢复确认 · 进度 ' + confirmedCount() + '/5');
      }
    });
  }

  /* ============================================================
     冲突处理
     ============================================================ */
  function ignoreConflict(id) {
    var before = state.conflicts[id];
    if (before !== 'open') return;
    state.conflicts[id] = 'ignored';
    renderAll({ resetScroll: false });
    toast('已忽略这条提醒', {
      actionLabel: '撤销',
      action: function () {
        state.conflicts[id] = before;
        renderAll({ resetScroll: false });
        toast('已恢复提醒');
      }
    });
  }

  function resolveConflict(id) {
    var c = TP.conflicts.filter(function (x) { return x.id === id; })[0];
    if (!c) return;
    if (state.conflicts[id] !== 'open') {
      toast('这条提醒已经处理过了');
      return;
    }
    closeModal();
    closePopover();
    var text = id === 'c-d2'
      ? 'Day 2 生态廊道限行，帮我把才村码头的时间调一下'
      : 'Day ' + c.day + ' 苍山索道时间冲突，帮我重排一下';
    send(text, { conflictCtx: 'Day ' + c.day + ' · ' + conflictTitle(c) });
  }

  function resolveDayConflict() {
    var open = openConflicts(state.day);
    if (!open.length) {
      toast('这一天没有需要处理的提醒');
      return;
    }
    resolveConflict(open[0].id);
  }

  /* ============================================================
     移动端三档 sheet
     ============================================================ */
  function sheetEl() { return $('#mSheet'); }

  function sheetOffsets() {
    var el = sheetEl();
    var h = el ? el.offsetHeight : 0;
    var overlay = $('#mapOverlay');
    var mainH = overlay && overlay.clientHeight ? overlay.clientHeight : window.innerHeight;
    return {
      full: 0,
      half: Math.max(40, h - Math.round(mainH * 0.46)),
      peek: Math.max(0, h - 88)
    };
  }

  function applySheetPos(pos, animate) {
    state.mSheet = pos;
    var el = sheetEl();
    if (!el) return;
    if (!el.offsetHeight) return;
    if (!animate) el.classList.add('dragging');
    requestAnimationFrame(function () {
      el.style.transform = 'translateY(' + sheetOffsets()[pos] + 'px)';
      el.dataset.pos = pos;
      var mapView = document.getElementById('mapOverlay');
      if (mapView) mapView.dataset.sheet = pos;
      if (!animate) {
        requestAnimationFrame(function () { el.classList.remove('dragging'); });
      }
    });
  }

  function cycleSheet() {
    var next = state.mSheet === 'peek' ? 'half' : state.mSheet === 'half' ? 'full' : 'half';
    applySheetPos(next, true);
  }

  function bindSheet() {
    var grip = $('#mSheetGrip');
    if (!grip) return;

    grip.addEventListener('pointerdown', function (e) {
      var el = sheetEl();
      if (!el || !el.offsetHeight) return;
      var mainRect = $('#mapOverlay').getBoundingClientRect();
      var rect = el.getBoundingClientRect();
      state.sheetDrag = {
        startY: e.clientY,
        startOffset: rect.top - mainRect.top,
        lastY: e.clientY,
        velocity: 0,
        moved: 0,
        offset: rect.top - mainRect.top
      };
      el.classList.add('dragging');
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
      e.preventDefault();
    });

    grip.addEventListener('pointermove', function (e) {
      var drag = state.sheetDrag;
      var el = sheetEl();
      if (!drag || !el) return;
      var dy = e.clientY - drag.startY;
      drag.moved = Math.max(drag.moved, Math.abs(dy));
      drag.velocity = e.clientY - drag.lastY;
      drag.lastY = e.clientY;
      var h = el.offsetHeight;
      var off = Math.max(0, Math.min(drag.startOffset + dy, h - 44));
      drag.offset = off;
      el.style.transform = 'translateY(' + off + 'px)';
    });

    function endDrag(e) {
      var drag = state.sheetDrag;
      var el = sheetEl();
      if (!drag || !el) return;
      state.sheetDrag = null;
      el.classList.remove('dragging');
      var offsets = sheetOffsets();
      var pos;
      if (drag.moved < 6) {
        pos = state.mSheet === 'peek' ? 'half' : state.mSheet === 'half' ? 'full' : 'half';
      } else {
        var cur = drag.offset;
        pos = 'full';
        var best = Infinity;
        ['full', 'half', 'peek'].forEach(function (k) {
          var diff = Math.abs(offsets[k] - cur);
          if (diff < best) { best = diff; pos = k; }
        });
        if (drag.velocity > 14) {
          pos = pos === 'full' ? 'half' : pos === 'half' ? 'peek' : 'peek';
        } else if (drag.velocity < -14) {
          pos = pos === 'peek' ? 'half' : pos === 'half' ? 'full' : 'full';
        }
      }
      requestAnimationFrame(function () {
        el.style.transform = 'translateY(' + offsets[pos] + 'px)';
        el.dataset.pos = pos;
        state.mSheet = pos;
        var mapView2 = document.getElementById('mapOverlay');
        if (mapView2) mapView2.dataset.sheet = pos;
      });
    }

    grip.addEventListener('pointerup', endDrag);
    grip.addEventListener('pointercancel', endDrag);
    grip.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        cycleSheet();
      }
    });
  }

  function sheetHeadClick() {
    if (state.mSheet === 'peek') applySheetPos('half', true);
    else applySheetPos(state.mSheet === 'half' ? 'full' : 'peek', true);
  }

  /* ============================================================
     视图 / 对话 sheet / 目录折叠
     ============================================================ */
  function switchView(v) {
    state.view = v;
    document.body.dataset.view = v;
    $$('.m-view').forEach(function (el) {
      el.classList.toggle('is-active', el.dataset.mview === v);
    });
    $$('#tabbar button').forEach(function (b) {
      if (b.dataset.view === v) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
  }

  function openMapOverlay() {
    if (isDesktop()) return;
    state.mapOpen = true;
    document.body.classList.add('map-open');
    var ov = $('#mapOverlay');
    ov.classList.add('open');
    ov.setAttribute('aria-hidden', 'false');
    renderSheet();
    syncMaps();
    requestAnimationFrame(function () { applySheetPos(state.mSheet, false); });
    setTimeout(function () {
      var close = ov.querySelector('.map-close');
      if (close) close.focus({ preventScroll: true });
    }, 260);
  }

  function closeMapOverlay() {
    if (!state.mapOpen) return;
    state.mapOpen = false;
    document.body.classList.remove('map-open');
    var ov = $('#mapOverlay');
    ov.classList.remove('open');
    ov.setAttribute('aria-hidden', 'true');
  }

  function openChatSheet(opts) {
    opts = opts || {};
    if (isDesktop()) {
      openThreadDrawer();
      if (opts.focus) $('#desktopInput').focus();
      return;
    }
    state.chatOpen = true;
    document.body.classList.add('chat-open');
    $('#chatSheet').classList.add('open');
    $('#chatSheet').setAttribute('aria-hidden', 'false');
    renderComposer();
    renderHints();
    scrollThreads();
    if (opts.focus) {
      setTimeout(function () { $('#mobileInput').focus(); }, 240);
    }
  }

  function closeChatSheet() {
    state.chatOpen = false;
    document.body.classList.remove('chat-open');
    $('#chatSheet').classList.remove('open');
    $('#chatSheet').setAttribute('aria-hidden', 'true');
    if ($('#mobileInput') === document.activeElement) $('#mobileInput').blur();
  }

  function toggleCollapse() {
    state.collapsed = !state.collapsed;
    $('#directory').classList.toggle('collapsed', state.collapsed);
    $('#workbench').classList.toggle('collapsed', state.collapsed);
    var btn = $('#collapseBtn');
    btn.setAttribute('aria-expanded', String(!state.collapsed));
    btn.setAttribute('aria-label', state.collapsed ? '展开行程目录' : '折叠行程目录');
    btn.setAttribute('title', state.collapsed ? '展开目录' : '折叠目录');
    btn.innerHTML = icon(state.collapsed ? 'right' : 'back', 16);
  }

  /* ============================================================
     Popover
     ============================================================ */
  function morePopHTML() {
    return '' +
      '<div class="pop-head">行程操作</div>' +
      '<button class="pop-item" data-act="share">' + icon('share', 15) + '<span>分享行程</span></button>' +
      '<button class="pop-item" data-act="export">' + icon('download', 15) + '<span>导出 PDF</span><span class="pop-sub">原型略</span></button>' +
      '<button class="pop-item" data-act="modal" data-modal="version">' + icon('layers', 15) + '<span>版本历史</span><span class="pop-sub">v' + TP.trip.version + '</span></button>' +
      '<div class="pop-sep"></div>' +
      '<button class="pop-item" data-act="modal" data-modal="overview">' + icon('book', 15) + '<span>行程概览</span></button>' +
      '<button class="pop-item" data-act="notes">' + icon('info', 15) + '<span>设计说明</span></button>' +
      '<div class="pop-sep"></div>' +
      '<button class="pop-item danger" data-act="reset">' + icon('refresh', 15) + '<span>重置演示数据</span></button>';
  }

  function progressPopHTML() {
    var on = confirmedCount();
    var bars = '';
    for (var i = 0; i < 5; i++) bars += '<i class="' + (i < on ? 'on' : '') + '"></i>';
    return '' +
      '<div class="pop-progress">' +
        '<div class="pop-progress-head"><span>确认进度</span><b class="num">' + on + ' / 5</b></div>' +
        '<div class="pop-meter">' + bars + '</div>' +
      '</div>' +
      '<div class="pop-sep"></div>' +
      db.map(function (d) {
        var st = statusOf(d.index);
        return '<button class="pop-day" data-act="day" data-day="' + d.index + '" aria-current="' + (d.index === state.day) + '">' +
          '<span class="pop-day-name">Day ' + d.index + '</span>' +
          '<span class="pop-day-theme">' + esc(d.theme) + '</span>' +
          '<i class="dot ' + st.dot + '"></i>' +
        '</button>';
      }).join('') +
      '<div class="pop-sep"></div>' +
      '<button class="pop-item" data-act="modal" data-modal="todos">' + icon('list', 15) + '<span>行前待办</span>' +
        '<span class="pop-sub">' + TP.bookingItems.filter(function (b) { return !state.bookings[b.id]; }).length + ' 项未完成</span></button>';
  }

  function openPopover(type, anchor) {
    if (state.pop === type) { closePopover(); return; }
    state.pop = type;
    var pop = $('#popover');
    pop.innerHTML = type === 'more' ? morePopHTML() : progressPopHTML();
    pop.classList.add('open');
    var r = anchor.getBoundingClientRect();
    var w = pop.offsetWidth;
    var h = pop.offsetHeight;
    var left = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
    var top = r.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function closePopover() {
    state.pop = null;
    $('#popover').classList.remove('open');
  }

  /* ============================================================
     设计说明
     ============================================================ */
  var NOTES = [
    {
      t: '行程书是主角，对话是工具',
      p: [
        '用户真正带出门、发到群里、打印出来的，是这份行程，而不是聊天气泡。所以桌面第一屏把「行程书」放在正中间：左边目录回答去哪，中间回答这一天具体怎么过，右边常驻当天地图。',
        '阶段策略是「规划中 → 成稿」两段式：规划阶段正文列先显示对话流（复用方案 A 的对话列），AI 每落定一天就生成当天文档；五天都成稿后，正文完全变成文档，对话按需浮出。切换由「还有几天待细化」自动判断，也允许用户手动点回「继续改」。当前原型只呈现成稿态，没有实现阶段切换。'
      ]
    },
    {
      t: '没有模式开关，三块各司其职',
      p: [
        '纯对话 / 对话+地图 / 纯地图 这三种「模式」本质上是在切同一份内容，切完还要解释彼此关系。D 直接删掉模式：左侧目录 = 去哪；中间正文 = 看与改；右侧常驻地图 = 当前这一天的注脚。地图不参与切换，永远在那儿。',
        '对话不再占一个常驻栏位。需要看线程时，从底部指令栏或「对话」按钮拉开右侧抽屉；关闭就回到地图。没有「对话模式」，也没有「地图模式」。'
      ]
    },
    {
      t: '5 天是唯一导航',
      p: [
        '目录、移动端 Day tab、地图过滤、对话里的「Day 2」都读同一个状态。点一天，正文、地图、右侧选中点、进度提示一起变，不会再出现 activeDay 和 mapDay 打架。'
      ]
    },
    {
      t: '一天排成一段文档',
      p: [
        '时间在左、编号和地图 marker 一一对应、交通行夹在卡片之间。阅读顺序就是当天的执行顺序；卡片既能在产品里点，也能直接截图发给爸妈。'
      ]
    },
    {
      t: '「改这里」不藏起来',
      p: [
        '它是三向联动的唯一入口，所以常驻在每张卡片的动作行里，移动端给足 44px 触控高度。hover 只用来露出「详情 / 导航」这类次级操作，触屏也能通过卡片进入详情。'
      ]
    },
    {
      t: '改动必须留痕、能反悔',
      p: [
        '发送后，受影响卡片加「已调整」角标、时间旁保留旧值，正文顶部出现可关闭、可撤销的状态条。被改过的已确认天会退回「待确认」，避免「文档变了但状态没变」。'
      ]
    },
    {
      t: '对话按需出现，输入永远在底部',
      p: [
        '桌面：底部指令栏负责输入，发送后右侧自动滑出对话抽屉并滚到最新；抽屉带关闭，关掉直接回到地图，地图不会因此消失。没有线程时它不占版面。',
        '移动端：同一个输入入口打开全屏对话 sheet，顶部保留「Day 2 · 才村码头」上下文 chip，关闭回到行程。输入框全产品只有一套位置逻辑。'
      ]
    },
    {
      t: '移动端两个目的地 + 按需地图',
      p: [
        '底部只剩「行程 / 我的」两个 Tab；地图不是第三个目的地，而是 sticky 日头里的一颗按钮，按需打开全屏地图。地图沿用三档 sheet（peek 88 / half 46% / full 88%），点 marker、选点、改这里都在里面完成，关闭回到行程。'
      ]
    }
  ];

  function renderNotes() {
    var html = NOTES.map(function (n, i) {
      return '<div class="note-item" id="note-' + (i + 1) + '">' +
        '<b>' + (i + 1) + '</b>' +
        '<div><h3>' + n.t + '</h3>' + n.p.map(function (p) { return '<p>' + p + '</p>'; }).join('') + '</div>' +
      '</div>';
    }).join('');
    html += '' +
      '<div class="notes-boundary">' +
        '<h4>原型边界</h4>' +
        '<p><b>已实现</b>：5 天切换、选点与地图联动、改这里 chip、脚本化 AI 回复、Day 2 时间更新 + diff + 撤销、确认 / 撤回进度、冲突处理；桌面常驻地图 + 对话抽屉；移动端 2 Tab + 从日头打开的全屏地图三档 sheet + 对话 sheet；全产品没有模式切换。</p>' +
        '<p><b>未实现</b>：规划中 / 成稿的真实切换、真实地图与导航、预订核销、分享与 PDF 导出、后续天数的 AI 建议落地。相关按钮在原型中会给出轻提示。</p>' +
      '</div>';
    $('#notesBody').innerHTML = html;
  }

  function openNotes(jump) {
    if (state.modal) closeModal();
    closePopover();
    state.notesOpen = true;
    $('#notes').classList.add('open');
    $('#notes').setAttribute('aria-hidden', 'false');
    $('#notesScrim').classList.add('open');
    if (jump) {
      setTimeout(function () {
        var el = document.getElementById('note-' + jump);
        if (el) el.scrollIntoView({ block: 'start', behavior: 'auto' });
      }, 80);
    }
  }

  function closeNotes() {
    state.notesOpen = false;
    $('#notes').classList.remove('open');
    $('#notes').setAttribute('aria-hidden', 'true');
    $('#notesScrim').classList.remove('open');
  }

  /* ============================================================
     弹窗
     ============================================================ */
  function closeBtn() {
    return '<button class="icon-btn sm" data-act="close-modal" aria-label="关闭">' + icon('x', 16) + '</button>';
  }

  function overviewModalHTML() {
    var on = confirmedCount();
    var open = openConflicts();
    var done = TP.bookingItems.filter(function (b) { return state.bookings[b.id]; }).length;
    var bars = '';
    for (var i = 0; i < 5; i++) bars += '<i class="' + (i < on ? 'on' : '') + '"></i>';
    return '' +
      '<div class="modal-head"><h2>行程概览</h2>' + closeBtn() + '</div>' +
      '<div class="modal-body">' +
        '<div class="ov-hero">' +
          '<p class="ov-kicker">TRACE PLANNER · 演示行程</p>' +
          '<h3 class="ov-title">' + esc(TP.trip.title) + '</h3>' +
          '<p class="ov-sub">' + esc(TP.trip.subtitle) + '</p>' +
        '</div>' +
        '<div class="ov-progress">' +
          '<div class="row-between"><span>已确认天数</span><b class="num">' + on + ' / 5</b></div>' +
          '<div class="pop-meter">' + bars + '</div>' +
        '</div>' +
        '<div class="ov-grid">' +
          '<div><b class="num">5</b><span>天</span></div>' +
          '<div><b class="num">' + TP.trip.places + '</b><span>个地点</span></div>' +
          '<div><b class="num">' + open.length + '</b><span>条待处理</span></div>' +
          '<div><b class="num">' + done + '/' + TP.bookingItems.length + '</b><span>项已订</span></div>' +
        '</div>' +
        (open.length ? '<div class="ov-block"><h4>还要处理</h4>' + open.map(function (c) {
          return '<button class="ov-line" data-act="modal-day" data-day="' + c.day + '">' +
            icon('warn', 13) + '<span>Day ' + c.day + ' · ' + esc(conflictTitle(c)) + '</span>' +
            '<span class="ov-line-type">' + esc(c.type) + '</span></button>';
        }).join('') + '</div>' : '') +
        '<div class="ov-block"><h4>当前阶段</h4><p class="m-note">「成稿」态：正文是可执行的行程文档，对话随叫随到。规划中的对话流与阶段切换策略见设计说明第 1 条。</p></div>' +
      '</div>' +
      '<div class="modal-foot">' +
        '<button class="btn" data-act="notes">设计说明</button>' +
        '<button class="btn btn-primary" data-act="close-modal">知道了</button>' +
      '</div>';
  }

  function todosModalHTML() {
    var done = TP.bookingItems.filter(function (b) { return state.bookings[b.id]; }).length;
    return '' +
      '<div class="modal-head"><h2>行前待办</h2>' + closeBtn() + '</div>' +
      '<div class="modal-body">' +
        '<div class="modal-meta-line"><span>预定与准备</span><b class="num">' + done + ' / ' + TP.bookingItems.length + ' 已订</b></div>' +
        '<div class="modal-list">' + TP.bookingItems.map(function (b) {
          var ok = !!state.bookings[b.id];
          return '<button class="todo-row' + (ok ? ' is-done' : '') + '" data-act="booking-toggle" data-id="' + b.id + '">' +
            '<span class="todo-check">' + (ok ? icon('check', 13) : '') + '</span>' +
            '<span class="todo-main"><span class="todo-name">' + esc(b.name) + '</span>' +
              '<span class="todo-meta">' + esc(b.kind) + ' · ' + esc(b.meta) + '</span></span>' +
            '<span class="todo-state">' + (ok ? '已订' : '待处理') + '</span>' +
          '</button>';
        }).join('') + '</div>' +
      '</div>' +
      '<div class="modal-foot"><button class="btn btn-primary" data-act="close-modal">完成</button></div>';
  }

  function conflictsModalHTML() {
    var rows = TP.conflicts.map(function (c) {
      var st = state.conflicts[c.id];
      var stateText = st === 'mitigated' ? '已缓解' : st === 'ignored' ? '已忽略' : '待处理';
      return '<div class="cf-row ' + (c.severity === 'error' ? 'error' : '') + '">' +
        '<div class="cf-row-head">' +
          '<span class="sev">' + icon('warn', 12) + esc(c.type) + '</span>' +
          '<span class="cf-day">Day ' + c.day + '</span>' +
          '<span class="cf-state ' + (st === 'open' ? 'open' : 'done') + '">' + stateText + '</span>' +
        '</div>' +
        '<p>' + esc(c.message) + '</p>' +
        '<div class="cf-sugg">建议：' + esc(c.suggestion) + '</div>' +
        (st === 'open'
          ? '<div class="cf-actions">' +
              '<button class="btn btn-sm" data-act="resolve-conflict" data-id="' + c.id + '">' + icon('sparkle', 12) + '让 AI 处理</button>' +
              '<button class="btn btn-sm btn-ghost" data-act="modal-day" data-day="' + c.day + '">去 Day ' + c.day + '</button>' +
            '</div>'
          : '<div class="cf-actions"><button class="btn btn-sm btn-ghost" data-act="modal-day" data-day="' + c.day + '">去 Day ' + c.day + '</button></div>') +
      '</div>';
    }).join('');
    return '' +
      '<div class="modal-head"><h2>冲突提醒</h2>' + closeBtn() + '</div>' +
      '<div class="modal-body">' +
        '<div class="modal-meta-line"><span>需要你拍板的地方</span><b class="num">' + openConflicts().length + ' 条待处理</b></div>' +
        '<div class="modal-list">' + rows + '</div>' +
      '</div>' +
      '<div class="modal-foot"><button class="btn btn-primary" data-act="close-modal">关闭</button></div>';
  }

  function versionModalHTML() {
    var versions = [
      { v: 'v3', when: '今天 09:18', note: '调整 Day 2 午休与才村日落时间', current: true },
      { v: 'v2', when: '昨天 21:40', note: '加入喜洲北线、海舌公园预约' },
      { v: 'v1', when: '10月20日', note: '初稿 · 大理 5 天带爸妈慢游' }
    ];
    return '' +
      '<div class="modal-head"><h2>版本历史</h2>' + closeBtn() + '</div>' +
      '<div class="modal-body"><div class="modal-list">' + versions.map(function (x) {
        return '<div class="ver-row">' +
          '<div class="ver-main">' +
            '<div class="ver-head"><b>' + x.v + '</b><span>' + x.when + '</span>' + (x.current ? '<span class="ver-current">当前</span>' : '') + '</div>' +
            '<p>' + x.note + '</p>' +
          '</div>' +
          (x.current ? '' : '<button class="btn btn-sm" data-act="version-restore" data-v="' + x.v + '">恢复</button>') +
        '</div>';
      }).join('') + '</div>' +
      '<p class="modal-hint-note">版本对比与回滚在原型中只做反馈，不会真的覆盖当前行程。</p></div>' +
      '<div class="modal-foot"><button class="btn btn-primary" data-act="close-modal">关闭</button></div>';
  }

  function detailModalHTML(stopId) {
    var found = findStop(stopId);
    if (!found) return '';
    var stop = found.stop;
    var day = found.day;
    var idx = day.stops.indexOf(stop) + 1;
    var cf = TP.conflicts.filter(function (c) { return c.day === day.index && state.conflicts[c.id] === 'open'; })[0];
    return '' +
      '<div class="modal-head"><h2>' + esc(stop.title) + '</h2>' + closeBtn() + '</div>' +
      '<div class="modal-body">' +
        '<div class="detail-top">' +
          '<span class="stop-tag ' + stop.type + '">' + esc(stop.typeLabel) + '</span>' +
          '<span class="detail-day">Day ' + day.index + ' · ' + day.date + ' ' + day.weekday + '</span>' +
          '<span class="detail-num">#' + idx + '</span>' +
        '</div>' +
        '<div class="detail-time num">' + stop.start + ' – ' + stop.end + '</div>' +
        '<div class="detail-meta">' + esc(stop.poi) + '</div>' +
        '<p class="detail-body">' + esc(stop.meta) + '</p>' +
        (cf ? '<div class="detail-alert">' + icon('warn', 14) + '<span>' + esc(conflictTitle(cf)) + '：' + esc(cf.suggestion) + '</span></div>' : '') +
        '<div class="detail-actions">' +
          '<button class="btn btn-primary" data-act="edit" data-stop="' + stop.id + '">' + icon('edit', 14) + '改这里</button>' +
          '<button class="btn" data-act="nav" data-stop="' + stop.id + '">' + icon('compass', 14) + '导航</button>' +
        '</div>' +
        '<p class="m-note detail-note">点「改这里」会把「Day ' + day.index + ' · ' + esc(shortName(stop)) + '」带进底部指令栏，发送后行程书与地图同步更新。</p>' +
      '</div>';
  }

  function modalTitle(type) {
    return {
      overview: '行程概览', todos: '行前待办', conflicts: '冲突提醒',
      version: '版本历史', detail: '地点详情'
    }[type] || '详情';
  }

  function renderModalContent() {
    if (!state.modal) return;
    var t = state.modal.type;
    var html = '';
    if (t === 'overview') html = overviewModalHTML();
    else if (t === 'todos') html = todosModalHTML();
    else if (t === 'conflicts') html = conflictsModalHTML();
    else if (t === 'version') html = versionModalHTML();
    else if (t === 'detail') html = detailModalHTML(state.modal.stopId);
    $('#modalContent').innerHTML = html;
    $('#modalLayer .modal-card').setAttribute('aria-label', modalTitle(t));
  }

  function openModal(type, stopId) {
    state.modal = { type: type, stopId: stopId || null };
    renderModalContent();
    $('#modalLayer').classList.add('open');
    $('#modalLayer').setAttribute('aria-hidden', 'false');
    var body = $('#modalContent .modal-body');
    if (body) body.scrollTop = 0;
    setTimeout(function () {
      var btn = $('#modalContent .modal-head .icon-btn');
      if (btn) btn.focus();
    }, 20);
  }

  function closeModal() {
    state.modal = null;
    $('#modalLayer').classList.remove('open');
    $('#modalLayer').setAttribute('aria-hidden', 'true');
    $('#modalContent').innerHTML = '';
  }

  function openDetail(id) {
    var found = findStop(id);
    if (!found) return;
    if (found.day.index !== state.day) setDay(found.day.index);
    state.selected = id;
    paintSelection();
    renderContextPane();
    renderSheet();
    syncMaps();
    openModal('detail', id);
  }

  /* ============================================================
     Toast
     ============================================================ */
  function toast(msg, opts) {
    opts = opts || {};
    var el = $('#toast');
    el.innerHTML = '<span class="toast-msg">' + esc(msg) + '</span>' +
      (opts.actionLabel ? '<button class="toast-action" data-act="toast-action">' + esc(opts.actionLabel) + '</button>' : '') +
      '<button class="toast-x" data-act="toast-close" aria-label="关闭提示">' + icon('x', 14) + '</button>';
    state.toastAction = opts.action || null;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(hideToast, opts.duration || 4200);
  }

  function hideToast() {
    $('#toast').classList.remove('show');
    state.toastAction = null;
  }

  /* ============================================================
     动作分发
     ============================================================ */
  function action(el) {
    var act = el.dataset.act;

    if (state.pop && act !== 'progress' && act !== 'more') closePopover();

    switch (act) {
      case 'progress': openPopover('progress', el); break;
      case 'more': openPopover('more', el); break;
      case 'day': setDay(Number(el.dataset.day)); break;
      case 'select': selectStop(el.dataset.stop); break;
      case 'edit': editStop(el.dataset.stop); break;
      case 'detail': openDetail(el.dataset.stop); break;
      case 'nav': {
        var f = findStop(el.dataset.stop);
        toast(f ? ('正在打开「' + shortName(f.stop) + '」的导航（原型演示）') : '导航已打开（原型演示）');
        break;
      }
      case 'thread-open': openThreadDrawer(); break;
      case 'thread-close': closeThreadDrawer(); break;
      case 'map-open': openMapOverlay(); break;
      case 'map-close': closeMapOverlay(); break;
      case 'chat-open': openChatSheet({ focus: true }); break;
      case 'chat-close': closeChatSheet(); break;
      case 'confirm': confirmDay(Number(el.dataset.day || state.day)); break;
      case 'unconfirm': unconfirmDay(Number(el.dataset.day || state.day)); break;
      case 'resolve-conflict': resolveConflict(el.dataset.id); break;
      case 'resolve-day': resolveDayConflict(); break;
      case 'ignore-conflict': ignoreConflict(el.dataset.id); break;
      case 'undo-patch': undoPatch(); break;
      case 'dismiss-diff': state.diffDismissed = true; renderDoc(); renderMobile(); break;
      case 'jump-conflict': scrollToConflict(); break;
      case 'jump-day': jumpToDay(Number(el.dataset.day), el.dataset.stop); break;
      case 'modal': openModal(el.dataset.modal); break;
      case 'close-modal': closeModal(); break;
      case 'modal-day': closeModal(); setDay(Number(el.dataset.day)); break;
      case 'notes': openNotes(); break;
      case 'note-jump': openNotes(Number(el.dataset.note)); break;
      case 'close-notes': closeNotes(); break;
      case 'collapse-dir': toggleCollapse(); break;
      case 'send': {
        var source = el.dataset.source === 'mobile' ? $('#mobileInput') : $('#desktopInput');
        send((source.value || '').trim());
        break;
      }
      case 'suggest': {
        var txt = el.dataset.text || '';
        if (state.typing) { toast('Trace 还在回复，稍等一下'); break; }
        send(txt);
        break;
      }
      case 'mic': toast('语音输入在原型中略'); break;
      case 'share': toast('分享链接已生成（原型演示）'); break;
      case 'export': toast('导出行程 PDF 会在正式版提供'); break;
      case 'reset': location.reload(); break;
      case 'mview': switchView(el.dataset.view); break;
      case 'sheet-head': sheetHeadClick(); break;
      case 'clear-select': clearSelection(); break;
      case 'booking-toggle': toggleBooking(el.dataset.id); break;
      case 'pref': togglePref(el.dataset.pref, el); break;
      case 'version-restore': toast('已请求恢复到 ' + el.dataset.v + '（原型演示）'); break;
      case 'toast-action': {
        var fn = state.toastAction;
        hideToast();
        if (fn) fn();
        break;
      }
      case 'toast-close': hideToast(); break;
      case 'clear-chip': clearChip(); break;
      case 'toast': toast(el.dataset.toast || '原型演示'); break;
      default: break;
    }
  }

  function scrollToConflict() {
    var scope = isDesktop() ? '#docInner' : '#mDoc';
    var c = openConflicts(state.day)[0] || conflictsForDay(state.day)[0];
    if (!c) return;
    var el = document.querySelector(scope + ' #conflict-' + c.id);
    if (el) el.scrollIntoView({ block: 'center', behavior: smoothBehavior() });
  }

  function jumpToDay(day, stopId) {
    closeChatSheet();
    closeModal();
    closeMapOverlay();
    setDay(day);
    if (stopId) {
      selectStop(stopId);
      setTimeout(function () { scrollDocToStop(stopId); }, 40);
    }
  }

  function toggleBooking(id) {
    var b = TP.bookingItems.filter(function (x) { return x.id === id; })[0];
    if (!b) return;
    state.bookings[id] = !state.bookings[id];
    renderProgress();
    renderDirectory();
    renderMine();
    renderModalContent();
    toast((state.bookings[id] ? '已标记「' : '已取消「') + b.name + (state.bookings[id] ? '」为已订' : '」的已订状态'));
  }

  function togglePref(key, el) {
    state.prefs[key] = !state.prefs[key];
    renderMine();
    var labels = { slow: '慢节奏', nap: '午休必须留住', fewer: '少走路' };
    toast((state.prefs[key] ? '已记住：' : '已取消：') + (labels[key] || '偏好'));
  }

  /* ============================================================
     绑定
     ============================================================ */
  function bindInputs() {
    [
      { id: 'desktopInput', send: '#desktopSend' },
      { id: 'mobileInput', send: '#mobileSend' }
    ].forEach(function (cfg) {
      var ta = document.getElementById(cfg.id);
      if (!ta) return;
      ta.addEventListener('input', function () {
        TPChat.autoGrow(ta, 96);
        state.hintsMuted = false;
        updateSendState();
        renderHints();
      });
      ta.addEventListener('focus', function () {
        renderHints();
      });
      ta.addEventListener('blur', function () {
        setTimeout(renderHints, 120);
      });
      ta.addEventListener('keydown', function (e) {
        if (e.isComposing) return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (!state.typing) send(ta.value);
        }
        if (e.key === 'Escape') ta.blur();
      });
    });
  }

  function closeAllOverlays() {
    if (state.pop) { closePopover(); return true; }
    if (state.modal) { closeModal(); return true; }
    if (state.notesOpen) { closeNotes(); return true; }
    if (state.chatOpen) { closeChatSheet(); return true; }
    if (state.mapOpen) { closeMapOverlay(); return true; }
    if (state.threadOpen) { closeThreadDrawer(); return true; }
    return false;
  }

  function bindGlobal() {
    document.addEventListener('click', function (e) {
      var el = e.target.closest('[data-act]');
      if (el) {
        action(el);
        return;
      }
      if (state.pop && !e.target.closest('#popover')) closePopover();
    });

    $('#modalLayer').addEventListener('click', function (e) {
      if (e.target === $('#modalLayer')) closeModal();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (closeAllOverlays()) e.preventDefault();
      }
    });

    window.addEventListener('resize', function () {
      if (state.pop) closePopover();
      if (!isDesktop()) {
        if (state.mapOpen) applySheetPos(state.mSheet, false);
      }
    });
  }

  /* ============================================================
     初始化
     ============================================================ */
  function hydrateIcons() {
    $$('.ic-slot').forEach(function (el) {
      var size = Number(el.dataset.size) || 18;
      el.outerHTML = icon(el.dataset.icon || 'info', size);
    });
  }

  function init() {
    hydrateIcons();
    renderNotes();
    $('#desktopHints').innerHTML = hintsHTML();
    $('#mobileHints').innerHTML = hintsHTML();
    wireMaps();
    bindInputs();
    bindSheet();
    bindGlobal();
    switchView('itinerary');
    renderAll({ resetScroll: true });
    renderThreads(true);
    renderComposer();
    renderHints();
    updateSendState();
    renderThreadUnread();
  }

  init();
})();
