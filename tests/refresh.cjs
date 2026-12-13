const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const dist = process.argv[2];
const browser = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const boot = String.raw`
window.addEventListener('load', () => {
  const status = document.createElement('pre');
  status.id = 'test-result';
  document.body.append(status);
  const wait = async (check, ms=8000) => {
    const until = Date.now()+ms;
    while(Date.now()<until){if(check())return;await new Promise(resolve=>setTimeout(resolve,20))}
    throw new Error('timed out: '+check.toString());
  };
  const q=s=>document.querySelector(s);
  (async()=>{
    await wait(()=>q('.row[data-name="today.exe"]'));
    q('#prev').click();
    await wait(()=>q('.row[data-name="history.exe"]') && q('#date-label').textContent.includes(window.yesterdayLabel));
    const row=q('.row[data-name="history.exe"]');
    row.click();
    await wait(()=>q('#list .row-detail'));
    const detail=q('#list .row-detail');
    const chartColumn=q('#chart .col');
    const listChanges={n:0};
    const chartChanges={n:0};
    new MutationObserver(()=>listChanges.n++).observe(q('#list'),{childList:true,subtree:true,characterData:true});
    new MutationObserver(()=>chartChanges.n++).observe(q('#chart'),{childList:true,subtree:true,characterData:true});
    const todayBefore=q('#stats .stat-value').textContent;
    const selectedLoadsBefore=window.selectedRowsLoads();
    await new Promise(resolve=>setTimeout(resolve,60500));
    await wait(()=>window.cardTicks()>=55,3000);
    if(q('#stats .stat-value').textContent===todayBefore) throw new Error('today summary did not advance');
    if(q('.row[data-name="history.exe"]')!==row) throw new Error('historical row was rebuilt');
    if(q('#list .row-detail')!==detail) throw new Error('expanded details were lost or rebuilt');
    if(q('#chart .col')!==chartColumn) throw new Error('historical chart was rebuilt');
    if(listChanges.n || chartChanges.n) throw new Error('historical DOM mutations: list='+listChanges.n+', chart='+chartChanges.n);
    if(window.selectedRowsLoads()!==selectedLoadsBefore) throw new Error('historical detail rows were queried again');
    const oldHistoryTime=q('.row[data-name="history.exe"] .row-time').textContent;
    const oldChartHtml=q('#chart').innerHTML;
    window.changeHistoricRows();
    await wait(()=>q('.row[data-name="history.exe"] .row-time').textContent!==oldHistoryTime,6000);
    if(q('#chart').innerHTML===oldChartHtml) throw new Error('chart did not update after historical data changed');
    if(window.selectedRowsLoads()===selectedLoadsBefore) throw new Error('changed historical rows were not reloaded');
    if(!q('#list .row-detail')) throw new Error('expanded details were not restored after historical data changed');
    const pill=q('#rec-pill');
    const checkPill=async(health,live,on=true,owner='local')=>{
      const before=pill.textContent;
      Object.assign(window.tracker,{health,on,owner});
      await wait(()=>pill.textContent!==before,6500);
      if(pill.classList.contains('live')!==live || !pill.textContent.trim())
        throw new Error('wrong recording indicator: '+JSON.stringify(window.tracker)+' '+pill.textContent);
      return pill.textContent;
    };
    const healthy=pill.textContent;
    if(!pill.classList.contains('live') || !healthy.includes('正在记录中'))throw new Error('expected healthy tracker');
    const warnings=new Set();
    for(const health of ['starting','database_error','sample_error','stale','unknown'])
      warnings.add(await checkPill(health,false));
    if(warnings.size!==5)throw new Error('tracker states need distinct messages');
    if(await checkPill('healthy',true)!==healthy)throw new Error('recording indicator did not recover');
    if(!(await checkPill('healthy',false,false)).includes('暂停'))throw new Error('pause should override healthy');
    if(!(await checkPill('healthy',false,true,'conflict')).includes('冲突'))throw new Error('conflict should override healthy');
    if(!(await checkPill('healthy',false,false,'external')).includes('只读') || !pill.disabled)throw new Error('external db should be read only');
    status.textContent='PASS tracker health and recovery; 60 simulated seconds: summary advanced; unchanged history was not queried or redrawn; historical edits refreshed list/chart and restored expanded detail';
  })().catch(e=>status.textContent='FAIL '+String(e)+' | '+document.body.innerText.slice(0,1600));
});
`;

