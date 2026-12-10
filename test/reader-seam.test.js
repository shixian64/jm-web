'use strict';
const assert = require('node:assert/strict');
global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
(async () => {
  const { createSeamPatchQueue, parseSeamRectsHeader } = await import('../public/js/reader.js');
  const queue = createSeamPatchQueue();
  let middle = '00000000', release, started;
  const wait = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const read = () => middle;
  const commit = v => { middle = v; };
  const a = queue(1, read, async base => {
    started(); await wait; return 'A' + base.slice(1);
  }, commit);
  await entered;
  const b = queue(1, read, async base => base.slice(0, -1) + 'B', commit);
  // Another page can finish while the middle page is locked.
  let other;
  await queue(2, () => '0', async () => 'C', value => { other = value; });
  assert.equal(other, 'C');
  release(); await Promise.all([a, b]);
  assert.equal(middle, 'A000000B');
  // Eviction/source changes during render must not overwrite the new page.
  await queue(1, read, async () => { middle = 'new'; return 'stale'; }, commit);
  assert.equal(middle, 'new');
  const bad = queue(1, read, async () => { throw Error('decode'); }, commit);
  const next = queue(1, read, async base => base + '!', commit);
  await assert.rejects(bad, /decode/);
  await next; assert.equal(middle, 'new!');
  // Invoke the result handler with a finished seam and two already-translated pages.
  const src = require('fs').readFileSync(require('path').join(__dirname, '../public/js/reader.js'), 'utf8');
  const prepStart = src.indexOf('  async function healWebtoonSeam(');
  const prepEnd = src.indexOf('    const applySeamResult = async', prepStart);
  async function exerciseEdges(fail) {
    const top = {}, bot = {}, opened = [], closed = [], draws = [];
    let peak = 0;
    const heal = require('vm').runInNewContext(src.slice(prepStart, prepEnd) + '} healWebtoonSeam', {
      Promise, Math, decodedBaseBlobs:new Map([[0,top],[1,bot]]),
      state:{dims:new Map([[0,{width:640,height:1701}],[1,{width:640,height:161}]])},
      async createImageBitmap(page,...rect) {
        if (page === bot && fail) throw Error('bad second image');
        const bmp = { close() {closed.push(page);} };
        opened.push(page);peak=Math.max(peak,opened.length-closed.length);
        assert.equal(rect.length,0,'crop only after applying image orientation');return bmp;
      },
      makeScratchCanvas:()=>({ getContext:()=>({
        drawImage:(_img,...args)=>draws.push(args), getImageData:()=>({data:[]}),
      }) }), assertImageActive(){}, seamBandHasInkContrast:()=>false,
    });
    await heal(0,1,1,new AbortController().signal);
    assert.deepEqual(closed,opened,'every decoded edge must close even if the other image fails');
    if(!fail) {
      assert.equal(peak,1);
      assert.deepEqual(draws,[[0,1605,640,96,0,0,640,96],[0,0,640,80,0,96,640,80]]);
    }
  }
  await exerciseEdges(true);
  await exerciseEdges(false);
  const start = src.indexOf('    const applySeamResult = async');
  const end = src.indexOf('\n    };', start);
  assert.ok(start > 0 && end > start);
  const handler = src.slice(start, end + 7) + ';applySeamResult';
  async function copies(header, bitmapWidth = 320) {
    const regions = [], topBase = {}, botBase = {};
    let closed = 0, decoded = 0;
    const apply = require('vm').runInNewContext(handler, {
      Blob, w:320, totalH:192, topHalf:96, topIdx:0, botIdx:1, topBase, botBase,
      topDims:{height:600}, botDims:{height:600}, generation:1, imageGeneration:1, sourceVersion:1, imageSourceVersion:1,
      imageSignal:{aborted:false}, state:{}, setting:{readTranslationEnabled:true}, parseSeamRectsHeader,
      decodedBaseBlobs:new Map([[0,topBase],[1,botBase]]),activeTranslatedBlobs:new Map(),
      createImageBitmap:async()=>{decoded++;return {width:bitmapWidth,height:192,close(){closed++;}};},
      assertImageActive(){}, queueSeamPatch:createSeamPatchQueue(),
      patchPageWithSeamRects:async(base,bmp,rects)=>{regions.push(rects);return base;}, applyTranslatedBlob(){},
    });
    await apply(new Blob(['image']),header);
    assert.equal(closed,decoded);
    return regions;
  }
  assert.deepEqual(await copies(''), []);
  assert.deepEqual(await copies('12oops,80,48,106'), []);
  assert.deepEqual(await copies('12,80,48,106',300), []);
  const valid = [{x0:12,y0:80,x1:48,y1:106}];
  assert.deepEqual(await copies('12,80,48,106'),[valid,valid]);
  console.log('reader seam composition: PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
