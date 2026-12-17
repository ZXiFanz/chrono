// P1 回归（浏览器级）：隐藏应用与趋势浮层合计。
// 用 headless Edge + mock __TAURI_INTERNALS__ 加载真实 dist，悬停柱子上读 #chart-tip 与柱高。
// 覆盖三种桶：混合（可见 600 + 隐藏 300）、全部隐藏、真正空桶。
// 用法：node tests/tip.cjs <dist 目录>
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { readFileSync, mkdtempSync } = require('node:fs');
const path = require('node:path');

const dist = process.argv[2];
const browser = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const cases = ['mixed', 'allhidden', 'empty'];

const boot = String.raw`
window.addEventListener('load', () => {
  const status = document.createElement('pre');
  status.id = 'test-result';
  document.body.append(status);
  const q = (s) => document.querySelector(s);
  const wait = async (check, ms = 8000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { if (check()) return; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('timed out: ' + check.toString());
  };
  // 1s 自动刷新会重画柱子；反复在当前柱子上触发 mouseenter，直到浮层出现
  const openTip = async (index) => {
    const until = Date.now() + 6000;
    while (Date.now() < until) {
      const bar = document.querySelectorAll('#chart .col')[index] && document.querySelectorAll('#chart .col')[index].firstElementChild;
      if (bar) bar.dispatchEvent(new MouseEvent('mouseenter', { clientX: 300, clientY: 300 }));
      await new Promise((r) => setTimeout(r, 25));
      const t = q('#chart-tip');
      if (t && t.style.display === 'block') return t;
    }
    throw new Error('tooltip did not open for column ' + index);
  };
  const barHeight = (index) => Number.parseFloat(document.querySelectorAll('#chart .col')[index].firstElementChild.style.height);
  (async () => {
    await wait(() => q('#chart .col'));
    const cols = document.querySelectorAll('#chart .col');
    if (cols.length !== 24) throw new Error('expected 24 day columns, got ' + cols.length);
    const name = window.__case;
    if (name === 'mixed') {
      // 可见 600 + 隐藏 300 = 900（10 点）；另有可见 450（12 点）
      // 柱高以含隐藏项的 900 为最大值：12 点应为 50%；若漏算隐藏会变成 75%
      if (Math.abs(barHeight(10) - 100) > 0.01) throw new Error('10h bar should be 100%, got ' + barHeight(10));
      if (Math.abs(barHeight(12) - 50) > 0.01) throw new Error('12h bar should be 50% (900 base), got ' + barHeight(12));
      const tip = await openTip(10);
      const txt = tip.innerText;
      if (!/visible\s+10m/i.test(txt)) throw new Error('visible row missing: ' + JSON.stringify(txt));
      if (!txt.includes('已隐藏 1 个应用')) throw new Error('hidden summary missing: ' + JSON.stringify(txt));
      if (!/合计\s+15m/.test(txt)) throw new Error('total should be 15m (900s): ' + JSON.stringify(txt));
      if (!/已隐藏 1 个应用\s+5m/.test(txt)) throw new Error('hidden seconds should be 5m: ' + JSON.stringify(txt));
      if (/secret/i.test(txt)) throw new Error('hidden name leaked: ' + JSON.stringify(txt));
      if (txt.includes('无使用')) throw new Error('should not say 无使用: ' + JSON.stringify(txt));
      if (q('#chart-tip .tip-row.tip-hidden') === null) throw new Error('missing .tip-hidden row');
      status.textContent = 'PASS mixed: bar 900=100%/450=50%, tip=[Visible 10m, 已隐藏 1 个应用 5m, 合计 15m], no hidden name';
    } else if (name === 'allhidden') {
      // 全部隐藏：secret 100 + other 200 = 300（10 点为唯一桶，柱 100%）
      if (Math.abs(barHeight(10) - 100) > 0.01) throw new Error('10h bar should be 100%, got ' + barHeight(10));
      const tip = await openTip(10);
      const txt = tip.innerText;
      if (!txt.includes('已隐藏 2 个应用')) throw new Error('hidden summary missing: ' + JSON.stringify(txt));
      if (!/合计\s+5m/.test(txt)) throw new Error('total should be 5m (300s): ' + JSON.stringify(txt));
      if (txt.includes('无使用')) throw new Error('all-hidden bucket must not say 无使用: ' + JSON.stringify(txt));
      if (/secret|other/i.test(txt)) throw new Error('hidden name leaked: ' + JSON.stringify(txt));
      if (q('#chart-tip .tip-list') !== null) throw new Error('all-hidden tip should have no visible list');
      status.textContent = 'PASS allhidden: bar 100%, tip=[已隐藏 2 个应用 5m, 合计 5m], no 无使用, no hidden name';
    } else if (name === 'empty') {
      if (barHeight(10) !== 0) throw new Error('empty bucket bar should be 0%, got ' + barHeight(10));
      const tip = await openTip(10);
      const txt = tip.innerText;
      if (!txt.includes('无使用')) throw new Error('empty bucket should say 无使用: ' + JSON.stringify(txt));
      if (txt.includes('合计') || txt.includes('已隐藏')) throw new Error('empty bucket must have no total/summary: ' + JSON.stringify(txt));
      status.textContent = 'PASS empty: bar 0%, tip only 无使用';
    } else throw new Error('unknown case ' + name);
  })().catch((e) => { status.textContent = 'FAIL ' + String(e && e.stack || e); });
});
`;

