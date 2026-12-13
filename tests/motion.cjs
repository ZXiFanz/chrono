const { spawn } = require('node:child_process'), { createServer } = require('node:http'), fs = require('node:fs'), path = require('node:path');
// Node 22+, Windows Edge. Examples: node tests/motion.cjs old new --cpu=4
// node tests/motion.cjs new --trend
// CPU is renderer main-thread task time. clickRAF is NOT physical input-to-display latency.
const args = process.argv.slice(2);
const cpu = Number(args.find(a => a.startsWith('--cpu='))?.slice(6) ?? 1);
const diagnostics = args.includes('--diagnostics');
const isTrend = args.includes('--trend');
const targetsToRun = args.filter(a => !a.startsWith('--'));
if (![1, 4].includes(cpu) || args.some(a => !['--trend', '--diagnostics', '--cpu=1', '--cpu=4', 'new', 'old'].includes(a)))
    throw Error('Usage: node tests/motion.cjs [old|new ...] [--cpu=1|--cpu=4] [--trend] [--diagnostics]');
if (!targetsToRun.length)
    targetsToRun.push('new');
const base = path.resolve(__dirname, '../..');
const paths = { old: path.join(base, 'Chrono-releases/0.1.3-motion/dist'), new: path.join(__dirname, '../tauri-viewer/dist') };
for (const name of targetsToRun)
    fs.accessSync(path.join(paths[name], 'index.html'));
