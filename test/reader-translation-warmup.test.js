'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../public/js/reader.js'), 'utf8');
const warm = src.slice(src.indexOf('  function warmTranslationAhead('), src.indexOf('  function evictDecoded('));
async function check(status, abortOnMiss = false) {
  const calls = [], releases = [], errors = [];
  const controller = new AbortController(), page = new Blob(['warmup fixture']);
  const ctx = {
    state: {cur:0, images: [{}, {}, {}], translationAvailable: true}, setting: {readTranslationEnabled:true},
    offline:false, warmedTranslationPages:new Set(), warmingTranslationPages:new Map(), imageGeneration:1, URLSearchParams,
    getRawBlob:async () => page, isRaw:() => true, blobSha256Hex:async () => 'a'.repeat(64),
    TRANSLATION_CACHE_TAG:'test', selectedDataSource:()=>'test',
    async fetch(url, options) {
      const {pathname, searchParams} = new URL(url, 'https://fixture.invalid');
      calls.push([options.method, pathname, searchParams.get('statusOnly')]);
      if (options.method === 'POST' && options.body !== page) errors.push('wrong upload');
      return {status: options.method === 'GET' ? status : 202, body: {
        async cancel() { releases.push(options.method); if(abortOnMiss) controller.abort(); }
      }};
    }
  };
  vm.runInNewContext(warm+';warmTranslationAhead',ctx)(0,1,1,controller.signal);
  await new Promise(resolve=>setImmediate(resolve));
  const miss = status === 404 && !abortOnMiss;
  const expected = [['GET','/api/translation/cache','1']];
  if (miss) expected.push(['POST','/api/translation/page','1']);
  assert.deepEqual(calls,expected);
  assert.deepEqual(releases,miss?['GET','POST']:['GET']);
  assert.deepEqual(errors,[]);
}
(async()=>{
  for(const s of [200,202,204,404,429,502]) await check(s);
  await check(404,true);
  console.log('translation warmup status-only probe / confirmed misses: PASS');
})().catch(e=>{console.error(e);process.exitCode=1;});

async function staleWarmups() {
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const controllers=[new AbortController(),new AbortController()];
  const raw=new Blob(['page']);let failOld,finishNew,hash='a'.repeat(64),onProbe=()=>{};
  const rawCalls=[],requests=[];
  const ctx={state:{cur:0,images:[{},{},{}],translationAvailable:true},setting:{readTranslationEnabled:true},
    offline:false,warmedTranslationPages:new Set(),warmingTranslationPages:new Map(),imageGeneration:1,URLSearchParams,
    getRawBlob:(idx,gen)=>{rawCalls.push([idx,gen]);return rawCalls.length===1?new Promise((_,reject)=>{failOld=reject;}):
      rawCalls.length===2?new Promise(r=>{finishNew=r;}):Promise.resolve(raw);},
    isRaw:()=>true,blobSha256Hex:async()=>hash,TRANSLATION_CACHE_TAG:'test',selectedDataSource:()=>'test',
    async fetch(url,opts){requests.push(opts.method);if(opts.method==='GET')onProbe();return {status:opts.method==='GET'?404:202};}};
  const run=vm.runInNewContext(warm+';warmTranslationAhead',ctx);
  const start=()=>run(0,1,ctx.imageGeneration,controllers[ctx.imageGeneration-1].signal);
  start();controllers[0].abort();ctx.imageGeneration=2;ctx.warmedTranslationPages.clear();ctx.warmingTranslationPages.clear();start();
  failOld(new Error('old generation aborted'));await tick();start();
  assert.equal(rawCalls.length,2,'an old failure must not release the new warmup');
  finishNew(raw);await tick();assert.deepEqual(requests,['GET','POST']);
  ctx.warmedTranslationPages.clear();requests.length=0;
  onProbe=()=>{ctx.state.cur=2;};start();await tick();
  assert.deepEqual(requests,['GET'],'do not upload a stale speculative page after navigating');
  ctx.state.cur=0;onProbe=()=>{};requests.length=0;start();await tick();
  assert.deepEqual(requests,['GET','POST'],'returning to the old window can warm a skipped target');
  ctx.warmedTranslationPages.clear();hash='';requests.length=0;start();await tick();
  assert.deepEqual(requests,[],'without a digest speculative upload cannot establish a cache miss');
}
staleWarmups().then(()=>console.log('translation warmup ownership / stale window / missing digest: PASS'))
  .catch(e=>{console.error(e);process.exitCode=1;});

