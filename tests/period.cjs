// P2 回归（浏览器级）：历史时间文案 + 日期范围 + 今天按钮 + 趋势开合。
// headless Edge + mock __TAURI_INTERNALS__ 加载真实 dist，按真实点击路径验证 #date-label/#date-sub/#chart-sub。
// 用法：node tests/period.cjs <dist 目录>
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { readFileSync, mkdtempSync } = require('node:fs');
const path = require('node:path');

const dist = process.argv[2];
const browser = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const boot = String.raw`
window.addEventListener('load', () => {
  const status = document.createElement('pre');
  status.id = 'test-result';
  document.body.append(status);
  const q = (s) => document.querySelector(s);
  const text = (s) => { const el = q(s); return el ? el.textContent.trim() : '(missing)'; };
  const hidden = (s) => q(s).classList.contains('hidden');
  const wait = async (check, ms = 8000, desc = '') => {
    const until = Date.now() + ms;
    while (Date.now() < until) { try { if (check()) return; } catch {} await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out' + (desc ? ' waiting for ' + desc : '') + ' | ' + JSON.stringify({ label: text('#date-label'), sub: text('#date-sub'), csub: text('#chart-sub'), todayHidden: hidden('#today') }));
  };
  const expectState = async (label, sub, csub, todayHidden, desc) => {
    await wait(() => text('#date-label') === label && text('#date-sub') === sub && text('#chart-sub') === csub && hidden('#today') === todayHidden, 8000, desc);
  };
  // 翻页动画期间 #pages 会被克隆出一个 .pages-ghost（含同样的 #chart），只数 live 的
  const cols = () => document.querySelectorAll('#pages #chart .col').length;
  (async () => {
    // 今天 2026-12-14 周一（与运行日一致由 mock 的 now 决定）
    await wait(() => text('#date-sub') === window.expected.weekday && text('#chart-sub') === '逐小时分布', 10000, 'initial day view');
    const todayLabel = window.expected.todayLabel;
    if (text('#date-label') !== todayLabel) throw new Error('today label: ' + text('#date-label'));
    if (!hidden('#today')) throw new Error('today button should be hidden on today');
    if (cols() !== 24) throw new Error('day view cols=' + cols());

    // 1) 日视图翻到昨天：保留星期信息，今天按钮出现
    q('#prev').click();
    await wait(() => text('#date-label').endsWith('12月13日'), 8000, 'yesterday label');
    if (text('#date-sub') !== '星期日') throw new Error('yesterday sub should be 星期日, got ' + text('#date-sub'));
    if (hidden('#today')) throw new Error('today button should appear on yesterday');
    q('#today').click();
    await expectState(todayLabel, window.expected.weekday, '逐小时分布', true, 'back to today');

    // 2) 当前周 → 本周 / 每日 · 本周；7 根柱
    q('[data-view="week"]').click();
    await expectState(window.expected.weekLabel, '本周', '每日 · 本周', true, 'current week');
    if (cols() !== 7) throw new Error('week cols=' + cols());

    // 3) 连续翻页：→ 下一周（所选周），再 → 跨年周（结束日期带年份）
    q('#next').click();
    await expectState(window.expected.nextWeekLabel, '所选周', '每日 · 所选周', false, 'next week');
    q('#next').click();
    await expectState(window.expected.crossYearWeekLabel, '所选周', '每日 · 所选周', false, 'cross-year week');
    if (window.expected.crossYear && !/年\d+月\d+日$/.test(text('#date-label').split(' - ')[1] || '')) throw new Error('cross-year end should carry year: ' + text('#date-label'));

    // 4) 回到本周：本周 / 每日 · 本周
    q('#prev').click();
    q('#prev').click();
    await expectState(window.expected.weekLabel, '本周', '每日 · 本周', true, 'back to current week');

    // 5) 月视图：本月 → 上月（所选月），31 / 30 根柱
    q('[data-view="month"]').click();
    await expectState(window.expected.monthLabel, '本月', '每日 · 本月', true, 'current month');
    if (cols() !== 31) throw new Error('month cols=' + cols());
    q('#prev').click();
    await expectState(window.expected.prevMonthLabel, '所选月', '每日 · 所选月', false, 'previous month');
    if (cols() !== 30) throw new Error('prev month cols=' + cols());

    // 6) 今天按钮回到当日（日视图 + 星期信息 + 今天按钮隐藏）
    q('#today').click();
    await expectState(todayLabel, window.expected.weekday, '逐小时分布', true, 'today button back to day');

    // 7) 趋势反复开合：日期与三个文案不变，柱子仍在
    q('#trend').click();
    await new Promise((r) => setTimeout(r, 300));
    q('#trend').click();
    await new Promise((r) => setTimeout(r, 300));
    await expectState(todayLabel, window.expected.weekday, '逐小时分布', true, 'after trend toggle twice');
    if (cols() !== 24) throw new Error('chart cols after trend toggle=' + cols());

    // 8) 快速连点：prev prev next → 昨天（队列合并后仍等于最后目标）
    q('#prev').click(); q('#prev').click(); q('#next').click();
    await wait(() => text('#date-label').endsWith('12月13日') && text('#date-sub') === '星期日', 8000, 'rapid prev/prev/next');

    // 9) 12 月跨年边界，数组从 0 起。检查只有正时长的日期着色，点按进入日明细。
    q('[data-view="month"]').click();
    await expectState(window.expected.monthLabel, '本月', '每日 · 本月', true, 'calendar month');
    q('#date-btn').click();
    const marked = () => Array.from(document.querySelectorAll('#dp-grid .dp-day.has'));
    await wait(() => marked().length === 4, 8000, 'calendar day totals');
    if (marked().some(b => b.classList.contains('dim')) || marked().map(b => b.textContent.trim()).join(',') !== '1,10,11,12')
      throw new Error('calendar marked wrong days');
    if (marked()[1].dataset.heat !== '7') throw Error('8h must be red');
    if (marked()[2].dataset.heat !== '7' || marked()[3].dataset.heat !== '8')
      throw Error('wrong heat at 11:59:59 or 12:00:00');
    marked()[1].click();
    await expectState('2026年12月10日', '星期四', '逐小时分布', false, 'calendar click opens day');
    if (!hidden('#date-pop') || cols() !== 24) throw new Error('calendar detail not displayed');

    await wait(() => text('#stats .stat-label') === '12月10日使用' && text('#stats .stat-value') === '8.0h',8000,'selected card');
    q('#game').click();
    q('#date-btn').click();
    await wait(() => marked().length===1 && marked()[0].dataset.heat==='6' && marked()[0].title.includes('游戏'),8000,'game filter at 7:59:59');
    q('#dp-today').click();
    await wait(() => text('#stats .stat-label')==='今日使用' && text('#stats .stat-value')==='1.0h',8000,'restore today card');
    status.textContent = 'PASS period: day(weekday)/week(本周/所选周)/month(本月/所选月)/cross-year week/today button/trend toggle/rapid flips/calendar heatmap';
  })().catch((e) => { status.textContent = 'FAIL ' + String(e && e.stack || e); });
});
`;

