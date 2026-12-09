/* ============================================================
   方案 C · 地图主线（Map-led）· 交互脚本
   仅普通 <script>，file:// 直接打开可跑；不依赖构建 / CDN。
   ============================================================ */
(function () {
  'use strict';

  if (!window.TP || !window.TPMap || !window.TPChat || !window.TPIcon) {
    return;
  }

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  var esc = TPChat.esc;

  var STATUS = {
    confirmed: { label: '已确认', dot: 'ok', cls: 'confirmed' },
    proposed: { label: '待确认', dot: 'warn', cls: 'proposed' },
    draft: { label: '待细化', dot: '', cls: 'draft' }
  };

  var state = {
    day: 2,
    selected: null,
    sheet: 'half',
    zoom: 1,
    chatOpen: false,
    notesOpen: false,
    moreOpen: false,
    side: null,
    tripOpen: false,
    messages: TP.seedChat.map(function (m) { return { role: m.role, time: m.time, text: m.text }; }),
    typing: false,
    busy: false,
    chip: null,
    patch: null,
    confirmPrev: {}
  };

  var app, sheetEl, sheetGrip, sheetChev, toastEl, toastMsg, toastAct, toastClose;
  var chatPanel, mChat, notesEl, notesScrim, sideEl, sideScrim, morePop, chatFabWrap;
  var map = null;
  var toastTimer = null;
  var toastAction = null;
  var lastFocus = null;

  /* ------------------------------------------------------------
     小工具
     ------------------------------------------------------------ */
  function isDesktop() { return window.matchMedia('(min-width: 1024px)').matches; }
  function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
  function confirmedCount() {
    return TP.days.filter(function (d) { return d.status === 'confirmed'; }).length;
  }
  function shortDate(date) {
    var m = String(date).match(/(\d+)月(\d+)日/);
    return m ? m[1] + '/' + m[2] : date;
  }
  function shortName(title) {
    return String(title).split('·')[0].trim();
  }
  function dayWindow(day) {
    var starts = day.stops.map(function (s) { return s.start; }).sort();
    var ends = day.stops.map(function (s) { return s.end; }).sort();
    return { from: starts[0], to: ends[ends.length - 1], count: day.stops.length };
  }
  function toMin(t) {
    var p = String(t).split(':');
    return Number(p[0]) * 60 + Number(p[1]);
  }
  function statusPill(day) {
    var st = STATUS[day.status] || STATUS.draft;
    return '<span class="status-pill ' + st.cls + '"><i class="dot ' + st.dot + '"></i>' + st.label + '</span>';
  }
  function hydrateIcons(root) {
    $$('[data-icon]', root || document).forEach(function (el) {
      if (el.getAttribute('data-icon-done')) return;
      el.innerHTML = TPIcon(el.getAttribute('data-icon'), Number(el.getAttribute('data-size')) || 18);
      el.setAttribute('data-icon-done', '1');
    });
  }

  /* ------------------------------------------------------------
     Toast
     ------------------------------------------------------------ */
  function toast(message, actionLabel, action, ms) {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    toastAction = action || null;
    toastMsg.textContent = message;
    if (actionLabel && action) {
      toastAct.hidden = false;
      toastAct.textContent = actionLabel;
    } else {
      toastAct.hidden = true;
    }
    toastClose.hidden = !actionLabel;
    toastEl.hidden = false;
    /* 强制 reflow 让 transition 生效 */
    void toastEl.offsetWidth;
    toastEl.classList.add('show');
    var dur = ms || (action ? 8000 : 3600);
    toastTimer = setTimeout(hideToast, dur);
  }
  function hideToast() {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    toastEl.classList.remove('show');
    toastTimer = setTimeout(function () {
      toastEl.hidden = true;
      toastAction = null;
    }, 220);
  }

  /* ------------------------------------------------------------
     渲染 · 天数 Tab
     ------------------------------------------------------------ */
  function renderDayTabs() {
    var html = TP.days.map(function (d) {
      var st = STATUS[d.status] || STATUS.draft;
      return '<button class="dtab" type="button" role="tab" data-act="day" data-day="' + d.index + '"' +
        ' aria-selected="' + (d.index === state.day ? 'true' : 'false') + '"' +
        ' aria-label="Day ' + d.index + ' · ' + d.date + ' · ' + d.theme + ' · ' + st.label + '">' +
        '<span class="dtab-top"><b>Day ' + d.index + '</b><i class="dot ' + st.dot + '"></i></span>' +
        '<span class="dtab-date num">' + shortDate(d.date) + '</span>' +
        '</button>';
    }).join('');
    $$('[data-daytabs]').forEach(function (el) { el.innerHTML = html; });
  }

  /* ------------------------------------------------------------
     渲染 · 当天头部（桌面面板 / 行程书）
     ------------------------------------------------------------ */
  function renderDayHead() {
    var d = TP.day(state.day);
    if (!d) return;
    var w = dayWindow(d);
    $$('[data-dayhead]').forEach(function (el) {
      var isTrip = el.getAttribute('data-dayhead') === 'trip';
      el.innerHTML =
        '<div class="dh-top">' +
          '<h2>' + (isTrip ? 'Day ' + d.index + ' · ' : '') + esc(d.theme) + '</h2>' +
          statusPill(d) +
        '</div>' +
        '<div class="dh-meta num"><span>' + esc(d.date) + ' · ' + esc(d.weekday) + '</span>' +
          '<span class="dh-sep">·</span><span>' + w.count + ' 站</span>' +
          '<span class="dh-sep">·</span><span>' + w.from + '–' + w.to + '</span></div>' +
        '<p class="dh-summary">' + esc(d.summary) + ' · 已花 ¥5,120</p>';
    });
  }

  /* ------------------------------------------------------------
     渲染 · 冲突
     ------------------------------------------------------------ */
  function renderConflicts() {
    var list = TP.conflicts.filter(function (c) { return c.day === state.day; });
    var html = list.map(function (c) {
      var isErr = c.severity === 'error';
      return '<div class="conflict ' + (isErr ? 'error' : '') + '">' +
        '<span class="conflict-ic">' + TPIcon('warn', 15) + '</span>' +
        '<div class="conflict-main">' +
          '<div class="conflict-title"><span class="conflict-type">' + esc(c.type) + '</span>' +
            (isErr ? '营业时间冲突' : '生态廊道限行') + '</div>' +
          '<p class="conflict-msg">' + esc(c.message) + '</p>' +
          '<div class="conflict-foot"><span class="conflict-sug">建议：' + esc(c.suggestion) + '</span>' +
            '<button class="conflict-btn" type="button" data-act="ai-conflict" data-conflict="' + c.id + '">让 AI 处理</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }).join('');
    $$('[data-conflicts]').forEach(function (el) { el.innerHTML = html; });
  }

  /* ------------------------------------------------------------
     渲染 · 站点列表
     ------------------------------------------------------------ */
  function stopRowHTML(day, stop, i) {
    var sel = state.selected === stop.id;
    var p = state.patch;
    var changed = p && p.ids.indexOf(stop.id) !== -1;
    var prev = changed ? p.prev[stop.id] : null;
    var badge = '';
    var oldLine = '';
    if (changed && prev) {
      var delta = (toMin(stop.end) - toMin(stop.start)) - (toMin(prev.end) - toMin(prev.start));
      var diffText = '已改';
      if (delta !== 0) diffText += ' ' + (delta > 0 ? '+' : '−') + Math.abs(delta) + 'min';
      badge = '<span class="diff-badge">' + diffText + '</span>';
      oldLine = '<span class="stop-diff">原 ' + prev.start + '–' + prev.end + '</span>';
    }
    return '<li class="stop-row' + (sel ? ' sel' : '') + '" data-row="' + stop.id + '">' +
      '<button class="stop-main-btn" type="button" data-act="select" data-stop="' + stop.id + '"' +
        ' aria-pressed="' + (sel ? 'true' : 'false') + '"' +
        ' aria-label="' + esc(stop.title) + '，' + stop.start + ' 到 ' + stop.end + '，' + esc(stop.poi) + '">' +
        '<span class="stop-time num"><b>' + stop.start + '</b><span>' + stop.end + '</span></span>' +
        '<span class="stop-main">' +
          '<span class="stop-line">' +
            '<i class="stop-idx" style="--c:var(--day-' + day.index + ')">' + (i + 1) + '</i>' +
            '<span class="stop-title truncate">' + esc(stop.title) + '</span>' + badge +
          '</span>' +
          '<span class="stop-meta">' + esc(stop.poi) + ' · ' + esc(stop.meta) + '</span>' +
          oldLine +
        '</span>' +
      '</button>' +
      '<button class="stop-edit" type="button" data-act="edit" data-edit="' + stop.id + '"' +
        ' aria-label="改这里：' + esc(stop.title) + '" title="改这里">' + TPIcon('edit', 15) + '</button>' +
    '</li>';
  }

  function renderStops() {
    var d = TP.day(state.day);
    if (!d) return;
    var html = d.stops.map(function (s, i) { return stopRowHTML(d, s, i); }).join('');
    $$('[data-stops]').forEach(function (el) { el.innerHTML = html; });
  }

  /* ------------------------------------------------------------
     渲染 · 移动 sheet 头部 / 当天摘要
     ------------------------------------------------------------ */
  function renderSheetPeek() {
    var d = TP.day(state.day);
    if (!d) return;
    var st = STATUS[d.status] || STATUS.draft;
    $('#peekTitle').textContent = 'Day ' + d.index + ' · ' + d.theme;
    $('#peekSub').textContent = shortDate(d.date) + ' · ' + d.weekday + ' · ' + d.stops.length + ' 站 · ' + st.label;
    var w = dayWindow(d);
    var extra = $('#sheetExtra');
    if (extra) {
      extra.innerHTML = '<b>' + esc(d.summary) + '</b> · ' + w.count + ' 站 · ' + w.from + '–' + w.to + ' · 已花 ¥5,120';
    }
    var dayline = $('.js-dayline');
    if (dayline) dayline.textContent = 'Day ' + d.index + ' · ' + st.label + ' · ' + d.stops.length + ' 站';
  }

  /* ------------------------------------------------------------
     渲染 · 进度
     ------------------------------------------------------------ */
  function renderProgress() {
    var n = confirmedCount();
    $$('[data-progress-label]').forEach(function (el) {
      el.textContent = '已确认 ' + n + '/5';
    });
    $$('[data-progress-count]').forEach(function (el) { el.textContent = n + '/5'; });
    $$('[data-progress-seg]').forEach(function (el) {
      el.innerHTML = TP.days.map(function (d) {
        return '<i class="' + (d.status === 'confirmed' ? 'on' : '') + '"></i>';
      }).join('');
    });
    var line = $('#legendLine');
    if (line) line.style.setProperty('--c', 'var(--day-' + state.day + ')');
    var label = $('#legendDayLabel');
    if (label) label.textContent = 'Day ' + state.day + ' 路线';
  }

  /* ------------------------------------------------------------
     渲染 · 确认按钮 / 已确认状态
     ------------------------------------------------------------ */
  function confirmAreaHTML(mode) {
    var d = TP.day(state.day);
    if (!d) return '';
    var n = confirmedCount();
    if (d.status === 'confirmed') {
      var canUndo = !!state.confirmPrev[d.index];
      return '<div class="confirmed-row">' +
        '<span class="ok-ic">' + TPIcon('check', 13) + '</span>' +
        '<div class="cr-text"><b>Day ' + d.index + ' 已确认</b><span>已确认 ' + n + '/5 · 仍可继续微调</span></div>' +
        (canUndo
          ? '<button class="btn btn-ghost btn-sm" type="button" data-act="unconfirm">撤销确认</button>'
          : '<button class="btn btn-ghost btn-sm" type="button" data-act="open-trips">查看行程</button>') +
      '</div>';
    }
    var actions;
    if (mode === 'desktop') {
      actions = '<button class="btn btn-primary btn-block confirm-btn" type="button" data-act="confirm">' +
        TPIcon('check', 16) + '确认这一天</button>' +
        '<div class="confirm-hint">确认后进度 ' + n + '/5 → ' + (n + 1) + '/5 · 可撤销</div>';
    } else {
      actions = '<div class="confirm-actions">' +
        '<button class="btn btn-ghost mini-ai" type="button" data-act="chat-open" aria-label="打开问问 Trace 对话" title="问问 Trace">' +
          TPIcon('sparkle', 16) + '<span>问 AI</span></button>' +
        '<button class="btn btn-primary confirm-btn" type="button" data-act="confirm">' +
          TPIcon('check', 17) + '确认这一天</button>' +
      '</div>';
    }
    return actions;
  }
  function renderConfirmAreas() {
    $$('[data-confirmarea]').forEach(function (el) {
      el.innerHTML = confirmAreaHTML(el.getAttribute('data-confirmarea'));
    });
  }

  /* ------------------------------------------------------------
     渲染 · 选中点小卡（桌面）
     ------------------------------------------------------------ */
  function renderStopCard() {
    var card = $('#stopCard');
    if (!card) return;
    if (!state.selected) { card.hidden = true; card.innerHTML = ''; return; }
    var found = TP.stop(state.selected);
    if (!found) { card.hidden = true; return; }
    var d = found.day;
    var idx = d.stops.findIndex(function (s) { return s.id === state.selected; }) + 1;
    var p = state.patch;
    var changed = p && p.ids.indexOf(state.selected) !== -1;
    var prev = changed ? p.prev[state.selected] : null;
    card.hidden = false;
    card.innerHTML =
      '<div class="sc-head">' +
        '<span class="sc-idx" style="--c:var(--day-' + d.index + ')">' + idx + '</span>' +
        '<div class="sc-main">' +
          '<div class="sc-title">' + esc(found.stop.title) + '</div>' +
          '<div class="sc-meta num">' + found.stop.start + '–' + found.stop.end + ' · ' + esc(found.stop.poi) + '</div>' +
        '</div>' +
        '<button class="icon-btn sm sc-close" type="button" data-act="close-stop" aria-label="关闭站点卡">' +
          TPIcon('x', 14) + '</button>' +
      '</div>' +
      '<div class="sc-note">' + esc(found.stop.meta) +
        (changed ? ' <span class="diff-badge">已改</span>' : '') +
        (prev ? ' <span class="stop-diff" style="margin:0">原 ' + prev.start + '–' + prev.end + '</span>' : '') +
      '</div>' +
      '<div class="sc-actions">' +
        '<button class="btn btn-ghost btn-sm" type="button" data-act="nav">' + TPIcon('pin', 14) + '导航</button>' +
        '<button class="btn btn-primary btn-sm" type="button" data-act="edit" data-edit="' + found.stop.id + '">' +
          TPIcon('edit', 14) + '改这里</button>' +
      '</div>';
  }

  /* ------------------------------------------------------------
     渲染 · 对话上下文 / chip / 建议 / 更新条
     ------------------------------------------------------------ */
  function renderChatContext() {
    var text;
    if (state.chip) {
      text = '正在改 ' + state.chip.label.replace(/^@/, '');
    } else {
      var d = TP.day(state.day);
      var st = STATUS[d.status] || STATUS.draft;
      text = '正在看 Day ' + d.index + ' · ' + st.label;
    }
    $$('[data-chat-context]').forEach(function (el) { el.textContent = text; });
  }

  function renderChatExtras() {
    var showSuggests = state.messages.length <= 2 && !state.typing;
    $$('.js-suggests').forEach(function (el) {
      el.hidden = !showSuggests;
      el.innerHTML = showSuggests ? TP.suggestions.map(function (s, i) {
        return '<button class="suggest-chip" type="button" data-act="suggest" data-index="' + i + '">' + esc(s) + '</button>';
      }).join('') : '';
    });
    $$('.js-ctx').forEach(function (el) {
      el.hidden = !state.chip;
      el.innerHTML = state.chip
        ? '<span class="ctx-chip"><span>' + esc(state.chip.label) + '</span>' +
          '<button class="chip-x" type="button" data-act="clear-chip" aria-label="移除上下文">' + TPIcon('x', 12) + '</button></span>'
        : '';
    });
    $$('#chatInput, #mChatInput').forEach(function (ta) {
      ta.placeholder = state.chip
        ? '说说想怎么改「' + state.chip.name + '」…'
        : '对这份行程说点什么…';
    });
  }

  function patchBarHTML() {
    var p = state.patch;
    if (!p) return '';
    var d = TP.day(p.day);
    return '<span class="ub-ic">' + TPIcon('sparkle', 14) + '</span>' +
      '<div class="ub-text"><b>Day ' + p.day + ' 已更新 · ' + p.count + ' 处改动</b>' +
        '<span>时间已按你的要求重排，确认后生效</span></div>' +
      '<button class="ub-undo" type="button" data-act="undo-patch">撤销</button>';
  }
  function renderPatchBars() {
    var html = patchBarHTML();
    $$('.js-patch').forEach(function (el) {
      el.hidden = !html;
      el.innerHTML = html && !el.classList.contains('update-bar') ? '<div class="update-bar">' + html + '</div>' : html;
    });
  }

  function scrollStreams() {
    $$('.js-stream').forEach(function (el) { el.scrollTop = el.scrollHeight; });
  }
  function renderStreams() {
    var html = state.messages.map(function (m) { return TPChat.bubble(m); }).join('') +
      (state.typing ? TPChat.typing() : '');
    $$('.js-stream').forEach(function (el) { el.innerHTML = html; });
    scrollStreams();
  }

  function renderAll() {
    renderDayTabs();
    renderDayHead();
    renderConflicts();
    renderStops();
    renderSheetPeek();
    renderProgress();
    renderConfirmAreas();
    renderStopCard();
    renderChatContext();
    renderChatExtras();
    renderPatchBars();
    updateSheetUI();
    if (state.side === 'trips') renderTrips();
    if (state.side === 'booking') renderBooking();
    updateTabs();
    syncMapView();
  }

  /* ------------------------------------------------------------
     选天 / 选点 / 改这里
     ------------------------------------------------------------ */
  function setDay(n) {
    if (!TP.day(n)) return;
    state.day = n;
    state.selected = null;
    if (map) {
      map.setDay(n);
      map.clearSelect();
    }
    renderAll();
    $$('[data-stops]').forEach(function (el) { el.scrollTop = 0; });
  }

  function scrollRowIntoView(id) {
    $$('[data-stops]').forEach(function (list) {
      var row = list.querySelector('[data-row="' + id + '"]');
      if (!row) return;
      var scroller = list.closest('.msheet-scroll') || list.closest('.panel-scroll') || list.closest('.mtrip-scroll');
      if (!scroller) return;
      var rr = row.getBoundingClientRect();
      var sr = scroller.getBoundingClientRect();
      if (rr.top < sr.top + 6) {
        scroller.scrollTop += rr.top - sr.top - 6;
      } else if (rr.bottom > sr.bottom - 6) {
        scroller.scrollTop += rr.bottom - sr.bottom + 6;
      }
    });
  }

  function selectStop(id, opts) {
    opts = opts || {};
    if (!id) {
      state.selected = null;
      if (map) map.clearSelect();
      renderStops();
      renderStopCard();
      updateMapCallout();
      return;
    }
    var found = TP.stop(id);
    if (!found) return;
    if (found.day.index !== state.day) setDay(found.day.index);
    if (opts.toggle !== false && state.selected === id) {
      state.selected = null;
      if (map) map.clearSelect();
      renderStops();
      renderStopCard();
      updateMapCallout();
      return;
    }
    state.selected = id;
    if (map) {
      map.setDay(state.day);
      map.select(id);
    }
    renderStops();
    renderStopCard();
    updateMapCallout();
    /* 触屏：把手点从 peek 抬到 half，并把对应行滚进视野 */
    if (!isDesktop()) {
      if (state.sheet === 'peek') setSheetLevel('half');
      setTimeout(function () { scrollRowIntoView(id); }, 280);
    }
  }

  function openChat(opts) {
    opts = opts || {};
    state.chatOpen = true;
    app.classList.add('chat-open');
    if (chatPanel) { chatPanel.classList.add('open'); chatPanel.setAttribute('aria-hidden', 'false'); }
    if (mChat) { mChat.classList.add('open'); mChat.setAttribute('aria-hidden', 'false'); }
    renderChatContext();
    renderChatExtras();
    renderStreams();
    closeMore();
    if (opts.focus) {
      var ta = isDesktop() ? $('#chatInput') : $('#mChatInput');
      if (ta) {
        requestAnimationFrame(function () {
          try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); }
          var len = ta.value.length;
          try { ta.setSelectionRange(len, len); } catch (e) {}
        });
      }
    }
  }
  function closeChat() {
    state.chatOpen = false;
    app.classList.remove('chat-open');
    if (chatPanel) { chatPanel.classList.remove('open'); chatPanel.setAttribute('aria-hidden', 'true'); }
    if (mChat) { mChat.classList.remove('open'); mChat.setAttribute('aria-hidden', 'true'); }
    var ta = isDesktop() ? $('#chatInput') : $('#mChatInput');
    if (ta) ta.blur();
  }

  function startEdit(stopId) {
    var found = TP.stop(stopId);
    if (!found) return;
    var day = found.day;
    if (day.index !== state.day) setDay(day.index);
    selectStop(stopId, { toggle: false });
    state.chip = {
      day: day.index,
      stopId: stopId,
      name: shortName(found.stop.title),
      label: '@Day ' + day.index + ' · ' + shortName(found.stop.title)
    };
    openChat({ focus: true });
    renderChatExtras();
    renderChatContext();
  }

  function clearChip(opts) {
    if (!state.chip) return;
    state.chip = null;
    renderChatExtras();
    renderChatContext();
    if (!opts || !opts.silent) {
      var ta = isDesktop() ? $('#chatInput') : $('#mChatInput');
      if (ta) { try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); } }
    }
  }

  function aiConflict(conflictId) {
    var c = TP.conflicts.filter(function (x) { return x.id === conflictId; })[0];
    if (!c) return;
    setDay(c.day);
    state.chip = {
      day: c.day,
      name: c.type,
      label: '@Day ' + c.day + ' · ' + c.type
    };
    openChat({ focus: true });
    var ta = isDesktop() ? $('#chatInput') : $('#mChatInput');
    if (ta) {
      ta.value = 'Day ' + c.day + ' 的' + c.type + '怎么处理？按你的建议来。';
      TPChat.autoGrow(ta, 96);
    }
    renderChatExtras();
    toast('已把冲突带进对话，发送后 AI 会给出调整', null, 3400);
  }

  /* ------------------------------------------------------------
     对话发送
     ------------------------------------------------------------ */
  function updateSendState() {
    $$('.send-btn').forEach(function (b) { b.disabled = state.busy; });
    $$('.js-stream').forEach(function (el) { el.setAttribute('aria-busy', state.typing ? 'true' : 'false'); });
  }

  function sendFrom(inputId) {
    if (state.busy) return;
    var ta = document.getElementById(inputId);
    if (!ta) return;
    var text = ta.value.trim();
    if (!text) { toast('先写一句想改的内容，或点上面的建议'); try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); } return; }
    ta.value = '';
    TPChat.autoGrow(ta, 96);
    clearChip({ silent: true });

    state.messages.push({ role: 'user', time: TPChat.now(), text: text });
    state.busy = true;
    state.typing = true;
    renderStreams();
    updateSendState();
    renderChatExtras();

    var reply = TP.replyTo(text);
    var delay = reply.delay || 800;

    setTimeout(function () {
      state.typing = false;
      var stamp = TPChat.now();
      (reply.lines || []).forEach(function (line) {
        state.messages.push({ role: 'ai', time: stamp, text: line });
      });
      renderStreams();
      state.busy = false;
      updateSendState();

      if (reply.patchDay && reply.patchTimes) {
        applyPatch(reply);
      } else if (reply.patchDay) {
        toast('Day ' + reply.patchDay + ' 的调整已记入草稿 · 原型只演示 Day 2 的时间重排', null, 4200);
      }
      if (reply.confirmDay) confirmDay(reply.confirmDay);
      renderChatExtras();
      renderChatContext();
    }, delay);
  }

  function applyPatch(reply) {
    var day = TP.day(reply.patchDay);
    if (!day) return;
    var ids = [];
    var prev = {};
    var times = reply.patchTimes || {};
    Object.keys(times).forEach(function (id) {
      var found = TP.stop(id);
      if (!found) return;
      prev[id] = { start: found.stop.start, end: found.stop.end };
      found.stop.start = times[id][0];
      found.stop.end = times[id][1];
      ids.push(id);
    });
    if (!ids.length) return;

    var prevStatus = day.status;
    if (day.status === 'confirmed') day.status = 'proposed';
    state.patch = {
      day: reply.patchDay,
      ids: ids,
      prev: prev,
      prevStatus: prevStatus,
      count: ids.length
    };
    state.chip = null;
    renderAll();
    renderChatExtras();
    /* 改动反馈用内联 update bar（面板 / sheet / 对话里各一条），不再叠 toast，避免遮住确认区 */
  }

  function undoPatch() {
    var p = state.patch;
    if (!p) return;
    Object.keys(p.prev).forEach(function (id) {
      var found = TP.stop(id);
      if (!found) return;
      found.stop.start = p.prev[id].start;
      found.stop.end = p.prev[id].end;
    });
    var day = TP.day(p.day);
    if (day && p.prevStatus === 'confirmed' && day.status !== 'confirmed') {
      day.status = 'confirmed';
    }
    state.patch = null;
    renderAll();
    renderChatExtras();
    toast('已撤销 · Day ' + p.day + ' 恢复原时间', null, 3600);
  }

  function confirmDay(n) {
    var d = TP.day(n);
    if (!d) return;
    if (d.status === 'confirmed') {
      toast('Day ' + n + ' 已经确认过了');
      return;
    }
    var prev = d.status;
    d.status = 'confirmed';
    state.confirmPrev[n] = prev;
    renderAll();
    toast('Day ' + n + ' 已确认 · 已确认 ' + confirmedCount() + '/5', '撤销', function () {
      unconfirmDay(n);
    }, 9000);
  }

  function unconfirmDay(n) {
    var d = TP.day(n);
    if (!d) return;
    var prev = state.confirmPrev[n] || 'proposed';
    d.status = prev;
    delete state.confirmPrev[n];
    renderAll();
    toast('已撤销确认 · Day ' + n + ' 回到' + (STATUS[prev] || STATUS.proposed).label, null, 3600);
  }

  /* ------------------------------------------------------------
     地图
     ------------------------------------------------------------ */
  function initMap() {
    var el = $('#map');
    if (!el) return;
    map = TPMap.create(el, {
      onStop: function (id) { onMapStop(id); },
      onBlank: function () { selectStop(null); }
    });
    map.setDay(state.day);
  }

  function onMapStop(id) {
    selectStop(id, { toggle: false });
    if (!isDesktop()) {
      if (state.sheet === 'peek') setSheetLevel('half');
      setTimeout(function () { scrollRowIntoView(id); }, 280);
    }
  }

  function fitMap() {
    if (!map) return;
    if (isDesktop() || state.sheet === 'full' || state.sheet === 'peek') {
      /* 桌面地图区域很高，按天放大会糊成一片；peek 要看全景，避免镜头怼脸 */
      if (typeof map.fitAll === 'function') map.fitAll(0);
      return;
    }
    if (typeof map.fitDay !== 'function') return;
    var dets = sheetDetents();
    var inset = tabbarHeight() + (dets[state.sheet] || 0) + 8;
    map.fitDay(state.day, inset);
  }

  function refreshMapFocus() {
    if (!map || !map.el) return;
    var mobile = !isDesktop();
    $$('.marker', map.el).forEach(function (g) {
      var on = Number(g.getAttribute('data-day')) === state.day;
      if (mobile) {
        g.style.opacity = on ? '1' : '0';
        g.style.pointerEvents = on ? 'auto' : 'none';
      } else {
        g.style.opacity = on ? '1' : '.16';
        g.style.pointerEvents = on ? 'auto' : 'none';
      }
    });
    $$('.route', map.el).forEach(function (p) {
      var on = Number(p.getAttribute('data-route')) === state.day;
      p.style.opacity = on ? '.95' : (mobile ? '0' : '.08');
    });
  }

  function updateMapCallout() {
    refreshMapFocus();
    var callout = $('#mapCallout');
    if (!callout) return;
    if (isDesktop() || !state.selected || state.sheet === 'full' || !map) {
      callout.hidden = true;
      return;
    }
    var marker = map.el.querySelector('.marker[data-stop="' + state.selected + '"] circle.bg');
    var found = TP.stop(state.selected);
    if (!marker || !found) { callout.hidden = true; return; }
    var d = found.day;
    var idx = d.stops.findIndex(function (s) { return s.id === state.selected; }) + 1;
    var p = state.patch;
    var changed = p && p.ids.indexOf(state.selected) !== -1;
    var prev = changed ? p.prev[state.selected] : null;
    callout.innerHTML =
      '<div class="mc-head">' +
        '<span class="mc-idx" style="--c:var(--day-' + d.index + ')">' + idx + '</span>' +
        '<div class="mc-main"><b>' + esc(found.stop.title) + '</b>' +
          '<span class="num">' + found.stop.start + '–' + found.stop.end + ' · ' + esc(found.stop.poi) + '</span></div>' +
        '<button class="mc-x" type="button" data-act="close-stop" aria-label="关闭站点气泡">' + TPIcon('x', 14) + '</button>' +
      '</div>' +
      '<div class="mc-foot">' +
        (changed ? '<span class="mc-diff">已改' + (prev ? ' · 原 ' + prev.start : '') + '</span>' : '') +
        '<button class="btn btn-ghost btn-sm" type="button" data-act="nav">' + TPIcon('pin', 13) + '导航</button>' +
        '<button class="btn btn-primary btn-sm" type="button" data-act="edit" data-edit="' + found.stop.id + '">' +
          TPIcon('edit', 13) + '改这里</button>' +
      '</div>';
    callout.hidden = false;
    callout.classList.remove('below');
    var mrect = marker.getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var tb = $('.mtop');
    var topbarBottom = tb ? tb.getBoundingClientRect().bottom : 66;
    var sheetTop = vh - tabbarHeight() - (sheetDetents()[state.sheet] || 0);
    var cw = callout.offsetWidth;
    var ch = callout.offsetHeight;
    var cx = clamp(mrect.left + mrect.width / 2, cw / 2 + 10, vw - cw / 2 - 10);
    var y;
    var above = mrect.top - 12;
    if (above - ch >= topbarBottom + 8) {
      y = above - ch;
    } else {
      y = mrect.bottom + 12;
      callout.classList.add('below');
    }
    if (y + ch > sheetTop - 10) y = sheetTop - 10 - ch;
    if (y < topbarBottom + 8) y = topbarBottom + 8;
    callout.style.transform = 'translate3d(' + Math.round(cx - cw / 2) + 'px,' + Math.round(y) + 'px,0)';
  }

  function syncMapView() {
    fitMap();
    updateMapCallout();
  }

  function setZoom(next) {
    var z = clamp(Math.round(next * 10) / 10, 1, 1.8);
    state.zoom = z;
    var zoomEl = $('#mapZoom');
    if (zoomEl) zoomEl.style.setProperty('--zoom', z);
    var level = $('#zoomLevel');
    if (level) {
      level.textContent = Math.round(z * 100) + '%';
      level.classList.remove('bump');
      void level.offsetWidth;
      level.classList.add('bump');
    }
    var zin = $('[data-act="zoom-in"]');
    var zout = $('[data-act="zoom-out"]');
    if (zin) zin.setAttribute('aria-disabled', z >= 1.8 ? 'true' : 'false');
    if (zout) zout.setAttribute('aria-disabled', z <= 1 ? 'true' : 'false');
  }

  function resetZoom() { setZoom(1); }

  /* ------------------------------------------------------------
     移动三档 sheet
     ------------------------------------------------------------ */
  var drag = null;
  var suppressSheetAnim = false;

  function tabbarHeight() {
    var bar = $('.mtabbar');
    return bar ? bar.getBoundingClientRect().height : 60;
  }
  function sheetDetents() {
    var vh = window.innerHeight;
    var stage = vh - tabbarHeight();
    var full = Math.min(Math.round(vh * 0.90), stage - 8);
    var half = Math.min(Math.round(vh * 0.52), full - 96);
    var peek = 96;
    return { peek: peek, half: half, full: full };
  }
  function setSheetLevel(level, opts) {
    opts = opts || {};
    if (!sheetEl) return;
    var dets = sheetDetents();
    if (!dets[level]) level = 'half';
    state.sheet = level;
    if (opts.animate === false) suppressSheetAnim = true;
    sheetEl.classList.toggle('dragging', suppressSheetAnim);
    sheetEl.style.height = dets[level] + 'px';
    sheetEl.setAttribute('data-level', level);
    updateSheetUI();
    syncMapView();
    if (suppressSheetAnim) {
      suppressSheetAnim = false;
      requestAnimationFrame(function () { sheetEl.classList.remove('dragging'); });
    }
  }
  function updateSheetUI() {
    if (!sheetEl) return;
    var dets = sheetDetents();
    var h = dets[state.sheet] || 0;
    app.style.setProperty('--sheet-h', h + 'px');
    app.style.setProperty('--fab-lift', Math.max(0, h - 4) + 'px');
    var isFull = state.sheet === 'full';
    app.classList.toggle('sheet-full', isFull);
    var chev = $('.sheet-chev');
    if (chev) {
      chev.setAttribute('aria-expanded', isFull ? 'true' : 'false');
      chev.setAttribute('aria-label', isFull ? '收起行程面板' : '展开行程面板');
    }
  }
  function cycleSheet() {
    if (state.sheet === 'peek') setSheetLevel('half');
    else if (state.sheet === 'half') setSheetLevel('full');
    else setSheetLevel('peek');
  }
  function initSheet() {
    sheetEl = $('#msheet');
    if (!sheetEl) return;
    sheetGrip = $('#sheetGrip');
    sheetChev = $('.sheet-chev');
    setSheetLevel('half', { animate: false });

    if (!sheetGrip) return;
    sheetGrip.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      if (drag) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      var rect = sheetEl.getBoundingClientRect();
      drag = {
        id: e.pointerId,
        startY: e.clientY,
        startH: rect.height,
        moved: false,
        detents: sheetDetents()
      };
      sheetEl.classList.add('dragging');
      try { sheetGrip.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    sheetGrip.addEventListener('pointermove', function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      var dy = e.clientY - drag.startY;
      if (Math.abs(dy) > 5) drag.moved = true;
      var h = drag.startH - dy;
      var d = drag.detents;
      if (h > d.full) h = d.full + (h - d.full) * 0.28;
      if (h < d.peek) h = d.peek - (d.peek - h) * 0.28;
      h = clamp(h, 64, window.innerHeight * 0.94);
      sheetEl.style.height = h + 'px';
      app.style.setProperty('--sheet-h', h + 'px');
      app.style.setProperty('--fab-lift', Math.max(0, h - 4) + 'px');
      app.classList.toggle('sheet-full', h > window.innerHeight * 0.72);
      e.preventDefault();
    });
    function endDrag(e) {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      var moved = drag.moved;
      drag = null;
      sheetEl.classList.remove('dragging');
      if (!moved) {
        cycleSheet();
        return;
      }
      var h = sheetEl.getBoundingClientRect().height;
      var d = sheetDetents();
      var best = 'peek';
      var bestDist = Infinity;
      ['peek', 'half', 'full'].forEach(function (lv) {
        var dist = Math.abs(d[lv] - h);
        if (dist < bestDist) { bestDist = dist; best = lv; }
      });
      setSheetLevel(best);
    }
    sheetGrip.addEventListener('pointerup', endDrag);
    sheetGrip.addEventListener('pointercancel', endDrag);
    sheetGrip.addEventListener('lostpointercapture', function (e) {
      if (drag) endDrag(e);
    });

    window.addEventListener('resize', function () {
      if (!isDesktop()) setSheetLevel(state.sheet, { animate: false });
      syncMapView();
    });
  }

  /* ------------------------------------------------------------
     移动 Tab / 全屏行程书
     ------------------------------------------------------------ */
  function updateTabs() {
    var mapTab = $('.mtab[data-tab="map"]');
    var tripTab = $('.mtab[data-tab="trip"]');
    if (mapTab) mapTab.setAttribute('aria-selected', state.tripOpen ? 'false' : 'true');
    if (tripTab) tripTab.setAttribute('aria-selected', state.tripOpen ? 'true' : 'false');
  }

  function openTripPage() {
    var page = $('#mtrip');
    if (!page) return;
    state.tripOpen = true;
    app.classList.add('trip-open');
    page.classList.add('open');
    page.setAttribute('aria-hidden', 'false');
    closeMore();
    updateTabs();
  }
  function closeTripPage() {
    var page = $('#mtrip');
    if (!page) return;
    state.tripOpen = false;
    app.classList.remove('trip-open');
    page.classList.remove('open');
    page.setAttribute('aria-hidden', 'true');
    updateTabs();
  }
  function switchTab(tab) {
    if (tab === 'map') {
      if (state.tripOpen) { closeTripPage(); return; }
      if (state.sheet === 'full') { setSheetLevel('half'); return; }
      if (state.sheet === 'half') { setSheetLevel('peek'); return; }
      setSheetLevel('half');
      return;
    }
    if (tab === 'trip') {
      if (state.tripOpen) {
        var sc = $('.mtrip-scroll');
        if (sc) sc.scrollTop = 0;
        return;
      }
      openTripPage();
      return;
    }
    toast('「我的」在原型中只有入口：账号 / 偏好 / 离线地图', null, 3600);
  }

  /* ------------------------------------------------------------
     更多菜单 / 侧页 / 设计说明
     ------------------------------------------------------------ */
  function openMore() {
    if (!morePop) return;
    state.moreOpen = true;
    morePop.hidden = false;
    $$('[data-act="more"]').forEach(function (b) { b.setAttribute('aria-expanded', 'true'); });
  }
  function closeMore() {
    if (!state.moreOpen || !morePop) return;
    state.moreOpen = false;
    morePop.hidden = true;
    $$('[data-act="more"]').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
  }
  function toggleMore() {
    if (state.moreOpen) closeMore();
    else openMore();
  }

  function renderSideTrips() {
    var n = confirmedCount();
    var current = state.day;
    var body = '<div class="side-progress">' +
      '<span class="pseg2">' + TP.days.map(function (d) {
        return '<i class="' + (d.status === 'confirmed' ? 'on' : '') + '"></i>';
      }).join('') + '</span>' +
      '<b>已确认 ' + n + '/5</b><span>共 18 站</span></div>' +
      TP.days.map(function (d) {
        var st = STATUS[d.status] || STATUS.draft;
        return '<article class="trip-day' + (d.index === current ? ' current' : '') + '">' +
          '<div class="tdh"><span class="tdh-day">Day ' + d.index + '</span>' +
            '<span class="tdh-date num">' + shortDate(d.date) + ' · ' + d.weekday + '</span>' +
            statusPill(d) + '</div>' +
          '<h3>' + esc(d.theme) + '</h3>' +
          '<p class="td-desc">' + esc(d.summary) + ' · ' + d.stops.length + ' 站</p>' +
          '<div class="td-stops">' + d.stops.map(function (s) {
            return '<div class="td-stop"><span class="num">' + s.start + '</span><span>' + esc(shortName(s.title)) + ' · ' + esc(s.poi) + '</span></div>';
          }).join('') + '</div>' +
          '<div class="trip-day-foot"><button class="btn btn-ghost btn-sm" type="button" data-act="goto-day" data-day="' + d.index + '">' +
            TPIcon('map', 14) + '在地图上查看</button></div>' +
        '</article>';
      }).join('');
    return body;
  }

  function renderSideBooking() {
    var pending = TP.bookingItems.filter(function (b) { return !b.done; });
    var done = TP.bookingItems.filter(function (b) { return b.done; });
    function row(b) {
      return '<div class="book-row">' +
        '<span class="book-ic">' + TPIcon('wallet', 15) + '</span>' +
        '<div class="book-main"><b>' + esc(b.name) + '</b><span>' + esc(b.kind) + ' · ' + esc(b.meta) + '</span></div>' +
        '<span class="book-state' + (b.done ? ' done' : '') + '">' + (b.done ? '已预订' : '待预订') + '</span>' +
      '</div>';
    }
    return '<div class="side-progress"><span class="pseg2">' +
      TP.bookingItems.map(function (b) { return '<i class="' + (b.done ? 'on' : '') + '"></i>'; }).join('') +
      '</span><b>已预订 3/9</b><span>6 项待办</span></div>' +
      '<div class="book-group"><h3>待预订 · ' + pending.length + ' 项</h3>' + pending.map(row).join('') + '</div>' +
      '<div class="book-group"><h3>已预订 · ' + done.length + ' 项</h3>' + done.map(row).join('') + '</div>';
  }

  function renderTrips() {
    if (!sideEl) return;
    $('#sideTitle').textContent = '全部行程';
    $('#sideSub').textContent = '大理 5 天 · 18 站 · 可切换查看';
    $('#sideBody').innerHTML = renderSideTrips();
    $('#sideFoot').innerHTML = '<button class="btn btn-block" type="button" data-act="share">' +
      TPIcon('share', 15) + '分享这份行程</button>';
  }
  function renderBooking() {
    if (!sideEl) return;
    $('#sideTitle').textContent = '预订清单';
    $('#sideSub').textContent = '9 项 · 已预订 3 项';
    $('#sideBody').innerHTML = renderSideBooking();
    $('#sideFoot').innerHTML = '<button class="btn btn-block" type="button" data-act="export-book">' +
      TPIcon('download', 15) + '导出预订清单</button>';
  }

  function openSide(kind) {
    if (!sideEl) return;
    state.side = kind;
    if (kind === 'trips') renderTrips();
    else renderBooking();
    sideEl.classList.add('open');
    sideEl.setAttribute('aria-hidden', 'false');
    if (sideScrim) { sideScrim.hidden = false; void sideScrim.offsetWidth; sideScrim.classList.add('open'); }
    closeMore();
  }
  function closeSide() {
    state.side = null;
    if (sideEl) { sideEl.classList.remove('open'); sideEl.setAttribute('aria-hidden', 'true'); }
    if (sideScrim) {
      sideScrim.classList.remove('open');
      setTimeout(function () { if (!sideScrim.classList.contains('open')) sideScrim.hidden = true; }, 220);
    }
  }
  function openTrips() {
    if (!isDesktop()) {
      openTripPage();
      return;
    }
    openSide('trips');
  }

  function openNotes() {
    lastFocus = document.activeElement;
    state.notesOpen = true;
    notesEl.classList.add('open');
    notesEl.setAttribute('aria-hidden', 'false');
    if (notesScrim) { notesScrim.hidden = false; void notesScrim.offsetWidth; notesScrim.classList.add('open'); }
    closeMore();
    var btn = notesEl.querySelector('[data-act="close-notes"]');
    if (btn) btn.focus();
  }
  function closeNotes() {
    if (!state.notesOpen) return;
    state.notesOpen = false;
    notesEl.classList.remove('open');
    notesEl.setAttribute('aria-hidden', 'true');
    if (notesScrim) {
      notesScrim.classList.remove('open');
      setTimeout(function () { if (!notesScrim.classList.contains('open')) notesScrim.hidden = true; }, 220);
    }
    if (lastFocus && lastFocus.focus) lastFocus.focus();
    lastFocus = null;
  }

  function handleMoreItem(item) {
    closeMore();
    if (item === 'trips') { openTrips(); return; }
    if (item === 'booking') { openSide('booking'); return; }
    if (item === 'notes') { openNotes(); return; }
    if (item === 'version') { toast('当前版本 v3 · 09:12 保存', null, 3200); return; }
    if (item === 'share') { toast('分享链接已复制（原型示意）', null, 3200); return; }
    if (item === 'settings') { toast('设置面板在原型中未展开', null, 3200); }
  }

  function gotoDay(n) {
    closeSide();
    setDay(n);
    if (!isDesktop()) {
      setSheetLevel('half');
    }
  }

  function handleBack() {
    if (state.notesOpen) { closeNotes(); return; }
    if (state.side) { closeSide(); return; }
    if (state.tripOpen) { closeTripPage(); return; }
    if (state.chatOpen) { closeChat(); return; }
    if (state.moreOpen) { closeMore(); return; }
    if (!isDesktop() && state.selected) { selectStop(null); return; }
    if (!isDesktop() && state.sheet !== 'peek') { setSheetLevel('peek'); return; }
    toast('已经在地图首页');
  }

  /* ------------------------------------------------------------
     全局事件
     ------------------------------------------------------------ */
  function onClick(e) {
    var el = e.target.closest('[data-act]');
    if (!el) {
      closeMore();
      return;
    }
    var act = el.getAttribute('data-act');
    switch (act) {
      case 'share':
        closeMore();
        toast('分享链接已复制（原型示意）', null, 3200);
        break;
      case 'mic':
        closeMore();
        toast('语音输入在原型中略 · 先打字吧', null, 3200);
        break;
      case 'more':
        e.stopPropagation();
        toggleMore();
        break;
      case 'notes':
        openNotes();
        break;
      case 'chat-open':
        openChat({ focus: isDesktop() });
        break;
      case 'chat-close':
        closeChat();
        break;
      case 'send':
        sendFrom(el.getAttribute('data-input'));
        break;
      case 'suggest': {
        var idx = Number(el.getAttribute('data-index'));
        var text = TP.suggestions[idx] || '';
        if (text) {
          closeMore();
          sendFromText(text);
        }
        break;
      }
      case 'day':
        closeMore();
        setDay(Number(el.getAttribute('data-day')));
        break;
      case 'select':
        selectStop(el.getAttribute('data-stop'));
        break;
      case 'edit':
        closeMore();
        startEdit(el.getAttribute('data-edit'));
        break;
      case 'close-stop':
        selectStop(null);
        break;
      case 'nav':
        toast('已把导航发到手机（原型示意）', null, 3200);
        break;
      case 'confirm':
        confirmDay(state.day);
        break;
      case 'unconfirm':
        unconfirmDay(state.day);
        break;
      case 'undo-patch':
        undoPatch();
        break;
      case 'open-trips':
        openTrips();
        break;
      case 'close-side':
        closeSide();
        break;
      case 'close-notes':
        closeNotes();
        break;
      case 'more-item':
        handleMoreItem(el.getAttribute('data-item'));
        break;
      case 'goto-day':
        gotoDay(Number(el.getAttribute('data-day')));
        break;
      case 'tab':
        switchTab(el.getAttribute('data-tab'));
        break;
      case 'sheet-cycle':
        cycleSheet();
        break;
      case 'zoom-in':
        setZoom(state.zoom + 0.2);
        break;
      case 'zoom-out':
        setZoom(state.zoom - 0.2);
        break;
      case 'zoom-reset':
        resetZoom();
        break;
      case 'clear-chip':
        clearChip();
        break;
      case 'ai-conflict':
        aiConflict(el.getAttribute('data-conflict'));
        break;
      case 'open-booking':
        openSide('booking');
        break;
      case 'back':
        handleBack();
        break;
      case 'close-trip':
        closeTripPage();
        break;
      case 'export-book':
        toast('预订清单已导出（原型示意）', null, 3200);
        break;
      default:
        break;
    }
    if (act !== 'more') closeMore();
  }

  function sendFromText(text) {
    if (state.busy) return;
    var ta = isDesktop() ? $('#chatInput') : $('#mChatInput');
    if (!ta) return;
    ta.value = text;
    sendFrom(ta.id);
    openChat({ focus: false });
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      if (state.notesOpen) { closeNotes(); return; }
      if (state.side) { closeSide(); return; }
      if (state.moreOpen) { closeMore(); return; }
      if (state.chatOpen) { closeChat(); return; }
      if (state.tripOpen) { closeTripPage(); return; }
      if (!isDesktop() && state.selected) { selectStop(null); return; }
      if (!isDesktop() && state.sheet === 'full') { setSheetLevel('half'); return; }
      return;
    }
    /* 天数 Tab 键盘左右切换 */
    var tab = e.target.closest && e.target.closest('[data-daytabs] [data-act="day"]');
    if (tab && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      var n = state.day + (e.key === 'ArrowRight' ? 1 : -1);
      if (n < 1) n = 5;
      if (n > 5) n = 1;
      setDay(n);
      var active = tab.closest('[data-daytabs]').querySelector('[data-day="' + n + '"]');
      if (active) active.focus();
      return;
    }
    /* 输入框 Enter 发送 / Shift+Enter 换行 */
    if (e.target.matches && e.target.matches('#chatInput, #mChatInput') && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendFrom(e.target.id);
    }
  }

  function bindStatic() {
    hydrateIcons();
    document.addEventListener('click', onClick);

    if (toastAct) {
      toastAct.addEventListener('click', function () {
        var fn = toastAction;
        hideToast();
        if (fn) fn();
      });
    }
    if (toastClose) toastClose.addEventListener('click', hideToast);

    if (notesScrim) notesScrim.addEventListener('click', closeNotes);
    if (sideScrim) sideScrim.addEventListener('click', closeSide);

    document.addEventListener('keydown', onKeyDown);

    $$('#chatInput, #mChatInput').forEach(function (ta) {
      ta.addEventListener('input', function () { TPChat.autoGrow(ta, 96); });
    });

    document.addEventListener('pointerdown', function (e) {
      if (!state.moreOpen) return;
      if (e.target.closest('#morePop') || e.target.closest('[data-act="more"]')) return;
      closeMore();
    });
  }

  /* ------------------------------------------------------------
     启动
     ------------------------------------------------------------ */
  function init() {
    app = $('#app');
    chatPanel = $('#chatPanel');
    mChat = $('#mChat');
    notesEl = $('#notes');
    notesScrim = $('#notesScrim');
    sideEl = $('#sidePage');
    sideScrim = $('#sideScrim');
    morePop = $('#morePop');
    chatFabWrap = $('#chatFabWrap');
    toastEl = $('#toast');
    toastMsg = $('#toastMsg');
    toastAct = $('#toastAct');
    toastClose = $('#toastClose');

    bindStatic();
    initMap();
    initSheet();
    renderAll();
    renderStreams();
    updateSendState();
    setZoom(1);
    syncMapView();
    window.addEventListener('resize', function () {
      syncMapView();
    });
    /* 点击空白地图清除选中，同时不打断其他浮层 */
    var stage = $('#mapStage');
    if (stage) {
      stage.addEventListener('click', function (e) {
        if (e.target.closest('.map-viewport') && !e.target.closest('[data-stop]')) {
          selectStop(null);
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