async function checkSharedPageDigest() {
  global.localStorage = { getItem:()=>null, setItem(){}, removeItem(){} };
  const { blobSha256Hex } = await import('../public/js/reader.js');
  class MeasuredBlob extends Blob {
    reads = 0;
    async arrayBuffer() {
      this.reads++;
      if (this.failOnce) { this.failOnce=false; throw Error('temporary read failure'); }
      return super.arrayBuffer();
    }
  }
  const blob=new MeasuredBlob(['abc']);
  const expected=require('node:crypto').createHash('sha256').update('abc').digest('hex');
  assert.deepEqual(await Promise.all([blobSha256Hex(blob),blobSha256Hex(blob)]),[expected,expected]);
  assert.equal(await blobSha256Hex(blob),expected);
  assert.equal(blob.reads,1,'overlapping and sequential readers share one immutable payload digest');
  // Drive both real request paths, returning the same Blob from the raw LRU as the reader does.
  const page=new MeasuredBlob(['abc']), ctl=new AbortController(), queries=[];
  const ctx={Blob,URLSearchParams,offline:false,state:{cur:0,images:[{},{},{}],translationAvailable:true},
    setting:{readTranslationEnabled:true},imageGeneration:1,imageSourceVersion:1,signal:ctl.signal,
    warmedTranslationPages:new Set(),warmingTranslationPages:new Map(),decodedBaseBlobs:new Map([[2,page]]),
    translatedReadyPages:new Set(),getRawBlob:async()=>page,isRaw:()=>true,blobSha256Hex,
    TRANSLATION_CACHE_TAG:'test',selectedDataSource:()=>'test',assertImageActive(){},
    async fetch(url,opts){
      assert.equal(opts.method,'GET');
      const q=new URL(url,'https://fixture.invalid').searchParams;
      queries.push([q.get('statusOnly'),q.get('sourceSha256')]);
      return new Response(null,{status:204});
    }};
  const request=src.slice(src.indexOf('  async function requestTranslationWithCacheProbe('),src.indexOf('  function makeScratchCanvas('));
  const api=vm.runInNewContext(warm+request+';({warmTranslationAhead,requestTranslationWithCacheProbe})',ctx);
  api.warmTranslationAhead(0,1,1,ctl.signal);
  const deadline=Date.now()+2000;
  while(!ctx.warmedTranslationPages.has(2) && Date.now()<deadline) await new Promise(r=>setTimeout(r,1));
  assert.ok(ctx.warmedTranslationPages.has(2));ctx.state.cur=2;
  const hit=await api.requestTranslationWithCacheProbe({blob:page,idx:2,generation:1,sourceVersion:1,imageSignal:ctl.signal});
  assert.equal(hit.kind,'unchanged');assert.deepEqual(queries,[['1',expected],[null,expected]]);assert.equal(page.reads,1);
  const other=new MeasuredBlob(['abd']);assert.notEqual(await blobSha256Hex(other),expected);assert.equal(other.reads,1);
  const retry=new MeasuredBlob(['abc']);retry.failOnce=true;
  assert.equal(await blobSha256Hex(retry),'');assert.equal(await blobSha256Hex(retry),expected);assert.equal(retry.reads,2);
}
checkSharedPageDigest().then(()=>console.log('shared immutable page digest / retry: PASS'))
  .catch(e=>{console.error(e);process.exitCode=1;});