const mock = String.raw`
const pad = (x) => String(x).padStart(2, '0');
const iso = (dh, h, m = 0, s = 0) => {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dh, h, m, s);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(h) + ':' + pad(m) + ':' + pad(s);
};
const caseName = new URLSearchParams(location.search).get('case') || 'mixed';
window.__case = caseName;
// mixed 用小写名单测「合计口径」；allhidden 故意写混合大小写，验证 loadHiddenUI 归一化
if (caseName === 'mixed') localStorage.setItem('chrono-hidden-ui', JSON.stringify(['secret.exe']));
if (caseName === 'allhidden') localStorage.setItem('chrono-hidden-ui', JSON.stringify(['SECRET.EXE', 'Other.exe']));
const mk = (name, h, m, endH, endM, dur) => ({ process_name: name, started_at: iso(0, h, m), ended_at: iso(0, endH, endM), duration_s: dur });
const rows = () => {
  if (caseName === 'mixed') return [
    mk('visible.exe', 10, 0, 10, 10, 600),
    mk('secret.exe', 10, 10, 10, 15, 300),
    mk('visible.exe', 12, 0, 12, 7, 450),
  ];
  if (caseName === 'allhidden') return [
    mk('secret.exe', 10, 0, 10, 2, 100),
    mk('other.exe', 10, 2, 10, 6, 200),
  ];
  return [];
};
const totals = () => { const t = {}; for (const r of rows()) t[r.process_name] = (t[r.process_name] || 0) + r.duration_s; return t; };
const total = () => { let n = 0; for (const r of rows()) n += r.duration_s; return n; };
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
  transformCallback: () => 1,
  invoke: async (command, args) => {
    if (command === 'get_config') return { friendly: {}, hidden: [], games: [] };
    if (command === 'recording_get') return true;
    if (command === 'tracker_status') return 'local';
    if (command === 'tracker_health') return 'healthy';
    if (command === 'load_usage') { const all = rows(); return all.filter((r) => r.ended_at > args.start && r.started_at < args.end); }
    if (command === 'load_usage_summaries') { const t = totals(); return { day: t, week: t, month: t }; }
    if (command === 'load_usage_meta') return { row_count: rows().length, total_duration_s: total(), max_ended_at: rows().length ? rows()[rows().length - 1].ended_at : iso(0, 0) };
    if (command === 'load_usage_day_totals') {
      const days = Array(31).fill(0);
      if (iso(0, 0) >= args.start && iso(0, 0) < args.end) days[new Date().getDate() - 1] = total();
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

function runCase(port, caseName) {
  return new Promise((resolve, reject) => {
    const profile = mkdtempSync(path.resolve('../../Chrono-releases/edge-'));
    const proc = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + profile,
      '--virtual-time-budget=20000', '--dump-dom', 'http://127.0.0.1:' + port + '/?case=' + caseName], { windowsHide: true });
    let dom = '';
    const life = setTimeout(() => proc.kill(), 40000);
    proc.stdout.on('data', (c) => (dom += c));
    proc.on('close', () => {
      clearTimeout(life);
      const result = dom.match(/<pre id="test-result">([^<]*)<\/pre>/)?.[1];
      resolve(result ?? '');
    });
    proc.on('error', reject);
  });
}

server.listen(0, '127.0.0.1', async () => {
  try {
    const port = server.address().port;
    const results = [];
    for (const c of cases) {
      const r = await runCase(port, c);
      results.push(r);
      console.log('[' + c + '] ' + (r || '(no result)'));
      if (!r.startsWith('PASS')) {
        console.error('browser result for', c, 'failed');
        assert.match(r, /^PASS/);
      }
    }
    console.log('PASS tip: ' + results.length + ' cases (' + cases.join(', ') + ')');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
