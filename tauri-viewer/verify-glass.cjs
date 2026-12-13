const fs=require("fs"),vm=require("vm"),ts=require("typescript"),assert=require("node:assert/strict");
const src=fs.readFileSync("src/backdrop.ts","utf8"),main=fs.readFileSync("src/main.ts","utf8");
async function verify(){
  const waits=[],calls=[];
  const win={outerPosition:async()=>({x:-1875,y:900}),outerSize:async()=>({width:900,height:700}),scaleFactor:async()=>1.5,
    onScaleChanged:async cb=>{win.change=cb}};
  const ctx=vm.createContext({getCurrentWindow:()=>win,appWindow:win,currentMonitor:async()=>({workArea:{position:{x:-1920,y:0},size:{width:1920,height:1050}}}),
    DIV:8,canvas:{style:{}},cw:240,ch:135,lastRealX:-1875,lastRealY:900,scale:1,positionDirty:false,rememberPosition(){},schedulePresentation(){},
    probeClockOffset:null,probeStages:[],probeGaps:[],measurements:null,live:true,paintedFrame:8,pendingFrame:null,liveRequests:0,paintedSinceRequest:0,largestPaintGap:0,paintLatencies:[],waitForFrames:true,
    liveEpoch:1,stopPending:Promise.resolve(),lastPaintAt:0,retryDelay:500,retryTimer:0,document:{hidden:false},liveEnabled:()=>true,
    reloadBackdropInterval(){},window:{setTimeout:(_,delay)=>waits.push(delay)},invoke:async name=>{calls.push(name);if(name==="backdrop_live_frame")throw Error("capture disconnected")}});
  const run=code=>vm.runInContext(ts.transpile(code,{target:ts.ScriptTarget.ES2022}),ctx);
  run(main.slice(main.indexOf("async function defaultModalPos"),main.indexOf("async function openModal(")));
  let pos=await ctx.defaultModalPos(400,350);
  assert.equal(pos.x,-1150);assert.equal(pos.y,350);
  await run("(async()=>{"+src.slice(src.indexOf("  await appWindow.onScaleChanged"),src.indexOf("  // 位置更新："))+"})()");
  win.change({payload:{scaleFactor:1.5}});assert.equal(ctx.canvas.style.width,"1280.0px");assert.equal(ctx.lastRealX,-1250);
  win.change({payload:{scaleFactor:1}});assert.equal(ctx.canvas.style.height,"1080.0px");assert.equal(ctx.lastRealX,-1875);
  run(src.slice(src.indexOf("function stopLiveStream"),src.indexOf("async function configureDelivery")));
  for(let i=0;i<8;i++){await ctx.receiveLiveFrame(ctx.liveEpoch);await ctx.stopPending;}
  assert.deepEqual(waits,[500,1000,2000,4000,8000,16000,30000,30000]);assert.equal(ctx.paintedFrame,0);
  ctx.document.hidden=true;await ctx.receiveLiveFrame(ctx.liveEpoch);assert.equal(waits.length,8);
  // A same-monitor delivery applies the latest position together with the pixels.
  run(src.slice(src.indexOf("function flushPosition("),src.indexOf("function present(")));
  const positions=[];
  ctx.place=(x,y)=>positions.push([x,y]);
  const packet = new Uint8Array(32);
  const header = new DataView(packet.buffer);
  header.setInt32(8,1,true);header.setInt32(12,1,true);header.setUint32(16,1,true);
  const draws=[];
  Object.assign(ctx,{document:{hidden:false},probeClockOffset:null,directDelivery:true,moving:false,positionDirty:false,
    mon:{x:0,y:0},cw:1,ch:1,ArrayBuffer,invoke:async()=>packet.buffer,paintFrame:()=>draws.push(1)});
  await ctx.receiveLiveFrame(ctx.liveEpoch);
  assert.equal(draws.length,1);assert.equal(ctx.pendingFrame,null);
  ctx.moving=true;await ctx.receiveLiveFrame(ctx.liveEpoch);
  assert.equal(draws.length,2);
  ctx.positionDirty=true;
  ctx.lastRealX=-30;
  ctx.lastRealY=20;
  await ctx.receiveLiveFrame(ctx.liveEpoch);
  assert.equal(draws.length,3);
  assert.equal(ctx.pendingFrame,null);
  assert.equal(ctx.positionDirty,false);
  assert.deepEqual(positions,[[-30,20]]);
  ctx.positionDirty=true;
  header.setInt32(0,-1920,true);
  await ctx.receiveLiveFrame(ctx.liveEpoch);
  assert.equal(ctx.pendingFrame.sequence,1);
  assert.equal(draws.length,3);
  assert.equal(ctx.positionDirty,true);
  assert.equal(positions.length,1);
  let now=0;
  ctx.performance={now:()=>now};
  run(fs.readFileSync("src/paintStats.ts","utf8").replace("export function","function"));
  run(src.slice(src.indexOf("const MAX_SAMPLES"),src.indexOf("let paintLatencies")).replaceAll("export function","function"));
  run("measurements=emptyMetrics()");
  run("measurements").drag.push({at:500,value:1.75});
  run("measurements").stamps.push(10,110,500,520);
  now=1000;
  assert.equal(ctx.takeGlassMetrics().align[0],1.75);
  now=10400;
  const afterRelease=ctx.takeGlassMetrics();
  assert.equal(afterRelease.align[0],1.75);
  assert.equal(afterRelease.maxGap,20);
  assert.equal(afterRelease.intervals.count,1);
  now=10501;
  assert.equal(ctx.takeGlassMetrics().align.length,0);
  ctx.takeGlassMetrics(true,30000);
  run("measurements").drag.push({at:11000,value:2});
  now=39500;
  assert.equal(ctx.takeGlassMetrics(false,30000).align[0],2);
  assert.equal(ctx.takeGlassMetrics(true).align.length,0);
  console.log("PASS drag retention, aligned max gap, 30 second window and reset");
  console.log("PASS immediate delivery, movement and screen boundary scheduling");
  console.log("PASS negative origin, DPI 100/150/100, capture retry backoff, hidden pause");
}
verify().catch(e=>{console.error(e);process.exitCode=1});
