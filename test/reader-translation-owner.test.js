'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../public/js/reader.js'), 'utf8');
function region(a,b) {
  const i=src.indexOf(a), j=src.indexOf(b,i);
  assert.ok(i>=0 && j>i); return src.slice(i,j);
}
const code = region('  function applyTranslatedBlob(', '  function makeScratchCanvas(')
  + region('  function enqueuePageTranslation(', '  /** 同一页')
  + `;const finish = finishPageTranslation;
     finishPageTranslation = (task,result) => {
       try { return finish(task,result); } finally { observedFinish(); }
     };
     ({enqueuePageTranslation,evictDecoded})`;
const evict = region('  function slotForPage(', '  function setSlotTranslating(')
  + region('  function evictDecoded(', '  function evictLatePrefetchResult(');
async function check({queued=false, reload=false, unchanged=false, far=false, duplicate=false, valid=false}) {
  const base=new Blob(['original']), ready=new Set(), live=new Map(), marks=[], seams=[], applied=[];
  const controller=new AbortController(), slot={dataset:{},replaceChildren(){}};
  const record=()=>({generation:1,sourceVersion:1,url:'blob:original'});
  let resume, reached, requests=0, finishes=0, secondStarted, releaseSecond;
  const secondWaiting=new Promise(r=>{secondStarted=r;}), secondGate=new Promise(r=>{releaseSecond=r;});
  const gate=new Promise(r=>{resume=r;}), waiting=new Promise(r=>{reached=r;});
  const ctx={observedFinish(){finishes++;},Blob,URLSearchParams, state:{cur:0,mode:'scroll',decoded:new Map([[0,record()]]),dims:new Map(),translationAvailable:true},
    setSlotTranslating:(idx,v)=>marks.push(v), maybeScheduleNeighborSeams:(...a)=>seams.push(a),
    decodedBaseBlobs:new Map([[0,base]]),activeTranslatedBlobs:new Map(),translatedReadyPages:ready,
    pendingTranslationTasks:new Map(), pageTranslationOwners:live,
    signal:controller.signal, imageGeneration:1,imageSourceVersion:1,offline:false,
    setting:{readTranslationEnabled:true,prefetchCount:1},MAX_TRANSLATION_CONCURRENCY:2,activeTranslations:0,
    URL:{createObjectURL:()=> 'blob:translated', revokeObjectURL(){}},readerDecodedRecord:a=>a,mountSlot:i=>applied.push(i),
    retiredObjectUrls:new Set(),completedSeams:new Set(),scrollSlots:[slot],matchesRecordUrl:()=>false,
    blobSha256Hex:async()=>'a'.repeat(64),assertImageActive(){},TRANSLATION_CACHE_TAG:'test',selectedDataSource:()=>'test',
    setTimeout:fn=>{queueMicrotask(fn);return 1;},clearTimeout(){},
    async fetch(url) {
      requests++;
      if(queued && url.includes('/cache?')) return new Response(JSON.stringify({jobId:'ab'.repeat(12)}),{status:202});
      if (requests>(queued?2:1)) {secondStarted();await secondGate;}
      else {reached();await gate;}
      return unchanged?new Response(null,{status:204}):new Response(new Blob(['new']),{headers:{'Content-Type':'image/webp'}});
    }};
  const api=vm.runInNewContext(evict+code,ctx);
  const enqueue=()=>api.enqueuePageTranslation(0,base,1,1,controller.signal);
  enqueue(); await waiting;
  if(duplicate) enqueue();
  if(!valid && !far && !duplicate) {
    api.evictDecoded(0,ctx.state.decoded.get(0));
    if(reload) {ctx.state.decoded.set(0,record());ctx.decodedBaseBlobs.set(0,base);enqueue();await secondWaiting;}
  }
  if(far) ctx.state.cur=8;
  const markCount=marks.length; resume();
  const deadline=Date.now()+2000;
  while (finishes<1 && Date.now()<deadline)
    await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(finishes,1);assert.equal(live.size,reload?1:0);
  const expected=valid || duplicate;
  assert.equal(ready.has(0),expected,`ready state: ${JSON.stringify({queued,reload,unchanged,far,duplicate,valid,marks,requests})}`);
  assert.equal(seams.length,expected?1:0,'seams run only for accepted results');
  assert.equal(applied.length,expected && !unchanged?1:0,'page pixels must belong to the active request');
  if(!valid && !far && !duplicate) assert.equal(marks.length,markCount,'stale request changed the slot');
  if(reload) {
    releaseSecond();
    while (finishes<2 && Date.now()<deadline) await new Promise(r=>setTimeout(r,1));
    assert.equal(finishes,2);assert.equal(live.size,0);assert.equal(ready.has(0),true);
    assert.equal(applied.length,unchanged?0:1);assert.equal(seams.length,1);
  }
  if(duplicate) assert.equal(requests,queued?2:1,'one in-flight request for the same page');
}
// Exercise the actual late-config handler and scheduler. A reader can turn pages
// before the config arrives: decode insertion order no longer reflects visibility.
async function checkLateConfig({disabled=false, destroyed=false, available=true}={}) {
  const ctl=new AbortController(), starts=[], gates=[];
  const decoded=new Map([0,1,2,3].map(i=>[i,new Blob([String(i)])]));
  const ctx={Blob, decodedBaseBlobs:decoded, imageController:ctl, signal:ctl.signal,
    state:{cur:3,decoded,translationAvailable:null,destroyed}, imageGeneration:1,imageSourceVersion:1,
    offline:false, setting:{readTranslationEnabled:!disabled,prefetchCount:3},
    pendingTranslationTasks:new Map(),pageTranslationOwners:new Map(),translatedReadyPages:new Set(),
    MAX_TRANSLATION_CONCURRENCY:2,activeTranslations:0,refreshCompareButton(){},settingsUI:{refresh(){}},
    setSlotTranslating(){},finishPageTranslation(task){ctx.pageTranslationOwners.delete(task.idx);},
    translationConfigPromise:Promise.resolve({translation:{available}}),
    requestTranslationWithCacheProbe({idx}) {
      starts.push(idx);
      return new Promise(resolve=>gates.push(()=>resolve({kind:'skip'})));
    }};
  const queue=region('  function enqueuePageTranslation(', '  /** 同一页');
  const callback=region('    translationConfigPromise.then(', '    // 章节图片已就绪');
  await vm.runInNewContext(queue+callback,ctx);
  if(disabled || destroyed || !available) {
    assert.deepEqual(starts,[]);return;
  }
  assert.deepEqual(starts,[3,2],'current and nearest pages must get the two free slots');
  assert.equal(ctx.pendingTranslationTasks.size,2);
  // Turn back while queued: choose the newly visible page when a slot opens.
  ctx.state.cur=0;
  gates.shift()();await new Promise(setImmediate);
  assert.deepEqual(starts,[3,2,0]);
  gates.shift()();await new Promise(setImmediate);
  assert.deepEqual(starts,[3,2,0,1]);
  gates.splice(0).forEach(release=>release());await new Promise(setImmediate);
  assert.equal(ctx.activeTranslations,0);
  assert.equal(ctx.pendingTranslationTasks.size,0);
  assert.equal(ctx.pageTranslationOwners.size,0);
}
const watchdog=setTimeout(()=>{console.error('translation race fixture did not settle');process.exit(1);},8000);
(async()=>{
  for(const opt of [{},{disabled:true},{destroyed:true},{available:false}]) await checkLateConfig(opt);
  for(const queued of [false,true]) {
    for(const opts of [{},{reload:true},{reload:true,unchanged:true},{far:true},{valid:true},{valid:true,unchanged:true},{duplicate:true}])
      await check({...opts,queued});
  }
  console.log('translation page ownership: PASS');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>clearTimeout(watchdog));