const mock = String.raw`
const pad=x=>String(x).padStart(2,'0');
const iso=(delta,h,m=0)=>{const now=new Date();const d=new Date(now.getFullYear(),now.getMonth(),now.getDate()+delta,h,m);return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(h)+':'+pad(m)+':00'};
window.yesterdayLabel=(()=>{const d=new Date();d.setDate(d.getDate()-1);return d.getFullYear()+'年'+pad(d.getMonth()+1)+'月'+pad(d.getDate())+'日'})();
let historyDuration=3600;
const history={process_name:'history.exe',started_at:iso(-1,10),ended_at:iso(-1,11),get duration_s(){return historyDuration}};
const peer={process_name:'peer.exe',started_at:iso(-1,12),ended_at:iso(-1,12,30),duration_s:1800};
let ticks=0, selectedLoads=0;
window.cardTicks=()=>ticks;
window.selectedRowsLoads=()=>selectedLoads;
window.changeHistoricRows=()=>{historyDuration=4200};
const rows=()=>[
  history,
  peer,
  {process_name:'today.exe',started_at:iso(0,8),ended_at:iso(0,9),duration_s:1200+ticks},
];
window.tracker={on:true,owner:'local',health:'healthy'};
window.__TAURI_INTERNALS__={
  metadata:{currentWindow:{label:'main'},currentWebview:{windowLabel:'main',label:'main'}},
  transformCallback:()=>1,
  invoke:async(command,args)=>{
    if(command==='get_config')return{friendly:{},hidden:[],games:[]};
    if(command==='recording_get')return window.tracker.on;
    if(command==='tracker_status')return window.tracker.owner;
    if(command==='tracker_health')return window.tracker.health;
    if(command==='recording_set')return true;
    if(command==='load_usage_meta'){
      if(args.start===iso(-1,0))return{row_count:2,total_duration_s:historyDuration+peer.duration_s,max_ended_at:peer.ended_at};
      ticks++;
      return{row_count:2,total_duration_s:4800+ticks,max_ended_at:iso(0,9)};
    }
    if(command==='load_usage_summaries'){
      ticks++;
      const current=1200+ticks;
      return{day:{'today.exe':current},week:{'history.exe':historyDuration,'peer.exe':peer.duration_s,'today.exe':current},month:{'history.exe':historyDuration,'peer.exe':peer.duration_s,'today.exe':current}};
    }
    if(command==='load_usage'){
      if(args.start===iso(-1,0))selectedLoads++;
      return rows().filter(r=>r.ended_at>args.start&&r.started_at<args.end);
    }
    if(command==='backdrop_snapshot')return new ArrayBuffer(0);
    if(command==='plugin:window|scale_factor')return 1;
    if(command==='plugin:window|outer_position')return{x:0,y:0};
    if(command==='plugin:window|outer_size')return{width:920,height:720};
    if(command==='plugin:event|listen')return 1;
    return false;
  },
};
`;

const server=createServer((req,res)=>{
  try{
    const url=new URL(req.url,'http://127.0.0.1');
    const name=url.pathname==='/'?'/index.html':url.pathname;
    if (!/^\/(index\.html|assets\/[\w.-]+)$/.test(name)) throw Error('invalid path');
    const src=readFileSync(path.join(dist,name));
    const type=({'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'})[path.extname(name)];
    if(type)res.setHeader('Content-Type',type);
    if(name==='/index.html')res.end(String(src).replace('<head>','<head><script>'+mock+boot+'</script>'));
    else res.end(src);
  }catch{res.writeHead(404);res.end()}
});
server.listen(0,'127.0.0.1',()=>{
  const profile=require('node:fs').mkdtempSync(path.resolve('../../Chrono-releases/edge-'));
  const proc=spawn(browser,['--headless','--disable-gpu','--no-first-run','--user-data-dir='+profile,'--virtual-time-budget=120000','--dump-dom','http://127.0.0.1:'+server.address().port],{windowsHide:true});
  let dom='';
  const life=setTimeout(()=>proc.kill(),30000);
  proc.stdout.on('data',c=>dom+=c);
  proc.on('close',code=>{
    clearTimeout(life);server.close();
    const result=dom.match(/<pre id="test-result">([^<]*)<\/pre>/)?.[1];
    if(!result?.startsWith('PASS'))console.error('browser result:',code,result);
    assert.match(result||'',/^PASS/);
    console.log(result);
  });
});