const mock = String.raw`
const pad = (x) => String(x).padStart(2, '0');
// Pin the fixture to Monday, December 14. Keep timeout clocks ticking.
const RealDate = Date;
const shift = new RealDate(2026, 11, 14, 12).getTime() - RealDate.now();
window.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [RealDate.now() + shift])); }
  static now() { return RealDate.now() + shift; }
};
const now = new Date();
const wd = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const dstr = (d) => d.getFullYear() + '年' + pad(d.getMonth() + 1) + '月' + pad(d.getDate()) + '日';
const mondayOf = (d) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); const w = x.getDay(); x.setDate(x.getDate() - w + (w === 0 ? -6 : 1)); return x; };
const weekLabel = (d) => { const mon = mondayOf(d); const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6); const end = mon.getFullYear() === sun.getFullYear() ? pad(sun.getMonth() + 1) + '月' + pad(sun.getDate()) + '日' : sun.getFullYear() + '年' + pad(sun.getMonth() + 1) + '月' + pad(sun.getDate()) + '日'; return dstr(mon) + ' - ' + end; };
const nextWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7);
const crossWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 14);
const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 15);
window.expected = {
  weekday: wd[now.getDay()],
  todayLabel: dstr(now),
  weekLabel: weekLabel(now),
  nextWeekLabel: weekLabel(nextWeek),
  crossYearWeekLabel: weekLabel(crossWeek),
  monthLabel: now.getFullYear() + '年' + pad(now.getMonth() + 1) + '月',
  prevMonthLabel: prevMonth.getFullYear() + '年' + pad(prevMonth.getMonth() + 1) + '月',
  crossYear: (() => { const m = mondayOf(crossWeek); const s = new Date(m.getFullYear(), m.getMonth(), m.getDate() + 6); return m.getFullYear() !== s.getFullYear(); })(),
};
const iso = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T00:00:00';
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
  transformCallback: () => 1,
  invoke: async (command, args) => {
    if (command === 'get_config') return { friendly: {}, hidden: ['Secret.exe'], games: ['Play.exe','Exclude.exe'], not_games:['exclude.exe'] };
    if (command === 'recording_get') return true;
    if (command === 'tracker_status') return 'local';
    if (command === 'tracker_health') return 'healthy';
    if (command === 'load_usage') return [];
    if (command === 'load_usage_summaries') return { day: { 'play.exe':args.dayStart==='2026-12-10T00:00:00'? 28800 : 3600 }, week: {}, month: {} };
    if (command === 'load_usage_meta') return { row_count: 0, total_duration_s: 0, max_ended_at: '' };
    if (command === 'load_usage_day_totals') {
      const days = Array(31).fill(0);
      if (args.start === '2026-12-01T00:00:00' && args.end === '2027-01-01T00:00:00') {
        if (!args.hidden?.includes('secret.exe')) throw Error('missing excluded names');
        if (args.games != null) {
          if (args.games.join() !== 'play.exe') throw Error('game list mismatch');
          days[9] = 28799;
          return days;
        }
        days[0] = 45;
        days[9] = 8 * 3600;
        days[10] = 12 * 3600 - 1;
        days[11] = 12 * 3600;
      }
      return days;
    }
    if (command === 'backdrop_snapshot') return new ArrayBuffer(0);
    if (command === 'plugin:window|scale_factor') return 1;
    if (command === 'plugin:window|outer_position') return { x: 0, y: 0 };
    if (command === 'plugin:window|outer_size') return { width: 920, height: 720 };
    if (command === 'plugin:event|listen') return 1;
    return false;
  },
};
`;

const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const name = url.pathname === '/' ? '/index.html' : url.pathname;
    if (!/^\/(index\.html|assets\/[\w.-]+)$/.test(name)) throw new Error('invalid path');
    const src = readFileSync(path.join(dist, name));
    const type = ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff' })[path.extname(name)];
    if (type) res.setHeader('Content-Type', type);
    if (name === '/index.html') res.end(String(src).replace('<head>', '<head><script>' + mock + boot + '</script>'));
    else res.end(src);
  } catch { res.writeHead(404); res.end(); }
});

server.listen(0, '127.0.0.1', () => {
  const profile = mkdtempSync(path.resolve('../../Chrono-releases/edge-'));
  const proc = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + profile,
    '--virtual-time-budget=30000', '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/'], { windowsHide: true });
  let dom = '';
  const life = setTimeout(() => proc.kill(), 45000);
  proc.stdout.on('data', (c) => (dom += c));
  proc.on('close', () => {
    clearTimeout(life);
    server.close();
    const result = dom.match(/<pre id="test-result">([^<]*)<\/pre>/)?.[1];
    if (!result?.startsWith('PASS')) console.error('browser result:', result || '(no result)');
    assert.match(result || '', /^PASS/);
    console.log(result);
  });
});
