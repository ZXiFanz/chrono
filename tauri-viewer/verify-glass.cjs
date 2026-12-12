const fs=require("fs"),vm=require("vm"),ts=require("typescript"),assert=require("node:assert/strict");
const src=fs.readFileSync("src/backdrop.ts","utf8"),main=fs.readFileSync("src/main.ts","utf8");
async function verify(){
  const waits=[],calls=[];
  const win={outerPosition:async()=>({x:-1875,y:900}),outerSize:async()=>({width:900,height:700}),scaleFactor:async()=>1.5,
    onScaleChanged:async cb=>{win.change=cb}};
  const ctx=vm.createContext({getCurrentWindow:()=>win,appWindow:win,currentMonitor:async()=>({workArea:{position:{x:-1920,y:0},size:{width:1920,height:1050}}}),
    DIV:8,canvas:{style:{}},cw:240,ch:135,lastRealX:-1875,lastRealY:900,scale:1,positionDirty:false,rememberPosition(){},schedulePresentation(){},
    live:true,paintedFrame:8,pendingFrame:null,liveRequests:0,paintedSinceRequest:0,largestPaintGap:0,paintLatencies:[],waitForFrames:true,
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
  console.log("PASS negative origin, DPI 100/150/100, capture retry backoff, hidden pause");
}
verify().catch(e=>{console.error(e);process.exitCode=1});
