/* ============================================================
   Appearance A · C prototype
   单工作台：行程时间线 + 地图 + inspector（详情/对话）
   数据来自 ../shared/data.js；地图来自 ../shared/map.js。
   ============================================================ */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, size) => window.TPIcon(name, size || 18);
  const dayColor = n => 'var(--day-' + (((Number(n) - 1) % 5) + 1) + ')';
  const shortDate = d => d.date.replace('月', '/').replace('日', '');

  const state = {
    day: 2,
    selected: null,
    panel: false,
    tab: 'detail',
    draft: '',
    chat: window.TP.seedChat.map(m => Object.assign({}, m)),
    typing: false,
    changed: new Set(),
    sheet: 'half',
  };

  let mapApi = null;
  let toastTimer = 0;

  function currentDay() {
    return window.TP.day(state.day);
  }

  function statusOf(day) {
    const s = day.status || 'draft';
    return {
      cls: s,
      label: s === 'confirmed' ? '已确认' : s === 'proposed' ? '待确认' : '草稿',
      dot: s,
    };
  }

  function stopTypeIcon(type) {
    return ({ transit: 'route', meal: 'wallet', stay: 'book', visit: 'pin', shop: 'wallet', free: 'clock' })[type] || 'pin';
  }

  function timeGroup(s) {
    const h = Number(String(s.start || '00:00').split(':')[0]);
    return h < 12 ? '上午' : h < 18 ? '下午' : '晚上';
  }

  function selectedStop() {
    return state.selected ? window.TP.stop(state.selected) : null;
  }

  function setDayColor(el, day) {
    if (el) el.style.setProperty('--day-color', dayColor(day));
  }

  function toast(text) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = text;
    t.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { t.hidden = true; }, 2100);
  }

  /* ============================================================
     顶栏 icon / 静态按钮
     ============================================================ */
  function initChrome() {
    $('#brandMark').innerHTML = icon('logo', 18);
    $('#searchBtn').innerHTML = icon('search', 17);
    $('#shareBtn').innerHTML = icon('share', 17);
    $('#panelClose').innerHTML = icon('x', 17);
    $('#askIcon').innerHTML = icon('sparkle', 16);
    $('#zoomIn').innerHTML = icon('plus', 17);
    $('#zoomOut').innerHTML = icon('minus', 17);
    $('#fitBtn').innerHTML = icon('fit', 17);

    $('#searchBtn').addEventListener('click', () => toast('C 原型：搜索入口，先看布局'));
    $('#shareBtn').addEventListener('click', () => toast('C 原型：分享入口'));
    $('#addStopBtn').addEventListener('click', () => toast('C 原型：加一站会走真实表单，这里先留入口'));
    $('#optimizeBtn').addEventListener('click', () => toast('C 原型：路线优化是下一步交互'));
  }

  /* ============================================================
     渲染：天数 / 当天摘要 / 时间线 / 地图 / 详情
     ============================================================ */
  function renderDayStrip() {
    const strip = $('#dayStrip');
    const idx = Math.max(0, window.TP.days.findIndex(d => d.index === state.day));
    strip.style.setProperty('--n', String(window.TP.days.length));
    strip.style.setProperty('--i', String(idx));
    strip.innerHTML = '<span class="day-thumb" aria-hidden="true"></span>' + window.TP.days.map(d => {
      const st = statusOf(d);
      return '<button type="button" class="day-btn" data-day="' + d.index + '" aria-current="' + (d.index === state.day) + '">' +
        '<b>Day ' + d.index + '</b><span>' + shortDate(d) + '</span><i class="' + st.dot + '" aria-hidden="true"></i>' +
      '</button>';
    }).join('');
  }

  function renderDayHead(day) {
    const st = statusOf(day);
    const first = day.stops[0];
    const last = day.stops[day.stops.length - 1];
    const head = $('#dayHead');
    head.style.setProperty('--day-color', dayColor(day.index));
    head.innerHTML =
      '<p class="day-kicker"><span class="k-day">DAY ' + day.index + '</span><span class="dot">·</span><span>' + esc(day.date) + ' ' + esc(day.weekday) + '</span></p>' +
      '<h3>' + esc(day.theme) + '</h3>' +
      '<div class="day-meta">' +
        '<span class="day-status ' + st.cls + '">' + st.label + '</span>' +
        '<span>' + day.stops.length + ' 站</span><span>·</span><span>' + esc(first.start) + '–' + esc(last.end) + '</span>' +
      '</div>' +
      '<p class="day-summary">' + esc(day.summary) + '</p>';
  }

  function renderTimeline(day) {
    const groups = ['上午', '下午', '晚上'];
    const byGroup = {};
    day.stops.forEach(s => {
      const g = timeGroup(s);
      (byGroup[g] || (byGroup[g] = [])).push(s);
    });

    const wrap = $('#timeline');
    wrap.style.setProperty('--day-color', dayColor(day.index));
    wrap.innerHTML = groups.filter(g => byGroup[g] && byGroup[g].length).map(g => {
      return '<div class="tl-group">' +
        '<p class="tl-label">' + g + '</p>' +
        byGroup[g].map(s => stopRowHTML(s, day)).join('') +
      '</div>';
    }).join('');
  }

  function stopRowHTML(s, day) {
    const active = state.selected === s.id;
    const changed = state.changed.has(s.id);
    const type = s.typeLabel || '';
    const meta = [s.poi, s.meta].filter(Boolean).join(' · ');
    return '<button type="button" class="stop-row' + (changed ? ' changed' : '') + '" data-stop="' + s.id + '" aria-current="' + active + '" style="--day-color:' + dayColor(day.index) + '">' +
      '<span class="s-time">' + esc(s.start) + '</span>' +
      '<span class="s-rail" aria-hidden="true"><i class="s-dot"></i></span>' +
      '<span class="s-main"><span class="s-title">' + esc(s.title) + '</span><span class="s-meta">' + esc(meta) + '</span></span>' +
      '<span class="s-tail"><span class="s-type">' + esc(type) + '</span><span class="s-grip" aria-hidden="true">' + icon('menu', 11) + '</span></span>' +
    '</button>';
  }

  function renderSuggest(day) {
    const box = $('#aiSuggest');
    const copy = day.index === 2
      ? '才村日落 18:52，当前 17:50 出发偏紧；爸妈午休也只剩 40 分钟。'
      : day.index === 3
        ? '感通索道 15:30 停止上行，玉带路放在下午会赶不上。'
        : '这一天还有 1 个预订项没有落时间，建议先排交通。';
    box.innerHTML =
      '<div class="as-top">' + icon('sparkle', 12) + ' TRACE 建议</div>' +
      '<p>' + esc(copy) + '</p>' +
      '<button type="button" data-act="ask" data-text="' + (day.index === 2 ? 'Day 2 太赶了，下午想睡个午觉' : '帮我看看 Day ' + day.index + ' 的时间安排') + '">问问 Trace</button>';
  }

  function renderRail() {
    const day = currentDay();
    $('#railScroll').style.setProperty('--day-color', dayColor(day.index));
    renderDayStrip();
    renderDayHead(day);
    renderTimeline(day);
    renderSuggest(day);
    $('#rail').style.setProperty('--day-color', dayColor(day.index));
  }

  function renderMapTop(day) {
    const el = $('#mapTop');
    el.style.setProperty('--day-color', dayColor(day.index));
    el.innerHTML =
      '<span class="mt-day">DAY ' + day.index + '</span>' +
      '<span class="mt-title">' + esc(day.theme) + '</span>' +
      '<span class="mt-meta">' + day.stops.length + ' 站 · ' + esc(day.stops[0].start) + '–' + esc(day.stops[day.stops.length - 1].end) + '</span>';
  }

  function renderPlaceCard() {
    const sel = selectedStop();
    const card = $('#placeCard');
    if (!sel) { card.hidden = true; card.innerHTML = ''; return; }
    const { day, stop } = sel;
    card.hidden = false;
    card.style.setProperty('--day-color', dayColor(day.index));
    card.innerHTML =
      '<div class="mp-top"><span class="mp-type">' + esc(stop.typeLabel || '停留') + '</span><span>DAY ' + day.index + '</span></div>' +
      '<div class="mp-title">' + esc(stop.title) + '</div>' +
      '<div class="mp-meta">' + esc(stop.start) + '–' + esc(stop.end) + ' · ' + esc(stop.poi || '') + '<br>' + esc(stop.meta || '') + '</div>' +
      '<div class="mp-actions">' +
        '<button type="button" class="mp-btn primary" data-act="detail">详情</button>' +
        '<button type="button" class="mp-btn" data-act="chat-stop">改这里</button>' +
      '</div>';
  }

  function fitMap() {
    if (!mapApi) return;
    const mobile = window.matchMedia('(max-width: 900px)').matches;
    window.requestAnimationFrame(() => {
      mapApi.fitDay(state.day, mobile ? 150 : 36);
      // fitDay 会把一天放得很大；留一点周边环境，让地图有「地图」而不是「示意图」的感觉
      window.setTimeout(() => zoomSvg(mobile ? 0.85 : 0.8), 0);
    });
  }

  function renderMap() {
    renderMapTop(currentDay());
    if (!mapApi) return;
    mapApi.setDay(state.day);
    mapApi.select(state.selected);
    fitMap();
  }

  function renderAll() {
    renderRail();
    renderMap();
    renderPlaceCard();
    if (state.panel) renderPanel();
  }

  /* ============================================================
     右侧面板：详情 / 对话
     ============================================================ */
  function openPanel(tab) {
    state.panel = true;
    if (tab) state.tab = tab;
    const panel = $('#panel');
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    renderPanel();
    if (state.tab === 'chat') window.setTimeout(() => $('#chatInput') && $('#chatInput').focus(), 280);
  }

  function closePanel() {
    state.panel = false;
    const panel = $('#panel');
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
  }

  function renderPanel() {
    const panel = $('#panel');
    panel.style.setProperty('--day-color', dayColor(state.day));
    $$('#panelTabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === state.tab)));
    const sel = selectedStop();
    $('#panelTitle').textContent = state.tab === 'chat' ? '问问 Trace' : sel ? '地点详情' : '当天概览';
    if (state.tab === 'chat') renderChat(); else renderDetail();
  }

  function renderDetail() {
    const body = $('#panelBody');
    const sel = selectedStop();
    const day = currentDay();
    if (!sel) {
      const st = statusOf(day);
      body.innerHTML =
        '<div class="pd-wrap">' +
          '<div class="pd-kicker" style="--day-color:' + dayColor(day.index) + '">DAY ' + day.index + ' · ' + esc(day.date) + '</div>' +
          '<h2 class="pd-title">' + esc(day.theme) + '</h2>' +
          '<p class="pd-sub">' + esc(day.summary) + '</p>' +
          '<div class="pd-hero">' + esc(day.stops.length) + ' 个地点 · ' + esc(day.stops[0].start) + '–' + esc(day.stops[day.stops.length - 1].end) + '</div>' +
          '<div class="pd-rows">' +
            '<div class="pd-row"><span>状态</span><b>' + st.label + '</b></div>' +
            '<div class="pd-row"><span>节奏</span><b>' + (day.index === 2 ? '给爸妈留午休' : '按当天路线顺排') + '</b></div>' +
            '<div class="pd-row"><span>地点</span><b>' + day.stops.length + ' 站</b></div>' +
          '</div>' +
          '<div class="pd-note">这是 C 原型：点左侧任一地点，或点地图编号，右侧会切换成该地点详情。</div>' +
        '</div>';
      return;
    }
    const { day: d, stop } = sel;
    body.innerHTML =
      '<div class="pd-wrap">' +
        '<div class="pd-kicker" style="--day-color:' + dayColor(d.index) + '">DAY ' + d.index + ' · ' + esc(stop.start) + '–' + esc(stop.end) + '</div>' +
        '<h2 class="pd-title">' + esc(stop.title) + '</h2>' +
        '<p class="pd-sub">' + esc(stop.poi || '') + ' · ' + esc(stop.typeLabel || '') + '</p>' +
        '<div class="pd-hero">' + esc(stop.poi || '地图选点') + '</div>' +
        '<div class="pd-rows">' +
          '<div class="pd-row"><span>时间</span><b>' + esc(stop.start) + '–' + esc(stop.end) + '</b></div>' +
          '<div class="pd-row"><span>类型</span><b>' + esc(stop.typeLabel || '停留') + '</b></div>' +
          '<div class="pd-row"><span>说明</span><b>' + esc(stop.meta || '') + '</b></div>' +
        '</div>' +
        '<div class="pd-actions">' +
          '<button type="button" class="mp-btn primary" data-act="focus-map">在地图上看</button>' +
          '<button type="button" class="mp-btn" data-act="chat-stop">改这里</button>' +
        '</div>' +
        '<div class="pd-note">' + esc(stop.meta || '点「改这里」，对话会带着这个地点作为上下文。') + '</div>' +
      '</div>';
  }

  function chatHTML() {
    return '<div class="chat-wrap">' +
      '<div class="chat-scroll" id="chatScroll">' +
        state.chat.map((m, i) => {
          if (m.role === 'ai') {
            return '<div class="msg ai"><span class="ai-name">' + icon('sparkle', 11) + ' TRACE</span><p>' + esc(m.text) + '</p></div>' +
              (m.time ? '<div class="msg time">' + esc(m.time) + '</div>' : '');
          }
          return '<div class="msg user">' + esc(m.text) + '</div>';
        }).join('') +
        (state.typing ? '<div class="msg ai typing"><span class="ai-name">' + icon('sparkle', 11) + ' TRACE</span><p>正在核对时间…</p></div>' : '') +
      '</div>' +
      '<div class="chat-compose">' +
        '<div class="chat-field">' +
          '<textarea id="chatInput" rows="1" placeholder="对这份行程说点什么…" aria-label="对这份行程说点什么">' + esc(state.draft) + '</textarea>' +
          '<button type="button" class="chat-send" data-act="send-chat" aria-label="发送">' + icon('send', 15) + '</button>' +
        '</div>' +
        '<p class="chat-hint">Enter 发送 · Shift+Enter 换行 · C 原型为脚本回复</p>' +
      '</div>' +
    '</div>';
  }

  function renderChat() {
    $('#panelBody').innerHTML = chatHTML();
    const input = $('#chatInput');
    if (input) {
      input.addEventListener('input', () => { state.draft = input.value; });
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendChat(input.value);
        }
      });
    }
    scrollChatBottom();
  }

  function scrollChatBottom() {
    const sc = $('#chatScroll');
    if (sc) sc.scrollTop = sc.scrollHeight;
  }

  function sendChat(text) {
    const t = String(text || '').trim();
    if (!t || state.typing) return;
    state.draft = '';
    state.chat.push({ role: 'user', text: t });
    state.typing = true;
    renderChat();
    const reply = window.TP.replyTo(t) || {
      delay: 700,
      lines: ['我看到了。这个 C 原型里我先用脚本回复；真实版本会把改动落到时间线和地图上。'],
    };
    window.setTimeout(() => {
      state.typing = false;
      (reply.lines || []).forEach(line => state.chat.push({ role: 'ai', text: line }));
      if (reply.patchTimes) {
        Object.entries(reply.patchTimes).forEach(([id, times]) => {
          const found = window.TP.stop(id);
          if (found) {
            found.stop.start = times[0];
            found.stop.end = times[1];
          }
        });
        if (reply.patchDay) state.day = reply.patchDay;
        if (reply.changed) state.changed = new Set(reply.changed);
        renderDayStrip();
        renderRail();
        renderMap();
        renderPlaceCard();
      }
      state.tab = 'chat';
      renderPanel();
      scrollChatBottom();
    }, reply.delay || 800);
  }

  /* ============================================================
     选择 / 天数
     ============================================================ */
  function selectStop(id, fromMap) {
    state.selected = id || null;
    if (id) {
      const found = window.TP.stop(id);
      if (found) {
        state.day = found.day.index;
        renderDayStrip();
        renderRail();
        renderMap();
      }
    }
    if (mapApi) mapApi.select(state.selected);
    renderPlaceCard();
    if (state.panel && state.tab === 'detail') renderPanel();
    if (fromMap) {
      // 地图点选：把对应行滚进视野
      const row = $('.stop-row[data-stop="' + state.selected + '"]');
      if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function clearSelection() {
    state.selected = null;
    if (mapApi) mapApi.clearSelect();
    renderPlaceCard();
    if (state.panel && state.tab === 'detail') renderPanel();
  }

  function switchDay(day) {
    if (!window.TP.day(day)) return;
    state.day = day;
    state.selected = null;
    if (window.matchMedia('(max-width: 900px)').matches) {
      state.sheet = 'half';
      applySheet('half');
    }
    renderDayStrip();
    renderRail();
    renderMap();
    renderPlaceCard();
    if (state.panel) renderPanel();
  }

  /* ============================================================
     移动端 sheet
     ============================================================ */
  function setSheetClass() {
    const rail = $('#rail');
    rail.dataset.sheet = state.sheet;
  }

  function applySheet(snap) {
    state.sheet = snap;
    const rail = $('#rail');
    rail.dataset.sheet = snap;
  }

  function initSheet() {
    const grip = $('#sheetGrip');
    const rail = $('#rail');
    let startY = 0;
    let startOffset = 0;
    let dragging = false;

    function snapOffsets() {
      const h = rail.offsetHeight;
      return { peek: Math.max(0, h - 138), half: Math.round(h * 0.38), full: 0 };
    }

    function currentOffset() {
      const s = snapOffsets();
      return s[state.sheet] || s.half;
    }

    function nearest(offset) {
      const s = snapOffsets();
      const entries = Object.entries(s).map(([k, v]) => [k, Math.abs(v - offset)]);
      entries.sort((a, b) => a[1] - b[1]);
      return entries[0][0];
    }

    let moveHandler = null;
    let endHandler = null;
    let moved = false;

    grip.addEventListener('pointerdown', e => {
      if (!window.matchMedia('(max-width: 900px)').matches) return;
      dragging = true;
      startY = e.clientY;
      startOffset = currentOffset();
      moved = false;
      rail.classList.add('dragging');
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }

      moveHandler = ev => {
        if (!dragging) return;
        if (Math.abs(ev.clientY - startY) > 4) moved = true;
        const max = snapOffsets().peek;
        const offset = Math.max(0, Math.min(max, startOffset + (ev.clientY - startY)));
        rail.style.transform = 'translateY(' + offset + 'px)';
      };
      endHandler = () => {
        if (!dragging) return;
        dragging = false;
        rail.classList.remove('dragging');
        if (!moved) {
          const next = state.sheet === 'peek' ? 'half' : state.sheet === 'half' ? 'full' : 'peek';
          rail.style.transform = '';
          applySheet(next);
          if (moveHandler) window.removeEventListener('pointermove', moveHandler);
          if (endHandler) {
            window.removeEventListener('pointerup', endHandler);
            window.removeEventListener('pointercancel', endHandler);
          }
          moveHandler = null;
          endHandler = null;
          return;
        }
        const cur = (() => {
          const m = /translateY\(([-\d.]+)px\)/.exec(rail.style.transform || '');
          return m ? Number(m[1]) : currentOffset();
        })();
        const next = nearest(cur);
        rail.style.transform = '';
        applySheet(next);
        if (moveHandler) window.removeEventListener('pointermove', moveHandler);
        if (endHandler) {
          window.removeEventListener('pointerup', endHandler);
          window.removeEventListener('pointercancel', endHandler);
        }
        moveHandler = null;
        endHandler = null;
        try { grip.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      };
      window.addEventListener('pointermove', moveHandler, { passive: true });
      window.addEventListener('pointerup', endHandler);
      window.addEventListener('pointercancel', endHandler);
      e.preventDefault();
    });

    grip.addEventListener('keydown', e => {
      if (e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        applySheet(state.sheet === 'peek' ? 'half' : 'full');
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        applySheet(state.sheet === 'full' ? 'half' : 'peek');
      }
    });

    window.addEventListener('resize', () => {
      if (!window.matchMedia('(max-width: 900px)').matches) {
        rail.style.transform = '';
        return;
      }
      setSheetClass();
      fitMap();
    });
  }

  /* ============================================================
     事件
     ============================================================ */
  function initEvents() {
    document.addEventListener('click', e => {
      const dayBtn = e.target.closest('[data-day]');
      if (dayBtn) {
        switchDay(Number(dayBtn.dataset.day));
        return;
      }

      const stop = e.target.closest('[data-stop]');
      if (stop) {
        selectStop(stop.dataset.stop);
        return;
      }

      const act = e.target.closest('[data-act]');
      if (act) {
        const a = act.dataset.act;
        if (a === 'detail') {
          openPanel('detail');
        } else if (a === 'chat-stop') {
          const sel = selectedStop();
          state.tab = 'chat';
          if (sel) {
            state.draft = '把「' + sel.stop.title + '」改松一点';
          }
          openPanel('chat');
        } else if (a === 'ask') {
          state.draft = act.dataset.text || '帮我看看这一天的安排';
          openPanel('chat');
        } else if (a === 'focus-map') {
          closePanel();
          if (mapApi && state.selected) mapApi.select(state.selected);
        } else if (a === 'send-chat') {
          const input = $('#chatInput');
          sendChat(input ? input.value : state.draft);
        }
        return;
      }

      if (e.target.closest('#dayArea')) return;
    });

    $('#panelClose').addEventListener('click', closePanel);
    $('#panelTabs').addEventListener('click', e => {
      const b = e.target.closest('[data-tab]');
      if (!b) return;
      state.tab = b.dataset.tab;
      renderPanel();
      if (state.tab === 'chat') {
        const input = $('#chatInput');
        if (input) input.focus();
      }
    });

    $('#askAi').addEventListener('click', () => {
      state.tab = 'chat';
      openPanel('chat');
    });

    $('#placeCard').addEventListener('click', e => {
      if (e.target.closest('[data-act]')) return;
      openPanel('detail');
    });

    // 地图缩放：直接操作 SVG viewBox（TPMap 没有 zoom API）
    $('#zoomIn').addEventListener('click', () => zoomSvg(1.25));
    $('#zoomOut').addEventListener('click', () => zoomSvg(0.8));
    $('#fitBtn').addEventListener('click', () => {
      if (mapApi) mapApi.fitDay(state.day, window.matchMedia('(max-width: 900px)').matches ? 150 : 36);
    });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (state.panel) closePanel();
      }
    });
  }

  function zoomSvg(factor) {
    const svg = $('#map svg');
    if (!svg) return;
    const vb = svg.viewBox.baseVal;
    if (!vb || !vb.width) return;
    const cx = vb.x + vb.width / 2;
    const cy = vb.y + vb.height / 2;
    const w = vb.width / factor;
    const h = vb.height / factor;
    svg.setAttribute('viewBox', [cx - w / 2, cy - h / 2, w, h].map(n => n.toFixed(2)).join(' '));
  }

  /* ============================================================
     启动
     ============================================================ */
  function initMap() {
    const root = $('#map');
    mapApi = window.TPMap.create(root, {
      onStop: id => selectStop(id, true),
      onBlank: () => clearSelection(),
    });
    mapApi.setDay(state.day);
    mapApi.select(state.selected);
    fitMap();
  }

  function init() {
    initChrome();
    initMap();
    renderAll();
    initEvents();
    initSheet();
    setSheetClass();
    if (!window.matchMedia('(max-width: 900px)').matches) {
      $('#rail').removeAttribute('data-sheet');
    }
    // 首屏选择 Day 2 的第一个点？不选，让地图保持干净；点行再出现 place card。
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
