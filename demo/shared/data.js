/* ============================================================
   Trace Planner · Demo 共用行程数据
   一份「大理 5 天带爸妈慢游」，三个方案都渲染同一份内容，方便横向对比。
   坐标是 100 × 200 的抽象画布（不是真实经纬度），仅用于原型地图。
   ============================================================ */
(function () {
  'use strict';

  const days = [
    {
      index: 1,
      date: '10月24日',
      weekday: '周六',
      theme: '抵达 · 古城慢启动',
      status: 'confirmed',
      summary: '落地先歇脚，傍晚再出门',
      stops: [
        { id: 'd1-1', start: '09:40', end: '11:10', type: 'transit', typeLabel: '航班', title: '成都天府 → 大理凤仪', poi: '大理凤仪机场', meta: '东航 MU9731 · 2h30 · 3 人', x: 38, y: 180 },
        { id: 'd1-2', start: '11:20', end: '12:00', type: 'transit', typeLabel: '打车', title: '机场 → 古城南门', poi: '大理古城', meta: '约 40 分钟 · ¥120', x: 34, y: 168.5 },
        { id: 'd1-3', start: '12:10', end: '15:00', type: 'stay', typeLabel: '住宿', title: '全季酒店（大理古城店）', poi: '古城南门外', meta: '已预订 · 2 间 · 4 晚', x: 31.2, y: 148.6 },
        { id: 'd1-4', start: '17:30', end: '19:30', type: 'visit', typeLabel: '散步', title: '人民路 · 复兴路慢逛', poi: '大理古城', meta: '步行 1.8km · 晚餐自理', x: 33.2, y: 152.4 },
      ],
    },
    {
      index: 2,
      date: '10月25日',
      weekday: '周日',
      theme: '三塔 + 洱海日落',
      status: 'proposed',
      summary: '爸妈的午休必须留住',
      stops: [
        { id: 'd2-1', start: '09:30', end: '11:30', type: 'visit', typeLabel: '景点', title: '崇圣寺三塔', poi: '三塔倒影公园', meta: '¥75/人 · 2h · 缓坡', x: 24, y: 138 },
        { id: 'd2-2', start: '11:50', end: '13:00', type: 'meal', typeLabel: '午餐', title: '古城白族菜', poi: '古城南门 · 段公子', meta: '人均 ¥60 · 3 人', x: 26.4, y: 145.8 },
        { id: 'd2-3', start: '14:00', end: '15:40', type: 'free', typeLabel: '休息', title: '回酒店午休', poi: '全季酒店', meta: '爸妈的固定作息', x: 31.4, y: 149.4 },
        { id: 'd2-4', start: '17:50', end: '19:10', type: 'visit', typeLabel: '日落', title: '才村码头 · 洱海日落', poi: '洱海生态廊道', meta: '日落 18:52 · 步行 20 分钟', x: 46, y: 148 },
      ],
    },
    {
      index: 3,
      date: '10月26日',
      weekday: '周一',
      theme: '苍山索道 + 寂照庵',
      status: 'draft',
      summary: '索道时间还没对齐',
      stops: [
        { id: 'd3-1', start: '09:00', end: '11:00', type: 'visit', typeLabel: '索道', title: '感通索道 · 苍山', poi: '感通寺', meta: '往返 ¥110/人 · 上行 15:30 停运', x: 20, y: 128 },
        { id: 'd3-2', start: '11:30', end: '12:40', type: 'meal', typeLabel: '素斋', title: '寂照庵素斋', poi: '寂照庵', meta: '¥20/人 · 排队约 20 分钟', x: 21.0, y: 141.0 },
        { id: 'd3-3', start: '13:30', end: '15:30', type: 'visit', typeLabel: '徒步', title: '玉带路慢慢走', poi: '苍山玉带云游路', meta: '海拔 2600m · 全程 3.2km', x: 17, y: 131 },
      ],
    },
    {
      index: 4,
      date: '10月27日',
      weekday: '周二',
      theme: '喜洲 + 海舌湿地',
      status: 'draft',
      summary: '北线一天，少折返',
      stops: [
        { id: 'd4-1', start: '09:30', end: '11:30', type: 'visit', typeLabel: '古镇', title: '喜洲古镇', poi: '喜洲 · 四方街', meta: '免费 · 2h · 拍照多', x: 48, y: 78 },
        { id: 'd4-2', start: '11:40', end: '13:10', type: 'meal', typeLabel: '午餐', title: '喜洲粑粑 + 白族菜', poi: '四方街', meta: '人均 ¥40', x: 44.8, y: 80.4 },
        { id: 'd4-3', start: '13:40', end: '15:10', type: 'visit', typeLabel: '湿地', title: '海舌生态公园', poi: '海舌公园', meta: '需预约 · 免费', x: 52, y: 62 },
        { id: 'd4-4', start: '15:40', end: '17:10', type: 'visit', typeLabel: '体验', title: '周城扎染', poi: '周城村', meta: '¥80/人 · 1.5h', x: 36.6, y: 83.6 },
      ],
    },
    {
      index: 5,
      date: '10月28日',
      weekday: '周三',
      theme: '买手信 + 返程',
      status: 'proposed',
      summary: '留足去机场的缓冲',
      stops: [
        { id: 'd5-1', start: '09:30', end: '11:00', type: 'shop', typeLabel: '购物', title: '古城买手信', poi: '复兴路', meta: '鲜花饼 / 扎染 / 普洱', x: 29.6, y: 150.8 },
        { id: 'd5-2', start: '11:20', end: '12:00', type: 'transit', typeLabel: '打车', title: '退房 → 机场', poi: '大理凤仪机场', meta: '约 40 分钟 · ¥120', x: 35.4, y: 169.0 },
        { id: 'd5-3', start: '14:10', end: '15:20', type: 'transit', typeLabel: '航班', title: '大理 → 成都天府', poi: '成都天府', meta: '东航 MU9732 · 3 人', x: 38, y: 180 },
      ],
    },
  ];

  const conflicts = [
    {
      id: 'c-d2',
      day: 2,
      severity: 'warning',
      type: '时间冲突',
      message: '生态廊道 18:00 起限行，才村码头要绕行 25 分钟，18:52 的日落可能赶不上。',
      suggestion: '把午休缩短 20 分钟，17:20 出发',
    },
    {
      id: 'c-d3',
      day: 3,
      severity: 'error',
      type: '营业时间',
      message: '苍山索道 15:30 停止上行，玉带路 13:30 才出发，返程会超过末班。',
      suggestion: '玉带路提前到 12:50，或改到上午',
    },
  ];

  const trip = {
    id: 'demo-dali',
    title: '大理 5 天带爸妈慢游',
    subtitle: '成都出发 · 5天4晚 · 10月24日–28日 · 3人',
    origin: '成都',
    dateRange: '10月24日–28日',
    people: 3,
    budget: 11000,
    budgetNote: '已花 ¥5,120',
    places: 15,
    bookings: 9,
    version: 3,
    status: 'planning',
    confirmed: 1,
    total: 5,
  };

  const bookingItems = [
    { id: 'b1', kind: '机票', name: '成都 → 大理 · 10/24 09:40', meta: '3 人 · 东航 MU9731', done: true },
    { id: 'b2', kind: '住宿', name: '全季酒店 古城店 · 4 晚', meta: '2 间 · 已确认', done: true },
    { id: 'b3', kind: '门票', name: '崇圣寺三塔 · 10/25', meta: '3 张 · 提前 1 天', done: false },
    { id: 'b4', kind: '门票', name: '感通索道 · 10/26', meta: '3 张 · 需选时段', done: false },
    { id: 'b5', kind: '体验', name: '周城扎染 · 10/27', meta: '3 人 · 1.5h', done: false },
    { id: 'b6', kind: '包车', name: '喜洲北线一天', meta: '约 ¥500–700', done: false },
    { id: 'b7', kind: '门票', name: '海舌公园预约 · 10/27', meta: '免费 · 需实名', done: false },
    { id: 'b8', kind: '机票', name: '大理 → 成都 · 10/28 14:10', meta: '3 人 · 东航 MU9732', done: true },
    { id: 'b9', kind: '餐厅', name: 'Day 2 白族菜订位', meta: '3 人 · 12:00', done: false },
  ];

  const suggestions = [
    'Day 2 太赶了，下午想睡个午觉',
    '把 Day 3 的苍山换成轻松点的',
    '预算能压到 1 万以内吗',
  ];

  // 只保留 AI 的开场：用户消息由页面里的建议 chip 触发生成，避免和 seed 里的示例重复
  const seedChat = [
    { role: 'ai', time: '09:12', text: '这份大理 5 天的初稿放在这里了。Day 2 和 Day 3 还有两处时间需要你拍板，确认后我再往下排。' },
  ];

  /** 关键词驱动的脚本化回复：让三个原型共用同一套「AI 反应」。 */
  function replyTo(text) {
    const t = (text || '').trim();
    if (/day\s*2|三塔|洱海|日落|午休|赶/i.test(t)) {
      return {
        delay: 1100,
        lines: [
          '把 Day 2 改松了一点：三塔 09:30–11:30 不动，午休延长到 2 小时，17:15 出发去才村，18:20 前到，能赶上 18:52 的日落。',
          '生态廊道 18:00 后限行，我把打车点改到才村北入口，少走 600 米。Day 2 需要重新确认。',
        ],
        patchDay: 2,
        patchTimes: { 'd2-3': ['14:00', '16:00'], 'd2-4': ['17:20', '19:10'], 'd2-5': ['17:15', '18:20'] },
        changed: ['d2-3', 'd2-4'],
        confirmDay: null,
      };
    }
    if (/确认|可以|好的|没问题/.test(t)) {
      return {
        delay: 700,
        lines: ['Day 2 已确认。接下来是 Day 3：苍山索道 15:30 停止上行，我建议把玉带路挪到上午，下午留给寂照庵和古城。要这样排吗？'],
        patchDay: null,
        confirmDay: 2,
        changed: [],
      };
    }
    if (/预算|万|钱/.test(t)) {
      return {
        delay: 900,
        lines: [
          '现在总预算约 ¥1.1 万。能压的三块：包车改成两段打车（省 ¥260）、Day 4 午餐换成喜洲粑粑（省 ¥120）、住宿换到古城北门（省 ¥400）。',
          '爸妈的午休和索道票不建议省。要我按这个改吗？',
        ],
        patchDay: null,
        confirmDay: null,
        changed: [],
      };
    }
    if (/day\s*3|苍山|索道/.test(t)) {
      return {
        delay: 900,
        lines: [
          'Day 3 我重排为：09:00 感通索道上山 → 11:00 玉带路走 1.5h → 12:40 寂照庵素斋 → 14:30 回古城休息。索道末班 15:30 之前一定下山。',
          '这样强度比原方案低一点，爸妈不用赶。',
        ],
        patchDay: 3,
        changed: ['d3-1', 'd3-2', 'd3-3'],
        confirmDay: null,
      };
    }
    return {
      delay: 800,
      lines: ['收到。我先核对这一天的营业时间、车程和爸妈的午休，再把改动落到行程里；需要取舍的地方会先问你。'],
      patchDay: null,
      confirmDay: null,
      changed: [],
    };
  }

  window.TP = {
    trip,
    days,
    conflicts,
    bookingItems,
    suggestions,
    seedChat,
    replyTo,
    day: n => days.find(d => d.index === n),
    stop: id => {
      for (const d of days) {
        const s = d.stops.find(x => x.id === id);
        if (s) return { day: d, stop: s };
      }
      return null;
    },
    stats: () => ({
      places: days.reduce((n, d) => n + d.stops.length, 0),
      stops: days.reduce((n, d) => n + d.stops.length, 0),
      hours: days.reduce((n, d) => n + d.stops.filter(s => s.type === 'visit' || s.type === 'shop').length * 1.6, 0),
    }),
    fmtMoney: n => '¥' + Number(n).toLocaleString('zh-CN'),
  };
})();