const output = path.join(base, 'Chrono-releases', 'frontend-tests');
fs.mkdirSync(output, { recursive: true });
const report = path.join(output, 'motion-' + Date.now() + '.jsonl');
console.log(report);
function record(data) { console.log(JSON.stringify(data)); fs.appendFileSync(report, JSON.stringify(data) + '\n'); }
const wait = ms => new Promise(r => setTimeout(r, ms));
function mock() {
    const modal = location.search.includes('settings'), label = modal ? 'modal-settings' : 'main';
    const delay = ms => new Promise(r => setTimeout(r, ms)), q = s => document.querySelector(s);
    const dev = location.search.includes('diagnostics');
    let tick = 0;
    window.calls = {};
    const set = window.setInterval;
    window.setInterval = (fn, time, ...args) => { if (!dev && time === 1000) {
        window.refreshList = fn;
        return 0;
    } return set(fn, time, ...args); };
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label }, currentWebview: { windowLabel: label, label } }, transformCallback: () => 1,
        invoke: async (c, a) => {
            calls[c] = (calls[c] || 0) + 1;
            if (dev) {
                if (c === 'tracker_status') return 'local';
                if (c === 'tracker_health') return 'healthy';
                if (c === 'viewer_resources') return [performance.now() / 100, 42*1048576];
                if (c === 'glass_metrics') return {processed: 60, repeated: 3, gpu_us: 450, raw_fps: 62.4, limited: 2};
                if (c === 'backdrop_clock') return [performance.now(), true, false];
                if (c === 'backdrop_live_frame') {
                    await delay(16);
                    const buf = new ArrayBuffer(32), view = new DataView(buf);
                    for (const offset of [8,12]) view.setUint32(offset,1,true);
                    view.setUint32(16,calls[c],true);
                    view.setBigInt64(20,BigInt(Math.round(performance.now()*10000)),true);
                    return buf;
                }
            }
            if (c === 'get_config')
                return { friendly: {}, hidden: [], games: [] };
            if (c === 'recording_get')
                return true;
            if (c === 'load_usage_summaries') {
                await delay(8);
                const sums = { 'a0.exe': 250 + (++tick) };
                return { day: sums, week: sums, month: sums };
            }
            if (c === 'load_usage_meta') {
                await delay(6);
                return { row_count: 200, total_duration_s: 30100 + tick, max_ended_at: a.end };
            }
            if (c === 'load_usage' || c === 'load_process_usage') {
                await delay(10);
                window.startDate = a.start.slice(0, 10);
                return Array.from({ length: 200 }, (_, i) => {
                    const date = s => startDate + 'T' + new Date(s * 1000).toISOString().slice(11, 19);
                    const duration_s = 250 - i + (i === 0 ? tick : 0);
                    return { process_name: 'a' + i + '.exe', duration_s, started_at: date(i * 350), ended_at: date(i * 350 + duration_s) };
                }).filter(row => c === "load_usage" || row.process_name === a.name);
            }
            if (c === 'plugin:window|outer_position')
                return { x: 0, y: 0 };
            if (c === 'plugin:window|outer_size')
                return { width: 920, height: 720 };
            if (c === 'plugin:window|scale_factor' || c === 'plugin:event|listen')
                return 1;
            if (c === 'backdrop_snapshot')
                return new ArrayBuffer(0);
            return false;
        } };
    window.run = async () => {
        const check = (b, msg) => { if (!b)
            throw Error(msg); };
        const frames = [], long = [], latency = [], out = {};
        let last;
        new PerformanceObserver(list => long.push(...list.getEntries().map(t => t.duration))).observe({ type: 'longtask' });
        const frame = () => new Promise(r => requestAnimationFrame(r));
        requestAnimationFrame(function sample(t) { if (last)
            frames.push(t - last); last = t; requestAnimationFrame(sample); });
        const click = async (selector) => { const t = performance.now(); q(selector).click(); await frame(); latency.push(performance.now() - t); };
        if (modal) {
            for (let i = 0; i < 16; i++) {
                const tab = ['look', 'game', 'about', 'rec'][i % 4];
                await click('[data-tab=' + tab + ']');
                await delay(55);
                check(!q('[data-pane=' + tab + ']').classList.contains('hidden'), 'pane ' + tab);
            }
        }
        else {
            const rows = () => document.querySelectorAll('#pages .row'), list = q('#list');
            check(rows().length === 200, 'initial rows ' + rows().length);
            list.scrollTop = 2087;
            const topBefore = list.scrollTop;
            const visibleBefore = rows()[48].getBoundingClientRect().top;
            const today = startDate;
            const t0 = performance.now(), old = q('#date-label').textContent;
            await click('#prev');
            while (q('#date-label').textContent === old && performance.now() - t0 < 2000)
                await frame();
            check(q('#date-label').textContent !== old, 'date did not change');
            out.dateReady = Math.round(performance.now() - t0);
            const ghost = q('.pages-ghost .list');
            if (ghost) {
                out.clonedRows = ghost.querySelectorAll('.row').length;
                check(Math.abs(ghost.scrollTop-topBefore)<=1 && ghost.scrollHeight===list.scrollHeight, 'snapshot position');
                const peer = ghost.querySelector('[data-name="a48.exe"]');
                check(peer, 'missing outgoing row');
                out.jumpPx = Math.abs(peer.getBoundingClientRect().top-visibleBefore);
            }
            await delay(300);
            const n = calls.load_usage_summaries;
            for (let i = 0; i < 10; i++)
                q(i < 5 ? '#prev' : '#next').click();
            await delay(510);
            out.burstQueries = calls.load_usage_summaries - n;
            const expected = new Date(Date.parse(today) - 864e5).toISOString().slice(0, 10);
            check(q('#date-label').textContent.replace(/[^0-9]/g, '') === expected.replaceAll('-', ''), 'burst ' + q('#date-label').textContent);
            check(!q('.pages-ghost'), 'ghost');
            for (const v of ['week', 'month', 'day', 'month', 'week', 'day']) {
                await click('[data-view=' + v + ']');
                await delay(125);
                check(q('[data-view=' + v + ']').classList.contains('active'), 'view');
            }
            await delay(220);
            check(startDate === today, 'day');
            for (let i = 0; i < 25; i++) {
                list.scrollTop = i * 145;
                await frame();
            }
            const row = rows()[80];
            row.scrollIntoView({ block: 'center' });
            row.click();
            row.focus({ preventScroll: true });
            await delay(100);
            const detail = q('#list .row-detail'), top = list.scrollTop, time = rows()[0].querySelector('.row-time').textContent;
            check(detail && top > 0, 'detail/scroll');
            for (let i = 0; i < 10; i++) {
                window.refreshList();
                await delay(110);
            }
            out.keepRow = rows()[80] === row;
            out.keepDetail = q('#list .row-detail') === detail;
            out.scrollDelta = list.scrollTop - top;
            check(out.keepRow && out.keepDetail && Math.abs(out.scrollDelta) <= 1, 'row/detail/scroll retention');
            check(rows()[0].querySelector('.row-time').textContent !== time, 'refresh');
            check(q('#list .row-detail') && document.activeElement === rows()[80], 'detail/focus');
            const search = q('#app-search');
            search.value = 'a8';
            search.dispatchEvent(new Event('input'));
            window.refreshList();
            await delay(150);
            check(search.value === 'a8' && q('#list .filtered-out') && !rows()[80].classList.contains('filtered-out'), 'filter');
            if (rows()[0].dataset.seconds !== undefined) {
                const hits = [...rows()].filter(row => !row.classList.contains('filtered-out'));
                check(q('#total').textContent.includes('匹配 ' + hits.length + ' '), 'filtered total');
                search.value = 'no-such-application-1234';
                search.dispatchEvent(new Event('input'));
                check(q('#total').textContent.includes('匹配 0 '), 'empty filter');
                search.value = '';
                search.dispatchEvent(new Event('input'));
                check(!q('#total').textContent.includes('匹配'), 'restore total');
            }
        }
        await delay(300);
        const p = (a, f) => +a.sort((x, y) => x - y)[Math.ceil(a.length * f) - 1].toFixed(2);
        return { ...out, frames: frames.length, over16_8: frames.filter(x => x > 16.8).length, over25: frames.filter(x => x > 25).length, frameP95: p(frames, .95), maxFrame: p(frames, 1), long: long.length, longMs: Math.round(long.reduce((x, y) => x + y, 0)), clickRAFmedian: p(latency, .5), clickRAFmax: p(latency, 1) };
    };
}
async function trendRegression(expr, call) {
    await expr("window.q=s=>document.querySelector('#pages '+s); q('.row').click()");
    const click = async (during = false) => {
        const point = await expr("(()=>{const b=q('[data-trend-toggle]');window.pressed=b;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        for (const type of ['mousePressed', 'mouseReleased']) {
            await call('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
            if (during && type === 'mousePressed') {
                await expr("window.beforeTime=q('.row-time').textContent;refreshList()");
                for (let i = 0; i < 50 && !(await expr("q('.row-time').textContent!==beforeTime")); i++)
                    await wait(20);
                if (!await expr("q('.row-time').textContent!==beforeTime"))
                    throw Error('refresh not observed while pressed');
            }
        }
        await wait(55);
    };
    const opened = () => expr("q('[data-trend-toggle]').getAttribute('aria-expanded')==='true' && !!q('.det-trend')");
    await click();
    if (!await opened())
        throw Error('open failed');
    await click();
    if (await opened())
        throw Error('ordinary close failed');
    await click();
    await expr("q('[data-trend-range=\"30\"]').click()");
    await wait(80);
    await click(true);
    const stable = await expr("pressed===q('[data-trend-toggle]')");
    const closed = !await opened();
    console.log('refresh closed', closed, 'button stable', stable);
    if (closed)
        await click();
    await expr("q('.row').click();q('.row').click()");
    const reset = !await opened();
    console.log('reopen reset', reset);
    await expr("if(q('.det-trend'))q('[data-trend-toggle]').click();q('[data-trend-toggle]').click();q('[data-trend-toggle]').click()");
    await wait(130);
    const late = !await opened();
    console.log('late response ignored', late);
    if (!stable || !closed || !reset || !late)
        throw Error('refresh, reset or stale trend response failed');
    for (let n = 0; n < 6; n++) {
        await click();
        const range = n % 2 ? 30 : 7;
        await expr("q('[data-trend-range=\"" + range + "\"]').click()");
        await wait(80);
        if (!await opened())
            throw Error("failed to open");
        await click(true);
        if (await opened() || !await expr("q('[data-trend-toggle]').getAttribute('aria-expanded')==='false' && q('[data-trend-box]').childElementCount===0"))
            throw Error("failed to collapse");
    }
}
const browser = path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe');
fs.accessSync(browser);
let dist;
const server = createServer((req, res) => {
    try {
        const host = '127.0.0.1:' + server.address().port;
        if (req.method !== 'GET' || req.headers.host !== host)
            throw Error();
        const file = new URL(req.url, 'http://' + host).pathname.slice(1) || 'index.html';
        if (!/^(index\.html|assets\/[\w.-]+\.(?:js|css|woff2))$/.test(file))
            throw Error();
        const full = fs.realpathSync(path.join(dist, file));
        if (!full.startsWith(fs.realpathSync(dist) + path.sep))
            throw Error();
        const src = fs.readFileSync(full);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' })[path.extname(file)]);
        res.end(file === 'index.html' ? String(src).replace('<head>', '<head><script>(' + mock.toString() + ')()</script>') : src);
    }
    catch {
        res.writeHead(404);
        res.end();
    }
});
server.listen(0, '127.0.0.1', async () => {
    const profile = fs.mkdtempSync(path.join(output, 'edge-'));
    const proc = spawn(browser, ['--headless', '--no-first-run', '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--window-size=980,840', 'about:blank'], { windowsHide: true });
    let ws;
    const timeout = setTimeout(() => { console.error('Edge benchmark timeout'); proc.kill(); process.exit(1); }, 30000 + targetsToRun.length * 35000);
    try {
        const port = await new Promise((resolve, reject) => {
            proc.once('error', reject);
            proc.once('exit', () => reject(Error('Edge stopped before startup')));
            proc.stderr.on('data', data => { const m = String(data).match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/); if (m)
                resolve(m[1]); });
        });
        const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
        const page = targets.find(x => x.type === 'page' && x.url === 'about:blank');
        if (!page?.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:' + port + '/'))
            throw Error('Missing local CDP target');
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        let id = 0;
        const pending = new Map();
        ws.onmessage = e => { const m = JSON.parse(e.data); const request = pending.get(m.id); if (request) {
            pending.delete(m.id);
            if (m.error)
                request.reject(Error(m.error.message));
            else
                request.resolve(m.result);
        } };
        const call = (method, params = {}) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); ws.send(JSON.stringify({ method, params, id })); });
        const expr = async (expression) => { const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (result.exceptionDetails)
            throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value; };
        await call('Performance.enable', { timeDomain: 'threadTicks' });
        await call('Emulation.setCPUThrottlingRate', { rate: cpu });
        const metrics = async () => Object.fromEntries((await call('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
        for (const name of targetsToRun) {
            dist = paths[name];
            for (const mode of diagnostics ? ['settings-diagnostics','diagnostics'] : isTrend ? ['trend'] : ['main', 'settings']) {
                const settings = mode.startsWith('settings');
                if (diagnostics) await call('Emulation.setDeviceMetricsOverride', {
                    width:settings ? 420 : 920, height:settings ? 480 : 720, deviceScaleFactor:1, mobile:false
                });
                const url = 'http://127.0.0.1:' + server.address().port + '/?' + mode + Date.now();
                await call('Page.navigate', { url });
                await wait(950);
                const ready = settings ? "document.body.classList.contains('modal-mode')" : "document.querySelectorAll('#pages .row').length===200";
                const check = "location.href===" + JSON.stringify(url) + " && document.readyState==='complete' && " + ready;
                for (let i = 0; i < 50 && !(await expr(check)); i++)
                    await wait(100);
                if (!await expr(check))
                    throw Error('initialization failed ' + mode);
                if (diagnostics) {
                    const verify = async (expression, reason) => { if (!await expr(expression)) throw Error(reason); };
                    await expr('window.q = s => document.querySelector(s)');
                    if (settings) {
                        await expr("q('[data-tab=about]').click()");
                        await wait(330);
                        await expr("const originalInvoke=window.__TAURI_INTERNALS__.invoke; window.__TAURI_INTERNALS__.invoke=async (c,a)=>{if(c==='open_release_page') throw Error('no browser'); return originalInvoke(c,a)}; q('#release-link').click()");
                        await verify("q('#release-status').textContent.includes('手动访问')", "browser launch failure feedback");
                        await expr("window.__TAURI_INTERNALS__.invoke=originalInvoke; q('#release-link').click()");
                        await verify("calls.open_release_page===1 && !q('#release-status').textContent.includes('手动访问') && !location.hash", "release link retry");
                        await expr("q('[data-tab=dev]').click()");
                        await wait(330);
                        await verify("q('#dev-pills button[data-value=\"0\"]').classList.contains('active')","not off by default");
                        await expr("q('#dev-pills button[data-value=\"1\"]').click()");
                        await verify("localStorage.getItem('chrono-diagnostics')==='1' && q('[data-tab=about]').getBoundingClientRect().bottom < innerHeight && q('#dev-pills button.active').dataset.value==='1'","developer preference or rail");
                    } else {
                        await verify("!q('#dev-chip').hidden", "missing chip");
                        await expr("q('#dev-chip').click()");
                        await wait(3500);
                        await verify("parseFloat(q('#dev-val-0').textContent)>0 && q('#dev-val-1').textContent.includes('ms') && q('#dev-val-7').textContent.includes('42.0') && q('#dev-panel').getBoundingClientRect().bottom < innerHeight","metrics or layout");
                        await verify("q('#dev-val-9').textContent==='62.4 FPS' && parseInt(q('#dev-val-10').textContent) >= 6 && parseInt(q('#dev-val-10').textContent) * 30 === parseInt(q('#dev-val-5').textContent.split('/')[1])","native capture and rate limit");
                        await expr("q('#dev-freeze').click()");
                        const count = await expr('calls.viewer_resources');
                        await wait(1300);
                        await verify("calls.viewer_resources===" + count, "freeze");
                        await expr("q('#dev-freeze').click()");
                        await wait(2300);
                    }
                    await wait(260);
                    const shot = await call('Page.captureScreenshot',{format:'png'});
                    fs.writeFileSync(path.join(output,mode+'.png'),Buffer.from(shot.data,'base64'));
                    if (!settings) {
                        await expr("q('#dev-test').click()");
                        await verify("q('#dev-copy').disabled && q('#dev-freeze').disabled && q('#dev-test').textContent==='取消测试'", "test start");
                        await expr("q('#dev-test').click()");
                        await verify("!q('#dev-copy').disabled && !q('#dev-freeze').disabled && q('#dev-heading').textContent.includes('10 秒')","test cancellation");
                        await expr("q('#dev-test').click(); const clock=performance.now.bind(performance); performance.now=()=>clock()+30000");
                        await wait(1500);
                        await verify("q('#dev-status').textContent.includes('测试完成') && q('#dev-copy').textContent==='复制报告' && q('#dev-freeze').textContent==='继续'","test completion");
                        await expr("Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>{window.copied=t}}}); q('#dev-copy').click()");
                        await verify("window.copied.includes('30 秒性能测试') && window.copied.includes('主动限帧丢弃')", "copy test report");
                        await expr("q('#dev-reset').click()");
                        await verify("q('#dev-val-0').textContent==='—'","reset");
                        await expr("localStorage.setItem('chrono-diagnostics','0');window.dispatchEvent(new StorageEvent('storage',{key:'chrono-diagnostics'}))");
                        const count = await expr('calls.viewer_resources');
                        await wait(1250);
                        await verify("q('#dev-chip').hidden && q('#dev-panel').hidden && calls.viewer_resources===" + count, "switch off");
                    }
                    record({name,mode,pass:true});
                    continue;
                }
                if (isTrend) {
                    await trendRegression(expr, call);
                    record({ name, mode, cpu, cycles: 6, pass: true });
                    continue;
                }
                const m = await metrics(), start = Date.now(), result = await expr('run()'), elapsed = Date.now() - start, n = await metrics();
                if (name === 'new' && mode === 'main' && !(result.jumpPx < 1 && result.clonedRows < 40)) throw Error('outgoing layer '+JSON.stringify(result));
                record({ name, mode, cpu, elapsed, ...result, mainCPUms: Math.round(1000 * (n.TaskDuration - m.TaskDuration)), layout: n.LayoutCount - m.LayoutCount });
            }
        }
    }
    catch (e) {
        console.error(e);
        process.exitCode = 1;
    }
    finally {
        if (ws?.readyState === 1) {
            ws.send(JSON.stringify({ method: 'Browser.close', id: 99999 }));
            await wait(300);
            ws.close();
        }
        if (proc.exitCode === null)
            proc.kill();
        clearTimeout(timeout);
        server.close();
    }
});

