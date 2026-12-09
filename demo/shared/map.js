/* ============================================================
   共用「大理」抽象地图（SVG，无外部依赖）
   const map = TPMap.create(el, { onStop, onBlank })
   map.setDay(2 | 'all'); map.select('d2-4'); map.clearSelect()
   ============================================================ */
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';

  function svgEl(name, attrs, text) {
    const node = document.createElementNS(NS, name);
    if (attrs) for (const k in attrs) node.setAttribute(k, attrs[k]);
    if (text != null) node.textContent = text;
    return node;
  }

  const ROADS = [
    'M 36 192 C 42 178, 34 166, 38 158 C 44 148, 45 130, 46 112 C 47 92, 50 74, 50 58',
    'M 17 187 C 22 172, 18 154, 25 148 C 34 140, 34 128, 26 112 C 20 100, 22 82, 28 70',
    'M 18 150 C 30 148, 42 148, 54 150',
    'M 30 150 C 34 124, 40 96, 48 80 C 54 68, 56 52, 54 44',
    'M 34 168 C 30 176, 32 184, 38 190',
    'M 54 44 C 62 52, 66 72, 64 94 C 62 118, 56 136, 50 148',
  ];

  const BLOCKS = [
    [28.6, 146.2], [30.4, 146.2], [31.8, 147.4], [29.4, 149.2], [33.2, 149.6],
    [46.6, 76.2], [48.2, 76.6], [49.2, 79.0], [36.2, 80.4], [37.6, 81.4],
  ];

  const PLACE_LABELS = [
    { x: 6.8, y: 58, text: '苍山', cls: '' },
    { x: 54.5, y: 104, text: '洱 海', cls: '', size: 3.2 },
    { x: 26.0, y: 158.5, text: '大理古城', cls: 'strong' },
    { x: 41.0, y: 71.5, text: '喜洲', cls: 'strong' },
    { x: 49.2, y: 143.0, text: '才村', cls: '' },
    { x: 38.6, y: 190.5, text: '凤仪机场', cls: '' },
    { x: 32.0, y: 174.5, text: '下关', cls: '' },
    { x: 14.6, y: 131.0, text: '三塔', cls: '' },
  ];

  window.TPMap = {
    create(root, opts) {
      opts = opts || {};
      root.classList.add('tpmap');
      root.innerHTML = '';
      const svg = svgEl('svg', {
        viewBox: '0 0 100 200',
        preserveAspectRatio: 'xMidYMid meet',
        role: 'img',
        'aria-label': '大理行程示意地图',
      });

      // 底图
      svg.appendChild(svgEl('rect', { x: 0, y: 0, width: 100, height: 200, fill: 'var(--map-bg)' }));
      svg.appendChild(svgEl('path', {
        class: 'ridge',
        d: 'M 1 10 C 9 24, 12 48, 11 70 C 10 92, 14 116, 11 140 C 9 160, 13 180, 10 195 L 0 195 L 0 10 Z',
      }));
      svg.appendChild(svgEl('path', {
        class: 'ridge',
        d: 'M 74 18 C 84 22, 90 38, 86 52 C 82 64, 71 64, 69 52 C 67 38, 68 24, 74 18 Z',
        opacity: '.72',
      }));

      // 洱海
      svg.appendChild(svgEl('path', {
        class: 'water',
        d: 'M 44 44 C 52 38, 63 44, 66 57 C 69 70, 67 84, 65 98 C 63 112, 62 128, 58 142 C 55 152, 50 160, 46 158 C 42 156, 41 146, 42 134 C 43 120, 42 106, 42 92 C 42 76, 39 56, 44 44 Z',
      }));
      svg.appendChild(svgEl('path', {
        class: 'water-shore',
        d: 'M 44 44 C 52 38, 63 44, 66 57 C 69 70, 67 84, 65 98 C 63 112, 62 128, 58 142 C 55 152, 50 160, 46 158 C 42 156, 41 146, 42 134 C 43 120, 42 106, 42 92 C 42 76, 39 56, 44 44 Z',
      }));

      // 路网
      const roads = svgEl('g', { opacity: '.9' });
      ROADS.forEach(d => {
        roads.appendChild(svgEl('path', { class: 'road', d }));
        roads.appendChild(svgEl('path', { class: 'road-line', d }));
      });
      svg.appendChild(roads);

      // 村镇肌理
      const blocks = svgEl('g', { opacity: '.7' });
      BLOCKS.forEach(([x, y]) => blocks.appendChild(svgEl('rect', {
        x, y, width: 1.2, height: 1.2, rx: .3, fill: 'var(--map-road)', stroke: 'var(--map-road-line)', 'stroke-width': .2,
      })));
      svg.appendChild(blocks);

      // 地名
      const labels = svgEl('g');
      PLACE_LABELS.forEach(item => {
        const attrs = {
          class: 'map-label ' + (item.cls || ''),
          x: item.x, y: item.y,
          'font-size': item.size || 2.6,
        };
        if (item.rotate) attrs.transform = 'rotate(' + item.rotate + ' ' + item.x + ' ' + item.y + ')';
        labels.appendChild(svgEl('text', attrs, item.text));
      });
      svg.appendChild(labels);

      // 每日路线
      const routeLayer = svgEl('g', { 'aria-hidden': 'true' });
      const dayRoutes = {};
      TP.days.forEach(day => {
        const points = day.stops.map(s => s.x + ' ' + s.y).join(' L ');
        const path = svgEl('path', {
          class: 'route',
          d: 'M ' + points,
          style: 'stroke: var(--day-' + (((day.index - 1) % 12) + 1) + ')',
          'data-route': day.index,
        });
        dayRoutes[day.index] = path;
        routeLayer.appendChild(path);
      });
      svg.appendChild(routeLayer);

      // 标记点
      const markerLayer = svgEl('g');
      const markers = {};
      TP.days.forEach(day => {
        const color = 'var(--day-' + (((day.index - 1) % 12) + 1) + ')';
        day.stops.forEach((stop, i) => {
          const g = svgEl('g', {
            class: 'marker',
            transform: 'translate(' + stop.x + ' ' + stop.y + ')',
            'data-stop': stop.id,
            'data-day': day.index,
            role: 'button',
            tabindex: '0',
            'aria-label': stop.title + '，' + stop.poi,
          });
          g.appendChild(svgEl('circle', { class: 'ring', r: 4.4, fill: 'none', style: 'stroke: ' + color }));
          g.appendChild(svgEl('circle', { class: 'bg', r: 2.4, style: 'fill: ' + color }));
          g.appendChild(svgEl('text', { x: 0, y: .15 }, String(i + 1)));
          g.appendChild(svgEl('text', { class: 'name', x: 3.2, y: .85, display: 'none' }, stop.poi));
          markerLayer.appendChild(g);
          markers[stop.id] = g;
        });
      });
      svg.appendChild(markerLayer);

      // 指北针 / 比例尺
      const compass = svgEl('g', { transform: 'translate(90 16)', opacity: '.55' });
      compass.appendChild(svgEl('circle', { r: 3.2, fill: 'none', stroke: 'var(--map-label)', 'stroke-width': .4 }));
      compass.appendChild(svgEl('path', { d: 'M 0 -2.6 L 1.1 .6 L 0 0 L -1.1 .6 Z', fill: 'var(--map-label)' }));
      compass.appendChild(svgEl('text', { x: 0, y: -4.2, 'text-anchor': 'middle', 'font-size': 2, fill: 'var(--map-label)' }, 'N'));
      svg.appendChild(compass);
      const scale = svgEl('g', { transform: 'translate(10 191)', opacity: '.55' });
      scale.appendChild(svgEl('path', { d: 'M 0 0 h 9 M 0 -1 v 2 M 9 -1 v 2', stroke: 'var(--map-label)', 'stroke-width': .4 }));
      scale.appendChild(svgEl('text', { x: 4.5, y: 3.4, 'text-anchor': 'middle', 'font-size': 2, fill: 'var(--map-label)' }, '5 km'));
      svg.appendChild(scale);

      root.appendChild(svg);

      const state = { day: 'all', selected: null };

      /*
       * 按「当前天 + 可视区」重算 viewBox：
       * 移动端底部抽屉会盖住地图下半截，把可视高度传进来，路线就不会藏在抽屉后面。
       * bottomInset = 被遮住的高度（px）；0 表示整块地图都可见。
       */
      function fitStops(stops, bottomInset) {
        if (!stops || !stops.length) return;
        const box = root.getBoundingClientRect();
        if (!box.width || !box.height) return;
        const availH = Math.max(96, box.height - (bottomInset || 0));
        const aspect = box.width / availH;
        const pad = 11;
        let minX = Math.min(...stops.map(s => s.x)) - pad;
        let maxX = Math.max(...stops.map(s => s.x)) + pad;
        let minY = Math.min(...stops.map(s => s.y)) - pad;
        let maxY = Math.max(...stops.map(s => s.y)) + pad;
        let w = maxX - minX;
        let h = maxY - minY;
        // 避免「一天只有两三个点」时把地图放到最大：保留一点周边环境，marker 也不至于巨大
        const minH = bottomInset ? 56 : 0;
        if (h < minH) {
          minY -= (minH - h) / 2; maxY += (minH - h) / 2; h = minH;
        }
        if (w / h < aspect) {
          const nw = h * aspect;
          minX -= (nw - w) / 2; maxX += (nw - w) / 2;
        } else {
          const nh = w / aspect;
          minY -= (nh - h) / 2; maxY += (nh - h) / 2;
        }
        svg.setAttribute('viewBox', [minX, minY, maxX - minX, maxY - minY].map(n => n.toFixed(2)).join(' '));
        svg.setAttribute('preserveAspectRatio', bottomInset ? 'xMidYMin meet' : 'xMidYMid meet');
      }

      function fitDay(dayIndex, bottomInset) {
        const d = TP.day(Number(dayIndex));
        if (d) fitStops(d.stops, bottomInset || 0);
      }

      function fitAll(bottomInset) {
        fitStops(TP.days.flatMap(d => d.stops), bottomInset || 0);
      }

      function resetView() {
        svg.setAttribute('viewBox', '0 0 100 200');
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      }

      function paint() {
        Object.entries(dayRoutes).forEach(([day, path]) => {
          const on = state.day === 'all' || Number(day) === state.day;
          path.classList.toggle('active', on);
          path.style.opacity = state.day === 'all' ? '.4' : on ? '.95' : '.08';
        });
        Object.entries(markers).forEach(([id, g]) => {
          const day = Number(g.dataset.day);
          const on = state.day === 'all' || day === state.day;
          g.style.opacity = on ? '1' : '.16';
          g.style.pointerEvents = on ? 'auto' : 'none';
          const name = g.querySelector('.name');
          name.setAttribute('display', state.selected === id ? 'inline' : 'none');
        });
        svg.classList.toggle('is-all', state.day === 'all');
      }

      function select(stopId) {
        state.selected = stopId || null;
        Object.entries(markers).forEach(([id, g]) => g.classList.toggle('sel', id === state.selected));
        paint();
      }

      function setDay(day) {
        state.day = day;
        if (state.day !== 'all') {
          const has = TP.days.find(d => d.index === state.day)?.stops.some(s => s.id === state.selected);
          if (!has && state.selected) {
            state.selected = null;
            Object.values(markers).forEach(g => g.classList.remove('sel'));
          }
        }
        paint();
      }

      function onClick(event) {
        const marker = event.target.closest && event.target.closest('[data-stop]');
        if (marker) {
          event.stopPropagation();
          select(marker.dataset.stop);
          if (opts.onStop) opts.onStop(marker.dataset.stop);
          return;
        }
        if (opts.onBlank) opts.onBlank();
      }
      svg.addEventListener('click', onClick);
      svg.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const marker = event.target.closest && event.target.closest('[data-stop]');
        if (!marker) return;
        event.preventDefault();
        select(marker.dataset.stop);
        if (opts.onStop) opts.onStop(marker.dataset.stop);
      });

      paint();

      return {
        el: svg,
        setDay,
        select,
        clearSelect: () => select(null),
        selectDay: n => setDay(n),
        fitDay,
        fitAll,
        resetView,
        destroy: () => { svg.removeEventListener('click', onClick); root.innerHTML = ''; },
      };
    },
  };
})();
