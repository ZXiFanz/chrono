const fs=require("fs"),vm=require("vm"),ts=require("typescript"),assert=require("assert/strict");
const src=fs.readFileSync("src/main.ts","utf8");
const code=ts.transpile(src.slice(src.indexOf("let loadSeq ="),src.indexOf("function showTodayBtn")), {target:ts.ScriptTarget.ES2022});
async function check(){
let calls=[],timers=[],status=[],paused=true,reason="PAUSED_NO_DATABASE";
function boot(){
const ctx=vm.createContext({performance,noteQuery:()=>{},pendingLoads:0,hourBuckets:()=>Array(24).fill(0),dayBuckets:()=>[],RECORDING:true,dbHealTried:false,trendSeq:0,trendCache:new Map([["a",1]]),state:{view:"day",date:new Date(),rows:[1],activeDetail:"a"},rangeFor:(_,d)=>[d,new Date(+d+86400000)],toISO:d=>d.toISOString(),invoke:async k=>{calls.push(k);if(k==="load_usage_summaries")throw reason;if(k==="recording_get")return !paused;},window:{setTimeout:f=>timers.push(f)},$:()=>({classList:{toggle(){}}}),showError:m=>status.push(m)});
for(let k of ["showTodayBtn","clearTrendView","hideTip","hideError","renderStats","renderChart","renderList","formatDateLabel","formatDateSub"])ctx[k]=()=>{};
vm.runInContext(code,ctx);return ctx;
}
let app=boot();await app.load(true);assert.equal(app.state.rows.length,0);assert.equal(app.trendCache.size,0);assert.equal(app.RECORDING,false);
app.state.date=new Date(2026,11,10);await app.load();await app.load(true);app=boot();await app.load();assert.equal(calls.includes("tracker_start"),false);
reason="no such table";await app.load();assert.equal(calls.includes("tracker_start"),false);
paused=false;reason="unable to open database file";await app.load(true);assert.equal(calls.filter(k=>k==="tracker_start").length,1);
paused=true;reason="PAUSED_NO_DATABASE";assert.equal(timers.length,1);timers.shift()();await new Promise(r=>setImmediate(r));assert.equal(calls.filter(k=>k==="tracker_start").length,1);
paused=false;reason="unable to open database file";app=boot();await app.load(true);await app.load();assert.equal(calls.filter(k=>k==="tracker_start").length,2);
console.log("PASS paused, stale rows, date, forced refresh, reopen, missing table, resume, delayed retry, fresh install");
}
check().catch(e=>{console.error(e);process.exitCode=1});
