'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../public/js/reader.js'), 'utf8');
// Exercise the actual nested request path without booting reader UI or uploading a page.
const part = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const request = part('  async function requestTranslationWithCacheProbe(', '  function makeScratchCanvas(');
const wait = source.includes('  function waitForTranslationDelay(')
  ? part('  function waitForTranslationDelay(', '  function pollTranslationJob(') : '';
const busy = (sec = '2', ms = 2000) => new Response(JSON.stringify({
  error: 'translation_queue_full', retryAfterMs: ms,
}), {status: 429, headers: {'Retry-After': sec}});
const status = n => new Response(null, {status:n});
async function run(sequence, opt = {}) {
  const calls = [], delays = [], blob = new Blob(['fixture']), ctl = new AbortController();
  const ctx = { Blob, URLSearchParams, Date, Math, Number,
    decodedBaseBlobs:new Map([[0,blob]]), translatedReadyPages:new Set(),
    state:{cur:opt.cur || 0,translationAvailable:true}, signal:ctl.signal,
    setting:{readTranslationEnabled:true}, imageGeneration:1, imageSourceVersion:1,
    blobSha256Hex:async ()=>opt.noHash?'':'a'.repeat(64), assertImageActive(){}, selectedDataSource:()=>'test',
    TRANSLATION_CACHE_TAG:'test', pollTranslationJob(){calls.push('poll');},
    clearTimeout(){}, setTimeout(fn,ms){delays.push(ms);queueMicrotask(()=>{
      if(opt.move) ctx.state.cur=1;
      if(opt.abort) ctl.abort();
      fn();
    });return 1;},
    async fetch(url, options) {
      const method=options.method; calls.push(method);
      if(method==='POST') assert.equal(options.body,blob);
      assert.equal(options.signal,ctl.signal);
      const next=sequence.shift();assert.ok(next,'unexpected request');
      return next;
    }
  };
  const fn = vm.runInNewContext(wait+'\n'+request+'\nrequestTranslationWithCacheProbe',ctx);
  const result = await fn({blob,idx:0,generation:1,sourceVersion:1,imageSignal:ctl.signal,seamSplitY:opt.seam || 0});
  return {calls,delays,kind:result.kind};
}
(async()=>{
  const hit=()=>new Response(new Blob(['translated']),{headers:{'Content-Type':'image/webp'}});
  // Both routes use the same site access gate. An expired gate cookie must
  // not turn a cheap cache probe into a rejected full-page upload.
  const denied=await run([new Response('{"needAuth":true}',{status:401}),status(401)]);
  assert.deepEqual(denied.calls,['GET']);assert.equal(denied.kind,'skip');
  const noHash=await run([hit()],{noHash:true});
  assert.deepEqual(noHash.calls,['POST']);assert.equal(noHash.kind,'ready');
  const a=await run([status(404),busy(),hit()]);
  assert.deepEqual(a.calls,['GET','POST','GET']); assert.equal(a.kind,'ready');
  assert.equal(a.delays.length,1);assert.ok(a.delays[0]>=2000 && a.delays[0]<2500);
  const b=await run([status(404),busy(),status(404),busy()]);
  assert.deepEqual(b.calls,['GET','POST','GET','POST']);assert.equal(b.delays.length,1);
  for(const opt of [{move:true},{abort:true},{cur:1},{seam:100}]) {
    const r=await run([status(404),busy()],opt);
    assert.deepEqual(r.calls,['GET','POST']); assert.equal(r.kind,'skip');
  }
  for(const res of [busy('30'),busy('1',20000),busy('bad'),status(504),status(403)]) {
    const r=await run([status(404),res]);assert.equal(r.delays.length,0); assert.equal(r.kind,'skip');
  }
  const queued=await run([status(404),busy(),new Response(JSON.stringify({jobId:'ab'.repeat(12)}),{status:202})]);
  assert.deepEqual(queued.calls,['GET','POST','GET','poll']); assert.equal(queued.kind,'queued');
  console.log('visible translation admission retry: PASS');
})().catch(e=>{console.error(e);process.exitCode=1;});

async function checkAcceptedSlowJob({readyAt=18000, moveAt=Infinity, seam=0, miss=false, evictAt=Infinity}={}) {
  const blob=new Blob(['slow job']), ctl=new AbortController(), polls=[], uploads=[];
  let now=0, owner=true;
  const ctx={Blob, URLSearchParams, Date:{now:()=>now}, state:{cur:0,translationAvailable:true},
    decodedBaseBlobs:new Map([[0,blob]]), translatedReadyPages:new Set(),
    signal:ctl.signal, setting:{readTranslationEnabled:true}, imageGeneration:1, imageSourceVersion:1,
    blobSha256Hex:async ()=>'a'.repeat(64), assertImageActive(){}, selectedDataSource:()=>'test',
    TRANSLATION_CACHE_TAG:'test', clearTimeout(){}, setTimeout(fn,ms){queueMicrotask(()=>{
      now+=ms;if(now>=moveAt)ctx.state.cur=1;if(now>=evictAt)owner=false;fn();
    });return 1;},
    async fetch(url,opts) {
      if(url.startsWith('/api/translation/job?')){
        polls.push(now);
        if(now>=readyAt)return new Response(new Blob(['translated']),{headers:{'Content-Type':'image/webp'}});
      }else if(url.startsWith('/api/translation/cache?')){
        if(miss)return status(404);
      }else if(url.startsWith('/api/translation/page?'))uploads.push(opts.body);
      else throw new Error('unexpected route');
      return new Response(JSON.stringify({jobId:'ab'.repeat(12),pollAfterMs:250}),{status:202});
    }};
  const code=part('  function waitForTranslationDelay(', '  function makeScratchCanvas(');
  const fn=vm.runInNewContext(code+';requestTranslationWithCacheProbe',ctx);
  const accepted=await fn({blob,idx:0,generation:1,sourceVersion:1,imageSignal:ctl.signal,seamSplitY:seam,isWanted:()=>owner});
  assert.equal(accepted.kind,'queued');const final=await accepted.result;
  assert.deepEqual(uploads,miss?[blob]:[]);
  return {final:final.kind,polls};
}
(async()=>{
  for(const miss of [false,true]){
    const r=await checkAcceptedSlowJob({miss});assert.equal(r.final,'ready','accepted visible job must survive 15 seconds');
    assert.ok(r.polls.at(-1)>=18000 && r.polls.at(-1)<=21000);
  }
  for(const opt of [{seam:100},{moveAt:10000},{evictAt:10000},{moveAt:17000}]){
    const r=await checkAcceptedSlowJob(opt);assert.equal(r.final,'skip');assert.ok(r.polls.at(-1)<(opt.evictAt||Math.max(15000,opt.moveAt||0)));
  }
  const stalled=await checkAcceptedSlowJob({readyAt:Infinity});
  const tail=stalled.polls.filter(t=>t>=15000);
  assert.equal(stalled.final,'skip');assert.ok(tail.length>0 && tail.length<=24);
  assert.ok(tail.at(-1)<60000);
  console.log('accepted slow foreground job, cache/POST, navigation, eviction, seams and deadline: PASS');
})().catch(e=>{console.error(e);process.exitCode=1;});
