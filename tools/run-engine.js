/* Runs one copy of engine.js on one burst, exactly as the app would.
   node run-engine.js <engine.js> <burst folder> <maxSide> <out prefix>
   Writes <out prefix>.png and <out prefix>.json (time, log, selection, reference). */
'use strict';
const fs = require('fs');
const vm = require('vm');
const { loadCv, burstPhotos, decodeLikeApp, writeRGBA } = require('./lib');

async function main() {
  const [enginePath, burst, maxSideArg, outPrefix] = process.argv.slice(2);
  const maxSide = +maxSideArg || 3000;
  // each engine version runs in its own process, so two versions never share state
  const mod = { exports: {} };
  const wrap = vm.runInThisContext('(function (module, exports) {' + fs.readFileSync(enginePath, 'utf8') + '\n})', { filename: enginePath });
  wrap.call({}, mod, mod.exports);
  const engine = mod.exports;
  if (!engine || typeof engine.stackFrames !== 'function') throw new Error(`${enginePath} does not export stackFrames`);

  const cv = await loadCv();
  const photos = burstPhotos(burst);
  const frames = [];
  for (const p of photos) frames.push(await decodeLikeApp(p, maxSide));
  let selection = null;
  const t0 = Date.now();
  // ENGINE_OPTS: extra engine options as JSON (compare.js sets it for a SPEC like engine.js+tame)
  const extra = process.env.ENGINE_OPTS ? JSON.parse(process.env.ENGINE_OPTS) : {};
  const out = await engine.stackFrames(cv, frames, Object.assign({ maxSide, onSelection: s => { selection = s; } }, extra));
  const secs = (Date.now() - t0) / 1000;
  await writeRGBA(outPrefix + '.png', out);
  // the base photo the engine ended on (it can change after the first "reference photo" line:
  // the plan or the rehearsal may pick another); older engines only say it in the log
  const refLine = (out.log || []).find(l => /reference photo \d+/.test(l)) || '';
  const ref = out.ref || +((refLine.match(/reference photo (\d+)/) || [])[1] || 0);
  fs.writeFileSync(outPrefix + '.json', JSON.stringify({
    photos: photos.map(p => require('path').basename(p)), secs, width: out.width, height: out.height,
    ref, selection, log: out.log || []
  }, null, 1));
}

main().catch(e => {
  console.error(typeof e === 'number' ? `OpenCV error ${e}` : (e && e.stack) || String(e));
  process.exit(1);
});
