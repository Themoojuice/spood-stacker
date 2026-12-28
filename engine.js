/* Salticid stacker engine — browser/Node port of stacker.py (OpenCV.js).
   stackFrames(cv, frames, opts) -> {data: Uint8ClampedArray (RGBA), width, height, log, ref}
   frames: [{data: Uint8ClampedArray RGBA, width, height, taken?, srcPixels?}] - or, instead of
           data, read(): async, returns the RGBA pixels (width x height); called once, when
           the engine reaches that photo - or file: a File the host's decodeImage(file, w, h)
           opens (helpers can open it too).
           taken: optional capture time in ms (EXIF or file name); a photo taken
           well apart from the rest is never the reference, but is otherwise judged
           like any other: used wherever it matches.
   opts: maxSide, onProgress(p, stage), onLog(msg), onSelection({used, left}),
         store: where big images are parked (see MEM_STORE); stripRows: merge in strips;
         pool: {size, limits, run(task, args, onProgress)} - helpers that run `tasks` side by
         side (only used when the store is shareable);
         tame: wet or shiny subject - relight each photo to the reference's lighting, look past
         glare when judging movement, keep photos whose features line up well even when the
         fine-tune disagrees, and prefer a photo without glare where another has it (see
         tameShine).
         eggs: backlit translucent eggs - take the lamp's colour out, set white and black
         points from the picture, and add local contrast through the milky veil, the same
         way on every stack (see eggPrep).
         onPeek(name, data) - optional, for the "watch the maths" view: small, read-only previews of
         each stage as it happens ('photo', 'order', 'features', 'match', 'aligned', 'flow',
         'winners', 'box', 'strip'; see peekThumb and the calls in run()). Off: nothing extra is
         computed. Never changes the result.
         onDebug(name, data) - optional, for the test tools: 'lined' / 'flowed' (the lined-up
         photos before / after local correction, plus trust maps), 'weights' (each used
         photo's share of the stack, half size), 'merged' (photos merged per spot), 'usable'
         (where each photo may contribute, half size), 'shine' (opts.tame: glare maps), 'lines'
         (where each photo's moved antennae/legs were left out: its weight multiplier, half size).
         noLines: skip the moving antennae and legs step (movedLines), for tests.
         noRehearse: skip the rehearsal that chooses a pair's base photo (the first guess stays), for tests.
         ref: 1-based number of the photo to use as the reference (the base the others are fitted
         to), instead of the engine's own choice. The reference's own pixels are never refused,
         so this is the photo whose sharp part is kept whole (say, the one with the eyes sharp).
   ref: 1-based number of the reference photo (the stack has its geometry and EXIF).  */
(function spoodEngine(root) {
  'use strict';

  /* Which engine this is: a fingerprint of its own code. The coordinator and its helpers each load
     this file, and right after an app update one could get the old copy from the cache and the
     other the new one, handing each other work the other version doesn't do the same way. They
     compare fingerprints before any stacking (worker.js). */
  const ID = (() => { const t = String(spoodEngine); let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193); return (h >>> 0).toString(16) + '-' + t.length; })();

  const tick = () => new Promise(r => setTimeout(r, 0));

  function stackFrames(cv, frames, opts = {}) {
    return run(cv, frames, opts);
  }

  /* ---------- memory: how big a stack fits ----------
     OpenCV.js keeps everything in one WebAssembly heap with a hard ceiling (4 GiB in the build the
     app loads, 2 GiB in its fallback), however much memory the phone has. Big per-photo images
     wait outside it (park/unpark), full-size steps work in bands and the merge a strip of rows at
     a time, so what is left grows slowly with the working size and the number of photos. The
     figures are measured peaks in MiB (tools/memprobe.js, exact-growth build): 26 x 12 MP and
     10 x 12 MP (4000 x 3000), 26 x 50 MP (8160 x 6120). */
  const HEAP_CAP_MIB = 2047;
  const STRIP_CTX = 512;                                  // rows of context a strip carries (256 each side)
  const STRIP_JS_MIB = 512;                               // the merge's own (JS) buffers for one strip, at most
  /** Each stage's share of the run time, from measured costs (seconds per photo on a slow
      2-core machine with the SIMD build; mp = megapixels): at(stage, fraction done) -> 0..1. */
  /** m: the photos expected to go on past the plan (the line-up's fine-tune and everything after it) */
  function progressPlan(n, W, H, stripRows, pool, m = n) {
    const mp = W * H / 1e6, strips = stripRows ? stripRows / Math.max(1, stripRows - STRIP_CTX) : 1;
    // with helpers, a step that runs k at a time takes about 1 / (1 + 0.65 (k - 1)) as long
    const k = name => pool ? Math.max(1, Math.min(pool.size, (pool.limits && pool.limits[name]) || pool.size)) : 1;
    const cores = pool && pool.cores ? pool.cores : Infinity;     // more helpers than cores don't add speed
    const par = (name, tasks) => 1 + 0.65 * (Math.min(k(name), tasks, cores) - 1);
    // the line-up: features, then the chain of matches with the fine-tune's half-size stage, for
    // every photo; then the fine-tune's last stage (tune), only for the photos the plan keeps, side by side
    const alignPar = pool ? 1 / (0.22 / par('features', n) + 0.78 / Math.min(1.6, par('chain', 2))) : 1;
    const cost = [
      ['read', n * 0.03 * mp], ['order', n * 0.05], ['align', (n - 1) * 0.72 / alignPar], ['tune', (m - 1) * 0.58 / par('tune', m)],
      ['warp', (m - 1) * 0.07 * mp / par('warp', m)], ['prep', m * 0.012 * mp], ['flow', (m - 1) * (0.55 + 0.13 * mp) / par('flow', m)],
      ['select', m * (0.25 + 0.036 * mp) / par('select', m)],
      ['lines', m * 0.5 + 0.004 * mp * m],
      ['merge', m * 0.165 * mp * strips / par('strip', stripRows ? Math.ceil(H / Math.max(1, stripRows - STRIP_CTX)) : 1)]];
    const total = cost.reduce((a, c) => a + c[1], 0), span = {};
    let acc = 0;
    for (const [k, c] of cost) { span[k] = [acc / total, (acc + c) / total]; acc += c; }
    return (k, f) => { const [a, b] = span[k]; return a + (b - a) * Math.min(1, Math.max(0, f)); };
  }
  /** Peak heap need in MiB, before the merge, for n photos at W x H. */
  function stagesNeedMiB(n, W, H) {
    const mp = W * H / 1e6, px = mp * 0.954, g = Math.min(1, mp / 1.92);   // px: MiB per byte a pixel
    const read = 34 + 2 * n * g + 7.9 * px;               // 26 x 12 MP: 176, 10 x 12 MP: 144, 26 x 50 MP: 464
    const align = 160 + 3 * n * g + 4 * px;               // features and fine-tune at <= 1600 px, the warp
    const flow = 18 + 2 * n * g + 17.65 * px;             // 26 x 12 MP: 272, 10 x 12 MP: 240, 26 x 50 MP: 912
    return Math.max(read, align, flow);
  }
  /** Peak heap need of the merge with strips of `rows` rows (context included). */
  function mergeNeedMiB(n, W, H, rows) {
    return 30 + (1.32 * n + 36.2) * W * Math.min(H, rows) / 1048576;   // 26 x 12 MP, 1792 rows: 512; 10 x 12 MP: 368
  }
  /** Strip height for the merge: as tall as fits within what the earlier stages need anyway (and
      a little more), with the merge's own buffers kept to STRIP_JS_MIB; taller strips repeat less
      context work. null = merge the whole frame at once. */
  function stripRowsFor(n, W, H, roomMiB) {
    const jsRows = Math.max(1024, Math.floor(STRIP_JS_MIB * 1048576 / (63 * W)));
    if (H <= jsRows && mergeNeedMiB(n, W, H, H) <= roomMiB) return null;
    for (let r = Math.floor(Math.min(H + STRIP_CTX, jsRows, 6144) / 64) * 64; r >= 1024; r -= 64) if (mergeNeedMiB(n, W, H, r) <= roomMiB) return r;
    return 1024;
  }
  /** Peak heap need in MiB for n photos at W x H (6% allowed for allocator slack), with the
      strip height it implies. budgetMiB caps the room given to the merge. */
  function heapNeedMiB(n, W, H, budgetMiB = Infinity) {
    const stages = stagesNeedMiB(n, W, H);
    const room = Math.min(Math.max(stages, 560), budgetMiB / 1.06);
    const stripRows = stripRowsFor(n, W, H, room);
    const need = Math.max(stages, mergeNeedMiB(n, W, H, stripRows || H));
    return { need: need * 1.06, stripRows };
  }
  /** How big the scratch file grows (MiB) for n photos at W x H: every photo's lined-up copy,
      its grey, mask and maps stay parked until the merge. Measured 8.25 bytes a pixel a photo
      (12 MP: about 95 MiB a photo); this allows 9, plus a fixed margin. */
  function scratchNeedMiB(n, W, H) { return Math.ceil(n * W * H * 9 / 1048576) + 96; }
  /** The working size (long side) to stack at: the photos' own size, or opts.maxSide if
      smaller, stepped down until the memory need fits. native: [{width, height}].
      opts.lowMemory: a phone with 4 GB or less. opts.heapCapMiB: the OpenCV.js build's ceiling. */
  function planSize(native, opts = {}) {
    const n = native.length;
    const nativeSide = Math.max(...native.map(d => Math.max(d.width, d.height)));
    const budget = Math.min((opts.heapCapMiB || HEAP_CAP_MIB) * 0.9, opts.lowMemory ? 640 : 1400);
    const dims = side => {
      let W = 0, H = 0;
      for (const d of native) { const s = Math.min(1, side / Math.max(d.width, d.height)); W = Math.max(W, Math.round(d.width * s)); H = Math.max(H, Math.round(d.height * s)); }
      return [W, H];
    };
    const want = Math.min(nativeSide, opts.maxSide || Infinity);
    let side = want, [W, H] = dims(side), est = heapNeedMiB(n, W, H, budget);
    while (est.need > budget && side > 1200) {
      side = Math.max(1200, Math.floor(side * 0.94));
      [W, H] = dims(side); est = heapNeedMiB(n, W, H, budget);
    }
    const plan = { side, width: W, height: H, nativeSide, wanted: want, shrunk: side < want, stripRows: est.stripRows,
      needMiB: Math.round(est.need), budgetMiB: Math.round(budget), helpers: 0, limits: null };
    if (opts.helpers) Object.assign(plan, helperPlan(n, W, H, opts.helpers, opts.lowMemory ? 600 : 1600));
    return plan;
  }
  /** With k helpers sharing budgetMiB between them: how many may run each kind of step at once,
      and the strip height that finishes the merge soonest (each strip carries 512 rows of
      context, so more, thinner strips cost more work in all). */
  function helperPlan(n, W, H, k, budgetMiB) {
    const px = W * H / 1e6 * 0.954;
    const need = { flow: 18 + 20.7 * px, warp: 30 + 4 * px, texture: 20 + 2 * px };
    const stripNeed = rows => mergeNeedMiB(n, W, H, rows) + 63 * W * Math.min(H, rows) / 1048576;
    const limits = {};
    for (const t in need) limits[t] = Math.max(1, Math.min(k, Math.floor(budgetMiB / need[t])));
    let best = null;
    for (let kk = 1; kk <= k; kk++) for (let m = 1; m <= 8; m++) {
      const core = Math.max(2 * STRIP_CF + 64, Math.ceil(H / (kk * m) / 64) * 64), rows = core + 2 * STRIP_OV;
      if (kk * stripNeed(rows) > budgetMiB) continue;
      const strips = Math.ceil(H / core), time = Math.ceil(strips / kk) * Math.min(H, rows);
      if (!best || time < best.time - 1) best = { time, rows, kk };
    }
    if (!best || best.time >= H) return { helpers: k, limits: Object.assign(limits, { strip: 1, noise: 1 }), stripRows: null };   // whole frame here
    limits.strip = best.kk; limits.noise = Math.max(1, Math.min(k, Math.floor(budgetMiB / (stripNeed(best.rows) * 0.6))));
    return { helpers: k, limits, stripRows: best.rows };
  }

  async function run(cv, frames, opts) {
    const progress = opts.onProgress || (() => {});
    const log = [];
    const say = m => { log.push(m); if (opts.onLog) opts.onLog(m); };
    const maxSide = opts.maxSide || 3000;
    // the final unsharp mask: 0.35 unless the caller (the app) sharpens the result itself
    const SHARPEN = opts.sharpen === undefined ? 0.35 : +opts.sharpen || 0;
    STORE = opts.store || MEM_STORE;
    const n = frames.length;
    if (n < 2) throw new Error('Add at least 2 photos of the same subject.');
    const trash = [];
    const hold = m => { trash.push(m); return m; };
    const free = (...ms) => ms.forEach(m => { if (m && !m.isDeleted()) m.delete(); });
    const sz = (w, h) => new cv.Size(w, h);
    // helper workers (each with its own OpenCV) that run the heavy per-photo and per-strip steps
    // side by side; without them (or when a parked image isn't where they can reach it) the same
    // steps run here one after another, with the same result
    const pool = opts.pool && opts.pool.size > 0 && STORE.shareable ? opts.pool : null;
    const runId = Math.random().toString(36).slice(2);
    const each = (name, list, onDone, onPart, keep) => runTasks(cv, pool, name, list, onDone, onPart, null, keep);
    // "watch the maths": small previews of each stage, only when someone is watching
    const peek = opts.onPeek ? (name, d) => { try { opts.onPeek(name, d); } catch (e) { /* a view's problem, not the stack's */ } } : null;

    // ---------- 1. load: RGBA -> RGB float-free 8-bit, common size ----------
    let W = 0, H = 0;
    for (const f of frames) {
      const s = Math.min(1, maxSide / Math.max(f.width, f.height));
      W = Math.max(W, Math.round(f.width * s)); H = Math.max(H, Math.round(f.height * s));
    }
    // the full-size grey is needed only here, for two numbers per photo; everything
    // before the warp works at <= 1600 px, so only that copy is kept, as 8-bit
    const pre = Math.min(1, 1600 / Math.max(W, H));
    // the progress bar moves by each stage's share of the time it takes, so it (and the time
    // left the app shows) runs evenly
    // until the plan has chosen, the bar expects it to keep about 6 + 15% of the photos (9 of 25,
    // 7 of 10, as on the test bursts); afterwards it follows the photos really kept
    const keepGuess = !opts.noPlan && n > 2 ? Math.min(n, Math.round(6 + 0.15 * n)) : n;
    let at = progressPlan(n, W, H, opts.stripRows && H > opts.stripRows ? opts.stripRows : 0, opts.pool && opts.pool.size > 0 && STORE.shareable ? opts.pool : null, keepGuess);
    const cy0 = Math.floor(H * .3), cy1 = Math.floor(H * .7), cx0 = Math.floor(W * .3), cx1 = Math.floor(W * .7);
    const rgb = [], gray = [], centreFocus = new Array(n), repeatS = new Array(n);
    // small float copies for the focus order (512 x 384) and the clamp test (~200 px), made from
    // the float grey as before; the <= 1600 px grey itself is kept 8-bit
    const ordSmall = [], clampSmall = [];
    const cf = Math.min(1, 200 / Math.max(W, H)), cw = Math.max(8, Math.round(W * cf)), ch = Math.max(8, Math.round(H * cf));
    // each photo read (decoded only now if it came as a file), turned RGB and parked, and its
    // small copies made: side by side when there are helpers and the photos are files they can open
    const rjobs = frames.map((f, i) => ({ fw: f.width, fh: f.height, file: f.file, W, H, pre, cw, ch, centre: [cx0, cy0, cx1, cy1], dst: parkEmpty(H, W, cv.CV_8UC3, 3), i, peek: !!peek }));
    const byHelpers = pool && frames.every(f => f.file);
    const rres = await runTasks(cv, byHelpers ? pool : null, 'read', rjobs, (k, r, i) => {
      progress(at('read', k / n), 'Reading photos');
      if (peek && r && r.thumb) { peek('photo', { i, n, W, H, thumb: r.thumb, focus: r.focusThumb, focusLog: r.focusLog || null, centreFocus: r.centreFocus, taken: frames[i].taken == null ? null : frames[i].taken }); r.thumb = r.focusThumb = null; }
    }, () => {},
      async (a, i) => { if (!byHelpers && !a.file) { const f = frames[i]; a.data = f.read ? await f.read() : f.data; f.data = null; } });
    rres.forEach((r, i) => {
      rgb.push(rjobs[i].dst); centreFocus[i] = r.centreFocus; repeatS[i] = r.repeatS;
      ordSmall.push(cv.matFromArray(384, 512, cv.CV_32F, r.ord)); clampSmall.push(cv.matFromArray(ch, cw, cv.CV_32F, r.clamp));
      gray.push(cv.matFromArray(r.gray.rows, r.gray.cols, cv.CV_8U, r.gray.data));
    });
    rres.length = 0;
    say(`${n} photos, working size ${W}×${H}`);

    // ---------- 2. masks, order, reference ----------
    const masks = vignetteMasks(cv, clampSmall, W, H); // one shared mask, not one copy per photo
    if (opts.onDebug) opts.onDebug('masks', { width: W, height: H, masks: masks.map(m => Uint8Array.from(m.data)) });
    const ordInfo = peek ? {} : null;
    const order = orderFrames(cv, ordSmall, ordInfo);
    ordSmall.forEach(m => m.delete()); clampSmall.forEach(m => m.delete());
    const moment = moments(frames);
    if (moment.split) say(`taken at ${moment.groups} different moments (more than ${MOMENT_GAP / 1000} s apart)`);
    let ref = 0, best = -1;
    for (let i = 0; i < n; i++) {
      if (moment.apart[i]) continue;                   // the reference comes from the main burst
      const v = centreFocus[i];
      if (v > best) { best = v; ref = i; }
    }
    const refAsked = Number.isInteger(opts.ref) && opts.ref >= 1 && opts.ref <= n;
    if (refAsked) ref = opts.ref - 1;
    const refPos = order.indexOf(ref);
    const repeating = repeatS.some(v => v > REPEAT);
    const big = Math.max(W, H);
    if (repeating) say('repeating texture in view (a mesh?): lined up from features only');
    say(`focus order ${order.map(o => o + 1).join(' ')}, reference photo ${ref + 1}${refAsked ? ' (as asked)' : ''}`);
    if (peek) peek('order', { order, ref, C: ordInfo.C || null, fiedler: ordInfo.fiedler || null, centreFocus: centreFocus.slice(), alignEnd: at('align', 1) });
    progress(at('order', 1), 'Working out focus order');
    await tick();

    // ---------- 3. global alignment ----------
    // Each photo's features first (side by side when there are helpers), then the line-ups: a
    // chain from the reference towards each end of the focus order, the two chains side by side.
    const srcPx = frames.map(f => f.srcPixels || f.width * f.height);
    const maskP = park(cv, masks[0].clone());            // the clamp mask (the same for every photo)
    // shiny subjects: local contrast evened out first, so detail in shade and beside glare is
    // found and matched as readily as detail in the light (about twice the matches)
    if (opts.tame) for (const g of gray) { const c = new cv.CLAHE(2.0, new cv.Size(8, 8)); c.apply(g, g); c.delete(); }
    const gd = gray.map(g => ({ data: new Uint8Array(g.data), rows: g.rows, cols: g.cols }));
    gray.forEach(g => g.delete());
    const fts = await each('features', gd.map(g => ({ g, mask: maskP, pre, peek: !!peek })), k => progress(at('align', 0.2 * k / n), 'Lining up photos'));
    if (peek) peek('features', { pts: fts.map((f, i) => peekPoints(f.pts, gd[i].cols, gd[i].rows, 400)), counts: fts.map(f => f.n),
      kp: fts.map((f, i) => peekKeys(f, gd[i].cols, gd[i].rows, 400)) });
    for (const f of fts) { delete f.sz; delete f.ang; delete f.resp; }
    // The fine-tune (eccRefine) is most of the line-up's time. Wherever the matched features can be
    // trusted, only its half-size stage runs in the chain (the plan's maps need no more, and the plan
    // then picks what it picked with the whole fine-tune); its working-size stage waits for the plan
    // and runs only for the photos kept, side by side. On dense25 (9 of 25 kept) 86 s -> 72 s.
    // opts.noDefer: the old order (every photo fine-tuned in the chain). opts.deferAll: no fine-tune
    // at all before the plan (59 s there, but the plan's picks then shift on near ties: -0.25 to
    // +0.36 dB against the synthetic truth)
    const defer = opts.noDefer ? false : opts.deferAll ? 'all' : 'half';
    const chainArgs = [-1, 1].map(dir => ({ dir, order, ref, refPos, grays: gd, feats: fts, mask: maskP, repeating, big, pre, peek: !!peek, defer }));
    const lens = [refPos, n - 1 - refPos], part = [0, 0];
    const cres = await each('chain', chainArgs, () => {}, (c, f) => { part[c] = f * lens[c]; progress(at('align', 0.2 + 0.8 * (part[0] + part[1]) / Math.max(1, n - 1)), 'Lining up photos'); });
    const Hs = new Array(n); Hs[ref] = eye3();
    const inl = new Array(n).fill(9999), eccOk = new Array(n).fill(true), rough = new Array(n).fill(false);
    const pairsOf = new Array(n).fill(null), later = new Array(n).fill(false);    // matched features (reference coordinates); fine-tune still to do
    const halfDone = new Array(n).fill(false);                                     // its half-size stage done in the chain (eccHalf)
    for (const r of cres) { for (const [i, h, nI, ok, rg, pr, lt, hf] of r.done) { Hs[i] = h; inl[i] = nI; eccOk[i] = ok; rough[i] = !!rg; pairsOf[i] = pr || null; later[i] = !!lt; halfDone[i] = !!hf; } r.logs.forEach(say); }
    const ref0 = ref;                     // the chain's reference: every line-up so far is onto it
    let rebaseTo = -1;                    // the plan's new reference, if it moves it (re-based after the fine-tune)
    if (peek) for (const r of cres) for (const m of r.peeks || []) peek('match', Object.assign({ W, H }, m));
    fts.length = 0;

    // ---------- 3a. the plan: the reference and the photos to use (see planChoose) ----------
    const keep = new Array(n).fill(true), why = new Array(n).fill('');
    // (a) photos that could not be lined up
    for (let i = 0; i < n; i++) if (i !== ref && inl[i] < 15 && !eccOk[i]) { keep[i] = false; why[i] = 'could not be lined up with the others'; }
    if (!opts.noPlan && n > 2) {
      const ps = Math.min(1, PLAN_SIDE / Math.max(W, H)), pw = Math.max(16, Math.round(W * ps)), ph = Math.max(16, Math.round(H * ps));
      const cand = [...Array(n).keys()].filter(i => keep[i]);
      const pres = await each('plan', cand.map(i => ({ g: gd[i], Hm: Hs[i], W, H, pw, ph, pre, mask: maskP })));
      const P = new Array(n).fill(null); cand.forEach((i, k) => { P[i] = pres[k]; });
      pres.length = 0;
      const ch = planChoose(cv, P, pw, ph, centreFocus, moment.apart, !!opts.keepAll, srcPx, ref);
      P.length = 0;
      if (opts.onDebug) opts.onDebug('plan', { ref0: ref, ref: ch.ref, score: ch.score.slice(), A: ch.A.map(r => Array.from(r)), use: ch.use.slice(), left: ch.left.slice(), gains: ch.gains.slice(), kept: ch.kept });
      if (ch.ref >= 0 && ch.ref !== ref && !refAsked) {
        // every line-up re-based on the new reference (each was fine-tuned against the old one);
        // with the fine-tune waiting for the plan, that happens once it is done (3a'')
        if (defer) rebaseTo = ch.ref;
        else {
          const Hi = inv3(Hs[ch.ref]);
          for (let i = 0; i < n; i++) Hs[i] = i === ch.ref ? eye3() : mul3(Hi, Hs[i]);
        }
        inl[ref] = inl[ch.ref]; inl[ch.ref] = 9999; eccOk[ref] = eccOk[ch.ref]; eccOk[ch.ref] = true; rough[ref] = rough[ch.ref]; rough[ch.ref] = false;
        say(`reference photo ${ch.ref + 1}: it and the photos that agree with it keep the most sharp detail (${Math.round(ch.score[ch.ref] * 100)}% against ${Math.round(ch.score[ref] * 100)}% with photo ${ref + 1}, the sharpest in the centre)`);
        ref = ch.ref;
      }
      for (const l of ch.left) { keep[l.i] = false; why[l.i] = l.why; }
      if (ch.left.length) say(`plan: using ${ch.use.length} of ${cand.length} photos (${ch.use.map(i => i + 1).join(' ')}), chosen before the full-size work`);
    }
    { // the bar from here on follows the photos still in play (it carries on from where it is)
      const nLive = keep.filter(Boolean).length;
      if (nLive !== keepGuess) {
        const done = at('align', 1), at2 = progressPlan(nLive, W, H, opts.stripRows && H > opts.stripRows ? opts.stripRows : 0, pool), base = at2('align', 1);
        at = (k, f) => k === 'read' || k === 'order' || k === 'align' ? (k === 'align' ? done : at2(k, f)) : done + (1 - done) * (at2(k, f) - base) / Math.max(1e-9, 1 - base);
      }
    }
    // ---------- 3a''. the fine-tune, for the photos still in play only (side by side) ----------
    // (against the chain's reference, as the chain would have, then re-based if the plan moved the
    // reference: the same line-ups as fine-tuning every photo in the chain, for the kept ones)
    if (defer) {
      const jobs = [];
      for (let i = 0; i < n; i++) if (i !== ref0 && later[i] && (keep[i] || i === rebaseTo)) jobs.push(i);
      if (jobs.length) {
        const rs = await each('tune', jobs.map(i => ({ g: gd[i], gr: gd[ref0], Hm: Hs[i], mask: maskP, pairs: pairsOf[i], repeating, big, pre, skipHalf: halfDone[i] })),
          k => progress(at('tune', k / jobs.length), 'Lining up photos'));
        const tuned = [];
        jobs.forEach((i, k) => {
          const r = rs[k];
          Hs[i] = r.H; later[i] = false;
          if (i === rebaseTo) eccOk[ref0] = r.ok || r.skipped; else eccOk[i] = r.ok || r.skipped;   // (swapped with the reference, as in the plan)
          if (!r.skipped) say(`photo ${i + 1}: fine-tune ${r.ok ? 'ok' : 'skipped'}`);   // (skipped by design with a repeating pattern: no line, as in the chain)
          tuned.push({ cur: i, Hmat: r.H.slice(), ecc: r.skipped ? 'skipped' : r.ok ? 'ok' : 'failed', rho: r.ok && r.rho != null ? r.rho : null });
        });
        if (peek) peek('tuned', { list: tuned });
      }
      if (rebaseTo >= 0) {
        const Hi = inv3(Hs[rebaseTo]);
        for (let i = 0; i < n; i++) Hs[i] = i === rebaseTo ? eye3() : mul3(Hi, Hs[i]);
      }
    }
    pairsOf.length = 0;
    // ---------- 3a'. the rehearsal: with two photos in play, the base photo is chosen by trying both (see "the rehearsal") ----------
    if (!refAsked && !opts.noRehearse) {
      const inPlay = [...Array(n).keys()].filter(i => keep[i]);
      if (inPlay.length === 2) {
        const RP = Object.assign({ side: REH_SIDE, clear: REH_CLEAR }, opts.rehearse || {});
        const rs = Math.min(1, RP.side / Math.max(W, H)), rw = Math.max(16, Math.round(W * rs)), rh = Math.max(16, Math.round(H * rs));
        const other = inPlay[0] === ref ? inPlay[1] : inPlay[0];
        const rehearse = async (c, quick = false) => {
          const j = c === ref ? other : ref;
          const rr = await each('rehearse', [{ gr: gd[c], gm: gd[j], Hm: c === ref ? Hs[j] : inv3(Hs[c]), W, H, rw, rh, pre, mask: maskP, repeating, wantRef: true, quick }]);
          const sc = rehearsalScore(cv, rr[0].fr, rr, Math.ceil(rw / 2), Math.ceil(rh / 2));
          // a photo from another moment has to lose clearly less still (as in the plan)
          const e = { loss: sc.loss + (moment.apart[c] ? REH_CLEAR[0] : 0), raw: sc.loss, more: sc.more[0] };
          if (opts.onDebug) e.maps = { qw: Math.ceil(rw / 2), qh: Math.ceil(rh / 2), fr: rr[0].fr, others: [{ photo: j, f: rr[0].f, u: rr[0].u, share: rr[0].share || 0 }] };
          return e;
        };
        // A quick look first: the first guess with no local correction, which can only lose more.
        // If even that loses too little for a switch to clear the bar (most pairs), it stays.
        const glance = RP.clear[0] > 0 ? await rehearse(ref, true) : null;
        let e0 = glance, eb = null;
        if (!glance || glance.raw >= RP.clear[0]) {
          e0 = await rehearse(ref);
          // the other photo is rehearsed only if it holds enough of what the first guess loses to
          // clear the bar (it can win back at most what it holds)
          if (e0.more >= Math.max(RP.clear[0], (1 - RP.clear[1]) * e0.raw)) eb = await rehearse(other);
        }
        const sw = !!eb && e0.loss - eb.loss >= RP.clear[0] && eb.loss <= RP.clear[1] * e0.loss;
        if (opts.onDebug) opts.onDebug('rehearse', { ref0: ref, ref: sw ? other : ref, glance: glance ? glance.raw : null,
          tried: [[ref, e0], [other, eb]].filter(x => x[1] && x[1] !== glance).map(([c, e]) => ({ photo: c, loss: e.raw, more: [[c === ref ? other : ref, e.more]], maps: e.maps })) });
        const pc = v => (Math.round(v * 10000) / 100) + '%';
        if (sw) {
          // the line-up the other way round is the same line-up, inverted
          Hs[ref] = inv3(Hs[other]); Hs[other] = eye3();
          inl[ref] = inl[other]; inl[other] = 9999; eccOk[ref] = eccOk[other]; eccOk[other] = true; rough[ref] = rough[other]; rough[other] = false;
          say(`base photo ${other + 1}: rehearsed in miniature, ${pc(e0.raw)} of the sharp detail goes soft in patches on photo ${ref + 1}, ${pc(eb.raw)} on photo ${other + 1}`);
          ref = other;
        } else if (eb) say(`base photo ${ref + 1} stays: rehearsed in miniature, ${pc(e0.raw)} of the sharp detail goes soft in patches on it, ${pc(eb.raw)} on photo ${other + 1}: not clearly less`);
      }
    }
    gd.length = 0;
    // photos left out so far are done with: their parked copies are freed now
    const live = [...Array(n).keys()].filter(i => keep[i]);
    for (let i = 0; i < n; i++) if (!keep[i]) { STORE.drop(rgb[i].h); rgb[i] = null; }
    // gaps in time from the reference's moment (which needn't be the largest burst): which
    // photos count as "taken at another moment" from here on (patch refusal, the reasons given)
    const apart = moment.from(ref);
    // warped a band of rows at a time, straight into the parked copy (each output row depends
    // only on the line-up, so the bands join exactly)
    const warped = new Array(n), wmask = new Array(n), wjobs = [];
    progress(at('warp', 0), 'Lining up photos');
    for (const i of live) {
      if (Hs[i].every((v, k) => v === (k % 4 === 0 ? 1 : 0))) {
        // the reference: warping it would copy it pixel for pixel (interpolation at whole pixels)
        warped[i] = rgb[i]; rgb[i] = null; wmask[i] = park(cv, masks[i].clone());
        continue;
      }
      warped[i] = parkEmpty(H, W, cv.CV_8UC3, 3); wmask[i] = parkEmpty(H, W, cv.CV_8U, 1);
      wjobs.push({ i, args: { src: rgb[i], Hm: Hs[i], W, H, mask: maskP, img: warped[i], msk: wmask[i] } });
    }
    new Set(masks).forEach(m => m.delete());
    await each('warp', wjobs.map(j => j.args), k => progress(at('warp', k / wjobs.length), 'Lining up photos'));
    for (const j of wjobs) { STORE.drop(rgb[j.i].h); rgb[j.i] = null; }
    STORE.drop(maskP.h);
    if (peek) peek('aligned', { W, H, ref, Hs: Hs.map(h => h.slice()), inl: inl.slice(), rough: rough.slice() });

    // ---------- 3b. coverage ----------
    // A photo framed differently covers only part of the reference's view. Where it
    // has no pixels of its own it is filled from the photos that do, so its pyramid
    // has no false edges there; its weight is zero there (coverage maps, below).
    progress(at('prep', 0), 'Correcting movement');
    const covShare = new Array(n).fill(1);
    fillUncovered(cv, live.map(i => warped[i]), live.map(i => wmask[i]), live.indexOf(ref)).forEach((c, k) => { covShare[live[k]] = c; });
    progress(at('prep', 0.35), 'Correcting movement');
    covShare.forEach((c, i) => { if (i !== ref && c < 0.97) say(`photo ${i + 1}: covers ${Math.round(c * 100)}% of the reference's view`); });
    const hw = Math.ceil(W / 2), hh = Math.ceil(H / 2);

    // ---------- 3c. shiny subjects (opts.tame): lighting matched, glare found ----------
    let shine = null;
    if (opts.tame) {
      shine = await tameShine(cv, live.map(i => warped[i]), live.indexOf(ref), W, H, each);
      { const E = new Array(n).fill(null), D = new Array(n).fill(null), sh = new Array(n).fill(0);
        live.forEach((i, k) => { E[i] = shine.E[k]; D[i] = shine.D[k]; sh[i] = shine.share[k]; });
        shine.E = E; shine.D = D; shine.share = sh; }
      shine.logs.forEach(say);
      if (opts.onDebug) opts.onDebug('shine', shine);
      const glary = shine.share.filter(s => s > 0.001).length;
      say(glary ? `glare found in ${glary} photo${glary > 1 ? 's' : ''}; taken from photos without it where possible` : 'no glare to work around');
    }

    // ---------- 4. local alignment, decided pixel by pixel ----------
    // The flow is worked out both ways (reference → photo and back). Where the two
    // agree, the correction is used; where they don't (an occlusion, a repeating
    // mesh, a moved leg) that spot keeps the plain line-up. trust[i] marks where the
    // photo can be believed: the two-way check passed, or the plain line-up already
    // agreed with the reference there.
    // greys kept as 8-bit (they come from 8-bit photos anyway); a float copy is made
    // only while one is in use (was a full-size float per photo, 4 bytes a pixel)
    const wg = warped.map((p, i) => {
      if (!p) return null;
      progress(at('prep', 0.35 + 0.55 * i / n), 'Correcting movement');
      const out = parkEmpty(H, W, cv.CV_8U, 1);
      for (let y0 = 0; y0 < H; y0 += BAND) { const y1 = Math.min(H, y0 + BAND), m = unpark(cv, p, y0, y1), g = gray8(cv, m); m.delete(); parkRows(out, y0, g); g.delete(); }
      return out;
    });
    const F = p => Fp(cv, p);                             // float grey of a parked 8-bit grey
    if (opts.onDebug) opts.onDebug('lined', { ref, width: W, height: H, grays: wg.map(g => g ? Float32Array.from(pdata(g), v => v / 255) : null), Hs: Hs.map(h => h.slice()) });
    const trust = new Array(n).fill(null);
    // the reference's side of every comparison below is made once (small and half-size copies),
    // by whoever does the work
    const refKey = runId + ':ref';
    progress(at('prep', 1), 'Correcting movement');
    const fjobs = order.filter(c => c !== ref && keep[c]).map(cur => ({ cur, wg: wg[cur], wm: wmask[cur], img: warped[cur], wgRef: wg[ref], wmRef: wmask[ref], key: refKey, W, H, hw, hh, repeating, peek: !!peek }));
    const fres = await each('flow', fjobs, (k, r, j) => {
      progress(at('flow', k / fjobs.length), 'Correcting movement');
      if (peek && r) { peek('flow', { cur: fjobs[j].cur, W, H, grid: r.grid, share: r.share, nccG: r.nccG, nccF: r.nccF, accepted: r.accepted, trust: peekThumb(r.trust, hw, hh, 1, 200), disG: r.disG || null, disF: r.disF || null }); r.grid = r.disG = r.disF = null; }
    });
    fjobs.forEach((j, k) => {
      const cur = j.cur, r = fres[k];
      // (a corrected photo was written over its parked copies by the job itself)
      if (r.accepted) say(`photo ${cur + 1}: local correction on ${Math.max(1, Math.round(r.share * 100))}% of it (${r.nccG.toFixed(3)} → ${r.nccF.toFixed(3)})`);
      else say(`photo ${cur + 1}: local correction not needed`);
      trust[cur] = parkData(r.trust, hh, hw, cv.CV_8U, 1);   // 8-bit, parked
      r.trust = null;
    });
    const movedN = fres.filter(r => r && r.accepted).length;   // for the scorecard (out.stats)
    fres.length = 0;                                      // (results were kept to the end of the stack)
    trust[ref] = park(cv, new cv.Mat(hh, hw, cv.CV_8U, new cv.Scalar(255)));
    if (opts.onDebug) opts.onDebug('flowed', { ref, width: W, height: H, grays: wg.map(g => g ? Float32Array.from(pdata(g), v => v / 255) : null), trust: trust.map(t => t ? Float32Array.from(pdata(t), v => v / 255) : null), hw, hh });

    // ---------- 5. choose which photos to use (the plan has already left some out, 3a) ----------
    // (a2) photos that matched far worse than the rest and could not be fine-tuned:
    //      usually the subject (or something big in frame) moved, not the camera
    const inlOthers = inl.filter((v, i) => i !== ref && keep[i]);
    const inlBest = inlOthers.length ? Math.max(...inlOthers) : 0;
    for (let i = 0; i < n; i++) {
      if (i === ref || !keep[i] || eccOk[i]) continue;
      // shiny subjects: moved glare, shadows and light pull the fine-tune off a line-up its
      // features agree on; with a solid feature fit, keep that and let the checks below (which
      // look past glare) judge where the photo can be used
      if (opts.tame && inl[i] >= 40 && !rough[i]) { say(`photo ${i + 1}: lined up from its ${inl[i]} matched features (the fine-tune disagreed)`); continue; }
      if (inl[i] < WEAK_MATCH * inlBest) {
        keep[i] = false;
        why[i] = apart[i] ? `taken ${gapText(apart[i])} the others, and the subject had moved`
          : `matched the others poorly (${inl[i]} matches against ${inlBest}): the subject or camera moved`;
      }
    }
    // each photo's measurements for the choices below (thumbnails, agreement with the reference,
    // what it may contribute), worked out side by side when there are helpers
    const qs = Math.min(0.25, 1000 / Math.max(W, H));     // quarter size, at most 1000 px across
    const sres = new Array(n).fill(null);
    (await each('select', live.map(i => ({ wg: wg[i], wm: wmask[i], trust: trust[i], wgRef: wg[ref], key: refKey, W, H, hw, hh, qs, judge: i !== ref,
      patch: i !== ref && !!apart[i] && !opts.noPatch,
      shine: shine ? { aw: shine.aw, ah: shine.ah, E: shine.E[i], D: shine.D[i] } : null })),
      k => progress(at('select', 0.85 * k / live.length), 'Choosing photos'))).forEach((r, k) => { sres[live[k]] = r; });
    for (const i of live) { STORE.drop(trust[i].h); trust[i] = null; }
    // (b) near-duplicates: keep the higher-resolution (then sharper) copy.
    //     Compared only where both photos have pixels of their own.
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (!keep[i] || !keep[j]) continue;
      const A = sres[i].maskT, B = sres[j].maskT, both = new Uint8Array(A.length);
      let on = 0; for (let k = 0; k < A.length; k++) if ((both[k] = A[k] & B[k])) on++;
      const overlap = on / A.length;
      const c = overlap > 0.3 ? nccScore(sres[i].bandT, sres[j].bandT, both, 3) : 0;
      // same picture AND same focus: with a steady camera, neighbouring focus slices
      // look alike at this size, but they are sharp in different places
      // ...AND same framing: two separate shots at the same focus but framed apart
      // are not duplicates; they cover different ground and their detail can be merged
      if (c > 0.985 && sameFraming(Hs[i], Hs[j], W, H) && sameFocus(sres[i].focusT, sres[j].focusT, both)) {
        const better = (srcPx[i] > srcPx[j] * 1.1) ? i : (srcPx[j] > srcPx[i] * 1.1) ? j : (sres[i].sharpT >= sres[j].sharpT ? i : j);
        const worse = better === i ? j : i;
        if (worse !== ref) { keep[worse] = false; why[worse] = `near-duplicate of photo ${better + 1}`; }   // never drop the reference
      }
    }
    // (c) photos that disagree with the reference almost everywhere they overlap (subject moved a lot).
    // usable[i]: what each photo may contribute, pixel by pixel (half size): it agrees with
    // the reference there (ghost), has pixels of its own there (coverage, fading to 0 over a
    // short band at its edge so a photo that ends mid-frame leaves no seam), and its
    // line-up can be trusted there (trust).
    const usable = new Array(n), ghosts = [];
    for (let i = 0; i < n; i++) {
      const r = sres[i];
      if (!r) { usable[i] = null; continue; }           // left out by the plan (3a)
      if (keep[i] && i !== ref) {
        const gap = apart[i];
        if (opts.keepAll) { /* test hook: judge nothing here */ }
        else if (r.m < 0.25) { keep[i] = false; why[i] = 'the spider moved too much in it'; }
        else if (r.sm < (opts.tame ? SUBJECT_MOVED_TAME : SUBJECT_MOVED)) { keep[i] = false; why[i] = gap ? `taken ${gapText(gap)} the others, and the subject had moved` : 'the subject moved between photos'; if (opts.tame) say(`photo ${i + 1}: agrees with the reference ${r.sm.toFixed(2)} where sharp (needs ${SUBJECT_MOVED_TAME})`); }
        else if (gap) say(`photo ${i + 1}: taken ${gapText(gap)} the others; used wherever it matches`);
      }
      if (opts.onDebug) opts.onDebug('usable', { i, hw, hh, usable: Uint8Array.from(r.usable) });
      if (peek) ghosts.push({ i, sm: r.sm == null ? null : r.sm, m: r.m == null ? null : r.m, usable: peekThumb(r.usable, hw, hh, 1, 160) });
      usable[i] = parkData(r.usable, hh, hw, cv.CV_8U, 1);  // 8-bit (0..1 in 1/255 steps), parked
      r.usable = r.maskT = null;
    }
    refCacheFree();
    if (peek) peek('ghosts', { ref, list: ghosts, need: opts.tame ? SUBJECT_MOVED_TAME : SUBJECT_MOVED, left: [...Array(n).keys()].filter(i => !keep[i]).map(i => ({ i, why: why[i] })) });
    let idx = [...Array(n).keys()].filter(i => keep[i]);
    // (d) photos that add no sharp detail the others don't already have
    if (peek) peek('winners', peekWinners(idx, sres, n, keep, why, order, W, H, qs));
    // the sharp area, always: the app keeps each stack's scorecard (out.stats) for its records
    const sharp = sharpArea(idx, sres);
    if (sharp && peek) peek('sharp', sharp);
    const share = winnerShare(idx.map(i => sres[i].wf));
    sres.length = 0;
    if (idx.length > 2) idx.forEach((i, k) => {
      if (i !== ref && share[k] < 0.003) { keep[i] = false; why[i] = 'adds nothing sharp the others lack'; }
    });
    idx = [...Array(n).keys()].filter(i => keep[i]);
    const left = [...Array(n).keys()].filter(i => !keep[i]);
    left.forEach(i => say(`photo ${i + 1} left out: ${why[i]}`));
    if (opts.onSelection) opts.onSelection({ used: idx.map(i => i + 1), left: left.map(i => ({ photo: i + 1, why: why[i] })) });
    say(`using ${idx.length} of ${n} photos`);

    progress(at('select', 1), 'Choosing photos');
    // crop: everything at least one used photo really saw (not just what all of them saw)
    const seen = unpark(cv, wmask[idx[0]]);
    for (const i of idx.slice(1)) { const m = unpark(cv, wmask[i]); cv.bitwise_or(seen, m, seen); m.delete(); }
    const box = largestRect(cv, seen); seen.delete();
    // backlit eggs: the finish's numbers, from the reference photo
    const egg = opts.eggs ? eggPrepFrom(cv, warped[ref], box) : null;
    if (egg) say(`backlit eggs: lamp colour taken out (×${egg.gain.map(g => g.toFixed(2)).join(' ')}), levels ${Math.round(egg.lo)}–${Math.round(egg.hi)}`);
    if (peek) peek('box', { W, H, box: Object.assign({}, box), used: idx.map(i => i + 1), left: left.map(i => ({ i, why: why[i] })),
      best: sharp && warped[sharp.best] ? { i: sharp.best, img: peekCrop(cv, warped[sharp.best], box, W, Math.min(720, box.w)) } : null });

    for (const i of left) { for (const a of [warped, wg, wmask, usable]) if (a[i]) STORE.drop(a[i].h); warped[i] = wg[i] = wmask[i] = usable[i] = null; }
    const keptImgs = idx.map(i => warped[i]), keptGray = idx.map(i => wg[i]), weights = idx.map(i => usable[i]), keptMask = idx.map(i => wmask[i]);
    progress(at('merge', 0), 'Merging');
    // silk and cobwebs: taken from photos without them where there are some (see silkEvidence)
    // A repeating pattern (an insect screen) is a whole background of thin straight lines: it would
    // be taken for silk (synthetic mesh scene: -5.6 dB, the spider softened too), so not there.
    const silkOpt = opts.silk && !repeating ? { side: Math.max(W, H) } : null;
    if (silkOpt) say('silk mode: strands taken from photos that don\'t have them there');
    else if (opts.silk) say('silk mode left off: a repeating pattern (a mesh?) is in view, and its lines would be taken for silk');
    await tick();
    // antennae, legs and tips that moved between photos: each copy is left out of the photos it
    // doesn't belong in (see movedLines). The merge weights are changed only where a copy was found.
    // (not with a repeating pattern in view: an insect screen is a whole background of lines, shifted by parallax)
    if (!opts.noLines && !repeating && idx.length > 1) {
      progress(at('lines', 0), 'Finding moved antennae');
      const ml = await movedLines(cv, keptGray, keptMask, idx.indexOf(ref), W, H, hw, hh, weights);
      if (ml) {
        ml.gates.forEach((g, k) => {
          if (!g) return;
          const m = unpark(cv, weights[k]), D = m.data;
          for (let q = 0; q < D.length; q++) D[q] = Math.floor(D[q] * g[q]);
          parkRows(weights[k], 0, m); m.delete();
        });
        const moved = idx.filter((i, k) => i !== ref && ml.copies[k] > 0).map(i => i + 1);
        if (moved.length) say(`moved antennae or legs: copies left out of photo${moved.length > 1 ? 's' : ''} ${moved.join(', ')} (${(ml.share * 100).toFixed(1)}% of the frame)`);
        if (ml.soft > 0) say(`photo ${ref + 1}'s softer copy of a moved part replaced by a sharper one (${(ml.soft * 100).toFixed(2)}% of the frame)`);
        if (opts.onDebug) opts.onDebug('lines', { hw, hh, photos: idx.map(i => i + 1), gates: ml.gates.map(g => g ? Float32Array.from(g) : null) });
      }
      progress(at('lines', 1), 'Finding moved antennae');
      await tick();
    }

    // ---------- 6. hybrid fusion ----------
    for (const i of idx) { if (wg[i]) STORE.drop(wg[i].h); wg[i] = null; }
    const debug = opts.onDebug ? (name, d) => opts.onDebug(name, Object.assign({ photos: idx.map(i => i + 1), box }, d)) : null;
    let out;
    if (opts.stripRows && H > opts.stripRows) {
      // merged and finished a band at a time; then cropped to the box, as RGBA
      const rgb = await fuseStrips(cv, keptImgs, weights, keptMask, p => progress(at('merge', p), 'Merging'), tick, opts.stripRows, each, SHARPEN, peek, silkOpt);
      unparkAll(weights);
      const data = new Uint8ClampedArray(box.w * box.h * 4);
      for (let y = 0; y < box.h; y++) {
        let q = ((box.y + y) * W + box.x) * 3, d = y * box.w * 4;
        for (let x = 0; x < box.w; x++, q += 3, d += 4) { data[d] = rgb[q]; data[d + 1] = rgb[q + 1]; data[d + 2] = rgb[q + 2]; data[d + 3] = 255; }
      }
      out = { data, width: box.w, height: box.h, log, ref: ref + 1 };
      if (egg) eggFinish(out.data, out.width, out.height, 4, egg);
    } else {
    const wMats = weights.map(p => unpark(cv, p)); unparkAll(weights);
    const fused = await fuseHybrid(cv, keptImgs, wMats, keptMask, p => progress(at('merge', p * 0.95), 'Merging'), tick, debug, undefined, silkOpt);
    wMats.forEach(m => m.delete());

    // ---------- 7. finish ----------
    const sharp = sharpenF(cv, fused, SHARPEN); fused.delete();
    const crop = sharp.roi(new cv.Rect(box.x, box.y, box.w, box.h));
    const u8 = new cv.Mat(); crop.convertTo(u8, cv.CV_8U, 255); crop.delete(); sharp.delete();   // (convertTo rounds)
    const rgba = new cv.Mat(); cv.cvtColor(u8, rgba, cv.COLOR_RGB2RGBA); u8.delete();
    out = { data: new Uint8ClampedArray(rgba.data), width: rgba.cols, height: rgba.rows, log, ref: ref + 1 };
    rgba.delete();
    if (egg) eggFinish(out.data, out.width, out.height, 4, egg);
    if (peek) { const sw = Math.min(720, W); peek('strip', { W, H, y0: box.y, y1: box.y + box.h, x0: box.x, w: box.w, rgba: true, data: peekRows(out.data, out.width, 0, out.height, 4, sw * out.width / W) }); }
    }
    unparkAll(warped); unparkAll(wmask); unparkAll(wg);
    trash.forEach(m => free(m));
    // the scorecard: the numbers the maths view's closing card shows, made whether or not it's on
    // (the app keeps them for its records). sharp: the share of the frame within a factor of ten
    // of its sharpest spots, for the stack and its best single photo (sharpArea); landmarks: the
    // matched features every photo was lined up by (as the closing card counts them).
    out.stats = {
      n, used: idx.length, ref: ref + 1,
      sharp: sharp ? { stack: sharp.stack, best: sharp.bestShare, bestPhoto: sharp.best + 1 } : null,
      landmarks: inl.reduce((a, v, i) => a + (i !== ref && v < 9999 ? v : 0), 0),
      moved: movedN, width: out.width, height: out.height
    };
    progress(1, 'Done');
    say(`result ${out.width}×${out.height}`);
    return out;
  }

  /* ---------- the plan: which photos to use, decided before the full-size work ----------
     As soon as every photo is lined up (from its <= 1600 px grey), each one's sharpness map and a
     softened copy are made at PLAN_SIDE across, already lined up. From these:
     - every pair of photos is compared where either is sharp (as the later movement check does),
       which tells which photos agree with which: a burst refocused after the spider shifted, or a
       second burst framed afresh, falls into its own group;
     - the reference is the photo whose group keeps the most sharp detail. The sharpest centre
       only breaks ties, so in a burst where every photo agrees nothing changes. (The old rule,
       sharpest centre and from the main moment, could throw away the only photo sharp somewhere:
       a pair of bursts of a spider that shifted between them lost the one slice with sharp palps.)
     - photos are then taken in, best first, only while each adds sharp detail the ones already
       chosen lack. A photo nearly as sharp everywhere as one already chosen adds nothing but its
       own slight misfit and noise, so 25 photos of one subject may come down to the 4-8 that
       carry it. Photos clearly at odds with the reference go too.
     Everything left out here is dropped at once: no full-size warp, local correction or maps, and
     its parked copy is freed for the next one. The later checks still run on what is kept. */
  const PLAN_SIDE = 640;            // the plan's maps, long side in pixels
  const PLAN_MOVED = 0.5;           // agreement with the reference below this (where sharp, at plan size): clearly moved; 0.5..0.65 is left to the full-size check
  const PLAN_LO = 0.25, PLAN_HI = 0.8;   // a spot counts as kept from nothing (a photo at 1/4 of the best sharpness there) to fully (4/5 of it, as "near-equal" elsewhere)
  const PLAN_GAIN = 0.005;          // a photo is taken in only if it adds this share of the sharp detail
  /* ...or if it is what one part of the picture needs. A share of the whole frame's detail says little
     about a small smooth part: eyes are dark and glossy and hold 0.3-0.4% of the frame's detail, so
     the one photo with sharp eyes was left out as "adds nothing" (still, drift and moved bursts:
     eyes half to two thirds as sharp as they could be, Dec 2026). So each photo left over is also
     judged by the best it does in any one patch: the detail it adds there, averaged over a
     neighbourhood of PLAN_PATCH[0] of the long side (blur sigma). Eye photos score 0.09-0.17,
     photos with nothing of their own 0.06 or less; one near-duplicate may come in with it. */
  const PLAN_PATCH = [0.02, 0.08];
  const PLAN_TIE = 0.03;            // references keeping within this share of the best are equal: the sharpest centre wins (0.01 cost 0.2-0.4 dB on synthetic bursts: a switch is only worth it when clearly better)
  const PLAN_APART = 0.03;          // a photo from another moment is the reference only if it keeps this much more

  /* ---------- the rehearsal: the base photo of a pair, chosen by trying both ----------
     The base (reference) photo is special: its own pixels are never refused, and the other
     photo has to be carried over to its view, which loses whatever cannot be lined up there (a
     head that turned, legs and antennae that moved, parts that stand proud of the surface and
     are seen from a different angle). So the best base is the photo that holds, sharp, the
     parts the other cannot hand over: the one the stack LOSES THE LEAST on. That cannot be read
     off a photo; it shows only when the stack is tried. So it is tried, in miniature: the other
     photo is lined up to the candidate and corrected locally exactly as the full-size work would
     (the same flow, two-way check, gate and agreement test, at REH_SIDE), and what each spot of
     the frame could then be given is compared with the sharper of the two photos there.
     Detail that ends up clearly softer than it could be is lost; and it counts by how much of
     its neighbourhood is lost with it (REH_PATCH, REH_DENSE), because a part gone soft as a
     whole (a face, a leg) is what shows, while specks neither base could keep (glints that
     change with the view, noise) are scattered thin and are the same loss either way. The share
     of the frame's sharp detail lost in patches is that candidate's loss.
     The first guess (the sharpest centre) gets a quick look first, with no local correction
     (which can only lose more); if even that loses too little to matter (most pairs), it stays
     and nothing more is done. Otherwise it is rehearsed in full, then the other photo if it
     holds enough of what the first loses, and the other becomes the base if the stack loses
     clearly less on it (REH_CLEAR).
     Two photos in play only. With three or more the plan chooses (its scores are made at 320 px
     before any local correction, which is why it cannot do this job for a pair: a beetle's head
     13 px out of line at full size is under a pixel there, and the body-sharp and eye-sharp
     photos of 6 Dec 2026 scored 95.7% and 95.3%, a tie). The rehearsal was tried on bigger
     stacks too (7 Dec 2026): of the two synthetic bursts it would have re-based, one came out
     0.5 dB worse than leaving it and one visibly worse (a blotch, an uncovered edge), so there
     it is not used; which base a big stack should have needs real bursts to settle. */
  const REH_SIDE = 800;             // the rehearsal's long side in pixels
  const REH_PATCH = 0.03;           // the neighbourhood a patch is judged over: blur sigma, as a share of the long side
  const REH_DENSE = [0.25, 0.6];    // share of a neighbourhood's sharp detail lost: from not a patch to fully one
  // The other photo becomes the base only if the stack loses clearly less on it: by this share of
  // the frame's sharp detail (lost in patches) AND to at most this fraction of the first guess's
  // loss. On 21 test pairs (18 synthetic with a known answer, 3 real; 7 Dec 2026) the three
  // that should switch differ by 0.48-3 points, every other by 0.03 or less. (Counting all lost
  // detail instead of patches, the lower loss was the wrong base in 4 of the 18 synthetic
  // pairs, by 1 to 2.4 dB each.)
  const REH_CLEAR = [0.0015, 0.5];

  /** What a candidate base loses. fr: the candidate's own sharpness; others: each other photo's
      sharpness (f) and what it may contribute (u, 0..1), all in the candidate's view (qw x qh).
      Returns the share of the frame's sharp detail lost in patches (see REH_PATCH) and, per
      other photo, how much of that would be won back if that photo's own detail could all be
      used (the most that making it the base could gain). */
  function rehearsalScore(cv, fr, others, qw, qh) {
    const N = fr.length, Fm = Float32Array.from(fr), cap = Float32Array.from(fr);
    for (const o of others) { const f = o.f, u = o.u; for (let k = 0; k < N; k++) { const v = f[k]; if (v > Fm[k]) Fm[k] = v; const c = v * u[k]; if (c > cap[k]) cap[k] = c; } }
    const T = pct(Fm, 0.9, 3) || 1e-9, w = new Float32Array(N); let sum = 0;
    for (let k = 0; k < N; k++) { const v = Fm[k] >= 0.02 * T ? Math.min(1, Fm[k] / T) : 0; w[k] = v; sum += v; }
    sum = sum || 1;
    const sig = Math.max(1, REH_PATCH * Math.max(qw, qh)), blur = (a) => { const m = cv.matFromArray(qh, qw, cv.CV_32F, a); cv.GaussianBlur(m, m, new cv.Size(0, 0), sig, sig); const o = Float32Array.from(m.data32F); m.delete(); return o; };
    const wB = blur(w), lost = new Float32Array(N);
    // lost in patches: each spot's lost detail counts by how much of its neighbourhood's detail is lost with it
    const patchy = (C, extra) => {
      for (let k = 0; k < N; k++) { if (!w[k]) { lost[k] = 0; continue; } let c = C[k]; if (extra && extra[k] > c) c = extra[k]; lost[k] = w[k] * (1 - planValue(c / Fm[k])); }
      const lB = blur(lost); let s = 0;
      for (let k = 0; k < N; k++) if (lost[k]) s += lost[k] * smooth01(lB[k] / (wB[k] + 1e-6), REH_DENSE[0], REH_DENSE[1]);
      return s / sum;
    };
    const loss = patchy(cap, null);
    return { loss, more: others.map(o => loss > 0 ? loss - patchy(cap, o.f) : 0) };
  }

  /** How much of a spot's best sharpness `q` (0..1, a ratio of focus measures) counts as kept. */
  function planValue(q) { return q <= PLAN_LO ? 0 : q >= PLAN_HI ? 1 : Math.log(q / PLAN_LO) / Math.log(PLAN_HI / PLAN_LO); }

  /** Agreement of two plan maps, 0..1 per pixel (as ghostHalf: both softened, so focus alone doesn't count). */
  function planGhost(cv, A, B, pw, ph, sigma = 1.2) {
    const N = pw * ph, g = new cv.Mat(ph, pw, cv.CV_32F), G = g.data32F, tol = 0.06 * 255;
    for (let k = 0; k < N; k++) { const d = Math.abs(A.b[k] - B.b[k]); G[k] = d <= tol ? 1 : d >= 2 * tol ? 0 : 2 - d / tol; }
    cv.GaussianBlur(g, g, new cv.Size(0, 0), sigma, sigma);
    const out = Float32Array.from(G); g.delete();
    return out;
  }

  /** The q-quantile of a (every `step`th value; positive values only if `pos`), without sorting it all. */
  function pct(a, q, step, pos = false) {
    const v = []; for (let k = 0; k < a.length; k += step) if (!pos || a[k] > 0) v.push(a[k]);
    if (!v.length) return 0;
    const s = Float32Array.from(v).sort(); return s[Math.min(s.length - 1, Math.floor(s.length * q))];
  }
  /** Plan maps at half size (qw x qh): sharpness and grey averaged, coverage where all of it is covered. */
  function planHalf(cv, Pi, pw, ph, qw, qh) {
    const r = (u, type, interp) => { const m = cv.matFromArray(ph, pw, type, u), o = new cv.Mat(); cv.resize(m, o, new cv.Size(qw, qh), 0, 0, interp); m.delete(); const d = type === cv.CV_32F ? Float32Array.from(o.data32F) : Uint8Array.from(o.data); o.delete(); return d; };
    const c = r(Uint8Array.from(Pi.c, v => v * 255), cv.CV_8U, cv.INTER_AREA); for (let k = 0; k < c.length; k++) c[k] = c[k] >= 250 ? 1 : 0;
    return { f: r(Pi.f, cv.CV_32F, cv.INTER_AREA), b: r(Pi.b, cv.CV_8U, cv.INTER_AREA), c };
  }

  /** The plan's choice. P[i]: plan maps of photo i ({f, b, c}) or null (not a candidate).
      Returns the reference, the photos to use, and why each other candidate is left out. */
  function planChoose(cv, P, pw, ph, centreFocus, apart, keepAll, srcPx = null, ref0 = -1) {
    const n = P.length, N = pw * ph, cand = [...Array(n).keys()].filter(i => P[i]);
    // a photo with fewer pixels of its own (an edited, shrunk copy) holds less detail than its
    // enlarged copy's sharpness says: its sharpness counts in proportion (by the square root)
    if (srcPx) {
      const top = Math.max(...cand.map(i => srcPx[i]));
      for (const i of cand) { const r = srcPx[i] / top; if (r < 0.9) { const f = P[i].f, q = Math.sqrt(r); for (let k = 0; k < N; k++) f[k] *= q; } }
    }
    // where anything is sharp, how sharp the sharpest photo is there, and how much each spot counts
    const weigh = (Q, M) => {
      const Fm = new Float32Array(M);
      for (const i of cand) { const f = Q[i].f; for (let k = 0; k < M; k++) if (f[k] > Fm[k]) Fm[k] = f[k]; }
      const T = pct(Fm, 0.9, 3) || 1e-9, w = new Float32Array(M); let sum = 0;
      for (let k = 0; k < M; k++) { const v = Fm[k] >= 0.02 * T ? Math.min(1, Fm[k] / T) : 0; w[k] = v; sum += v; }
      return { Fm, w, sum: sum || 1 };
    };
    // Every pair is compared on maps half the plan's size (the pairs grow as n squared; this is
    // only to tell which photos agree and what each reference could keep): agreement where
    // either photo is sharp, and what each could take from the other.
    const qw = Math.ceil(pw / 2), qh = Math.ceil(ph / 2), M = qw * qh;
    const Q = new Array(n).fill(null);
    for (const i of cand) Q[i] = planHalf(cv, P[i], pw, ph, qw, qh);
    const hv = weigh(Q, M);
    const kept = cap => { let s = 0; for (let k = 0; k < M; k++) if (hv.w[k]) s += hv.w[k] * planValue(cap[k] / hv.Fm[k]); return s / hv.sum; };
    const A = [...Array(n)].map(() => new Float32Array(n).fill(1));
    const cap = new Array(n);
    for (const i of cand) cap[i] = Float32Array.from(Q[i].f);
    const mx = new Float32Array(M);
    for (let a = 0; a < cand.length; a++) for (let b = a + 1; b < cand.length; b++) {
      const i = cand[a], j = cand[b], Qi = Q[i], Qj = Q[j], G = planGhost(cv, Qi, Qj, qw, qh, 0.6);
      // agreement where either photo is sharp, over what both saw (subjectAgreement's weighting)
      for (let k = 0; k < M; k++) mx[k] = Qi.c[k] && Qj.c[k] ? Math.max(Qi.f[k], Qj.f[k]) : 0;
      const top = pct(mx, 0.99, 7, true) || 1e-9;
      let sw = 0, sg = 0;
      for (let k = 0; k < M; k++) { const w = Math.min(1, mx[k] / top); if (w < 0.1) continue; sw += w; sg += w * G[k]; }
      const ag = sw > 0 ? sg / sw : 1;
      A[i][j] = A[j][i] = ag;
      if (ag < PLAN_MOVED) continue;
      const Ci = cap[i], Cj = cap[j], Fi = Qi.f, Fj = Qj.f;
      for (let k = 0; k < M; k++) { const g = G[k]; let v = Fj[k] * g; if (v > Ci[k]) Ci[k] = v; v = Fi[k] * g; if (v > Cj[k]) Cj[k] = v; }
    }
    Q.length = 0;
    const score = new Array(n).fill(-1);
    for (const i of cand) { score[i] = kept(cap[i]); cap[i] = null; }
    // the reference: the one that keeps the most. The first guess (sharpest centre, main moment)
    // stays unless another clearly keeps more; among near-equals the main moment, then the
    // sharpest centre; a photo from another moment must win by PLAN_APART more
    const eff = i => score[i] - (apart[i] ? PLAN_APART : 0);
    const bestEff = Math.max(...cand.map(eff));
    let ref = P[ref0] && eff(ref0) >= bestEff - PLAN_TIE ? ref0 : -1;
    if (ref < 0) for (const i of cand) {
      if (eff(i) < bestEff - PLAN_TIE) continue;
      if (ref < 0 || (apart[ref] && !apart[i]) || (!apart[ref] === !apart[i] && centreFocus[i] > centreFocus[ref])) ref = i;
    }
    const out = { ref, A, score, use: cand.slice(), left: [], gains: new Array(n).fill(null) };
    if (keepAll) return out;
    const { Fm: Fmax, w: wt, sum: wsum } = weigh(P, N);
    // photos taken in, best first, while each adds sharp detail the chosen ones lack
    const pool = [], G = new Array(n);
    for (const j of cand) {
      if (j === ref) continue;
      if (A[ref][j] < PLAN_MOVED) { out.left.push({ i: j, why: 'the subject moved between photos', ag: A[ref][j] }); continue; }
      G[j] = planGhost(cv, P[ref], P[j], pw, ph); pool.push(j);
    }
    const have = Float32Array.from(P[ref].f), use = [ref];
    const val = new Float32Array(N);
    for (let k = 0; k < N; k++) val[k] = wt[k] ? planValue(have[k] / Fmax[k]) : 0;
    while (pool.length) {
      let bj = -1, bg = -1;
      for (const j of pool) {
        const f = P[j].f, g = G[j]; let s = 0;
        for (let k = 0; k < N; k++) {
          if (!wt[k]) continue;
          const v = f[k] * g[k]; if (v <= have[k]) continue;
          s += wt[k] * (planValue(v / Fmax[k]) - val[k]);
        }
        s /= wsum || 1;
        if (s > bg) { bg = s; bj = j; }
      }
      out.gains[bj] = bg;
      if (bg < PLAN_GAIN) {                              // nothing adds enough to the frame: does one add enough to a part of it?
        const sig = PLAN_PATCH[0] * Math.max(pw, ph), m = new cv.Mat(ph, pw, cv.CV_32F), D = m.data32F;
        bj = -1; let bp = PLAN_PATCH[1];
        for (const j of pool) {
          const f = P[j].f, g = G[j];
          for (let k = 0; k < N; k++) { const v = wt[k] ? f[k] * g[k] : 0; D[k] = v > have[k] ? wt[k] * (planValue(v / Fmax[k]) - val[k]) : 0; }
          const o = new cv.Mat(); cv.GaussianBlur(m, o, new cv.Size(0, 0), sig, sig);
          const O = o.data32F; let mx = 0; for (let k = 0; k < N; k++) if (O[k] > mx) mx = O[k]; o.delete();
          if (mx > bp) { bp = mx; bj = j; }
        }
        m.delete();
        if (bj < 0) break;
        (out.patch = out.patch || []).push({ i: bj, best: bp });
      }
      use.push(bj); pool.splice(pool.indexOf(bj), 1);
      const f = P[bj].f, g = G[bj];
      for (let k = 0; k < N; k++) { const v = f[k] * g[k]; if (v > have[k]) { have[k] = v; if (wt[k]) val[k] = planValue(v / Fmax[k]); } }
      G[bj] = null;
    }
    for (const j of pool) out.left.push({ i: j, why: 'adds nothing sharp the others lack', gain: out.gains[j] });
    out.use = use.sort((a, b) => a - b);
    { let s = 0; for (let k = 0; k < N; k++) if (wt[k]) s += wt[k] * planValue(have[k] / Fmax[k]); out.kept = s / wsum; }
    return out;
  }

  // ---------- photo-selection thresholds ----------
  const MOMENT_GAP = 2000;          // ms between consecutive photos that starts a new "moment"
  const WEAK_MATCH = 0.25;          // fewer than this share of the best photo's matches, and no fine-tune
  const SUBJECT_MOVED_TAME = 0.5;   // the same with opts.tame: glare and light are looked past; a big change of viewpoint (parallax) is left to the per-spot checks
  /* A part that moved between photos is refused only where it looks different from the
     reference, and a soft reference looks like almost anything: a spider that shifted between two
     moments of a burst came out refused in scattered blobs over the subject, with the gaps between
     them (60% of it) still used, and the stack showed pieces of both poses (Nov 2026, real burst of
     a Gelotia female walking in her retreat). So for a photo taken at another moment than the
     reference (more than MOMENT_GAP apart: a pause, in which a live subject can reposition), where
     its refusals are dense the whole patch is refused: refused share of a neighbourhood of
     PATCH_SIGMA of the long side (inside its coverage), from PATCH_DENSE[0] (left as it is) to
     PATCH_DENSE[1] (refused entirely). Within one moment (a continuous lean-in) the per-spot test
     stands as it is: there, dense refusals are mostly focus and parallax on fine texture, and
     refusing the gaps too cost sharp detail on a still egg burst. */
  const PATCH_SIGMA = 0.02;
  const PATCH_DENSE = [0.2, 0.4];
  function patchRefuse(cv, g, cover, tm, hw, hh) {
    const N = hw * hh, U = g.data32F, C = cover.data32F, T = tm.data;
    const r = new cv.Mat(hh, hw, cv.CV_32F), R = r.data32F, cin = new cv.Mat(hh, hw, cv.CV_32F), I = cin.data32F;
    for (let q = 0; q < N; q++) { const inside = C[q] > 0.999 ? 1 : 0; I[q] = inside; R[q] = inside * (1 - U[q] * T[q] / 255); }
    const sig = PATCH_SIGMA * Math.max(hw, hh), ks = new cv.Size(0, 0);
    cv.GaussianBlur(r, r, ks, sig, sig, cv.BORDER_REFLECT); cv.GaussianBlur(cin, cin, ks, sig, sig, cv.BORDER_REFLECT);
    for (let q = 0; q < N; q++) {
      if (I[q] < 0.05) continue;
      const d = R[q] / I[q];
      if (d > PATCH_DENSE[0]) U[q] *= 1 - smooth01(d, PATCH_DENSE[0], PATCH_DENSE[1]);
    }
    r.delete(); cin.delete();
  }
  const SUBJECT_MOVED = 0.65;       // subject agreement below this: moved (set with the earlier either-photo weighting: real bursts 0.96+, a photo shot from a step to the side 0.76, weevil 0.38; with the reference's weighting, Dec 2026: a still backlit egg burst 0.70-0.87, a spider shifting between moments 0.92, its moved parts refused spot by spot)
  const REPEAT = 0.4;               // repeat score above this: a mesh-like pattern is in view (mesh 0.7-1.4, others <= 0.17)

  /** Groups photos into moments by capture time. apart[i] is the signed gap (ms)
      from photo i to the main moment (the largest group), or 0 if it is in it
      or has no time. Photos without a time are never treated as apart. */
  function moments(frames) {
    const n = frames.length, apart = new Array(n).fill(0);
    const timed = [...Array(n).keys()].filter(i => Number.isFinite(frames[i].taken)).sort((a, b) => frames[a].taken - frames[b].taken);
    if (timed.length < 2) return { apart, groups: 1, split: false, from: () => apart };
    const groups = [[timed[0]]];
    for (let k = 1; k < timed.length; k++) {
      if (frames[timed[k]].taken - frames[timed[k - 1]].taken > MOMENT_GAP) groups.push([]);
      groups[groups.length - 1].push(timed[k]);
    }
    if (groups.length === 1) return { apart, groups: 1, split: false, from: () => apart };
    // main = largest group; ties go to the earlier one
    const main = groups.reduce((a, g) => (g.length > a.length ? g : a), groups[0]);
    const t0 = frames[main[0]].taken, t1 = frames[main[main.length - 1]].taken;
    const gaps = home => {
      const a = new Array(n).fill(0), u0 = frames[home[0]].taken, u1 = frames[home[home.length - 1]].taken;
      for (const g of groups) if (g !== home) for (const i of g) { const t = frames[i].taken; a[i] = t > u1 ? t - u1 : t - u0; }
      return a;
    };
    for (const [i, v] of gaps(main).entries()) apart[i] = v;
    // the gaps measured from the reference's own moment, once the reference is settled (it can
    // come from another moment than the largest one: the plan, the rehearsal, or chosen by hand)
    const from = r => { const home = groups.find(g => g.includes(r)); return !home || home === main ? apart : gaps(home); };
    return { apart, groups: groups.length, split: true, from };
  }

  function gapText(ms) {
    const s = Math.max(1, Math.round(Math.abs(ms) / 1000));
    const d = s >= 120 ? `${Math.round(s / 60)} min` : `${s} s`;
    return `${d} ${ms > 0 ? 'after' : 'before'}`;
  }

  // ---------- helpers ----------
  /** The engine's own final sharpening (unsharp mask, radius 1.2) of a float image, as a new Mat.
      amount 0: a plain copy (the app sharpens the finished stack itself, so it can be adjusted). */
  function sharpenF(cv, f, amount) {
    const out = new cv.Mat();
    if (!(amount > 0)) { f.copyTo(out); return out; }
    const b = new cv.Mat(); cv.GaussianBlur(f, b, new cv.Size(0, 0), 1.2, 1.2);
    cv.addWeighted(f, 1 + amount, b, -amount, 0, out); b.delete();
    return out;
  }
  /** How well a photo agrees with the reference where the reference is sharp (the subject),
      0..1. The frame-wide mean is dominated by background, so a small subject that walked off
      barely moves it; this weights by the reference's sharpness. Not by the photo's own as well
      (as it did until Dec 2026): where only the photo is sharp it is adding detail the reference
      lacks, which is what it is in the stack for, and there the blurred comparison cannot tell
      focus from movement. On a still egg burst (backlit, scratched container) the photo focused
      on the silk mat under the eggs scored 0.62 and was left out as moved, though the eggs agreed
      everywhere: the mat lights up differently in and out of focus. Weighted by the reference
      it scores 0.80. A subject that moved still disagrees where the reference shows it sharp;
      the per-spot checks still judge every spot, the photo-only sharp parts included. */
  function subjectAgreement(cv, refG, curG, ghostHalf, coverHalf, lookPastHalf, rc = null) {
    const sz = new cv.Size(ghostHalf.cols, ghostHalf.rows);
    const half = g => {
      if (g.cols === sz.width && g.rows === sz.height) return focusMeasure(cv, g, 3);     // already half size
      const s = new cv.Mat(); cv.resize(g, s, sz, 0, 0, cv.INTER_AREA); const f = focusMeasure(cv, s, 3); s.delete(); return f;
    };
    // the reference's side is the same for every photo: made once per run (rc: the reference cache)
    const fr = rc ? (rc.focusHalf || (rc.focusHalf = half(refG))) : half(refG), R = fr.data32F, G = ghostHalf.data32F;
    const V = coverHalf ? coverHalf.data32F : null;           // only where the photo has pixels of its own
    const N = R.length, mx = new Float32Array(N);
    for (let k = 0; k < N; k++) mx[k] = V && V[k] < 0.5 ? 0 : R[k];
    // glare (opts.tame) counts for nothing here: it is the light's reflection, not the subject
    if (lookPastHalf) { const X = lookPastHalf.data32F; for (let k = 0; k < N; k++) mx[k] *= 1 - X[k]; }
    if (!rc) fr.delete();
    const sorted = Float32Array.from(mx.filter((v, k) => k % 5 === 0 && v > 0)).sort();
    const top = sorted[Math.floor(sorted.length * 0.99)] || 1e-9;
    let sw = 0, sg = 0;
    for (let k = 0; k < N; k++) {
      const w = Math.min(1, mx[k] / top);
      if (w < 0.1) continue;
      sw += w; sg += w * G[k];
    }
    return sw > 0 ? sg / sw : 1;
  }

  function eye3() { return [1, 0, 0, 0, 1, 0, 0, 0, 1]; }
  function mul3(a, b) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
    return r;
  }
  function inv3(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
      B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
      C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
  }

  function toGray(cv, rgb8) {
    const g = new cv.Mat(); cv.cvtColor(rgb8, g, cv.COLOR_RGB2GRAY);
    const f = new cv.Mat(); g.convertTo(f, cv.CV_32F, 1 / 255); g.delete();
    return f;
  }
  // 8-bit grey, and its float copy (f32(gray8(x)) is bit-identical to toGray(x))
  function gray8(cv, rgb8) { const g = new cv.Mat(); cv.cvtColor(rgb8, g, cv.COLOR_RGB2GRAY); return g; }
  function f32(cv, g8) { const f = new cv.Mat(); g8.convertTo(f, cv.CV_32F, 1 / 255); return f; }
  // a big image parked outside the WASM heap (which this OpenCV.js build caps at 1 GiB),
  // copied back in only while it is being worked on. In the browser this could be an OPFS file.
  // parked images go through a store: {put(u8, temp) -> h, get(h, off, len) -> u8, read(h, off, dst),
  // set(h, off, u8), drop(h)}. put's temp: u8 is a view into the WASM heap, so copy it if kept as it is;
  // read: straight into dst (a Mat's pixels), no in-between buffer left for the garbage collector.
  // Memory by default; the probe can pass a disk store (in the browser: an OPFS file).
  const MEM_STORE = { put: (u, temp) => temp ? u.slice() : u, alloc: len => new Uint8Array(len), get: (h, off = 0, len = h.length - off) => h.subarray(off, off + len), read: (h, off, dst) => dst.set(h.subarray(off, off + dst.length)), set: (h, off, u) => h.set(u, off), drop: () => {} };
  let STORE = MEM_STORE;
  function park(cv, m) {
    const p = { rows: m.rows, cols: m.cols, mtype: m.type(), bpp: m.data.length / (m.rows * m.cols), h: STORE.put(m.data, true) };
    m.delete(); return p;
  }
  /** rows r0..r1 (default all) of a parked image, as a new Mat */
  function unpark(cv, p, r0 = 0, r1 = p.rows) {
    const m = new cv.Mat(r1 - r0, p.cols, p.mtype), row = p.cols * p.bpp, b = p.base || 0;
    if (STORE.read) STORE.read(p.h, (b + r0) * row, m.data); else m.data.set(STORE.get(p.h, (b + r0) * row, (r1 - r0) * row));
    return m;
  }
  /** the parked buffer (or a view's rows); the memory store hands out a view, no copy */
  function pdata(p) { const row = p.cols * p.bpp; return STORE.get(p.h, (p.base || 0) * row, p.rows * row); }
  /** rows y0..y1 of a parked image, as a parked image of its own (no copy) */
  function pview(p, y0, y1) { return Object.assign({}, p, { base: (p.base || 0) + y0, rows: y1 - y0 }); }
  function unparkAll(list) { for (const p of list) if (p) STORE.drop(p.h); }
  /** pixels already in a JS array, parked as they are */
  function parkData(u8, rows, cols, mtype, bpp) { return { rows, cols, mtype, bpp, h: STORE.put(u8) }; }
  /** the float grey of a parked 8-bit grey */
  function Fp(cv, p) { const m = unpark(cv, p), f = f32(cv, m); m.delete(); return f; }
  /** A parked image to be filled in a band of rows at a time (parkRows). */
  function parkEmpty(rows, cols, mtype, bpp) {
    const len = rows * cols * bpp;
    return { rows, cols, mtype, bpp, h: STORE.alloc ? STORE.alloc(len) : STORE.put(new Uint8Array(len)) };
  }
  /** Rows from r0 of a parked image replaced by a Mat's pixels (same width and type). */
  function parkRows(p, r0, m) { STORE.set(p.h, ((p.base || 0) + r0) * p.cols * p.bpp, m.data); }
  const BAND = 512;                                       // rows per band for full-size steps done in bands
  /** A float copy of an 8-bit grey (the <= 1600 px greys are kept 8-bit); g itself if float. */
  function asF(cv, g) { return g.type() === cv.CV_8U ? f32(cv, g) : g; }

  function focusMeasure(cv, g, sigma) {
    const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), 0.8, 0.8);
    const l = new cv.Mat(); cv.Laplacian(b, l, cv.CV_32F, 3); b.delete();
    cv.multiply(l, l, l);
    const o = new cv.Mat(); cv.GaussianBlur(l, o, new cv.Size(0, 0), sigma, sigma); l.delete();
    return o;
  }
  /* ---------- grain is not detail ----------
     The focus measure above looks at a single scale, one or two pixels, and there a photo's grain
     scores as well as its detail. On a part with little fine texture (a glossy carapace, an eye,
     a dark wing case) the noisiest photo then wins, not the sharpest: a stack used as an input to
     another stack, sharpened grain and all, beat a photo with the spider's head in focus over the
     whole head (27 Dec 2026).
     Grain gives itself away when the picture is halved: averaging four pixels leaves a quarter of
     its energy (measured 0.248-0.255 per halving), while an edge or a texture in focus keeps its
     energy or gains some. So for each photo and each of three scales a map says how far the detail
     there is borne out by the next coarser scale: 0 (grain) where that holds GRAIN[0] of its
     energy or less, 1 from GRAIN[1]. It is judged over a neighbourhood (a few pixels of grain can
     look like anything) and only takes grain away; what passes counts in full, because capping it
     instead made nearly sharp photos look as good as sharp ones, and averaging them in cost an
     eighth of the steepness of every edge.
     And grain is weak: a texture one pixel wide falls away on halving just as grain does, but at
     several times the strength of any grain (GRAIN_STRONG), so strong detail always counts.
     Detail that shows only at the coarser scales counts too, for less (DETAIL_AT), so where no
     photo has anything fine the one with the clearer shapes wins; and where none reaches
     DETAIL_FLOOR nothing is told apart and the photos are averaged. */
  const GRAIN = [0.42, 0.7];        // white grain 0.25, a sharpened stack's 0.28-0.42; real detail in the spider's photos 0.8-3
  const GRAIN_STRONG = [8e-3, 2e-2, 0.4];   // energy no grain reaches: from ... surely (white grain of 12 and 18 levels; the sharpened stack's was 5), times 0.4 for each coarser scale
  const DETAIL_AT = [1, 0.25, 0.0625];   // what detail borne out at 1, 2 and 4 px counts for
  const DETAIL_FLOOR = 5e-6;        // about half a level
  const GRAIN_OVER = [4, 3, 2];     // extra smoothing (px at the coarser scale) before the two scales are compared
  /** m at half size, exactly two to one: an odd side gets one more row or column first, so a strip of
      the frame is halved just as the whole frame is */
  function halve(cv, m) {
    let ev = m; if (m.rows & 1 || m.cols & 1) { ev = new cv.Mat(); cv.copyMakeBorder(m, ev, 0, m.rows & 1, 0, m.cols & 1, cv.BORDER_REPLICATE); }
    const o = new cv.Mat(); cv.resize(ev, o, new cv.Size(ev.cols >> 1, ev.rows >> 1), 0, 0, cv.INTER_AREA);
    if (ev !== m) ev.delete(); return o;
  }
  /** m enlarged exactly k times and cut to w x h (its sides were rounded up when it was halved) */
  function enlarge(cv, m, k, w, h) {
    const u = new cv.Mat(); cv.resize(m, u, new cv.Size(m.cols * k, m.rows * k), 0, 0, cv.INTER_LINEAR);
    if (u.cols === w && u.rows === h) return u;
    const r = u.roi(new cv.Rect(0, 0, w, h)), o = r.clone(); r.delete(); u.delete(); return o;
  }
  /** How much detail g (a float grey) holds at half its size (F, smoothed by 4 full-size px) and
      where that is detail and not grain (trust: one 8-bit map per scale, each at half that scale's size). */
  function detailMap(cv, g) {
    const n = DETAIL_AT.length, E = []; let h = g, sg = 4;
    for (let L = 0; L <= n; L++) {
      E.push(focusMeasure(cv, h, Math.max(0.8, sg)));
      if (L === n) break;
      const d = halve(cv, h); if (h !== g) h.delete(); h = d; sg /= 2;
    }
    if (h !== g) h.delete();
    const hw = E[1].cols, hh = E[1].rows, F = new cv.Mat(hh, hw, cv.CV_32F, new cv.Scalar(DETAIL_FLOOR)), O = F.data32F, trust = [];
    for (let L = 0; L < n; L++) {
      const next = E[L + 1], size = new cv.Size(next.cols, next.rows), ks = new cv.Size(0, 0), s = GRAIN_OVER[L];
      const fine = halve(cv, E[L]); E[L].delete();
      const a = new cv.Mat(), b = new cv.Mat(); cv.GaussianBlur(fine, a, ks, s, s); cv.GaussianBlur(next, b, ks, s, s);
      const A = a.data32F, B = b.data32F, D = fine.data32F, c = 255 / (GRAIN[1] - GRAIN[0]), T = new Uint8Array(A.length);
      const s0 = GRAIN_STRONG[0] * GRAIN_STRONG[2] ** L, sc = 255 / (GRAIN_STRONG[1] * GRAIN_STRONG[2] ** L - s0);
      for (let k = 0; k < T.length; k++) { const t = Math.max((B[k] / (A[k] + 1e-12) - GRAIN[0]) * c, (D[k] - s0) * sc); T[k] = t <= 0 ? 0 : t >= 255 ? 255 : t; D[k] *= T[k] / 255; }
      a.delete(); b.delete(); trust.push({ data: T, cols: size.width, rows: size.height });
      let at = fine; if (L) { at = enlarge(cv, fine, 1 << L, hw, hh); fine.delete(); }
      const V = at.data32F, w = DETAIL_AT[L]; for (let k = 0; k < O.length; k++) O[k] += w * V[k];
      at.delete();
    }
    E[n].delete();
    return { F, trust };
  }
  /** One pyramid band's detail (bandEnergy) with its grain taken out: `trust` is that scale's map. */
  function bandDetail(cv, lap, trust) {
    const e = bandEnergy(cv, lap), t = cv.matFromArray(trust.rows, trust.cols, cv.CV_8U, trust.data), u = enlarge(cv, t, 2, e.cols, e.rows); t.delete();
    const E = e.data32F, U = u.data; for (let k = 0; k < E.length; k++) E[k] *= U[k] / 255;
    u.delete();
    return e;
  }

  /** Where each photo has usable pixels (1) vs the black clamp edge of a clip-on
      lens (0). The clamp is fixed to the phone, so it sits in the same place in every
      photo, and its inner edge is the rim of the lens: a circle (or an ellipse) round
      the frame. Candidates are near-black regions touching the frame edge; the clamp is
      accepted only if the ones present in (almost) every photo are matched by the
      outside of one circle or ellipse, with lit scene just inside its rim. A black
      night background, or a dark subject crossing the frame edge, follows the
      subject's outline instead, and is kept. */
  function vignetteMasks(cv, grays, W, H) {
    // the mask is the same for every photo, so one Mat is shared (was n full-size copies)
    const n = grays.length;
    const all = () => new Array(n).fill(new cv.Mat(H, W, cv.CV_8U, new cv.Scalar(1)));
    const model = clampModel(cv, grays, W, H);
    if (!model) return all();
    // the clamp's edge is soft (an out-of-focus lens barrel): keep 2.5% of the frame clear of it
    const { cx, cy, asp, R } = model, margin = 0.025 * Math.max(W, H);
    const m = new cv.Mat(H, W, cv.CV_8U), M = m.data, R2 = (R - margin) * (R - margin);
    for (let y = 0, k = 0; y < H; y++) {
      const dy = (y - cy) * asp;
      for (let x = 0; x < W; x++, k++) { const dx = x - cx; M[k] = dx * dx + dy * dy < R2 ? 1 : 0; }
    }
    return new Array(n).fill(m);
  }

  /** Fits the clamp's rim, at about 200 px wide. Returns {cx, cy, asp, R} in full-size
      pixels (outside the rim is clamp; asp stretches y: 1 = circle, W/H = an ellipse
      shaped like the frame), or null when there is no clamp. */
  function clampModel(cv, grays, W, H) {
    const n = grays.length;
    const f = Math.min(1, 200 / Math.max(W, H)), qw = Math.max(8, Math.round(W * f)), qh = Math.max(8, Math.round(H * f)), N = qw * qh;
    const cnt = new Uint8Array(N);
    for (const g0 of grays) {
      const g = asF(cv, g0), s = new cv.Mat(); cv.resize(g, s, new cv.Size(qw, qh), 0, 0, cv.INTER_AREA); if (g !== g0) g.delete();
      const b = new cv.Mat(); cv.GaussianBlur(s, b, new cv.Size(0, 0), 15 * f, 15 * f);
      const dark = new cv.Mat(); cv.threshold(b, dark, 0.12, 1, cv.THRESH_BINARY_INV); b.delete();
      const d8 = new cv.Mat(); dark.convertTo(d8, cv.CV_8U); dark.delete();
      const lab = new cv.Mat(); const nl = cv.connectedComponents(d8, lab); d8.delete();
      const L = lab.data32S, V = s.data32F;
      const edge = new Uint8Array(nl);
      for (let x = 0; x < qw; x++) { edge[L[x]] = 1; edge[L[(qh - 1) * qw + x]] = 1; }
      for (let y = 0; y < qh; y++) { edge[L[y * qw]] = 1; edge[L[y * qw + qw - 1]] = 1; }
      edge[0] = 0;
      // near-black regions only (median brightness under 0.06)
      const vals = new Map();
      for (let k = 0; k < N; k++) { const c = L[k]; if (!edge[c]) continue; let v = vals.get(c); if (!v) vals.set(c, v = []); v.push(V[k]); }
      const black = new Uint8Array(nl);
      for (const [c, v] of vals) { v.sort((p, q) => p - q); black[c] = v[v.length >> 1] < 0.06 ? 1 : 0; }
      for (let k = 0; k < N; k++) if (black[L[k]]) cnt[k]++;
      lab.delete(); s.delete();
    }
    const need = Math.max(1, Math.ceil(0.75 * n)), D = new Uint8Array(N);
    let A = 0;
    for (let k = 0; k < N; k++) if (cnt[k] >= need) { D[k] = 1; A++; }
    if (A < 0.003 * N) return null;
    // best rim: the outside of a circle or frame-shaped ellipse that matches D (IoU)
    const maxD = Math.ceil(Math.hypot(qw, qh * W / H)) + 2;
    const tot = new Float64Array(maxD), drk = new Float64Array(maxD);
    const score = (cx, cy, asp) => {
      tot.fill(0); drk.fill(0);
      for (let y = 0, k = 0; y < qh; y++) {
        const dy = (y + 0.5 - cy) * asp;
        for (let x = 0; x < qw; x++, k++) {
          const b = Math.min(maxD - 1, Math.floor(Math.hypot(x + 0.5 - cx, dy)));
          tot[b]++; if (D[k]) drk[b]++;
        }
      }
      let ot = 0, od = 0, best = { iou: 0, R: maxD };
      for (let r = maxD - 1; r > 0; r--) {
        ot += tot[r]; od += drk[r];
        const iou = od / (ot + A - od);
        if (iou > best.iou) best = { iou, R: r };
      }
      return best;
    };
    let best = { iou: 0 };
    for (const asp of [1, W / H]) {
      for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) {
        const cx = qw / 2 + i * 0.05 * qw, cy = qh / 2 + j * 0.05 * qh, r = score(cx, cy, asp);
        if (r.iou > best.iou) best = { iou: r.iou, R: r.R, cx, cy, asp };
      }
    }
    if (!best.cx) return null;
    for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) {          // refine the centre
      const cx = best.cx + i * 0.0125 * qw, cy = best.cy + j * 0.0125 * qh, r = score(cx, cy, best.asp);
      if (r.iou > best.iou) best = { iou: r.iou, R: r.R, cx, cy, asp: best.asp };
    }
    // the rim must be clean: lit scene just inside it, clamp just outside it
    const band = 0.04 * Math.max(qw, qh);
    let inN = 0, inD = 0, outN = 0, outD = 0, outside = 0;
    for (let y = 0, k = 0; y < qh; y++) {
      const dy = (y + 0.5 - best.cy) * best.asp;
      for (let x = 0; x < qw; x++, k++) {
        const d = Math.hypot(x + 0.5 - best.cx, dy);
        if (d >= best.R) outside++;
        if (d < best.R - 1 && d >= best.R - 1 - band) { inN++; inD += D[k]; }
        else if (d >= best.R && d < best.R + band) { outN++; outD += D[k]; }
      }
    }
    // and it must be out at the frame's edge: a rim tighter than 60% of the half-diagonal
    // would be a round subject on a black background, not a lens
    const halfDiag = Math.hypot(qw / 2, qh / 2 * best.asp);
    const ok = best.iou >= 0.8 && outN > 0 && outD / outN >= 0.85 && (inN === 0 || inD / inN <= 0.3) &&
      outside <= 0.4 * N && best.R >= 0.6 * halfDiag;
    if (!ok) return null;
    return { cx: best.cx / f, cy: best.cy / f, asp: best.asp, R: best.R / f, iou: best.iou };
  }

  /** Fills the part of each lined-up photo that lies outside its own pixels with
      the average of the photos that do have pixels there (the reference where
      nobody does), so pyramids see no false edges at a photo's border.
      Returns, per photo, the share of the reference's view it covers. */
  function fillUncovered(cv, warped, wmask, ref) {
    // same as before, a band of rows at a time through the store (works for a disk store too)
    const n = warped.length, W = warped[0].cols, H = warped[0].rows, BAND = 128;
    let refArea = 0; const both = new Array(n).fill(0);
    for (let r0 = 0; r0 < H; r0 += BAND) {
      const r1 = Math.min(H, r0 + BAND), N = (r1 - r0) * W;
      const D = warped.map(p => STORE.get(p.h, r0 * W * 3, N * 3)), Mk = wmask.map(p => STORE.get(p.h, r0 * W, N));
      const sum = new Float32Array(N * 3), cnt = new Uint8Array(N);
      for (let i = 0; i < n; i++) {
        const Di = D[i], M = Mk[i];
        for (let k = 0, q = 0; k < N; k++, q += 3) if (M[k]) { sum[q] += Di[q]; sum[q + 1] += Di[q + 1]; sum[q + 2] += Di[q + 2]; cnt[k]++; }
      }
      const R = D[ref], MR = Mk[ref];
      for (let k = 0; k < N; k++) if (MR[k]) refArea++;
      for (let i = 0; i < n; i++) {
        const Di = D[i], M = Mk[i]; let changed = false;
        for (let k = 0, q = 0; k < N; k++, q += 3) {
          if (M[k]) { if (MR[k]) both[i]++; continue; }
          if (cnt[k]) { const c = cnt[k]; Di[q] = sum[q] / c + 0.5; Di[q + 1] = sum[q + 1] / c + 0.5; Di[q + 2] = sum[q + 2] / c + 0.5; changed = true; }
          else if (i !== ref) { Di[q] = R[q]; Di[q + 1] = R[q + 1]; Di[q + 2] = R[q + 2]; changed = true; }
        }
        if (changed) STORE.set(warped[i].h, r0 * W * 3, Di);
      }
    }
    return both.map(b => refArea ? b / refArea : 1);
  }

  /** A photo's coverage at half size: 1 well inside its own pixels, easing to 0
      over a band of ~1.5% of the frame at its border. */
  function coverMap(cv, mask8, hw, hh) {
    const m = new cv.Mat(); cv.resize(mask8, m, new cv.Size(hw, hh), 0, 0, cv.INTER_NEAREST);
    // distance to the nearest pixel outside the photo (the frame edge counts as inside)
    const p = new cv.Mat(); cv.copyMakeBorder(m, p, 1, 1, 1, 1, cv.BORDER_REPLICATE); m.delete();
    const d = new cv.Mat(); cv.distanceTransform(p, d, cv.DIST_L2, 3); p.delete();
    const c = d.roi(new cv.Rect(1, 1, hw, hh)), out = c.clone(); c.delete(); d.delete();
    const band = Math.max(4, 0.015 * Math.max(hw, hh)), O = out.data32F;
    for (let k = 0; k < O.length; k++) { const t = Math.min(1, O[k] / band); O[k] = t * t * (3 - 2 * t); }
    return out;
  }

  /** Two photos are framed the same if their line-ups put every corner within
      0.5% of the frame of each other (an edited or resized copy of one shot). */
  function sameFraming(Ha, Hb, W, H) {
    const lim = 0.005 * Math.max(W, H);
    for (const [x, y] of [[0, 0], [W, 0], [0, H], [W, H], [W / 2, H / 2]]) {
      const pa = applyH(Ha, x, y), pb = applyH(Hb, x, y);
      if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > lim) return false;
    }
    return true;
  }
  function applyH(h, x, y) { const w = h[6] * x + h[7] * y + h[8]; return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w]; }
  function maskedMean(A, C) {
    let s = 0, w = 0;
    for (let k = 0; k < A.length; k++) { s += A[k] * C[k]; w += C[k]; }
    return w > 1e-6 ? s / w : 0;
  }

  function orderFrames(cv, grays, info = null) {
    const n = grays.length;
    if (n < 3) return [...Array(n).keys()];
    const V = grays.map(g0 => {
      const g = asF(cv, g0), s = new cv.Mat(); cv.resize(g, s, new cv.Size(512, 384), 0, 0, cv.INTER_AREA); if (g !== g0) g.delete();
      const f = focusMeasure(cv, s, 6); s.delete();
      const d = Float64Array.from(f.data32F, x => Math.log(x + 1e-7)); f.delete();
      let mu = 0; for (const x of d) mu += x; mu /= d.length;
      let sd = 0; for (const x of d) sd += (x - mu) ** 2; sd = Math.sqrt(sd / d.length) || 1;
      for (let i = 0; i < d.length; i++) d[i] = (d[i] - mu) / sd;
      return d;
    });
    const C = [...Array(n)].map(() => new Float64Array(n));
    for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
      let s = 0; const a = V[i], b = V[j];
      for (let k = 0; k < a.length; k++) s += a[k] * b[k];
      C[i][j] = C[j][i] = Math.max(0, Math.min(1, s / a.length));
    }
    const Lp = C.map((row, i) => row.map((v, j) => (i === j ? row.reduce((p, q) => p + q, 0) - v : -v)));
    const { vals, vecs } = jacobi(Lp);
    const idx = [...vals.keys()].sort((a, b) => vals[a] - vals[b]);
    const fied = idx[1];
    if (info) { info.C = C.map(r => Array.from(r)); info.fiedler = vecs.map(v => v[fied]); info.lambda2 = vals[fied]; }
    return [...Array(n).keys()].sort((a, b) => vecs[a][fied] - vecs[b][fied]);
  }

  function jacobi(A0) {
    const n = A0.length, A = A0.map(r => Float64Array.from(r));
    const V = [...Array(n)].map((_, i) => { const r = new Float64Array(n); r[i] = 1; return r; });
    for (let sweep = 0; sweep < 100; sweep++) {
      let off = 0;
      for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p][q] ** 2;
      if (off < 1e-18) break;
      for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
        if (Math.abs(A[p][q]) < 1e-15) continue;
        const th = (A[q][q] - A[p][p]) / (2 * A[p][q]);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k][p], akq = A[k][q];
          A[k][p] = c * akp - s * akq; A[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p][k], aqk = A[q][k];
          A[p][k] = c * apk - s * aqk; A[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k][p], vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
        }
      }
    }
    return { vals: A.map((r, i) => r[i]), vecs: V };
  }

  function to8(cv, g) { const u = new cv.Mat(); g.convertTo(u, cv.CV_8U, 255); return u; }

  /** AKAZE features of one photo on a downscaled copy, found once and reused for
      every pair the photo is matched in. */
  function features(cv, cache, i, g, m, pre, extra = false) {
    if (cache && cache.has(i)) return cache.get(i);
    // g arrives already at the feature scale `pre` (same resize as before, done at load)
    const s = pre;
    const u = g.type() === cv.CV_8U ? g.clone() : to8(cv, g);
    const mm = new cv.Mat(); cv.resize(m, mm, new cv.Size(u.cols, u.rows), 0, 0, cv.INTER_NEAREST);
    const ak = new cv.AKAZE(); ak.setThreshold(0.0005);
    const kv = new cv.KeyPointVector(), d = new cv.Mat();
    ak.detectAndCompute(u, mm, kv, d);
    const pts = new Float32Array(kv.size() * 2);
    for (let k = 0; k < kv.size(); k++) { const p = kv.get(k).pt; pts[2 * k] = p.x; pts[2 * k + 1] = p.y; }
    const f = { s, pts, d, n: pts.length / 2 };
    if (extra) {                                         // "watch the maths": each landmark's size, angle, strength
      const K = kv.size(); f.sz = new Float32Array(K); f.ang = new Float32Array(K); f.resp = new Float32Array(K);
      for (let k = 0; k < K; k++) { const q = kv.get(k); f.sz[k] = q.size; f.ang[k] = q.angle; f.resp[k] = q.response; }
    }
    kv.delete(); ak.delete(); u.delete(); mm.delete();
    if (cache) cache.set(i, f);
    return f;
  }

  function homography(cv, srcG, dstG, mSrc, mDst, cache, iSrc, iDst, pre) {
    // features on a downscaled copy (speed), H rescaled to full size
    const F1 = features(cv, cache, iSrc, srcG, mSrc, pre), F2 = features(cv, cache, iDst, dstG, mDst, pre);
    const s = F1.s, d1 = F1.d, d2 = F2.d;
    let res = { H: eye3(), inliers: 0 };
    if (F1.n >= 20 && F2.n >= 20) {
      const bf = new cv.BFMatcher(cv.NORM_HAMMING, false); const mv = new cv.DMatchVectorVector();
      bf.knnMatch(d1, d2, mv, 2);
      const p1 = [], p2 = [], w1 = [], w2 = [];       // w: looser ratio test, for the rough fallback
      const mi = [];                                  // per p1 pair: query, train, best and runner-up distance
      for (let i = 0; i < mv.size(); i++) {
        const m = mv.get(i);
        if (m.size() < 2) { m.delete(); continue; }
        const x = m.get(0), y = m.get(1);
        if (x.distance < 0.92 * y.distance) {
          w1.push(F1.pts[2 * x.queryIdx], F1.pts[2 * x.queryIdx + 1]); w2.push(F2.pts[2 * x.trainIdx], F2.pts[2 * x.trainIdx + 1]);
        }
        if (x.distance < 0.8 * y.distance) {
          p1.push(F1.pts[2 * x.queryIdx], F1.pts[2 * x.queryIdx + 1]); p2.push(F2.pts[2 * x.trainIdx], F2.pts[2 * x.trainIdx + 1]);
          mi.push(x.queryIdx, x.trainIdx, x.distance, y.distance);
        }
        m.delete();
      }
      mv.delete(); bf.delete();
      if (p1.length / 2 >= 20) {
        const fit = (q1, q2, thr) => {
          const P1 = cv.matFromArray(q1.length / 2, 1, cv.CV_32FC2, q1), P2 = cv.matFromArray(q2.length / 2, 1, cv.CV_32FC2, q2);
          const inl = new cv.Mat();
          const Hm = cv.findHomography(P1, P2, cv.RANSAC, thr, inl, 5000, 0.999);
          let out = null;
          if (Hm && !Hm.empty()) {
            const src = [], dst = [], osrc = [], odst = [], I = inl.data, idx = [];
            for (let i = 0; i < I.length; i++) if (I[i]) { src.push(q1[2 * i], q1[2 * i + 1]); dst.push(q2[2 * i], q2[2 * i + 1]); idx.push(i); } else { osrc.push(q1[2 * i], q1[2 * i + 1]); odst.push(q2[2 * i], q2[2 * i + 1]); }
            out = { h: Array.from(Hm.data64F), inliers: src.length / 2, src, dst, osrc, odst, idx, strict: q1 === p1 };
          }
          if (Hm) Hm.delete(); inl.delete(); P1.delete(); P2.delete();
          return out;
        };
        let best = fit(p1, p2, 3.0 * s + 0.5);
        // A photo framed far from the rest (turned, zoomed, shot from a step to the side)
        // with a 3D subject in it: few matches fit one exact plane, so the strict fit finds
        // too few. Look for the rough turn-shift-zoom first, which tolerates parallax, then
        // fit the plane to the matches that agree with it.
        let rough = false;
        if (!best || best.inliers < 40) {
          // the looser ratio test keeps more true matches on fine, similar-looking detail
          // (fungal strands, setae); the turn-shift-zoom consensus sorts them out
          const sim = similarityInliers(w1, w2, 8 * s + 1);
          if (sim.keep.length >= 12 && (!best || sim.keep.length > best.inliers)) {
            const q1 = [], q2 = [];
            for (const i of sim.keep) { q1.push(w1[2 * i], w1[2 * i + 1]); q2.push(w2[2 * i], w2[2 * i + 1]); }
            const loose = q1.length >= 16 ? fit(q1, q2, 8 * s + 1) : null;
            const [A, B, tx, ty] = sim.model;
            best = loose && loose.inliers >= 0.7 * sim.keep.length ? loose
              : { h: [A, -B, tx, B, A, ty, 0, 0, 1], inliers: sim.keep.length, src: q1, dst: q2 };
            rough = true;                                  // a starting point: fine-tuning decides
          }
        }
        if (best) {
          // rescale: H_full = S^-1 H S
          const S = [s, 0, 0, 0, s, 0, 0, 0, 1], Si = [1 / s, 0, 0, 0, 1 / s, 0, 0, 0, 1];
          res = { H: mul3(mul3(Si, best.h), S), inliers: best.inliers, src: best.src.map(v => v / s), dst: best.dst.map(v => v / s), rough,
            cand: p1.length / 2, osrc: (best.osrc || []).map(v => v / s), odst: (best.odst || []).map(v => v / s), thr: (3.0 * s + 0.5) / s };
          if (best.strict && best.idx && best.idx.length) {
            // a typical agreeing pair (median distance), with both fingerprints, for the view
            const k = best.idx.slice().sort((a, b) => mi[4 * a + 2] - mi[4 * b + 2])[best.idx.length >> 1];
            const qi = mi[4 * k], ti = mi[4 * k + 1], c1 = d1.cols, c2 = d2.cols;
            res.fp = { a: d1.data.slice(qi * c1, (qi + 1) * c1), b: d2.data.slice(ti * c2, (ti + 1) * c2), d1: mi[4 * k + 2], d2: mi[4 * k + 3],
              pa: [p1[2 * k] / s, p1[2 * k + 1] / s], pb: [p2[2 * k] / s, p2[2 * k + 1] / s] };
          }
        }
      }
    }
    if (!cache) { d1.delete(); d2.delete(); }
    return res;
  }

  /** RANSAC for a turn + shift + zoom (two matches fix one), then the indices of the
      matches within thr of the best one. Tolerates the parallax a full homography
      fit with a tight threshold rejects. */
  function similarityInliers(p1, p2, thr) {
    const n = p1.length / 2; if (n < 2) return { keep: [], model: null };
    let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const t2 = thr * thr; let bestN = 0, bestM = null;
    const count = (a, b, tx, ty) => {
      let c = 0;
      for (let i = 0; i < n; i++) {
        const x = p1[2 * i], y = p1[2 * i + 1];
        const dx = a * x - b * y + tx - p2[2 * i], dy = b * x + a * y + ty - p2[2 * i + 1];
        if (dx * dx + dy * dy < t2) c++;
      }
      return c;
    };
    for (let it = 0; it < 3000; it++) {
      const i = Math.floor(rnd() * n), j = Math.floor(rnd() * n); if (i === j) continue;
      const ux = p1[2 * j] - p1[2 * i], uy = p1[2 * j + 1] - p1[2 * i + 1];
      const vx = p2[2 * j] - p2[2 * i], vy = p2[2 * j + 1] - p2[2 * i + 1];
      const d = ux * ux + uy * uy; if (d < 100) continue;
      const a = (ux * vx + uy * vy) / d, b = (ux * vy - uy * vx) / d;
      const sc = Math.hypot(a, b); if (sc < 0.6 || sc > 1.7) continue;           // a lean-in, not a teleport
      const tx = p2[2 * i] - (a * p1[2 * i] - b * p1[2 * i + 1]), ty = p2[2 * i + 1] - (b * p1[2 * i] + a * p1[2 * i + 1]);
      const c = count(a, b, tx, ty);
      if (c > bestN) { bestN = c; bestM = [a, b, tx, ty]; }
    }
    if (!bestM) return { keep: [], model: null };
    // refit on the inliers (least squares), then collect them again
    let [a, b, tx, ty] = bestM;
    for (let pass = 0; pass < 2; pass++) {
      const idx = [];
      for (let i = 0; i < n; i++) {
        const x = p1[2 * i], y = p1[2 * i + 1];
        const dx = a * x - b * y + tx - p2[2 * i], dy = b * x + a * y + ty - p2[2 * i + 1];
        if (dx * dx + dy * dy < t2) idx.push(i);
      }
      if (idx.length < 3) break;
      let mx = 0, my = 0, nx = 0, ny = 0;
      for (const i of idx) { mx += p1[2 * i]; my += p1[2 * i + 1]; nx += p2[2 * i]; ny += p2[2 * i + 1]; }
      mx /= idx.length; my /= idx.length; nx /= idx.length; ny /= idx.length;
      let sxx = 0, sab = 0, sba = 0;
      for (const i of idx) {
        const ux = p1[2 * i] - mx, uy = p1[2 * i + 1] - my, vx = p2[2 * i] - nx, vy = p2[2 * i + 1] - ny;
        sxx += ux * ux + uy * uy; sab += ux * vx + uy * vy; sba += ux * vy - uy * vx;
      }
      if (sxx <= 0) break;
      a = sab / sxx; b = sba / sxx; tx = nx - (a * mx - b * my); ty = ny - (b * mx + a * my);
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      const x = p1[2 * i], y = p1[2 * i + 1];
      const dx = a * x - b * y + tx - p2[2 * i], dy = b * x + a * y + ty - p2[2 * i + 1];
      if (dx * dx + dy * dy < t2) out.push(i);
    }
    return { keep: out, model: [a, b, tx, ty] };
  }

  function gradMag(cv, g, sigma = 2) {
    const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), sigma, sigma);
    const gx = new cv.Mat(), gy = new cv.Mat();
    cv.Sobel(b, gx, cv.CV_32F, 1, 0); cv.Sobel(b, gy, cv.CV_32F, 0, 1); b.delete();
    const m = new cv.Mat(); cv.magnitude(gx, gy, m); gx.delete(); gy.delete();
    cv.GaussianBlur(m, m, new cv.Size(0, 0), sigma, sigma);
    return m;
  }

  /** Median distance between where a line-up puts matched features and where they were matched. */
  function pairError(H, pairs) {
    const e = [], S = pairs.src, D = pairs.dst;
    for (let i = 0; i + 1 < S.length; i += 2) { const p = applyH(H, S[i], S[i + 1]); e.push(Math.hypot(p[0] - D[i], p[1] - D[i + 1])); }
    if (!e.length) return 0;
    e.sort((x, y) => x - y); return e[e.length >> 1];
  }

  /** ECC fine-tuning of a line-up. The result must still agree with the matched
      features. With repeating texture in view (an insect screen) ECC locks onto
      whichever cells are nearest and shears the background while the subject's
      features stay put, and two photos fine-tuned that way end up a fraction of a
      cell apart; there the features' line-up is kept and the flow does the rest. */
  function eccRefine(cv, srcG, dstG, H, mask, pairs, repeating, rough, big, pre, skipHalf = false) {
    if (repeating) return { H, ok: false, skipped: true };
    // srcG/dstG are the <= 1600 px greys (scale `pre`); big is the full working size
    if (rough) {
      // a rough start (photo framed far from the rest): first line up the overall shapes,
      // blurred enough that focus differences don't matter, then the usual fine-tune
      const c = eccStage(cv, srcG, dstG, H, mask, Math.min(0.25, 500 / big), 0.006 * big, 100, pre);
      if (c && (!pairs || pairError(c, pairs) < Math.max(12, 0.012 * big))) H = c;
      else return { H, ok: false };
    }
    // half size first (a quarter of the work per step, most of the steps), then a few
    // steps at the working size; each stops once the change is under 1e-5
    // (skipHalf: H already came out of the half-size stage, eccHalf, before the plan)
    const half = skipHalf ? null : eccStage(cv, srcG, dstG, H, mask, Math.min(0.25, 550 / big), 2, 100, pre);
    const Hn = eccStage(cv, srcG, dstG, half || H, mask, Math.min(0.5, 1100 / big), 2, 25, pre);
    if (!Hn) return { H, ok: false };
    const e0 = pairs ? pairError(H, pairs) : 0, e1 = pairs ? pairError(Hn, pairs) : 0;
    if (!(e1 < Math.max(4, 0.004 * big, 2 * e0))) return { H, ok: false };
    return { H: Hn, ok: true, rho: Hn.rho };
  }

  /** How strongly fine detail repeats (an insect screen, woven fabric), 0 = not at all.
      The autocorrelation of fine detail falls away from zero shift; a repeating
      pattern makes it come back up at the repeat distance. The score is how far it
      rebounds (the best local peak above the lowest point on the way out to it). */
  function repeatScore(cv, g) {
    const s = Math.min(1, 1024 / Math.max(g.cols, g.rows));
    const r = new cv.Mat(); cv.resize(g, r, new cv.Size(0, 0), s, s, cv.INTER_AREA);
    const b = new cv.Mat(); cv.GaussianBlur(r, b, new cv.Size(0, 0), 6, 6);
    const hp0 = new cv.Mat(); cv.subtract(r, b, hp0); b.delete(); r.delete();
    // padded (with zeros) to a size the DFT does fast: a 16:9 frame shrinks to 577 rows, a prime,
    // and a prime-sized DFT took 13x as long (577x1024: 158 ms against 12 ms at 576)
    const pw = cv.getOptimalDFTSize(hp0.cols), ph = cv.getOptimalDFTSize(hp0.rows), hp = new cv.Mat();
    if (pw === hp0.cols && ph === hp0.rows) hp0.copyTo(hp);
    else cv.copyMakeBorder(hp0, hp, 0, ph - hp0.rows, 0, pw - hp0.cols, cv.BORDER_CONSTANT, new cv.Scalar(0));
    hp0.delete();
    const W = hp.cols, H = hp.rows;
    const F = new cv.Mat(); cv.dft(hp, F, cv.DFT_COMPLEX_OUTPUT); hp.delete();
    const Fd = F.data32F;
    for (let i = 0; i < Fd.length; i += 2) { Fd[i] = Fd[i] * Fd[i] + Fd[i + 1] * Fd[i + 1]; Fd[i + 1] = 0; }
    const A = new cv.Mat(); cv.dft(F, A, cv.DFT_INVERSE | cv.DFT_REAL_OUTPUT | cv.DFT_SCALE); F.delete();
    const D = A.data32F, a0 = D[0] || 1e-12;
    const val = (dx, dy) => D[((dy + H) % H) * W + ((dx + W) % W)] / a0;
    const rmax = Math.floor(Math.min(W, H) / 4);
    let best = 0;
    for (let dy = -rmax; dy <= rmax; dy++) for (let dx = 0; dx <= rmax; dx++) {
      const rr = dx * dx + dy * dy; if (rr < 9 || rr > rmax * rmax) continue;
      const v = val(dx, dy); if (v < 0.15) continue;
      let peak = true;
      for (let j = -1; j <= 1 && peak; j++) for (let i = -1; i <= 1; i++) if ((i || j) && val(dx + i, dy + j) > v) { peak = false; break; }
      if (!peak) continue;
      let lo = v; const steps = Math.ceil(Math.sqrt(rr) * 2);
      for (let t = 1; t < steps; t++) lo = Math.min(lo, val(Math.round(dx * t / steps), Math.round(dy * t / steps)));
      best = Math.max(best, v - lo);
    }
    A.delete();
    return best;
  }

  /** eccRefine's first stage alone (half size), kept only if it still agrees with the matched features */
  function eccHalf(cv, srcG, dstG, H, mask, pairs, big, pre) {
    const half = eccStage(cv, srcG, dstG, H, mask, Math.min(0.25, 550 / big), 2, 100, pre);
    if (!half) return null;
    const e0 = pairs ? pairError(H, pairs) : 0, e1 = pairs ? pairError(half, pairs) : 0;
    return e1 < Math.max(4, 0.004 * big, 2 * e0) ? half : null;
  }
  /** How well a photo laid over the reference by H matches it: the correlation of their detail
      (nccBand) at FIT_SIDE across. For choosing between two line-ups of the same photo. */
  const FIT_SIDE = 800, FIT_CLEAR = 0.02;
  function lineupScore(cv, srcG, dstG, H, mask, big, pre) {
    const sc = Math.min(pre, FIT_SIDE / big), k = sc / pre, f = Math.max(0.4, sc);
    const small = (g) => { const o = new cv.Mat(); cv.resize(g, o, new cv.Size(0, 0), k, k, cv.INTER_AREA); const F = asF(cv, o); if (F !== o) o.delete(); return F; };
    const s = small(srcG), d = small(dstG), m = new cv.Mat(), size = new cv.Size(d.cols, d.rows);
    cv.resize(mask, m, size, 0, 0, cv.INTER_NEAREST);
    const M = cv.matFromArray(3, 3, cv.CV_64F, mul3(mul3([sc, 0, 0, 0, sc, 0, 0, 0, 1], H), [1 / sc, 0, 0, 0, 1 / sc, 0, 0, 0, 1]));
    const w = new cv.Mat(), wm = new cv.Mat();
    cv.warpPerspective(s, w, M, size, cv.INTER_LINEAR, cv.BORDER_REFLECT); cv.warpPerspective(m, wm, M, size, cv.INTER_NEAREST, cv.BORDER_CONSTANT, new cv.Scalar(0));
    cv.bitwise_and(wm, m, wm);
    const a = nccBand(cv, w, f), b = nccBand(cv, d, f), r = nccScore(a.data32F, b.data32F, wm.data, 1);
    [s, d, m, M, w, wm, a, b].forEach(x => x.delete());
    return r;
  }
  function eccStage(cv, srcG, dstG, H, mask, scale, sigma, iters = 100, pre = 1) {
    // shrink first, then gradients at that size (blur scaled to match): same result, a
    // fraction of the work. The greys arrive at scale `pre` already.
    const s0 = new cv.Mat(), d0 = new cv.Mat(), m = new cv.Mat();
    const sF = asF(cv, srcG), dF = asF(cv, dstG);
    cv.resize(sF, s0, new cv.Size(0, 0), scale / pre, scale / pre, cv.INTER_AREA);
    cv.resize(dF, d0, new cv.Size(0, 0), scale / pre, scale / pre, cv.INTER_AREA);
    if (sF !== srcG) sF.delete(); if (dF !== dstG) dF.delete();
    const sg = Math.max(0.5, sigma * scale);
    const s = gradMag(cv, s0, sg), d = gradMag(cv, d0, sg);
    cv.resize(mask, m, new cv.Size(d.cols, d.rows), 0, 0, cv.INTER_NEAREST);
    s0.delete(); d0.delete();
    const S = [scale, 0, 0, 0, scale, 0, 0, 0, 1], Si = [1 / scale, 0, 0, 0, 1 / scale, 0, 0, 0, 1];
    const Wm = cv.matFromArray(3, 3, cv.CV_32F, mul3(mul3(S, inv3(H)), Si));
    let out = null;
    try {
      const rho = cv.findTransformECC(d, s, Wm, cv.MOTION_HOMOGRAPHY, new cv.TermCriteria(3, iters, 1e-5), m, 5);
      const Hn = inv3(mul3(mul3(Si, Array.from(Wm.data32F)), S));
      if (Hn.every(isFinite)) { out = Hn; out.rho = rho; }   // the correlation it reached (for the maths view)
    } catch (e) { if (typeof process !== "undefined" && process.env.ECCDBG) console.log("ECC err", typeof e === "number" && cv.exceptionFromPtr ? cv.exceptionFromPtr(e).msg : e); }
    [s, d, m, Wm].forEach(x => x.delete());
    return out;
  }

  /** The reference's side of the flow stage, made once: the small defocus-equalised copy the
      flow is worked out on, the shrunk copy the gate compares with, its half-size copy and blur
      (ghost maps, subject agreement) and its band-passed copy (the detail-correlation check). */
  function refCache(cv, refF, hw, hh) {
    const W = refF.cols, H = refF.rows, s = Math.min(1, 1100 / Math.max(W, H));
    const a = flowPrep(cv, refF, s), af = new cv.Mat(); a.convertTo(af, cv.CV_32F);
    const w = Math.round(W * s), h = Math.round(H * s);
    const rs = new cv.Mat(); cv.resize(refF, rs, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    const half = halfOf(cv, refF, hw, hh);
    const blurHalf = new cv.Mat(); cv.GaussianBlur(half, blurHalf, new cv.Size(0, 0), 3, 3);
    const f = W > 1200 ? 0.5 : 1;                          // as bandNCC: half size for big photos
    const band = nccBand(cv, f === 1 ? refF : half, f);
    return { W, H, s, a, af, rs, half, blurHalf, f, band, focusHalf: null, free() { [a, af, rs, half, blurHalf, band, this.focusHalf].forEach(m => m && m.delete()); } };
  }
  function flowPrep(cv, g, s) {
    const W = g.cols, H = g.rows;
    const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), 2.5, 2.5);
    const r = new cv.Mat(); cv.resize(b, r, new cv.Size(Math.round(W * s), Math.round(H * s)), 0, 0, cv.INTER_AREA); b.delete();
    const u = to8(cv, r); r.delete(); return u;
  }
  /** Half size (each 2 x 2 block averaged). */
  function halfOf(cv, g, hw, hh) { const o = new cv.Mat(); cv.resize(g, o, new cv.Size(hw, hh), 0, 0, cv.INTER_AREA); return o; }

  /** Farneback at reduced size on defocus-equalised images, then masked normalised-convolution
      smoothing (mirrors stacker.py). Returns the flow at that working size (fs, in its own
      pixels) and the two-way check (fb); flowField() gives it at full size, band by band. */
  function denseFlow(cv, rc, movG, mask, repeating = false) {
    const W = rc.W, H = rc.H, s = rc.s;
    const a = rc.a, b = flowPrep(cv, movG, s);
    const fs = new cv.Mat(), bs = new cv.Mat();
    cv.calcOpticalFlowFarneback(a, b, fs, 0.5, 5, 21, 3, 7, 1.5, 0);   // reference -> photo
    cv.calcOpticalFlowFarneback(b, a, bs, 0.5, 5, 21, 3, 7, 1.5, 0);   // photo -> reference
    // two-way check: following the flow there and back should land where it started
    // (within ~1 px at this size). It fails at occlusions and on repeating texture.
    const bw = remapMat(cv, bs, fs, cv.INTER_LINEAR); bs.delete();
    const fb = new cv.Mat(fs.rows, fs.cols, cv.CV_32F), FB = fb.data32F, Fl = fs.data32F, Bw = bw.data32F;
    for (let i = 0; i < FB.length; i++) {
      const e = Math.hypot(Fl[2 * i] + Bw[2 * i], Fl[2 * i + 1] + Bw[2 * i + 1]);
      FB[i] = Math.min(1, Math.max(0, 1 - (e - 1) / 2));
    }
    bw.delete();
    // smoothness check: flow that ripples (locked onto different cells of a repeating mesh from
    // place to place) passes the two-way check but bends straight threads into waves. That only
    // happens with a repeating pattern in view, so the tight limit applies only then. Without
    // one, a steep but honest correction must pass: a subject standing proud of the surface the
    // line-up was fitted to is seen from a different angle in each photo, and its correction
    // changes by 0.3-0.5 px per px across it (beetle on a ledge, 6 Dec 2026: the tight limit
    // zeroed the whole body's correction, it stayed 13-20 px out, and the sharp half of the
    // beetle was then refused as "moved"). There only a correction that folds (about 1 px per px)
    // is stopped; the two-way check and the gate still decide the rest.
    const rip = flowRipple(cv, fs), [r0, r1] = repeating ? RIPPLE_MESH : RIPPLE_FREE;
    for (let i = 0; i < FB.length; i++) FB[i] *= Math.min(1, Math.max(0, 1 - (rip[i] - r0) / (r1 - r0)));
    cv.GaussianBlur(fb, fb, new cv.Size(0, 0), 2, 2);
    // confidence: agreement of the blurred images after warping, where the two-way check
    // passes; the flow is smoothed by it (normalised convolution), all at the working size
    const w = fs.cols, h = fs.rows;
    const af = rc.af, bf = new cv.Mat(); b.convertTo(bf, cv.CV_32F); b.delete();
    const wb = remapMat(cv, bf, fs, cv.INTER_LINEAR); bf.delete();
    const ms = new cv.Mat(); cv.resize(mask, ms, new cv.Size(w, h), 0, 0, cv.INTER_NEAREST);
    const conf = new cv.Mat(h, w, cv.CV_32F); const Cf = conf.data32F, R = af.data32F, Wb = wb.data32F, Mk = ms.data, FBs = fb.data32F;
    for (let i = 0; i < Cf.length; i++) Cf[i] = Mk[i] ? Math.exp(-Math.abs(Wb[i] - R[i]) / 12) * FBs[i] : 0;
    wb.delete(); ms.delete();
    const smooth = 4 * s * Math.max(W, H) / 2212;
    const den = new cv.Mat(); cv.GaussianBlur(conf, den, new cv.Size(0, 0), smooth, smooth);
    const ch = new cv.MatVector(); cv.split(fs, ch);
    for (let c = 0; c < 2; c++) {
      const x = ch.get(c); cv.multiply(x, conf, x);
      cv.GaussianBlur(x, x, new cv.Size(0, 0), smooth, smooth);
      const X = x.data32F, D = den.data32F;
      for (let i = 0; i < X.length; i++) X[i] = X[i] / (D[i] + 1e-4) * FBs[i];   // where the two-way check fails, keep the plain line-up
      ch.set(c, x); x.delete();
    }
    cv.merge(ch, fs); ch.delete(); conf.delete(); den.delete();
    return { fs, fb, s, W, H };
  }

  // how fast the correction may change from pixel to pixel (flowRipple: from fully allowed to none):
  // tight with a repeating pattern in view (mesh scenes ripple at 0.2+), loose otherwise
  const RIPPLE_MESH = [0.08, 0.20], RIPPLE_FREE = [0.6, 1.0];
  /** How fast a flow field changes from pixel to pixel (px per px, lightly smoothed). */
  function flowRipple(cv, flow) {
    const ch = new cv.MatVector(); cv.split(flow, ch);
    const R = new cv.Mat(flow.rows, flow.cols, cv.CV_32F, new cv.Scalar(0));
    for (let c = 0; c < 2; c++) {
      const x = ch.get(c), gx = new cv.Mat(), gy = new cv.Mat();
      cv.GaussianBlur(x, x, new cv.Size(0, 0), 1, 1);
      cv.Sobel(x, gx, cv.CV_32F, 1, 0, 3, 0.125); cv.Sobel(x, gy, cv.CV_32F, 0, 1, 3, 0.125);
      const A = R.data32F, X = gx.data32F, Y = gy.data32F;
      for (let i = 0; i < A.length; i++) A[i] += Math.abs(X[i]) + Math.abs(Y[i]);
      x.delete(); gx.delete(); gy.delete();
    }
    ch.delete();
    cv.GaussianBlur(R, R, new cv.Size(0, 0), 3, 3);
    const out = Float32Array.from(R.data32F); R.delete();
    return out;
  }

  /** Where the flow really improves the line-up (0..1, at the flow's working size). The full-size
      flow, as it would be brought back down to the working size, is warped against the plain
      line-up there. */
  function gateFlow(cv, fl, rc, movG) {
    const W = fl.W, H = fl.H, k = fl.s, w = fl.fs.cols, h = fl.fs.rows;
    const rs = rc.rs, ms = new cv.Mat(); cv.resize(movG, ms, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
    // the full-size flow (made from fs: upsized, in full-size pixels, clamped) sampled back down
    // to w x h the way cv.resize(INTER_LINEAR) samples, times k
    const fs = new cv.Mat(h, w, cv.CV_32FC2), FS = fs.data32F, F = fl.fs.data32F;
    const ux = linearTaps(W, w), uy = linearTaps(H, h), dx = linearTaps(w, W), dy = linearTaps(h, H), maxPx = 0.04 * Math.max(W, H), near = maxPx * maxPx * 0.999;
    const full = (x, y, out) => {                       // full-size flow at pixel (x, y), not yet gated
      const r0 = uy.i0[y], r1 = Math.min(h - 1, r0 + 1), wy = uy.w1[y], c0 = ux.i0[x], c1 = Math.min(w - 1, c0 + 1), wx = ux.w1[x];
      const p00 = 2 * (r0 * w + c0), p01 = 2 * (r0 * w + c1), p10 = 2 * (r1 * w + c0), p11 = 2 * (r1 * w + c1);
      let u = Math.fround(Math.fround(F[p00] * (1 - wx) + F[p01] * wx) * (1 - wy) + Math.fround(F[p10] * (1 - wx) + F[p11] * wx) * wy);
      let v = Math.fround(Math.fround(F[p00 + 1] * (1 - wx) + F[p01 + 1] * wx) * (1 - wy) + Math.fround(F[p10 + 1] * (1 - wx) + F[p11 + 1] * wx) * wy);
      u = Math.fround(u / k); v = Math.fround(v / k);
      if (u * u + v * v > near) { const m = Math.hypot(u, v); if (m > maxPx) { u = Math.fround(u * (maxPx / m)); v = Math.fround(v * (maxPx / m)); } }
      out[0] = u; out[1] = v;
    };
    const q00 = [0, 0], q01 = [0, 0], q10 = [0, 0], q11 = [0, 0];
    for (let y = 0, o = 0; y < h; y++) {
      const r0 = dy.i0[y], r1 = Math.min(H - 1, r0 + 1), wy = dy.w1[y];
      for (let x = 0; x < w; x++, o += 2) {
        const c0 = dx.i0[x], c1 = Math.min(W - 1, c0 + 1), wx = dx.w1[x];
        full(c0, r0, q00); full(c1, r0, q01); full(c0, r1, q10); full(c1, r1, q11);
        FS[o] = ((q00[0] * (1 - wx) + q01[0] * wx) * (1 - wy) + (q10[0] * (1 - wx) + q11[0] * wx) * wy) * k;
        FS[o + 1] = ((q00[1] * (1 - wx) + q01[1] * wx) * (1 - wy) + (q10[1] * (1 - wx) + q11[1] * wx) * wy) * k;
      }
    }
    const b = g => { const o = new cv.Mat(); cv.GaussianBlur(g, o, new cv.Size(0, 0), 3 * k, 3 * k); return o; };
    const r = b(rs), m = b(ms), wm0 = remapMat(cv, ms, fs, cv.INTER_LINEAR), wm = b(wm0); wm0.delete();
    const eg = new cv.Mat(), ef = new cv.Mat();
    cv.absdiff(m, r, eg); cv.absdiff(wm, r, ef);
    const sg = 15 * k * Math.max(W, H) / 2212;
    cv.GaussianBlur(eg, eg, new cv.Size(0, 0), sg, sg); cv.GaussianBlur(ef, ef, new cv.Size(0, 0), sg, sg);
    const A = new cv.Mat(eg.rows, eg.cols, cv.CV_32F), a = A.data32F, G = eg.data32F, Fv = ef.data32F;
    for (let i = 0; i < a.length; i++) a[i] = Math.min(1, Math.max(0, (G[i] - Fv[i] - 0.002) / (G[i] + 0.01) * 3));
    cv.GaussianBlur(A, A, new cv.Size(0, 0), sg, sg);
    [ms, fs, r, m, wm, eg, ef].forEach(x => x.delete());
    const out = Float32Array.from(A.data32F); A.delete();
    return out;
  }

  /** Where cv.resize(INTER_LINEAR) samples when resizing n source pixels to dst: per destination
      pixel, the first source pixel and the weight of the next. */
  function linearTaps(dst, n) {
    const scale = n / dst, i0 = new Int32Array(dst), w1 = new Float32Array(dst);
    for (let d = 0; d < dst; d++) {
      let f = Math.fround((d + 0.5) * scale - 0.5), s = Math.floor(f); f -= s;
      if (s < 0) { f = 0; s = 0; }
      if (s >= n - 1) { f = 0; s = n - 1; }
      i0[d] = s; w1[d] = f;
    }
    return { i0, w1 };
  }

  /** The local correction at full size, made a band of rows at a time from the flow at its
      working size and the gate: upsized, in full-size pixels, clamped to 4% of the frame,
      times the gate. Nothing full-size is kept: each use makes the rows it needs. */
  function flowField(fl, gate) {
    const W = fl.W, H = fl.H, s = fl.s, w = fl.fs.cols, h = fl.fs.rows, F = Float32Array.from(fl.fs.data32F), A = gate;
    const tx = linearTaps(W, w), ty = linearTaps(H, h), maxPx = 0.04 * Math.max(W, H), near = maxPx * maxPx * 0.999;
    const c1 = Int32Array.from(tx.i0, c => Math.min(w - 1, c + 1));
    // a working-size row interpolated across the full width (u, v, gate), as cv.resize's
    // horizontal pass does it (in single precision); cached by row, since neighbouring output
    // rows share their source rows
    const rowCache = new Map();
    const hrow = r => {
      let e = rowCache.get(r);
      if (e) return e;
      e = { u: new Float32Array(W), v: new Float32Array(W), g: new Float32Array(W) };
      const b = r * w;
      for (let x = 0; x < W; x++) {
        const p0 = b + tx.i0[x], p1 = b + c1[x], wx = tx.w1[x], ix = 1 - wx;
        e.u[x] = F[2 * p0] * ix + F[2 * p1] * wx; e.v[x] = F[2 * p0 + 1] * ix + F[2 * p1 + 1] * wx; e.g[x] = A[p0] * ix + A[p1] * wx;
      }
      if (rowCache.size > 4) rowCache.delete(rowCache.keys().next().value);
      rowCache.set(r, e);
      return e;
    };
    // working rows whose gate is zero all the way across: output rows made only from them get no
    // correction at all (the gate multiplies it), so they are skipped
    const still = new Uint8Array(h);
    for (let r = 0; r < h; r++) { let z = 1; for (let c = r * w, e = c + w; c < e; c++) if (A[c] !== 0) { z = 0; break; } still[r] = z; }
    /** rows y0..y1 as source positions (maps fx, fy, band-relative). ext (per tile of TW columns):
        the first and last band row the correction moves in that tile. stat: counts, where stat.M
        (the full-size 8-bit overlap) is set, the pixels moved by more than 0.5 px */
    function band(y0, y1, fx, fy, ext, TW, stat) {
      const M = stat ? stat.M : null;
      for (let y = y0, o = 0; y < y1; y++, o += W) {
        const r0 = ty.i0[y], r1 = Math.min(h - 1, r0 + 1);
        if (still[r0] && still[r1]) { for (let x = 0; x < W; x++) { fx[o + x] = x; fy[o + x] = y; } continue; }   // no correction in this row
        const wy = ty.w1[y], iy = 1 - wy, R0 = hrow(r0), R1 = hrow(r1), by = y - y0;
        const U0 = R0.u, V0 = R0.v, G0 = R0.g, U1 = R1.u, V1 = R1.v, G1 = R1.g;
        for (let x = 0; x < W; x++) {
          // then the vertical pass
          let u = Math.fround(U0[x] * iy + U1[x] * wy), v = Math.fround(V0[x] * iy + V1[x] * wy);
          u = Math.fround(u / s); v = Math.fround(v / s);
          if (u * u + v * v > near) { const m = Math.hypot(u, v); if (m > maxPx) { u = Math.fround(u * (maxPx / m)); v = Math.fround(v * (maxPx / m)); } }
          const g = Math.fround(G0[x] * iy + G1[x] * wy);
          u = Math.fround(u * g); v = Math.fround(v * g);
          fx[o + x] = x + u; fy[o + x] = y + v;
          if (u !== 0 || v !== 0) {
            const t = 2 * ((x / TW) | 0); if (by < ext[t]) ext[t] = by; if (by > ext[t + 1]) ext[t + 1] = by;
            if (M && M[y * W + x] && u * u + v * v > 0.25) stat.mv++;
          }
        }
      }
    }
    return {
      /** Each source in list ({src: a full-size Mat, interp, sink(y0, mat)}) resampled through the
          correction and handed to its sink a band of rows at a time. The band's maps are made once
          for all of them, and only the tiles the correction moves are resampled: where it is zero,
          remap gives back the source pixel itself and a part of the frame comes out exactly as the
          whole would (both checked), so the result is the same as resampling everything.
          mask (optional, full-size 8-bit overlap): returns the share of it moved by more than 0.5 px. */
      remap(cv, list, mask) {
        const TW = 128, nt = Math.ceil(W / TW), ext = new Int32Array(2 * nt);
        const stat = mask ? { M: mask.data, mv: 0 } : null;
        for (let y0 = 0; y0 < H; y0 += BAND) {
          const y1 = Math.min(H, y0 + BAND), bh = y1 - y0;
          const mx = new cv.Mat(bh, W, cv.CV_32F), my = new cv.Mat(bh, W, cv.CV_32F);
          for (let t = 0; t < nt; t++) { ext[2 * t] = bh; ext[2 * t + 1] = -1; }
          band(y0, y1, mx.data32F, my.data32F, ext, TW, stat);
          for (const { src, interp, sink } of list) {
            const rows = src.roi(new cv.Rect(0, y0, W, bh)), o = rows.clone(); rows.delete();
            for (let t = 0; t < nt; t++) {
              const a = ext[2 * t], b = ext[2 * t + 1]; if (b < a) continue;
              const rect = new cv.Rect(t * TW, a, Math.min(TW, W - t * TW), b - a + 1);
              const ax = mx.roi(rect), ay = my.roi(rect), part = new cv.Mat();
              cv.remap(src, part, ax, ay, interp, cv.BORDER_REFLECT); ax.delete(); ay.delete();
              const d = o.roi(rect); part.copyTo(d); d.delete(); part.delete();
            }
            sink(y0, o); o.delete();
          }
          mx.delete(); my.delete();
        }
        if (!stat) return null;
        const a = cv.countNonZero(mask);
        return a ? stat.mv / a : 0;
      }
    };
  }

  function remapMat(cv, src, flow, interp) {
    const H = flow.rows, W = flow.cols;
    const mx = new cv.Mat(H, W, cv.CV_32F), my = new cv.Mat(H, W, cv.CV_32F);
    const X = mx.data32F, Y = my.data32F, F = flow.data32F;
    for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i++) { X[i] = x + F[2 * i]; Y[i] = y + F[2 * i + 1]; }
    const out = new cv.Mat(); cv.remap(src, out, mx, my, interp, cv.BORDER_REFLECT);
    mx.delete(); my.delete();
    return out;
  }

  /** The detail band (between blur 2 and blur 10, scaled by f) that bandNCC compares. */
  function nccBand(cv, g, f) {
    const x = new cv.Mat(), y = new cv.Mat();
    cv.GaussianBlur(g, x, new cv.Size(0, 0), 2 * f, 2 * f); cv.GaussianBlur(g, y, new cv.Size(0, 0), 10 * f, 10 * f);
    cv.subtract(x, y, x); y.delete(); return x;
  }
  /** The overlap mask at bandNCC's working size. */
  function halfMask(cv, mask, rc) {
    if (rc.f === 1) return mask.clone();
    const o = new cv.Mat(); cv.resize(mask, o, new cv.Size(Math.round(mask.cols * rc.f), Math.round(mask.rows * rc.f)), 0, 0, cv.INTER_NEAREST); return o;
  }
  /** bandNCC(reference, g, mask), with the reference's side from the cache. gHalf: g at half
      size if already made. mH: halfMask() of the overlap. */
  function nccWith(cv, rc, g, gHalf, mH) {
    let small = g;
    if (rc.f !== 1) small = gHalf || halfOf(cv, g, rc.half.cols, rc.half.rows);
    const B = nccBand(cv, small, rc.f); if (small !== g && small !== gHalf) small.delete();
    const r = nccScore(rc.band.data32F, B.data32F, mH.data, rc.f === 1 ? 3 : 1); B.delete();
    return r;
  }
  function nccScore(p, q, M, step) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let i = 0; i < p.length; i += step) {
      if (!M[i]) continue;
      const u = p[i], v = q[i]; n++; sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v;
    }
    if (n < 10) return 0;
    const cov = sab / n - (sa / n) * (sb / n), va = saa / n - (sa / n) ** 2, vb = sbb / n - (sb / n) ** 2;
    return cov / Math.sqrt(va * vb + 1e-12);
  }

  function bandNCC(cv, a, b, mask) {
    // at half size for big photos (the band is 2-10 px at full size, 1-5 at half: same band)
    const f = a.cols > 1200 ? 0.5 : 1;
    const small = (m, interp) => { if (f === 1) return m; const o = new cv.Mat(); cv.resize(m, o, new cv.Size(Math.round(m.cols * f), Math.round(m.rows * f)), 0, 0, interp); return o; };
    const a2 = small(a, cv.INTER_AREA), b2 = small(b, cv.INTER_AREA), m2 = small(mask, cv.INTER_NEAREST);
    const band = g => {
      const x = new cv.Mat(), y = new cv.Mat();
      cv.GaussianBlur(g, x, new cv.Size(0, 0), 2 * f, 2 * f); cv.GaussianBlur(g, y, new cv.Size(0, 0), 10 * f, 10 * f);
      cv.subtract(x, y, x); y.delete(); return x;
    };
    const A = band(a2), B = band(b2), M = m2.data, p = A.data32F, q = B.data32F;
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    const step = f === 1 ? 3 : 1;                         // subsample for speed
    for (let i = 0; i < p.length; i += step) {
      if (!M[i]) continue;
      const u = p[i], v = q[i]; n++; sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v;
    }
    A.delete(); B.delete();
    if (f !== 1) { a2.delete(); b2.delete(); m2.delete(); }
    if (n < 10) return 0;
    const cov = sab / n - (sa / n) * (sb / n), va = saa / n - (sa / n) ** 2, vb = sbb / n - (sb / n) ** 2;
    return cov / Math.sqrt(va * vb + 1e-12);
  }

  function sameFocus(A, B, M) {
    // Two photos are sharp in the same places if their sharpness ratio is the same
    // everywhere (a uniform ratio is allowed: a lower-resolution copy is softer overall).
    // M (optional): only where both photos have pixels of their own.
    let ma = 0, mb = 0;
    for (let k = 0; k < A.length; k++) { if (M && !M[k]) continue; if (A[k] > ma) ma = A[k]; if (B[k] > mb) mb = B[k]; }
    const ta = 0.02 * ma, tb = 0.02 * mb, r = [];
    for (let k = 0; k < A.length; k += 2) if ((!M || M[k]) && (A[k] > ta || B[k] > tb)) r.push(Math.log((A[k] + 1e-6 * ma) / (B[k] + 1e-6 * mb)));
    if (r.length < 50) return true;
    const med = Float64Array.from(r).sort()[r.length >> 1], lim = Math.log(1.6);
    let off = 0; for (const v of r) if (Math.abs(v - med) > lim) off++;
    return off / r.length < 0.05;
  }

  /** fraction of the frame where each photo is the sharpest or close to it (at 1/4 size; fs:
      each photo's sharpness there times what it may contribute); a near-equal photo still adds
      something: its detail is merged in */
  function winnerShare(fs) {
    const N = fs[0].length, win = new Array(fs.length).fill(0);
    let maxAll = 0; for (const f of fs) for (const v of f) if (v > maxAll) maxAll = v;
    let counted = 0;
    for (let k = 0; k < N; k++) {
      let b = -1, bv = 0, sv = 0;
      for (let i = 0; i < fs.length; i++) { const v = fs[i][k]; if (v > bv) { sv = bv; bv = v; b = i; } else if (v > sv) sv = v; }
      if (bv < maxAll * 0.01) continue;                // nothing in focus here at all
      counted++;
      for (let i = 0; i < fs.length; i++) if (fs[i][k] >= 0.8 * bv) win[i]++;
    }
    return win.map(w => w / Math.max(1, counted));
  }

  /** How well a photo agrees with the (already blurred) reference, 0..1, worked out at half
      size: both are compared blurred, so a difference in focus alone doesn't count. g: the
      photo's grey at half size; refBlurHalf: the reference's, blurred by 3. */
  function ghostHalf(cv, refBlurHalf, g, tol = 0.06) {
    const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), 3, 3);
    const B = b.data32F, r = refBlurHalf.data32F;
    for (let i = 0; i < B.length; i++) {
      const d = Math.abs(B[i] - r[i]);
      B[i] = Math.min(1, Math.max(0, 1 - (d - tol) / tol));
    }
    cv.GaussianBlur(b, b, new cv.Size(0, 0), 2, 2);
    return b;
  }

  /* ---------- shiny subjects (opts.tame) ----------
     Glare is the light's own reflection in a wet or glossy surface. It moves with the light and
     the viewpoint, so from photo to photo it comes and goes and changes shape; out of focus it
     swells into bright discs whose edges look sharp; and a light held by hand (or a refocus a
     few seconds later) lights each photo a little differently. The engine then reads glare and
     lighting as the subject moving and leaves out the photos that disagree, which can be the
     only ones sharp somewhere; or it keeps whichever glare looks sharpest. With opts.tame each
     photo is relit to the reference's lighting first (a smooth gain, measured away from glare),
     the movement checks look past glare, and where one photo glares and another shows the
     surface there, the merge prefers the surface. Glare that every photo has stays: nothing
     is painted in. Worked out at about SHINE_SIDE px across (sizes below are for that). */
  const SHINE_SIDE = 1100;
  const GLARE_WHITE = 0.75;         // glare is near-white: all of R, G, B at least this...
  const GLARE_LIFT = 0.15;          // ...and this much brighter than the surface around it (blur 12)
  const GLARE_EXCESS = 0.05;        // its photo is this much brighter there (blur 4) than another photo
  const GLARE_SHARP = 0.5;          // ...and that other photo is at least this sharp there, relative to it
  const SHINE_K = 4;                // how many of the darkest photos at a spot are tried as that other photo
  const GLARE_YIELD = 0.9;          // a photo's weight where its glare can be replaced: x (1 - this)
  const GLARE_SPOT = 600;           // the movement checks look past glare spots up to this many pixels (about a 28 px disc)
  const GAIN_MAX = 1.35;            // relighting stays within 1/1.35 .. 1.35...
  const GAIN_BLUR = 24;             // ...and is smooth (blur 24, about 50 px at 2212 px): lighting, not things. A finer or
                                    // stronger gain can 'relight' a pale part of the subject that is out of place into
                                    // the background behind it, and the movement check then passes it (seen in the app)
  const RELIGHT_FROM = 0.06;        // a photo is relit only if its gain is this far from 1 on average (synthetic night scene: 2-5%, from focus alone)

  /** Where a photo has the reference's shapes, whatever the brightness (half size, 0..1): the
      local correlation of the two (lightly blurred, so a difference in focus counts for less).
      Where neither has much to correlate (smooth background), 1. */
  function shapeAgreement(cv, refH, curH) {
    const sw = 6 * refH.cols / 1106, B = (m, s) => { const o = new cv.Mat(); cv.GaussianBlur(m, o, new cv.Size(0, 0), s, s, cv.BORDER_REFLECT); return o; };
    const a = B(refH, 2), b = B(curH, 2), ab = new cv.Mat(), aa = new cv.Mat(), bb = new cv.Mat();
    cv.multiply(a, b, ab); cv.multiply(a, a, aa); cv.multiply(b, b, bb);
    const ma = B(a, sw), mb = B(b, sw), mab = B(ab, sw), maa = B(aa, sw), mbb = B(bb, sw);
    [a, b, ab, aa, bb].forEach(m => m.delete());
    const out = new cv.Mat(refH.rows, refH.cols, cv.CV_32F), O = out.data32F;
    const MA = ma.data32F, MB = mb.data32F, MAB = mab.data32F, MAA = maa.data32F, MBB = mbb.data32F;
    for (let k = 0; k < O.length; k++) {
      const va = Math.max(0, MAA[k] - MA[k] * MA[k]), vb = Math.max(0, MBB[k] - MB[k] * MB[k]);
      const c = (MAB[k] - MA[k] * MB[k]) / Math.sqrt(va * vb + 1e-8);
      const shape = Math.min(1, Math.max(0, (c - SHAPE_FROM) / (SHAPE_FULL - SHAPE_FROM)));
      const t = Math.min(1, Math.sqrt(Math.max(va, vb)) / SHAPE_TEX);   // how much there is to go by
      O[k] = 1 - t + t * shape;
    }
    [ma, mb, mab, maa, mbb].forEach(m => m.delete());
    return out;
  }
  const SHAPE_FROM = 0.2, SHAPE_FULL = 0.6, SHAPE_TEX = 0.03;
  /** The parts of a 0/1 mask (aw x ah) no bigger than maxArea pixels each. */
  function smallOnly(cv, u8, aw, ah, maxArea) {
    const m = cv.matFromArray(ah, aw, cv.CV_8U, u8), lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat();
    const nl = cv.connectedComponentsWithStats(m, lab, st, ce, 8, cv.CV_32S); m.delete(); ce.delete();
    const keep = new Uint8Array(nl), S = st.data32S, cols = st.cols;
    for (let l = 1; l < nl; l++) keep[l] = S[l * cols + cv.CC_STAT_AREA] <= maxArea ? 1 : 0;
    st.delete();
    const out = new Uint8Array(aw * ah), Lb = lab.data32S;
    for (let q = 0; q < out.length; q++) out[q] = keep[Lb[q]];
    lab.delete();
    return out;
  }
  /** An analysis-size 8-bit map (0..255) as a float map (0..1) at half size. */
  function shineHalf(cv, u8, aw, ah, hw, hh) {
    const m = cv.matFromArray(ah, aw, cv.CV_8U, u8), f = new cv.Mat(); m.convertTo(f, cv.CV_32F, 1 / 255); m.delete();
    const o = new cv.Mat(); cv.resize(f, o, new cv.Size(hw, hh), 0, 0, cv.INTER_LINEAR); f.delete();
    return o;
  }
  /** A ghost map (half size) with the glare in it (ex, 0..1) replaced by the agreement around
      it (left as it is where there is nothing around to go by). */
  function lookPast(cv, g, ex) {
    const s = 6 * g.cols / 1106, w = new cv.Mat(), gw = new cv.Mat();
    const one = new cv.Mat(g.rows, g.cols, cv.CV_32F, new cv.Scalar(1));
    cv.subtract(one, ex, w); one.delete();
    cv.multiply(g, w, gw);
    const nb = new cv.Mat(), db = new cv.Mat();
    cv.GaussianBlur(gw, nb, new cv.Size(0, 0), s, s, cv.BORDER_REFLECT); cv.GaussianBlur(w, db, new cv.Size(0, 0), s, s, cv.BORDER_REFLECT);
    const G = g.data32F, X = ex.data32F, NB = nb.data32F, DB = db.data32F;
    for (let k = 0; k < G.length; k++) {
      if (X[k] <= 0) continue;
      const around = DB[k] > 0.05 ? NB[k] / DB[k] : G[k];   // nothing to go by nearby: as it was
      G[k] = G[k] * (1 - X[k]) + around * X[k];
    }
    [w, gw, nb, db].forEach(m => m.delete());
  }
  /** Shiny subjects: each photo's glare, and each photo (but the reference) relit in place to
      the reference's lighting. Returns, per photo, {aw, ah, E: where the checks look past
      (glare in it or in the reference), D: its own glare that another photo can replace}
      (8-bit, aw x ah), and a log line per relit photo. */
  async function tameShine(cv, warped, ref, W, H, each) {
    const n = warped.length, sa = Math.min(1, SHINE_SIDE / Math.max(W, H));
    const aw = Math.max(16, Math.round(W * sa)), ah = Math.max(16, Math.round(H * sa)), N = aw * ah, k = Math.max(aw, ah) / 1106;
    const sm = await each('shine', warped.map(img => ({ img, W, H, aw, ah })));
    const fl = u8 => { const m = cv.matFromArray(ah, aw, cv.CV_8U, u8), f = new cv.Mat(); m.convertTo(f, cv.CV_32F, 1 / 255); m.delete(); return f; };
    const blur = (m, s) => { const o = new cv.Mat(); cv.GaussianBlur(m, o, new cv.Size(0, 0), s, s, cv.BORDER_REFLECT); return o; };
    const grow = (u8, r) => {
      const m = cv.matFromArray(ah, aw, cv.CV_8U, u8), se = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1));
      cv.dilate(m, m, se); se.delete(); const out = Uint8Array.from(m.data); m.delete(); return out;
    };
    // glare candidates: near-white and well above the surface around it
    const cand = sm.map(r => {
      const L = fl(r.L), bg = blur(L, 12 * k), A = L.data32F, B = bg.data32F, c = new Uint8Array(N);
      for (let q = 0; q < N; q++) c[q] = A[q] > GLARE_WHITE && A[q] > B[q] + GLARE_LIFT ? 1 : 0;
      L.delete(); bg.delete();
      return grow(c, Math.max(1, Math.round(k)));
    });
    // the movement checks look past glare only in spots up to about a defocused glint's size: a
    // big bright patch one photo has and another hasn't (a pale part of the subject that moved,
    // or a photo lined up badly there) must still count against it
    const small = cand.map(c => smallOnly(cv, c, aw, ah, GLARE_SPOT * k * k));
    // lighting: a smooth gain towards the reference, measured where neither photo glares; kept
    // at a quarter of the analysis size (it is smooth), read between its points when used
    const gw = Math.max(4, Math.ceil(aw / 4)), gh = Math.max(4, Math.ceil(ah / 4));
    const Yr = fl(sm[ref].Y), gains = new Array(n).fill(null), logs = [], jobs = [];
    for (let i = 0; i < n; i++) {
      if (i === ref) continue;
      const Yi = fl(sm[i].Y), w = new cv.Mat(ah, aw, cv.CV_32F), Wd = w.data32F, Cr = cand[ref], Ci = cand[i];
      for (let q = 0; q < N; q++) Wd[q] = Cr[q] || Ci[q] ? 0 : 1;
      const a = new cv.Mat(), b = new cv.Mat(); cv.multiply(Yr, w, a); cv.multiply(Yi, w, b); Yi.delete();
      const s = GAIN_BLUR * k, ab = blur(a, s), bb = blur(b, s), wb = blur(w, s); a.delete(); b.delete(); w.delete();
      const A = ab.data32F, B = bb.data32F, Wb = wb.data32F;
      let dev = 0;
      for (let q = 0; q < N; q++) {
        const d = Wb[q] + 1e-6;
        const g = Wb[q] < 0.02 ? 1 : Math.min(GAIN_MAX, Math.max(1 / GAIN_MAX, (A[q] / d + 0.02) / (B[q] / d + 0.02)));
        A[q] = g; dev += Math.abs(g - 1);
      }
      bb.delete(); wb.delete(); dev /= N;
      // small differences are mostly focus (a blurred edge spreads its light), not lighting
      if (dev > RELIGHT_FROM) {
        const small = new cv.Mat(); cv.resize(ab, small, new cv.Size(gw, gh), 0, 0, cv.INTER_AREA);
        gains[i] = Float32Array.from(small.data32F); small.delete();
        logs.push(`photo ${i + 1}: lit differently; relit to match (by ${Math.round(dev * 100)}% on average)`);
        jobs.push({ img: warped[i], W, H, aw: gw, ah: gh, gain: gains[i] });
      }                                                     // else close enough: left as it is
      ab.delete();
    }
    Yr.delete();
    if (jobs.length) await each('relight', jobs);
    // a photo's glare that another photo can replace: there, it is clearly brighter (blurred, so
    // a difference in focus alone doesn't count) than at least one other photo. Each photo's
    // blurred whiteness is made twice (lowest two first, then the comparison) rather than kept.
    const blurredL = i => {
      const L = fl(sm[i].L);
      if (gains[i]) {
        const g = cv.matFromArray(gh, gw, cv.CV_32F, gains[i]), G = new cv.Mat(); cv.resize(g, G, new cv.Size(aw, ah), 0, 0, cv.INTER_LINEAR); g.delete();
        cv.multiply(L, G, L); G.delete();
      }
      const b = blur(L, 4 * k); L.delete(); return b;
    };
    // ...and only where that other photo is about as sharp as this one (going by the surface
    // round the glare): a sharp catchlight beside its own blurred copies is the sharp one, and
    // keeps its place; the blurred copies' spread light, and glare one photo has where another
    // shows the surface as sharply, give way
    const surfaceSharp = i => {
      const Y = fl(sm[i].Y), b = new cv.Mat(); cv.GaussianBlur(Y, b, new cv.Size(0, 0), 0.8, 0.8); Y.delete();
      const l = new cv.Mat(); cv.Laplacian(b, l, cv.CV_32F, 3); b.delete(); cv.multiply(l, l, l);
      const w = new cv.Mat(ah, aw, cv.CV_32F), Wd = w.data32F, C = cand[i];
      for (let q = 0; q < N; q++) Wd[q] = C[q] ? 0 : 1;
      cv.multiply(l, w, l);
      const nb = blur(l, 3 * k), db = blur(w, 3 * k); l.delete(); w.delete();
      const NB = nb.data32F, DB = db.data32F;
      for (let q = 0; q < N; q++) NB[q] /= DB[q] + 1e-6;
      db.delete(); return nb;
    };
    // The SHINE_K darkest photos at each spot (whiteness, sharpness, which photo), darkest first.
    // Checking only the darkest other photo missed glare whenever that one was blurred and a
    // slightly brighter photo had the surface sharp: now any of the darkest few will do.
    const K = Math.min(SHINE_K, n), loK = new Float32Array(N * K).fill(Infinity), fK = new Float32Array(N * K), aK = new Uint8Array(N * K);
    for (let i = 0; i < n; i++) {
      const b = blurredL(i), Mi = b.data32F, fs = surfaceSharp(i), Fi = fs.data32F;
      for (let q = 0, o = 0; q < N; q++, o += K) {
        const v = Mi[q];
        if (!(v < loK[o + K - 1])) continue;
        let j = K - 1;
        while (j > 0 && loK[o + j - 1] > v) { loK[o + j] = loK[o + j - 1]; fK[o + j] = fK[o + j - 1]; aK[o + j] = aK[o + j - 1]; j--; }
        loK[o + j] = v; fK[o + j] = Fi[q]; aK[o + j] = i;
      }
      b.delete(); fs.delete();
    }
    const E = [], D = [];
    for (let i = 0; i < n; i++) {
      const b = blurredL(i), Mi = b.data32F, fs = surfaceSharp(i), Fi = fs.data32F, Ci = cand[i], d = new Uint8Array(N), e = new Uint8Array(N);
      for (let q = 0, o = 0; q < N; q++, o += K) {
        e[q] = small[i][q] || small[ref][q] ? 255 : 0;
        if (!Ci[q]) continue;
        const top = Mi[q] - GLARE_EXCESS, need = GLARE_SHARP * Fi[q];
        for (let j = 0; j < K && loK[o + j] < top; j++) if (aK[o + j] !== i && fK[o + j] >= need) { d[q] = 255; break; }
      }
      fs.delete();
      b.delete();
      // a little wider (glare has soft edges), softened
      const dm = cv.matFromArray(ah, aw, cv.CV_8U, grow(d, Math.max(1, Math.round(2 * k)))), df = new cv.Mat();
      cv.GaussianBlur(dm, df, new cv.Size(0, 0), k, k, cv.BORDER_REFLECT); dm.delete();
      D.push(Uint8Array.from(df.data)); df.delete();
      E.push(e);
    }
    sm.length = 0;
    const share = D.map(d => { let s = 0; for (let q = 0; q < N; q++) s += d[q]; return s / (255 * N); });
    return { aw, ah, E, D, logs, share };
  }

  function guidedFilter(cv, I, p, r, eps) {
    const k = new cv.Size(2 * r + 1, 2 * r + 1);
    const box = m => { const o = new cv.Mat(); cv.boxFilter(m, o, -1, k); return o; };
    const Ip = new cv.Mat(), II = new cv.Mat(); cv.multiply(I, p, Ip); cv.multiply(I, I, II);
    const mI = box(I), mp = box(p), mIp = box(Ip), mII = box(II);
    Ip.delete(); II.delete();
    const a = new cv.Mat(I.rows, I.cols, cv.CV_32F), b = new cv.Mat(I.rows, I.cols, cv.CV_32F);
    const A = a.data32F, Bv = b.data32F, MI = mI.data32F, MP = mp.data32F, MIP = mIp.data32F, MII = mII.data32F;
    for (let i = 0; i < A.length; i++) {
      const v = MII[i] - MI[i] * MI[i], c = MIP[i] - MI[i] * MP[i];
      A[i] = c / (v + eps); Bv[i] = MP[i] - A[i] * MI[i];
    }
    [mI, mp, mIp, mII].forEach(m => m.delete());
    const ma = box(a), mb = box(b); a.delete(); b.delete();
    const out = new cv.Mat(I.rows, I.cols, cv.CV_32F), O = out.data32F, I0 = I.data32F, MA = ma.data32F, MB = mb.data32F;
    for (let i = 0; i < O.length; i++) O[i] = MA[i] * I0[i] + MB[i];
    ma.delete(); mb.delete();
    return out;
  }

  const LEVELS = 6, FINE = 3;
  // multi-photo detail: a photo joins the merge at a spot once it is at least
  // MERGE_FROM of the sharpest photo's detail there (fully from MERGE_FULL), and
  // only as far as its detail agrees with the sharpest photo's (ROBUST x noise)
  const MERGE_FROM = 0.55, MERGE_FULL = 0.9, ROBUST = 2.5;

  function pyrSizes(W, H) {
    const s = [[W, H]];
    for (let i = 0; i < LEVELS; i++) { const [w, h] = s[i]; s.push([Math.floor((w + 1) / 2), Math.floor((h + 1) / 2)]); }
    return s;
  }

  function gaussPyr(cv, m, levels = LEVELS, own = false) {
    const g = [own ? m : m.clone()];                 // own = take m over instead of copying it
    for (let i = 0; i < levels; i++) { const d = new cv.Mat(); cv.pyrDown(g[i], d); g.push(d); }
    return g;
  }

  /** Laplacian pyramid; with levels < LEVELS only the finest `levels` bands. */
  function lapPyr(cv, m, levels = LEVELS) {
    // takes m over (the caller must not delete it) and turns each Gaussian level into
    // its band in place: one full-size float copy at a time instead of three (and no clone)
    const full = levels >= LEVELS, L = full ? LEVELS : levels;
    const g = gaussPyr(cv, m, L, true);
    for (let i = 0; i < L; i++) {
      const u = new cv.Mat(); cv.pyrUp(g[i + 1], u, new cv.Size(g[i].cols, g[i].rows));
      cv.subtract(g[i], u, g[i]); u.delete();
    }
    if (!full) { g[L].delete(); g.length = L; }
    return g;
  }

  /** Local detail energy of one pyramid band (sum over colour channels, lightly smoothed). */
  function bandEnergy(cv, lap) {
    const e = new cv.Mat(lap.rows, lap.cols, cv.CV_32F), E = e.data32F, C = lap.data32F;
    for (let k = 0, p = 0; k < E.length; k++, p += 3) E[k] = Math.abs(C[p]) + Math.abs(C[p + 1]) + Math.abs(C[p + 2]);
    cv.GaussianBlur(e, e, new cv.Size(0, 0), 1, 1);
    return e;
  }

  /* ---------- silk and cobwebs (opts.silk) ----------
     A strand of silk hangs at a different depth from what is behind it, so it is sharp in a
     different photo from its surroundings, and as you lean in it shifts against them (parallax):
     each photo shows it in a different place. Picking the sharpest photo at every spot then
     collects strands from several photos at once. Here each photo's silk is found as thin,
     bright, straight lines whose surroundings are blurred in that same photo (a seta is sharp
     together with the palp or leg it grows from; a strand over out-of-focus bark is not), and
     where another photo covering the spot has no silk there, that photo is used instead. Silk
     that every photo shows (lying on the bark, or a blurred veil in front of everything) stays.
     Worked out at SILK_SIDE across, where a strand is 1-2 px wide whatever the photo's size. */
  const SILK_SIDE = 2200;
  const SILK_LINE = 0.002;          // straight-line evidence (mean thin-ridge strength along a 25 px line) that counts as a line
  const SILK_FROM = 0.10, SILK_TO = 0.25;   // surroundings at <= 10% of the frame's sharp texture: floating; >= 25%: attached (setae 0.26+ at the 10th percentile, strands 0.04-0.07)
  const SILK_GAIN = 1.5;
  let SILK_K = null;
  /** The 12 straight-line kernels (25 px, every 15°), made once. */
  function silkKernels(cv) {
    if (SILK_K) return SILK_K;
    const L = 25, c = (L - 1) / 2;
    SILK_K = [];
    for (let a = 0; a < 180; a += 15) {
      const t = a * Math.PI / 180, k = cv.Mat.zeros(L, L, cv.CV_32F);
      cv.line(k, new cv.Point(Math.round(c - c * Math.cos(t)), Math.round(c - c * Math.sin(t))), new cv.Point(Math.round(c + c * Math.cos(t)), Math.round(c + c * Math.sin(t))), new cv.Scalar(1), 1, cv.LINE_AA);
      let s = 0; for (const v of k.data32F) s += v; k.convertTo(k, cv.CV_32F, 1 / (s || 1));
      SILK_K.push(k);
    }
    return SILK_K;
  }
  /** Bright-ridge strength at one scale (Hessian; scale-normalised): a thin bright line scores high. */
  function ridgeMap(cv, g, sigma) {
    const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), sigma, sigma);
    const xx = new cv.Mat(), yy = new cv.Mat(), xy = new cv.Mat();
    cv.Sobel(b, xx, cv.CV_32F, 2, 0, 3, 0.25); cv.Sobel(b, yy, cv.CV_32F, 0, 2, 3, 0.25); cv.Sobel(b, xy, cv.CV_32F, 1, 1, 3, 0.25); b.delete();
    const X = xx.data32F, Y = yy.data32F, Z = xy.data32F, out = new Float32Array(X.length), s2 = sigma * sigma;
    for (let k = 0; k < out.length; k++) {
      const tr = X[k] + Y[k], d = Math.sqrt((X[k] - Y[k]) * (X[k] - Y[k]) + 4 * Z[k] * Z[k]), l1 = (tr + d) / 2, l2 = (tr - d) / 2;
      out[k] = (Math.max(0, -l2) - Math.abs(l1)) * s2;
    }
    xx.delete(); yy.delete(); xy.delete();
    return out;
  }
  /** One photo's silk scale (a grey at <= SILK_SIDE across). */
  function silkScale(cv, gray, side) {
    const s = Math.min(1, SILK_SIDE / side);
    if (s >= 1) return { g: gray, s: 1, own: false };
    const o = new cv.Mat(); cv.resize(gray, o, new cv.Size(Math.max(8, Math.round(gray.cols * s)), Math.max(8, Math.round(gray.rows * s))), 0, 0, cv.INTER_AREA);
    return { g: o, s, own: true };
  }
  /** How sharp the texture around each spot is in this photo, with thin bright lines taken out
      first (a grey opening), so a strand doesn't count as its own surroundings. */
  function silkSurround(cv, g) {
    const se = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7)), o = new cv.Mat();
    cv.morphologyEx(g, o, cv.MORPH_OPEN, se); se.delete();
    const f = focusMeasure(cv, o, 12); o.delete();
    return f;
  }
  /** One photo's silk evidence at silk scale: straight thin bright lines, and its surroundings' sharpness. */
  function silkEvidence(cv, gray, side) {
    const sc = silkScale(cv, gray, side), g = sc.g, N = g.rows * g.cols;
    const rf = ridgeMap(cv, g, 0.9), rc = ridgeMap(cv, g, 2.5);
    const thin = new cv.Mat(g.rows, g.cols, cv.CV_32F), T = thin.data32F;
    for (let k = 0; k < N; k++) T[k] = rf[k] > 1.4 * Math.max(rc[k], 0) && rf[k] > 0 ? rf[k] : 0;
    const line = new cv.Mat(g.rows, g.cols, cv.CV_32F, new cv.Scalar(0)), tmp = new cv.Mat();
    for (const k of silkKernels(cv)) { cv.filter2D(thin, tmp, cv.CV_32F, k); cv.max(line, tmp, line); }
    tmp.delete(); thin.delete();
    const surr = silkSurround(cv, g);
    if (sc.own) g.delete();
    return { line, surr };
  }
  /** One photo's silk map at hw x hh (0..1): its lines, where its surroundings are blurred
      (below SILK_FROM..SILK_TO of the frame's sharp texture level T). Frees the evidence. */
  function silkMap(cv, ev, T, hw, hh) {
    const lm = new cv.Mat(); cv.threshold(ev.line, lm, SILK_LINE, 1, cv.THRESH_BINARY); ev.line.delete();
    const se = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)); cv.dilate(lm, lm, se); se.delete();
    cv.GaussianBlur(lm, lm, new cv.Size(0, 0), 1, 1);
    const L = lm.data32F, S = ev.surr.data32F;
    for (let k = 0; k < L.length; k++) {
      if (!L[k]) continue;
      const t = Math.min(1, Math.max(0, (S[k] / T - SILK_FROM) / (SILK_TO - SILK_FROM)));
      L[k] = Math.min(1, L[k] * (1 - t * t * (3 - 2 * t)) * SILK_GAIN);
    }
    ev.surr.delete();
    const o = new cv.Mat(); cv.resize(lm, o, new cv.Size(hw, hh), 0, 0, lm.cols > hw ? cv.INTER_AREA : cv.INTER_LINEAR); lm.delete();
    const out = Float32Array.from(o.data32F); o.delete();
    return out;
  }
  /** The frame's sharp-texture level: the 90th percentile of the sharpest photo's surroundings. */
  function silkLevel(samples) {
    const s = Float32Array.from(samples).sort();
    return s[Math.floor(s.length * 0.9)] || 1e-9;
  }
  /** Each photo's weight (half size, 8-bit) lowered where it has silk and another photo covering the
      spot has less: by the difference, so silk every photo shows is left as it is. */
  function silkApply(weights, maps, N) {
    const n = weights.length;
    for (let k = 0; k < N; k++) {
      let mn = 2;
      for (let i = 0; i < n; i++) if (weights[i].data[k] > 5 && maps[i][k] < mn) mn = maps[i][k];
      if (mn >= 2) continue;
      for (let i = 0; i < n; i++) { const p = maps[i][k] - mn; if (p > 0.004) { const d = weights[i].data; d[k] = Math.round(d[k] * (1 - p)); } }
    }
  }

  /* ---------- moving thin parts: antennae, legs and tips that moved between photos ----------
     A bug waves its antennae while the burst is taken, so each photo has them somewhere else. Each
     copy is sharp in its own photo over blurred background, so the merge takes every copy and the
     stack shows several pale antennae. The movement check (ghostHalf) blurs before it compares,
     and a thin pale antenna over pale bokeh blurs to almost nothing, so it doesn't see them.
     Here each photo's thin, long structures are found (Hessian line strength gathered along
     straight 25 px paths at 12 angles, at a fixed working size so thresholds don't depend on the
     photo's size) and compared with the reference's, at the same angle and nearby, at any scale up
     to a blur of ~8 px, with mass-preserving (s^3) scaling so a leg that is merely blurred in the
     reference still counts as the same leg there. Decisions are made per connected line, so a
     part goes or stays whole. A line of a photo that the reference doesn't explain is:
       - left alone if it is a closed outline (LINE_RING): the rim of an eye, a dewdrop. An antenna
         or a leg is an open curve; an eye rim sharp in one photo and blurred away in the reference
         used to be cut out as a moved antenna, and the eyes with it;
       - left alone if it wouldn't show in the stack anyway (on most of its length another photo
         has over twice its detail), or if it is texture: one of many lines around it (bark
         streaks, leaf veins shifted by parallax) in a photo at least a little sharper there;
       - kept, if its photo is plainly focused around it and the reference isn't, and it stands on
         its own: the sharper version of a part that moved a little. The reference's own softer
         copy of that part goes instead (an antenna tip that is sharp in one photo and soft and a
         little elsewhere in the reference), as do other photos showing that soft copy. A line
         lying on such a kept line is kept too (two photos agreeing on a sharp tip);
       - otherwise a moved copy: left out of that photo (its weight there goes to exactly 0: the
         merge's fine detail takes the strongest edge even at a weight of 0.02).
     What is left out is filled from photos that show the background there, the reference first,
     so nothing is painted in. Photos where nothing moved are untouched. Off with a repeating
     pattern in view (an insect screen: a whole background of lines shifted by parallax).
     Seed bug burst (7 photos, antennae in two poses, 28 Nov 2026): every pale copy gone, the
     antenna tip sharp; synthetic scenes (nothing moves) within -0.04..+0.12 dB of before. */
  const LINE_SIDE = 1100;           // working size (long side): an antenna is a few px wide whatever the photo's size
  const LINE_T0 = 0.004, LINE_T1 = 0.010;   // unexplained line strength: from nothing to fully a moved copy
  const LINE_SUPR = 0.5;            // ...and the reference's support at most half the photo's own
  const LINE_CORE = 0.3, LINE_MINLEN = 30;  // lines are cut at 0.3, and must span 30 px (shorter: texture, noise)
  const LINE_FR0 = 2, LINE_FR1 = 4; // the photo's surroundings 2..4 x sharper than the reference's: focused there, not moved
  const LINE_WIN = 41;              // surroundings measured over about this many px
  const LINE_UPF = 0.5;             // a line mostly in such surroundings is the sharper version, kept
  const LINE_SHOW = 0.5, LINE_SHOWN = 0.4;   // a copy shows in the stack where its photo has at least half the detail of the
                                    // sharpest other photo there; one showing on under 40% of its length is left alone (1.0,
                                    // "the sharpest", let back ghosts where two photos' copies overlap and neither wins outright)
  const LINE_ISO = 0.5, LINE_TEXR = 1.3;   // a line among other lines (their strength around it >= 0.5 of its own) in surroundings
                                    // at least 1.3 x sharper than the reference's is texture (bark streaks, veins): left alone
  const LINE_RING = [0.5, 0.08, 2.5];   // a closed outline: line and what it encloses fill half their box or more (one ellipse
                                    // 0.79, a pair of eyes 0.58; loops of legs and texture on the test bursts 0.40 or less), it
                                    // encloses something (0.08 of the line's own area), and is at most 2.5 x as long as wide
  const LINE_UPR = 10;              // ...and the reference's softer copy within this many px of it goes
  const LINE_COVER = 15;            // lines within this many px of a photo's edge don't count (the fill there makes false ones)
  const LINE_GROW = 5;              // what is left out extends this far past the line (setae, the blur around it)
  const smooth01 = (x, a, b) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  /** Line strength at scale s (Hessian, |l1| - |l2|, scaled s^3) and each pixel's line direction (0..pi). */
  function hessLine(cv, g, s) {
    const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), s, s);
    const xx = new cv.Mat(), yy = new cv.Mat(), xy = new cv.Mat();
    cv.Sobel(b, xx, cv.CV_32F, 2, 0, 3, 0.25); cv.Sobel(b, yy, cv.CV_32F, 0, 2, 3, 0.25); cv.Sobel(b, xy, cv.CV_32F, 1, 1, 3, 0.25); b.delete();
    const X = xx.data32F, Y = yy.data32F, Z = xy.data32F, N = X.length, R = new Float32Array(N), D = new Float32Array(N), s3 = s * s * s;
    for (let k = 0; k < N; k++) {
      const tr = (X[k] + Y[k]) / 2, d = Math.sqrt((X[k] - Y[k]) * (X[k] - Y[k]) / 4 + Z[k] * Z[k]), lp = tr + d, lm = tr - d;
      const big = Math.abs(lp) >= Math.abs(lm);
      R[k] = s3 * Math.max(0, big ? Math.abs(lp) - Math.abs(lm) : Math.abs(lm) - Math.abs(lp));
      let nrm = 0.5 * Math.atan2(2 * Z[k], X[k] - Y[k]); if (!big) nrm += Math.PI / 2;
      let dir = nrm + Math.PI / 2; dir %= Math.PI; if (dir < 0) dir += Math.PI;
      D[k] = dir;
    }
    xx.delete(); yy.delete(); xy.delete();
    return { R, D };
  }
  /** Long-line evidence at scale s: line strength of each direction, gathered along 25 px straight
      paths at 12 angles (the silk kernels). each(a, Float32Array) receives every angle's map. */
  function lineAngles(cv, g, s, each) {
    const { R, D } = hessLine(cv, g, s), N = R.length, step = Math.PI / 12;
    // each pixel's strength is shared between the two angles either side of its direction
    const b0 = new Uint8Array(N), w0 = new Float32Array(N), w1 = new Float32Array(N);
    for (let k = 0; k < N; k++) { const f = D[k] / step, a = Math.floor(f), t = f - a; b0[k] = a % 12; w0[k] = R[k] * (1 - t); w1[k] = R[k] * t; }
    const m = new cv.Mat(g.rows, g.cols, cv.CV_32F), M = m.data32F, o = new cv.Mat(), K = silkKernels(cv);
    for (let a = 0; a < 12; a++) {
      const prev = (a + 11) % 12;
      for (let k = 0; k < N; k++) { const b = b0[k]; M[k] = b === a ? w0[k] : b === prev ? w1[k] : 0; }
      cv.filter2D(m, o, cv.CV_32F, K[a]);
      each(a, o.data32F);
    }
    m.delete(); o.delete();
  }
  /** The strongest long line at each pixel (scale 4) and its angle. */
  function lineBest(cv, g) {
    const N = g.rows * g.cols, e = new Float32Array(N), ang = new Uint8Array(N);
    lineAngles(cv, g, 4, (a, E) => { for (let k = 0; k < N; k++) if (E[k] > e[k]) { e[k] = E[k]; ang[k] = a; } });
    return { e, ang };
  }
  /** Where a photo has lines, per angle, at any scale up to ~8 px of blur: widened by 3 px and to the
      neighbouring angles, so a slightly shifted or turned copy of the same part counts as there.
      (Scale 1 is left out: with s^3 scaling it is almost never the strongest.) */
  function lineSupport(cv, g) {
    const N = g.rows * g.cols, S = [...Array(12)].map(() => new Float32Array(N));
    for (const s of [2, 4]) lineAngles(cv, g, s, (a, E) => { const A = S[a]; for (let k = 0; k < N; k++) if (E[k] > A[k]) A[k] = E[k]; });
    const se = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(7, 7)), d = S.map(A => {
      const m = cv.matFromArray(g.rows, g.cols, cv.CV_32F, A), o = new cv.Mat(); cv.dilate(m, o, se); m.delete();
      const r = Float32Array.from(o.data32F); o.delete(); return r;
    });
    se.delete();
    for (let a = 0; a < 12; a++) { const A = S[a], P = d[(a + 11) % 12], Q = d[a], R = d[(a + 1) % 12]; for (let k = 0; k < N; k++) A[k] = Math.max(P[k], Q[k], R[k]); }
    return S;
  }
  /** How much of photo i's lines photo j doesn't explain (0..1): best = lineBest(i), sup = lineSupport(j). */
  function unexplainedLines(best, sup, covI, covJ) {
    const { e, ang } = best, N = e.length, out = new Float32Array(N);
    for (let k = 0; k < N; k++) {
      const c = covI[k] * covJ[k]; if (!c) continue;
      const sp = sup[ang[k]][k], E = e[k];
      out[k] = c * smooth01(E - sp, LINE_T0, LINE_T1) * Math.min(1, Math.max(0, 1 - sp / (LINE_SUPR * E + 1e-9)));
    }
    return out;
  }
  /** Connected lines of a 0..1 map (cut at LINE_CORE): labels and each one's span (bounding-box diagonal). */
  function lineParts(cv, g, w, h) {
    const b = new cv.Mat(h, w, cv.CV_8U), B = b.data;
    for (let k = 0; k < g.length; k++) B[k] = g[k] > LINE_CORE ? 1 : 0;
    const lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat();
    const nl = cv.connectedComponentsWithStats(b, lab, st, ce, 8, cv.CV_32S); b.delete(); ce.delete();
    const S = st.data32S, c = st.cols, span = new Float32Array(nl);
    for (let l = 1; l < nl; l++) span[l] = Math.hypot(S[l * c + cv.CC_STAT_WIDTH], S[l * c + cv.CC_STAT_HEIGHT]);
    st.delete();
    const L = Int32Array.from(lab.data32S); lab.delete();
    return { nl, L, span };
  }
  /** Which parts are closed outlines (see LINE_RING): 1 per part. Gaps of a pixel or two are bridged. */
  function closedParts(cv, parts, w, h) {
    const L = parts.L, on = Uint8Array.from(L, v => v ? 1 : 0), D = dilateMask(cv, on, w, h, 1), N = w * h;
    const inv = new cv.Mat(h, w, cv.CV_8U), I = inv.data; for (let k = 0; k < N; k++) I[k] = D[k] ? 0 : 1;
    const lab = new cv.Mat(), st = new cv.Mat(), ce = new cv.Mat(), nc = cv.connectedComponentsWithStats(inv, lab, st, ce, 4, cv.CV_32S); inv.delete(); ce.delete();
    const S = st.data32S, c = st.cols, H = lab.data32S, hole = new Uint8Array(nc), owner = new Int32Array(nc);
    for (let q = 1; q < nc; q++) { const o = q * c, x = S[o + cv.CC_STAT_LEFT], y = S[o + cv.CC_STAT_TOP]; hole[q] = x > 0 && y > 0 && x + S[o + cv.CC_STAT_WIDTH] < w && y + S[o + cv.CC_STAT_HEIGHT] < h ? 1 : 0; }
    // a hole belongs to the line on its left edge (2 px over: the dilation)
    for (let k = 2; k < N; k++) { const q = H[k]; if (hole[q] && !owner[q] && L[k - 2]) owner[q] = L[k - 2]; }
    const inside = new Float64Array(parts.nl), area = new Float64Array(parts.nl), out = new Uint8Array(parts.nl);
    const x0 = new Int32Array(parts.nl).fill(w), x1 = new Int32Array(parts.nl), y0 = new Int32Array(parts.nl).fill(h), y1 = new Int32Array(parts.nl);
    for (let q = 1; q < nc; q++) if (hole[q] && owner[q]) inside[owner[q]] += S[q * c + cv.CC_STAT_AREA];
    lab.delete(); st.delete();
    for (let y = 0, k = 0; y < h; y++) for (let x = 0; x < w; x++, k++) { const l = L[k]; if (!l) continue; area[l]++; if (x < x0[l]) x0[l] = x; if (x > x1[l]) x1[l] = x; if (y < y0[l]) y0[l] = y; if (y > y1[l]) y1[l] = y; }
    for (let l = 1; l < parts.nl; l++) {
      const bw = x1[l] - x0[l] + 1, bh = y1[l] - y0[l] + 1;
      if (inside[l] >= LINE_RING[1] * area[l] && inside[l] + area[l] >= LINE_RING[0] * bw * bh && Math.max(bw, bh) <= LINE_RING[2] * Math.min(bw, bh)) out[l] = 1;
    }
    return out;
  }
  /** Each part's mean of a map. */
  function partMeans(parts, m) {
    const s = new Float64Array(parts.nl), c = new Float64Array(parts.nl), L = parts.L;
    for (let k = 0; k < L.length; k++) { s[L[k]] += m[k]; c[L[k]]++; }
    for (let l = 0; l < parts.nl; l++) s[l] /= Math.max(1, c[l]);
    return s;
  }
  function blurArr(cv, A, w, h, s) {
    const m = cv.matFromArray(h, w, cv.CV_32F, A); cv.GaussianBlur(m, m, new cv.Size(0, 0), s, s);
    const r = Float32Array.from(m.data32F); m.delete(); return r;
  }
  function dilateMask(cv, U8, w, h, r) {
    const m = cv.matFromArray(h, w, cv.CV_8U, U8), se = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1));
    cv.dilate(m, m, se); se.delete();
    const o = Uint8Array.from(m.data); m.delete(); return o;
  }
  /** grays: parked full-size 8-bit greys of the photos to be merged; masks: their parked coverage
      masks (0/1); r: which one is the reference; hw x hh: the merge weights' size.
      Returns null if nothing moved, else { gates: per photo, a Float32Array (hw x hh) of 0..1 to
      multiply its weight by, or null; copies: per photo, the share of the frame left out;
      soft: the share of the reference's own soft copies replaced }. */
  async function movedLines(cv, grays, masks, r, W, H, hw, hh, usable = null) {
    const n = grays.length, s = Math.min(1, LINE_SIDE / Math.max(W, H));
    const lw = Math.max(16, Math.round(W * s)), lh = Math.max(16, Math.round(H * s)), N = lw * lh, size = new cv.Size(lw, lh);
    // greys at line size, lit like the reference (a torch held by hand lights each photo differently)
    const G = grays.map(p => { const m = unpark(cv, p), o = new cv.Mat(); cv.resize(m, o, size, 0, 0, cv.INTER_AREA); m.delete(); const f = new cv.Mat(); o.convertTo(f, cv.CV_32F, 1 / 255); o.delete(); return f; });
    const light = m => { const b = new cv.Mat(); cv.GaussianBlur(m, b, new cv.Size(0, 0), 20, 20); return b; };
    const Lr = light(G[r]);
    for (let i = 0; i < n; i++) {
      if (i === r) continue;
      const Li = light(G[i]), A = G[i].data32F, a = Lr.data32F, b = Li.data32F;
      for (let k = 0; k < N; k++) A[k] *= Math.min(1.4, Math.max(0.7, a[k] / (b[k] + 1e-4)));
      Li.delete();
    }
    Lr.delete();
    // where each photo has pixels of its own, away from its edge
    // (shrunk as 8-bit 0/255 and only then made float: a full-size float copy of each mask was
    // 4 bytes a pixel, 200 MB at 50 MP, for a 0/1 map)
    const cov = masks.map(p => {
      const m = unpark(cv, p); cv.threshold(m, m, 0, 255, cv.THRESH_BINARY);
      const o8 = new cv.Mat(); cv.resize(m, o8, size, 0, 0, cv.INTER_AREA); m.delete();
      const o = new cv.Mat(); o8.convertTo(o, cv.CV_32F, 1 / 255); o8.delete();
      const k = cv.Mat.ones(2 * LINE_COVER + 1, 2 * LINE_COVER + 1, cv.CV_8U); cv.erode(o, o, k); k.delete();
      const c = Float32Array.from(o.data32F); o.delete(); return c;
    });
    // ...and where it may still contribute: a part another check already refused (a ghost, a
    // patch from another moment) is no longer in the stack, so it neither hides another photo's
    // moved copy nor stands in as the sharper version of one (taking the reference's copy out
    // for a version that isn't used left a hole)
    if (usable) for (let i = 0; i < n; i++) {
      if (i === r || !usable[i]) continue;
      const m = unpark(cv, usable[i]), o = new cv.Mat(); cv.resize(m, o, size, 0, 0, cv.INTER_AREA); m.delete();
      const U = o.data, c = cov[i]; for (let k = 0; k < N; k++) if (U[k] < 64) c[k] = 0;
      o.delete();
    }
    await tick();
    const supR = lineSupport(cv, G[r]);
    const best = G.map((g, i) => lineBest(cv, g));
    await tick();
    // fine detail for "is this photo focused here?"
    const detail = g => { const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), 0.8, 0.8); const l = new cv.Mat(); cv.Laplacian(b, l, cv.CV_32F); b.delete(); const L = l.data32F, D = new Float32Array(N); for (let k = 0; k < N; k++) D[k] = L[k] * L[k]; l.delete(); return D; };
    const detR = detail(G[r]), sg = LINE_WIN / 3;
    // would a photo's line show in the stack? (the merge takes the sharpest photo's detail): the two
    // sharpest photos at each spot, from lightly blurred detail maps
    // (each photo's detail map is made again below rather than kept: n of them at line size is
    // up to ~90 MB held through this step, for ~15 ms of work each)
    const top1 = new Float32Array(N), top2 = new Float32Array(N), arg1 = new Int8Array(N).fill(-1), detB = [];
    for (let i = 0; i < n; i++) {
      const D = blurArr(cv, i === r ? detR : detail(G[i]), lw, lh, 2), c = cov[i]; detB.push(D);
      for (let k = 0; k < N; k++) { const v = D[k] * (c[k] > 0.5 ? 1 : 0); if (v > top1[k]) { top2[k] = top1[k]; top1[k] = v; arg1[k] = i; } else if (v > top2[k]) top2[k] = v; }
    }
    const eps = (() => { const b = blurArr(cv, detR, lw, lh, sg).filter((_, k) => k % 7 === 0).sort(); return b[b.length >> 1] || 1e-9; })();
    const ghost = new Array(n).fill(null), up = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (i === r) continue;
      const cand = unexplainedLines(best[i], supR, cov[i], cov[r]);
      let any = false; for (let k = 0; k < N; k++) if (cand[k] > LINE_CORE) { any = true; break; }
      if (!any) continue;
      // focused here: the photo's surroundings (the candidate lines themselves left out) against the reference's
      const near = new Uint8Array(N); for (let k = 0; k < N; k++) near[k] = cand[k] > 0.2 ? 1 : 0;
      const nd = dilateMask(cv, near, lw, lh, 4), keep = new Float32Array(N), di = detail(G[i]), dr = new Float32Array(N);
      for (let k = 0; k < N; k++) { const q = 1 - nd[k]; keep[k] = q; di[k] *= q; dr[k] = detR[k] * q; }
      // ...and how many other lines are around it in this photo (texture), the candidates left out
      const el = new Float32Array(N), e = best[i].e; for (let k = 0; k < N; k++) el[k] = e[k] * keep[k];
      const K = blurArr(cv, keep, lw, lh, sg), Si = blurArr(cv, di, lw, lh, sg), Sr = blurArr(cv, dr, lw, lh, sg), El = blurArr(cv, el, lw, lh, sg);
      const ratio = new Float32Array(N), fh = new Float32Array(N), dens = new Float32Array(N);
      for (let k = 0; k < N; k++) { const d = K[k] + 1e-3; ratio[k] = (Si[k] / d + eps) / (Sr[k] / d + eps); fh[k] = smooth01(ratio[k], LINE_FR0, LINE_FR1); dens[k] = El[k] / d; }
      const show = new Float32Array(N), Di = detB[i];
      for (let k = 0; k < N; k++) show[k] = Di[k] >= LINE_SHOW * (arg1[k] === i ? top2[k] : top1[k]) ? 1 : 0;
      const parts = lineParts(cv, cand, lw, lh), mf = partMeans(parts, fh), mr = partMeans(parts, ratio), md = partMeans(parts, dens), me = partMeans(parts, e), ms = partMeans(parts, show);
      const isG = new Uint8Array(parts.nl), isU = new Uint8Array(parts.nl);
      for (let l = 1; l < parts.nl; l++) {
        if (parts.span[l] < LINE_MINLEN) continue;
        const texture = md[l] >= LINE_ISO * me[l];
        if (mf[l] >= LINE_UPF) { if (!texture) isU[l] = 1; }      // the sharper version of a part (texture in focus: left alone)
        else if (ms[l] >= LINE_SHOWN && !(texture && mr[l] >= LINE_TEXR)) isG[l] = 1;
      }
      if (isG.some(v => v)) { const ring = closedParts(cv, parts, lw, lh); for (let l = 1; l < parts.nl; l++) if (ring[l]) isG[l] = 0; }
      const g = new Float32Array(N), u = new Uint8Array(N);
      for (let k = 0; k < N; k++) { const l = parts.L[k]; if (isG[l]) g[k] = cand[k]; if (isU[l]) u[k] = 1; }
      ghost[i] = g; up[i] = u;
      await tick();
    }
    // a moved copy lying on another photo's kept sharper version is that version too (two photos agreeing on a sharp tip)
    for (let it = 0; it < 2; it++) {
      const U = up.map(u => u ? dilateMask(cv, u, lw, lh, 3) : null);
      for (let i = 0; i < n; i++) {
        if (!ghost[i]) continue;
        const others = new Uint8Array(N); let anyU = false;
        for (let j = 0; j < n; j++) if (j !== i && U[j]) { anyU = true; const D = U[j]; for (let k = 0; k < N; k++) others[k] |= D[k]; }
        if (!anyU) continue;
        const parts = lineParts(cv, ghost[i], lw, lh), hit = partMeans(parts, others);
        for (let k = 0; k < N; k++) { const l = parts.L[k]; if (l && hit[l] > 0.3) { up[i][k] = 1; ghost[i][k] = 0; } }
      }
    }
    // the reference's softer copies of parts another photo shows sharper nearby, and every other photo's view of them
    const removed = new Float32Array(N);
    for (let i = 0; i < n; i++) {
      if (i === r || !up[i] || !up[i].some(v => v)) continue;
      // only around its kept lines: photo i's line support in a crop (the reference's soft copy is within LINE_UPR of them)
      let x0 = lw, y0 = lh, x1 = -1, y1 = -1;
      for (let y = 0, k = 0; y < lh; y++) for (let x = 0; x < lw; x++, k++) if (up[i][k]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const M = 80; x0 = Math.max(0, x0 - M); y0 = Math.max(0, y0 - M); x1 = Math.min(lw - 1, x1 + M); y1 = Math.min(lh - 1, y1 + M);
      const cw = x1 - x0 + 1, ch = y1 - y0 + 1, cN = cw * ch, roi = G[i].roi(new cv.Rect(x0, y0, cw, ch)), gi = roi.clone(); roi.delete();
      const supI = lineSupport(cv, gi); gi.delete();
      const cut = A => { const o = new A.constructor(cN); for (let y = 0; y < ch; y++) o.set(A.subarray((y0 + y) * lw + x0, (y0 + y) * lw + x0 + cw), y * cw); return o; };
      const A = unexplainedLines({ e: cut(best[r].e), ang: cut(best[r].ang) }, supI, cut(cov[r]), cut(cov[i])); supI.length = 0;
      const parts = lineParts(cv, A, cw, ch), Z = dilateMask(cv, cut(up[i]), cw, ch, LINE_UPR), touch = partMeans(parts, Z);
      for (let y = 0, q = 0; y < ch; y++) for (let x = 0; x < cw; x++, q++) { const l = parts.L[q], k = (y0 + y) * lw + x0 + x; if (l && touch[l] > 0 && A[q] > removed[k]) removed[k] = A[q]; }
      await tick();
    }
    let softShare = 0;
    if (removed.some(v => v > 0.5)) {
      ghost[r] = removed;
      const R0 = new Uint8Array(N); for (let k = 0; k < N; k++) { R0[k] = removed[k] > LINE_CORE ? 1 : 0; if (removed[k] > 0.5) softShare++; }
      const R = dilateMask(cv, R0, lw, lh, 3);
      for (let k2 = 0; k2 < n; k2++) {
        // (a photo that holds a sharper version is left alone everywhere: leaving it alone only
        // around that version took out real background texture in the two-burst scene, -0.005 SSIM)
        if (k2 === r || (up[k2] && up[k2].some(v => v))) continue;
        const e = best[k2].e, c = cov[k2], g = ghost[k2] || (ghost[k2] = new Float32Array(N));
        for (let k = 0; k < N; k++) if (R[k]) { const v = c[k] * smooth01(e[k], LINE_T0, LINE_T1); if (v > g[k]) g[k] = v; }
      }
    }
    G.forEach(m => m.delete()); supR.length = 0;
    // gates: 0 over a left-out line and LINE_GROW px around it, easing back to 1
    const gates = new Array(n).fill(null), copies = new Array(n).fill(0), union = new Uint8Array(N);
    let anyGate = false;
    for (let i = 0; i < n; i++) {
      const g = ghost[i]; if (!g) continue;
      let on = 0; for (let k = 0; k < N; k++) if (g[k] > 0.5) { on++; if (i !== r) union[k] = 1; }
      if (!on) continue;
      anyGate = true; copies[i] = on / N;
      const m = cv.matFromArray(lh, lw, cv.CV_32F, g), se = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * LINE_GROW + 1, 2 * LINE_GROW + 1));
      cv.dilate(m, m, se); se.delete(); cv.GaussianBlur(m, m, new cv.Size(0, 0), 1.5, 1.5);
      const M = m.data32F; for (let k = 0; k < N; k++) M[k] = 1 - smooth01(M[k], 0.1, 0.4);
      const o = new cv.Mat(); cv.resize(m, o, new cv.Size(hw, hh), 0, 0, cv.INTER_LINEAR); m.delete();
      gates[i] = Float32Array.from(o.data32F); o.delete();
    }
    let un = 0; for (let k = 0; k < N; k++) un += union[k];
    return anyGate ? { gates, copies, share: un / N, soft: softShare / N } : null;
  }

  /** imgs8: lined-up photos (8-bit RGB). weights: per photo, half size, 0..1 —
      where it may contribute (has pixels, agrees with the reference, can be trusted).
      valid: per photo, full size 8-bit — where it has pixels of its own. */
  async function fuseHybrid(cv, imgs8, weights, valid, progress, tick, debug, stats, silk = null) {
    // stats = {lo, hi, noise, silkT} for the whole frame, when this call merges one strip of it;
    // silk = {side: the frame's long side} to take silk out (opts.silk)
    const n = imgs8.length, W = imgs8[0].cols, H = imgs8[0].rows;
    const silkEv = silk ? [] : null, silkMaps = silk ? [] : null;
    // --- weights from relative sharpness, computed at half size (weights are smooth) ---
    const hw = Math.ceil(W / 2), hh = Math.ceil(H / 2), half = new cv.Size(hw, hh);
    const Fh = [], trust = [], texMax = new Float32Array(W * H), N = hw * hh, meanHalf = new Float32Array(N);
    for (let i = 0; i < n; i++) {
      // grey copy made on the fly (keeps memory down on phones)
      const im = unpark(cv, imgs8[i]), gray = toGray(cv, im); im.delete();
      // how much detail it has, grain aside, for the weights; and its fine texture, for the texture mask
      const dm = detailMap(cv, gray); Fh.push(dm.F); trust.push(dm.trust);
      const f2 = focusMeasure(cv, gray, 2);
      const T = f2.data32F, V = pdata(valid[i]);
      for (let k = 0; k < T.length; k++) if (V[k] && T[k] > texMax[k]) texMax[k] = T[k];
      f2.delete();
      const gs = new cv.Mat(); cv.resize(gray, gs, half, 0, 0, cv.INTER_AREA); const S = gs.data32F;
      for (let k = 0; k < N; k++) meanHalf[k] += S[k] / n;
      gs.delete();
      if (silk) {
        // this photo's silk: mapped now when the frame's texture level is known (a strip), else
        // its evidence is kept until every photo has been seen
        const ev = silkEvidence(cv, gray, silk.side);
        if (stats && stats.silkT) silkMaps.push(silkMap(cv, ev, stats.silkT, hw, hh)); else silkEv.push(ev);
      }
      gray.delete();
      progress((i + 1) / n * 0.22);
      await tick();
    }
    if (silk) {
      if (silkEv.length) {                               // the whole frame: its texture level first
        const mx = new Float32Array(silkEv[0].surr.rows * silkEv[0].surr.cols);
        for (const ev of silkEv) { const S = ev.surr.data32F; for (let k = 0; k < mx.length; k++) if (S[k] > mx[k]) mx[k] = S[k]; }
        const T = silkLevel(mx.filter((_, k) => k % 7 === 0));
        for (const ev of silkEv) silkMaps.push(silkMap(cv, ev, T, hw, hh));
        silkEv.length = 0;
      }
      silkApply(weights, silkMaps, N);
      if (debug) debug('silk', { width: hw, height: hh, maps: silkMaps.map(m => Float32Array.from(m)) });
      silkMaps.length = 0;
    }
    // the sharpest photo at each spot, among those that have pixels there
    const Fmax = new Float32Array(N);
    for (let i = 0; i < n; i++) { const d = Fh[i].data32F, g = weights[i].data; for (let k = 0; k < N; k++) if (g[k] > 0.02 * 255 && d[k] > Fmax[k]) Fmax[k] = d[k]; }
    for (let i = 0; i < n; i++) {
      const d = Fh[i].data32F, g = weights[i].data;
      for (let k = 0; k < N; k++) { const r = Math.min(1, d[k] / (Fmax[k] + 1e-9)); d[k] = r * r * r * r * g[k] / 255 + 1e-6; }
    }
    normalise(Fh, N);
    const meanG = cv.matFromArray(hh, hw, cv.CV_32F, meanHalf);
    for (let i = 0; i < n; i++) {
      const r = guidedFilter(cv, meanG, Fh[i], 4, 1e-4); const R = r.data32F;
      for (let k = 0; k < N; k++) R[k] = Math.max(0, R[k]) + 1e-6;
      Fh[i].delete(); Fh[i] = r;
    }
    meanG.delete();
    normalise(Fh, N);
    if (debug) debug('weights', { width: hw, height: hh, maps: Fh.map(m => Float32Array.from(m.data32F)) });

    // --- texture mask (where detail is taken from the sharpest photos, not averaged) ---
    const tex = cv.matFromArray(H, W, cv.CV_32F, texMax);
    const tb = new cv.Mat(); cv.GaussianBlur(tex, tb, new cv.Size(0, 0), 25, 25);
    // (a strip has the whole frame's thresholds already)
    const sorted = stats ? null : Float32Array.from(texMax.filter((_, k) => k % 7 === 0)).sort();
    const lo = stats ? stats.lo : sorted[Math.floor(sorted.length * .35)], hi = stats ? stats.hi : sorted[Math.floor(sorted.length * .65)];
    const TM = new cv.Mat(H, W, cv.CV_32F), tm = TM.data32F, TB = tb.data32F;
    for (let k = 0; k < tm.length; k++) {
      const t = texMax[k] / (TB[k] + 1e-6);
      const a = Math.min(1, Math.max(0, t / 0.5));
      const gate = Math.min(1, Math.max(0, (texMax[k] - lo) / (hi - lo + 1e-9)));
      tm[k] = a * gate;
    }
    tex.delete(); tb.delete();
    cv.GaussianBlur(TM, TM, new cv.Size(0, 0), 3, 3);
    const tp = gaussPyr(cv, TM, LEVELS, true);

    // --- pass 1: weighted pyramid at every level; at the fine levels, find the
    //     sharpest photo at each spot (and the noise level of each band) ---
    const sizes = pyrSizes(W, H);
    const acc = sizes.map(([w, h]) => new Float32Array(w * h * 3));
    // (0, not below: a spot only gets a "sharpest photo" from one that may contribute there and
    // has some detail. Started at -1, a photo refused at a spot (weight 0) was recorded there
    // when no usable photo had any detail, e.g. on a clipped black background, and its refused
    // detail - a moved leg's outline - went into the stack.)
    const bestE = sizes.slice(0, FINE).map(([w, h]) => new Float32Array(w * h));
    const bestC = sizes.slice(0, FINE).map(([w, h]) => new Float32Array(w * h * 3));
    const noise = stats ? stats.noise.slice() : new Array(FINE).fill(Infinity);
    const ghostPyr = i => {
      const wF = f32(cv, weights[i]), gf = new cv.Mat(); cv.resize(wF, gf, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR); wF.delete();
      return gaussPyr(cv, gf, FINE, true);
    };
    for (let i = 0; i < n; i++) {
      const im = unpark(cv, imgs8[i]), f = new cv.Mat(); im.convertTo(f, cv.CV_32FC3, 1 / 255); im.delete();
      const lp = lapPyr(cv, f);
      const wf = new cv.Mat(); cv.resize(Fh[i], wf, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
      const gw = gaussPyr(cv, wf, LEVELS, true);
      const gg = ghostPyr(i);
      for (let L = 0; L <= LEVELS; L++) {
        const C = lp[L].data32F, Wt = gw[L].data32F, A = acc[L];
        for (let k = 0, p = 0; k < Wt.length; k++, p += 3) {
          const w = Wt[k]; A[p] += w * C[p]; A[p + 1] += w * C[p + 1]; A[p + 2] += w * C[p + 2];
        }
        if (L < FINE) {
          const e = bandDetail(cv, lp[L], trust[i][L]), E = e.data32F, C2 = lp[L].data32F;
          const G = gg[L].data32F, BE = bestE[L], BC = bestC[L];
          // noise of this band: the typical detail where this photo is out of focus
          if (!stats) {                                  // (a strip has the whole frame's noise already)
            const smp = []; for (let k = 0, p = 0; k < E.length; k += 37, p += 111) if (G[k] > 0.5) smp.push(Math.abs(C2[p]) + Math.abs(C2[p + 1]) + Math.abs(C2[p + 2]));
            if (smp.length > 100) { smp.sort((x, y) => x - y); noise[L] = Math.min(noise[L], smp[smp.length >> 2]); }
          }
          for (let k = 0, p = 0; k < E.length; k++, p += 3) {
            const v = E[k] * G[k];
            if (v > BE[k]) { BE[k] = v; BC[p] = C2[p]; BC[p + 1] = C2[p + 1]; BC[p + 2] = C2[p + 2]; }
          }
          e.delete();
        }
      }
      lp.forEach(m => m.delete()); gw.forEach(m => m.delete()); gg.forEach(m => m.delete());
      progress(0.25 + (i + 1) / n * 0.43);
      await tick();
    }
    Fh.forEach(m => m.delete());

    // --- pass 2: fine detail merged from every photo that is nearly as sharp as the
    //     best one at that spot and agrees with it. The single sharpest photo carries
    //     its own noise; averaging in its near-equals cancels some of it, while a
    //     photo whose detail differs (a slightly different line-up, a moved leg) is
    //     left out of that spot. ---
    const num = sizes.slice(0, FINE).map(([w, h]) => new Float32Array(w * h * 3));
    const den = sizes.slice(0, FINE).map(([w, h]) => new Float32Array(w * h));
    const count = debug ? new Uint8Array(sizes[1][0] * sizes[1][1]) : null;
    for (let i = 0; i < n; i++) {
      const im = unpark(cv, imgs8[i]), f = new cv.Mat(); im.convertTo(f, cv.CV_32FC3, 1 / 255); im.delete();
      const lp = lapPyr(cv, f, FINE);
      const gg = ghostPyr(i);
      for (let L = 0; L < FINE; L++) {
        const e = bandDetail(cv, lp[L], trust[i][L]), E = e.data32F, C = lp[L].data32F, G = gg[L].data32F;
        const BE = bestE[L], BC = bestC[L], NU = num[L], DE = den[L];
        const lim = ROBUST * (isFinite(noise[L]) ? Math.max(noise[L], 1e-4) : 0.01);
        for (let k = 0, p = 0; k < E.length; k++, p += 3) {
          const be = BE[k]; if (be <= 0) continue;
          const rel = E[k] * G[k] / be;
          if (rel < MERGE_FROM) continue;
          let s = Math.min(1, (rel - MERGE_FROM) / (MERGE_FULL - MERGE_FROM)); s *= s;
          const d = (Math.abs(C[p] - BC[p]) + Math.abs(C[p + 1] - BC[p + 1]) + Math.abs(C[p + 2] - BC[p + 2])) / lim;
          const w = s / (1 + d * d);
          if (w < 1e-3) continue;
          NU[p] += w * C[p]; NU[p + 1] += w * C[p + 1]; NU[p + 2] += w * C[p + 2]; DE[k] += w;
          if (count && L === 1 && w > 0.25) count[k]++;
        }
        e.delete();
      }
      lp.forEach(m => m.delete()); gg.forEach(m => m.delete());
      progress(0.68 + (i + 1) / n * 0.28);
      await tick();
    }
    if (debug) debug('merged', { width: sizes[1][0], height: sizes[1][1], count });

    // --- blend fine levels, collapse ---
    for (let L = 0; L < FINE; L++) {
      const T = tp[L].data32F, A = acc[L], B = bestC[L], BE = bestE[L], NU = num[L], DE = den[L];
      for (let k = 0, p = 0; k < T.length; k++, p += 3) {
        const a = T[k], d = DE[k];
        // nothing merged here (no usable photo has detail): the weighted average stays as it is
        const own = d > 0 ? null : BE[k] > 0 ? B : A;
        const m0 = own ? own[p] : NU[p] / d, m1 = own ? own[p + 1] : NU[p + 1] / d, m2 = own ? own[p + 2] : NU[p + 2] / d;
        A[p] = a * m0 + (1 - a) * A[p]; A[p + 1] = a * m1 + (1 - a) * A[p + 1]; A[p + 2] = a * m2 + (1 - a) * A[p + 2];
      }
      num[L] = den[L] = bestC[L] = bestE[L] = null;
    }
    tp.forEach(m => m.delete());
    let img = cv.matFromArray(sizes[LEVELS][1], sizes[LEVELS][0], cv.CV_32FC3, acc[LEVELS]);
    for (let L = LEVELS - 1; L >= 0; L--) {
      const [w, h] = sizes[L];
      const u = new cv.Mat(); cv.pyrUp(img, u, new cv.Size(w, h)); img.delete();
      const U = u.data32F, A = acc[L]; for (let k = 0; k < U.length; k++) U[k] += A[k];
      img = u; acc[L] = null;
    }
    progress(1);
    return img;
  }

  /** The merge done a band of rows at a time, so its memory follows the band's height, not
      the frame's. Each strip is merged with 256 rows of context above and below (enough for the
      fine levels to be exact and the coarse ones nearly so), sharpened, and cross-faded into its
      neighbour over 256 rows. Thresholds that must be the same everywhere (texture percentiles,
      band noise) are measured on the whole frame first. Returns the finished 8-bit RGB frame. */
  /** Strip layout for the merge: each strip's own rows (y0..y1) and the rows it is merged
      with (e0..e1: 256 rows of context above and below). */
  const STRIP_OV = 256, STRIP_CF = 128;
  function stripSpans(H, maxRows) {
    const core = Math.max(2 * STRIP_CF + 64, Math.floor((maxRows - 2 * STRIP_OV) / 64) * 64), out = [];
    for (let y0 = 0; y0 < H; y0 += core) { const y1 = Math.min(H, y0 + core); out.push({ y0, y1, e0: Math.max(0, y0 - STRIP_OV), e1: Math.min(H, y1 + STRIP_OV) }); }
    // A last strip thinner than its cross-fade has no rows of its own (the merge stopped with "offset
    // is out of bounds", e.g. 1659 rows in 1024-row strips): it joins the one before, which needs no
    // context below it then, so that strip is at most 64 rows taller than planned.
    const last = out[out.length - 1];
    if (out.length > 1 && last.y1 - last.y0 < 2 * STRIP_CF + 64) { out.pop(); const p = out[out.length - 1]; p.y1 = H; p.e1 = H; }
    return out;
  }
  // rounded to the nearest level (it was + 0.5 before rounding, which made every pixel half a level
  // brighter on average and lifted black backgrounds a level: found on the night burst, 14 Nov)
  const to8px = v => { const r = Math.round(v * 255); return r < 0 ? 0 : r > 255 ? 255 : r; };

  /** The merge done a band of rows at a time, so its memory follows the band's height, not
      the frame's. Each strip is merged with 256 rows of context above and below (enough for the
      fine levels to be exact and the coarse ones nearly so), sharpened, and cross-faded into its
      neighbour over 256 rows. Thresholds that must be the same everywhere (texture percentiles,
      band noise) are measured on the whole frame first. The per-photo measurements and the
      strips are tasks (each() runs them, side by side when it can). Returns the finished 8-bit
      RGB frame. */
  async function fuseStrips(cv, imgs8, weights, valid, progress, tick, maxRows, each, sharpen = 0.35, peek = null, silk = null) {
    const n = imgs8.length, W = imgs8[0].cols, H = imgs8[0].rows, CF = STRIP_CF;
    const spans = stripSpans(H, maxRows);
    // --- pre-pass 1: texture thresholds from the sharpest fine detail at every 7th pixel ---
    const texS = new Float32Array(Math.ceil(W * H / 7));
    let surrMax = null;                                   // silk: the sharpest photo's surroundings, sampled
    await each('texture', imgs8.map((img, i) => ({ img, valid: valid[i], W, H, spans, silk: !!silk, side: silk ? silk.side : 0 })), (k, r) => {
      const t = silk ? r.tex : r;
      for (let q = 0; q < texS.length; q++) if (t[q] > texS[q]) texS[q] = t[q];
      if (silk) { if (!surrMax) surrMax = r.surr.slice(); else for (let q = 0; q < surrMax.length; q++) if (r.surr[q] > surrMax[q]) surrMax[q] = r.surr[q]; }
      progress(0.08 * k / n);
    }, undefined, false);
    const silkT = silk ? silkLevel(surrMax) : 0; surrMax = null;
    const sorted = texS.slice().sort();
    const lo = sorted[Math.floor(sorted.length * .35)], hi = sorted[Math.floor(sorted.length * .65)];
    // --- pre-pass 2: each band's noise, from the middle strip (as the whole-frame merge measures it) ---
    const mid = spans[Math.floor(spans.length / 2)];
    const nres = await each('noise', imgs8.map((img, i) => ({ img, weights: weights[i], W, e0: mid.e0, e1: mid.e1 })), k => progress(0.08 + 0.08 * k / n));
    const noise = new Array(FINE).fill(Infinity);
    for (const r of nres) for (let L = 0; L < FINE; L++) noise[L] = Math.min(noise[L], r[L]);
    // --- the strips ---
    const out = new Uint8Array(W * H * 3), row = W * 3;
    const rowsAll = spans.reduce((a, sp) => a + sp.e1 - sp.e0, 0);
    const sres = new Array(spans.length);
    const place = (s, r) => {                             // a strip's finished rows, cross-faded into the one before
      const { y0 } = spans[s];
      out.set(r.plain, r.plainStart * row);
      if (s) {
        const P = sres[s - 1].fout, S = r.fin;
        for (let y = y0 - CF; y < y0 + CF; y++) {
          const w = (y - (y0 - CF) + 0.5) / (2 * CF), pr = (y - (y0 - CF)) * row, dst = y * row;
          for (let k = 0; k < row; k++) out[dst + k] = to8px(P[pr + k] * (1 - w) + S[pr + k] * w);
        }
        sres[s - 1].fout = null; r.fin = null;
      }
      r.plain = null;
    };
    let placed = 0, shown = 0;
    const partial = new Array(spans.length).fill(0), show = () => progress(0.16 + 0.84 * spans.reduce((a, sp, k) => a + (sp.e1 - sp.e0) * partial[k], 0) / rowsAll);
    await each('strip', spans.map((sp, s) => ({ s, sp, last: s === spans.length - 1, W, H, imgs: imgs8, weights, valid, stats: { lo, hi, noise, silkT }, sharpen, silk })), (k, r, s) => {
      partial[s] = 1; show();
      sres[s] = r;
      while (placed < spans.length && sres[placed]) place(placed++, sres[placed - 1]);
      if (peek && placed) {                               // the rows that are final now, shrunk
        const upTo = placed === spans.length ? H : spans[placed - 1].y1 - CF;
        if (upTo > shown) { peek('strip', { W, H, y0: shown, y1: upTo, data: peekRows(out, W, shown, upTo, 3, Math.min(720, W)) }); shown = upTo; }
      }
    }, (s, f) => { partial[s] = Math.min(0.99, f); show(); }, false);
    progress(1);
    return out;
  }

  /* ---------- backlit eggs (opts.eggs) ----------
     Translucent eggs lit from behind are seen through a milky veil of scattered light, tinted by
     the lamp, with the detail that matters (eye spots, the embryo's outline and segments) only a
     few levels deep. The finish, worked out once from the reference photo and applied the same
     way to every stack:
       - the lamp's colour is taken out: the brightest unclipped, least coloured pixels are light
         straight through the silk, so they should be neutral;
       - white and black points from the picture itself, so every day's stack comes out alike
         whatever the phone's exposure did;
       - local contrast at about 1/80 of the frame, on brightness only (in log space, so it is
         contrast that grows, not brightness), held back on the lamp itself and in deep shadow. */
  const EGG_WB = 0.8;            // how much of the lamp's tint is taken out (all of it overshoots to green)
  const EGG_CLARITY = 0.55;      // local contrast gain
  const EGG_RADIUS = 1 / 80;     // its reach, as a share of the frame's long side
  const EGG_GRID = 8;            // the smooth brightness map is kept at 1/8 size
  const EGG_KNEE = 238;          // a photo's channel above this is near clipping: held to the neutral clip level (fully at 254)
  /** The finish's numbers, from an RGB copy (rows of 3 bytes) of the frame at 1/q size (W x H is
      the full frame): the lamp's colour, the white and black points, and the smooth
      log-brightness map the local contrast is measured against. */
  function eggPrep(rgb, w, h, q, W, H) {
    const s = EGG_GRID, gw = Math.ceil(W / s), gh = Math.ceil(H / s), st = Math.max(1, Math.round(4 / q));
    // pass 1, every 4th pixel: brightness and colourfulness inside the circle of light
    const lumH = new Uint32Array(1024), satH = new Uint32Array(256);
    let inside = 0;
    for (let y = 0; y < h; y += st) for (let x = 0; x < w; x += st) {
      const o = (y * w + x) * 3, r = rgb[o], g = rgb[o + 1], b = rgb[o + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      if (l < 38) continue;                                      // the dark ring outside the lens's circle
      inside++; lumH[Math.min(1023, l * 4 | 0)]++; satH[Math.max(r, g, b) - Math.min(r, g, b)]++;
    }
    const pct = (h, p, scale) => { let a = 0, t = p * inside; for (let k = 0; k < h.length; k++) { a += h[k]; if (a >= t) return k / scale; } return (h.length - 1) / scale; };
    const satMax = pct(satH, 0.6, 1), lumCut = (() => {
      // the brightest 8% of the unclipped, low-colour pixels: light straight through the silk
      const hh = new Uint32Array(1024); let m = 0;
      for (let y = 0; y < h; y += st) for (let x = 0; x < w; x += st) {
        const o = (y * w + x) * 3, r = rgb[o], g = rgb[o + 1], b = rgb[o + 2], mx = Math.max(r, g, b);
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        if (l < 38 || mx >= 251 || mx - Math.min(r, g, b) > satMax) continue;
        hh[Math.min(1023, l * 4 | 0)]++; m++;
      }
      let a = 0; for (let k = 1023; k >= 0; k--) { a += hh[k]; if (a >= 0.08 * m) return k / 4; }
      return 255;
    })();
    let sr = 0, sg = 0, sb = 0, sn = 0;
    for (let y = 0; y < h; y += st) for (let x = 0; x < w; x += st) {
      const o = (y * w + x) * 3, r = rgb[o], g = rgb[o + 1], b = rgb[o + 2], mx = Math.max(r, g, b);
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      if (l < lumCut || mx >= 251 || mx - Math.min(r, g, b) > satMax) continue;
      sr += r; sg += g; sb += b; sn++;
    }
    const lamp = sn ? [sr / sn, sg / sn, sb / sn] : [1, 1, 1], lm = (lamp[0] + lamp[1] + lamp[2]) / 3;
    const gain = lamp.map(c => Math.pow(lm / Math.max(1, c), EGG_WB));
    // white and black points, after the lamp's colour is taken out
    const gl = 0.299 * gain[0] + 0.587 * gain[1] + 0.114 * gain[2];   // (brightness scales by about this)
    // the white point is never above the level where the first channel clips once the lamp's colour
    // is out (255 x the smallest gain): a lamp-lit area that clipped in the photo is white, not tinted
    const clip = 255 * Math.min(gain[0], gain[1], gain[2]);
    // (the black point stays at least 20 levels under the white one, even in a frame with almost
    // nothing dark in it: otherwise the levelling below divides by zero or turns the picture over)
    const lo = Math.min(Math.max(0, pct(lumH, 0.005, 4) * gl), Math.min(clip, 255 * 1.2) - 20);
    const hi = Math.max(lo + 20, Math.min(clip, 255 * 1.2, pct(lumH, 0.995, 4) * gl));
    // the smooth log-brightness map, at 1/8 size, of the levelled picture
    // Near-clipped pixels are held to the clip level exactly as the finish holds them (see
    // eggFinish): measured without that, the clipped lamp sat higher in this map than in the
    // picture, and the eggs and spiderlings beside it came out with a slightly dark rim.
    const k = 0.97 * 255 / (hi - lo), grid = new Float32Array(gw * gh), cnt = new Float32Array(gw * gh);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      let r = rgb[o] * gain[0], g = rgb[o + 1] * gain[1], b = rgb[o + 2] * gain[2];
      const mx = Math.max(rgb[o], rgb[o + 1], rgb[o + 2]);
      if (mx > EGG_KNEE) {
        const c = Math.min(1, (mx - EGG_KNEE) / (254 - EGG_KNEE));
        if (r > clip) r -= (r - clip) * c;
        if (g > clip) g -= (g - clip) * c;
        if (b > clip) b -= (b - clip) * c;
      }
      const l = Math.max(0.25, (0.299 * r + 0.587 * g + 0.114 * b - lo) * k);
      const c = Math.min(gh - 1, (y * q / s) | 0) * gw + Math.min(gw - 1, (x * q / s) | 0); grid[c] += Math.log(l); cnt[c]++;
    }
    for (let c = 0; c < grid.length; c++) grid[c] = cnt[c] ? grid[c] / cnt[c] : 0;
    blurGrid(grid, gw, gh, Math.max(1, EGG_RADIUS * Math.max(W, H) / s));
    return { gain, lo, hi, clip, gw, gh, s, grid, W, H };
  }
  /** a Gaussian-like blur of a small float map in place: three box passes each way */
  function blurGrid(a, w, h, sigma) {
    const r = Math.max(1, Math.round(Math.sqrt(12 * sigma * sigma / 3 + 1) / 2 - 0.5));
    const tmp = new Float32Array(Math.max(w, h));
    const pass = (n, get, set) => {
      for (let it = 0; it < 3; it++) {
        for (let i = 0; i < n; i++) tmp[i] = get(i);
        let acc = 0;
        for (let i = -r; i <= r; i++) acc += tmp[Math.min(n - 1, Math.max(0, i))];
        for (let i = 0; i < n; i++) {
          set(i, acc / (2 * r + 1));
          acc += tmp[Math.min(n - 1, i + r + 1)] - tmp[Math.max(0, i - r)];
        }
      }
    };
    for (let y = 0; y < h; y++) pass(w, i => a[y * w + i], (i, v) => { a[y * w + i] = v; });
    for (let x = 0; x < w; x++) pass(h, i => a[i * w + x], (i, v) => { a[i * w + x] = v; });
  }
  /** The finish, in place, on pixels of the frame the prep was made for (or a crop of it at x0, y0):
      ch = 3 (RGB) or 4 (RGBA, alpha untouched); d must be a Uint8ClampedArray (it clamps and rounds).
      Pure per-pixel arithmetic plus the shared map, so a crop comes out exactly as the same pixels
      would in the whole frame. */
  function eggFinish(d, w, h, ch, prep, x0 = 0, y0 = 0) {
    const { gain, lo, hi, gw, gh, s, grid } = prep, k = 0.97 / (hi - lo);
    const gr = gain[0] * k, gg = gain[1] * k, gb = gain[2] * k, lk = lo * k;
    // clipped highlights: a channel that hit 255 in the photo can't be corrected for the lamp's
    // colour (its true value is unknown), so near clipping every channel is held at the level where
    // the first one clips after the correction: clipped lamp light comes out white, not pink
    const cl = (prep.clip || 255 * Math.min(gain[0], gain[1], gain[2])) * k - lk;
    for (let y = 0; y < h; y++) {
      const fy = Math.min(gh - 1, Math.max(0, (y + y0 + 0.5) / s - 0.5)), j0 = fy | 0, j1 = Math.min(gh - 1, j0 + 1), wy = fy - j0;
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * ch;
        let r = d[o] * gr - lk, g = d[o + 1] * gg - lk, b = d[o + 2] * gb - lk;       // 0..~1
        const mx = Math.max(d[o], d[o + 1], d[o + 2]);
        if (mx > EGG_KNEE) {
          const c = Math.min(1, (mx - EGG_KNEE) / (254 - EGG_KNEE));
          if (r > cl) r -= (r - cl) * c;
          if (g > cl) g -= (g - cl) * c;
          if (b > cl) b -= (b - cl) * c;
        }
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        if (l > 0.001) {
          const fx = Math.min(gw - 1, Math.max(0, (x + x0 + 0.5) / s - 0.5)), i0 = fx | 0, i1 = Math.min(gw - 1, i0 + 1), wx = fx - i0;
          const base = (grid[j0 * gw + i0] * (1 - wx) + grid[j0 * gw + i1] * wx) * (1 - wy) + (grid[j1 * gw + i0] * (1 - wx) + grid[j1 * gw + i1] * wx) * wy;
          const L = Math.log(l * 255);                                                  // the map is in 0..255 log units
          const wt = Math.min(1, Math.max(0, (0.97 - l) / 0.25)) * Math.min(1, l / 0.1);
          const m = Math.exp(EGG_CLARITY * (L - base) * wt);
          r *= m; g *= m; b *= m;
        }
        d[o] = r * 255; d[o + 1] = g * 255; d[o + 2] = b * 255;                       // (clamped by the typed array if Uint8Clamped)
      }
    }
  }
  /** The finish's numbers for a stack: from the reference photo, lined up and cropped to the box
      (read a band at a time at half size). */
  function eggPrepFrom(cv, img, box) {
    const hw = Math.ceil(box.w / 2), hh = Math.ceil(box.h / 2), half = new Uint8Array(hw * hh * 3);
    for (let y0 = 0; y0 < box.h; y0 += BAND) {
      const y1 = Math.min(box.h, y0 + BAND), rows = unpark(cv, img, box.y + y0, box.y + y1);
      const c = rows.roi(new cv.Rect(box.x, 0, box.w, y1 - y0)), r = new cv.Mat();
      cv.resize(c, r, new cv.Size(hw, Math.ceil((y1 - y0) / 2)), 0, 0, cv.INTER_AREA); c.delete(); rows.delete();
      half.set(r.data.subarray(0, Math.min(r.data.length, half.length - (y0 / 2) * hw * 3)), (y0 / 2) * hw * 3); r.delete();
    }
    return eggPrep(half, hw, hh, 2, box.w, box.h);
  }

  /* ---------- "watch the maths" previews (opts.onPeek) ----------
     Small, read-only copies of what each stage works with, for the page to animate. Only made
     when someone is watching; nothing here feeds back into the stack. */
  /** up to k feature points, as fractions of the image (x, y pairs) */
  function peekPoints(pts, cols, rows, k) {
    const m = pts.length / 2, st = Math.max(1, Math.ceil(m / k)), o = [];
    for (let j = 0; j < m; j += st) o.push(pts[2 * j] / cols, pts[2 * j + 1] / rows);
    return Float32Array.from(o);
  }
  /** landmark sizes and angles for the same subsample as peekPoints, and the strongest landmark's
      fingerprint (its binary descriptor) */
  function peekKeys(f, cols, rows, k) {
    if (!f.sz) return null;
    const m = f.n, st = Math.max(1, Math.ceil(m / k)), sz = [], ang = [];
    for (let j = 0; j < m; j += st) { sz.push(f.sz[j] / cols); ang.push(f.ang[j]); }
    let best = 0; for (let j = 1; j < m; j++) if (f.resp[j] > f.resp[best]) best = j;
    return { sz: Float32Array.from(sz), ang: Float32Array.from(ang),
      top: m ? { x: f.pts[2 * best] / cols, y: f.pts[2 * best + 1] / rows, sz: f.sz[best] / cols, ang: f.ang[best], fp: f.d.slice(best * f.dcols, (best + 1) * f.dcols) } : null };
  }
  /** an 8-bit image (ch channels) shrunk by averaging to at most maxSide across */
  function peekThumb(u8, w, h, ch, maxSide) {
    const f = Math.max(1, Math.ceil(Math.max(w, h) / maxSide)), tw = Math.max(1, Math.floor(w / f)), th = Math.max(1, Math.floor(h / f));
    const out = new Uint8Array(tw * th * ch);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) for (let c = 0; c < ch; c++) {
      let sum = 0;
      for (let dy = 0; dy < f; dy++) { const row = (y * f + dy) * w; for (let dx = 0; dx < f; dx++) sum += u8[(row + x * f + dx) * ch + c]; }
      out[(y * tw + x) * ch + c] = Math.round(sum / (f * f));
    }
    return { w: tw, h: th, data: out };
  }
  /** a focus map (squared Laplacian energy) on a log scale, 8-bit, stretched between its 2nd and 99.5th
      percentiles; those two (natural log) go in scale.lo / scale.hi when asked, so maps can be compared */
  function peekLog8(F, scale) {
    const L = Float32Array.from(F, v => Math.log(v + 1e-7)), srt = L.slice().sort();
    const lo = srt[Math.floor(srt.length * 0.02)], hi = srt[Math.floor(srt.length * 0.995)] || lo + 1;
    if (scale) { scale.lo = lo; scale.hi = hi; }
    return Uint8Array.from(L, v => Math.max(0, Math.min(255, Math.round(255 * (v - lo) / (hi - lo || 1)))));
  }
  /** rows y0..y1 of an RGB (ch 3) or RGBA (ch 4) image W wide, shrunk to outW across, as RGB */
  function peekRows(D, W, y0, y1, ch, outW) {
    const f = W / outW, ow = Math.max(1, Math.round(outW)), oh = Math.max(1, Math.round((y1 - y0) / f));
    const out = new Uint8Array(ow * oh * 3), st = Math.max(1, Math.floor(f / 3));   // a few samples per cell
    for (let y = 0; y < oh; y++) {
      const sy0 = y0 + Math.floor(y * f), sy1 = Math.min(y1, y0 + Math.floor((y + 1) * f)) || sy0 + 1;
      for (let x = 0; x < ow; x++) {
        const sx0 = Math.floor(x * f), sx1 = Math.min(W, Math.floor((x + 1) * f)) || sx0 + 1;
        let r = 0, g = 0, b = 0, c = 0;
        for (let yy = sy0; yy < Math.max(sy1, sy0 + 1); yy += st) for (let xx = sx0; xx < Math.max(sx1, sx0 + 1); xx += st) { const q = (yy * W + xx) * ch; r += D[q]; g += D[q + 1]; b += D[q + 2]; c++; }
        const o = (y * ow + x) * 3; out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c;
      }
    }
    return { w: ow, h: oh, data: out };
  }
  /** the local-correction flow (reference -> photo) averaged over a gw-wide grid, in working-size pixels */
  function peekFlowGrid(fs, s, gw) {
    const w = fs.cols, h = fs.rows, gh = Math.max(1, Math.round(gw * h / w)), F = fs.data32F;
    const u = new Float32Array(gw * gh), v = new Float32Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor(gx * w / gw), x1 = Math.floor((gx + 1) * w / gw), y0 = Math.floor(gy * h / gh), y1 = Math.floor((gy + 1) * h / gh);
      let su = 0, sv = 0, c = 0;
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { const q = 2 * (y * w + x); su += F[q]; sv += F[q + 1]; c++; }
      u[gy * gw + gx] = c ? su / c / s : 0; v[gy * gw + gx] = c ? sv / c / s : 0;
    }
    return { gw, gh, u, v };
  }
  /** which photo is sharpest where (the photos' focus times what each may contribute, quarter
      size), shrunk to about 240 px: per cell, the photo with the strongest focus in it */
  /** how much of the frame is sharp: in the stack (the sharpest photo at each spot) and in each
      single photo, from the focus energy the choice of photos uses (focus x usable, quarter size).
      Sharp = within a factor 10 of the frame's sharpest spots (the 99.5th percentile). */
  function sharpArea(idx, sres) {
    const fs = idx.map(i => sres[i].wf), N = fs[0].length, mx = new Float32Array(N);
    for (const f of fs) for (let k = 0; k < N; k++) if (f[k] > mx[k]) mx[k] = f[k];
    const srt = Float32Array.from(mx).sort(), tau = 0.1 * srt[Math.min(N - 1, Math.floor(N * 0.995))];
    if (!(tau > 0)) return null;
    let st = 0; for (let k = 0; k < N; k++) if (mx[k] >= tau) st++;
    const per = fs.map(f => { let c = 0; for (let k = 0; k < N; k++) if (f[k] >= tau) c++; return c / N; });
    const b = per.indexOf(Math.max(...per));
    return { stack: st / N, per: per.slice(), photos: idx.slice(), best: idx[b], bestShare: per[b] };
  }
  /** the box of a parked full-size RGB photo, shrunk to outW across, read a band of rows at a time */
  function peekCrop(cv, p, box, W, outW) {
    const f = box.w / outW, ow = Math.max(1, Math.round(outW)), oh = Math.max(1, Math.round(box.h / f)), out = new Uint8Array(ow * oh * 3), st = Math.max(1, Math.floor(f / 3));
    for (let y0 = 0; y0 < oh; y0 += 64) {
      const y1 = Math.min(oh, y0 + 64), r0 = box.y + Math.floor(y0 * f), r1 = Math.min(box.y + box.h, box.y + Math.ceil(y1 * f) + 1);
      const m = unpark(cv, p, r0, r1), D = m.data;
      for (let y = y0; y < y1; y++) {
        const sy0 = Math.min(r1 - r0 - 1, box.y + Math.floor(y * f) - r0), sy1 = Math.max(sy0 + 1, Math.min(r1 - r0, box.y + Math.floor((y + 1) * f) - r0));
        for (let x = 0; x < ow; x++) {
          const sx0 = box.x + Math.floor(x * f), sx1 = Math.max(sx0 + 1, Math.min(box.x + box.w, box.x + Math.floor((x + 1) * f)));
          let r = 0, g = 0, b = 0, c = 0;
          for (let yy = sy0; yy < sy1; yy += st) for (let xx = sx0; xx < sx1; xx += st) { const q = (yy * W + xx) * 3; r += D[q]; g += D[q + 1]; b += D[q + 2]; c++; }
          const o = (y * ow + x) * 3; out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c;
        }
      }
      m.delete();
    }
    return { w: ow, h: oh, data: out };
  }
  function peekWinners(idx, sres, n, keep, why, order, W, H, qs) {
    const fs = idx.map(i => sres[i].wf), N = fs[0].length;
    let w = Math.round(W * qs), h = Math.round(H * qs);
    if (w * h !== N) { w = Math.round(Math.sqrt(N * W / H)); h = Math.round(N / w); }
    let maxAll = 0; for (const f of fs) for (let k = 0; k < N; k++) if (f[k] > maxAll) maxAll = f[k];
    const f = Math.max(1, Math.ceil(Math.max(w, h) / 240)), tw = Math.floor(w / f), th = Math.floor(h / f);
    const best = new Uint8Array(tw * th).fill(255), val = new Float32Array(tw * th);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
      let b = -1, bv = 0;
      for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
        const k = (y * f + dy) * w + x * f + dx;
        for (let j = 0; j < fs.length; j++) if (fs[j][k] > bv) { bv = fs[j][k]; b = j; }
      }
      if (b >= 0 && bv >= maxAll * 0.01) { best[y * tw + x] = idx[b]; val[y * tw + x] = bv; }
    }
    return { w: tw, h: th, best, val: peekLog8(val), used: idx.slice(), order: order.slice(), left: [...Array(n).keys()].filter(i => !keep[i]).map(i => ({ i, why: why[i] })) };
  }

  /* ---------- tasks ----------
     The heavy per-photo and per-strip steps as self-contained jobs: plain arguments in (numbers,
     arrays, parked-image handles), plain results out. The app hands them to helper workers, each
     with its own OpenCV, and runs several at once; run here one after another they give exactly
     the same result. They read and write parked images only through STORE (into space the
     caller made) and never park anything new themselves. */
  const tasks = {
    /** one photo read: decoded (from a.file, by the host's decodeImage) or given (a.data, RGBA at
        fw x fh), turned RGB at the working size and written into a.dst; returns its centre
        sharpness, repeat score, <= 1600 px 8-bit grey and the small float copies for the focus
        order (512 x 384) and the clamp test (cw x ch) */
    async read(cv, a) {
      const { fw, fh, W, H, pre, cw, ch } = a, [cx0, cy0, cx1, cy1] = a.centre;
      const fdata = a.file ? await root.decodeImage(a.file, fw, fh) : a.data;
      if (!fdata || fdata.length !== fw * fh * 4) throw new Error(`Photo ${a.i + 1} could not be read.`);
      // RGBA -> RGB here, so the heap never holds the RGBA copy
      const rgbJ = new Uint8Array(fw * fh * 3);
      for (let k = 0, q = 0; q < rgbJ.length; k += 4, q += 3) { rgbJ[q] = fdata[k]; rgbJ[q + 1] = fdata[k + 1]; rgbJ[q + 2] = fdata[k + 2]; }
      let c3 = cv.matFromArray(fh, fw, cv.CV_8UC3, rgbJ);
      if (c3.cols !== W || c3.rows !== H) {
        const r = new cv.Mat(); cv.resize(c3, r, new cv.Size(W, H), 0, 0, (c3.cols > W ? cv.INTER_AREA : cv.INTER_CUBIC));
        c3.delete(); c3 = r;
      }
      const g8 = gray8(cv, c3);
      const res = {};
      if (a.peek) {                                        // "watch the maths": a small colour copy
        const tw = Math.max(8, Math.round(W * Math.min(1, 256 / Math.max(W, H)))), th = Math.max(8, Math.round(H * tw / W));
        const t = new cv.Mat(); cv.resize(c3, t, new cv.Size(tw, th), 0, 0, cv.INTER_AREA);
        res.thumb = { w: tw, h: th, data: new Uint8Array(t.data) }; t.delete();
      }
      parkRows(a.dst, 0, c3); c3.delete();                 // the photo waits outside the WASM heap
      // sharpness in the centre (a float copy of just that part, with a margin so the blur sees
      // the same neighbours it would in the whole picture)
      { const m = 16, r = new cv.Rect(cx0 - m, cy0 - m, cx1 - cx0 + 2 * m, cy1 - cy0 + 2 * m);
        const gr = g8.roi(r), gf = f32(cv, gr); gr.delete();
        const roi = gf.roi(new cv.Rect(m, m, cx1 - cx0, cy1 - cy0));
        const fm = focusMeasure(cv, roi, 4); res.centreFocus = cv.mean(fm)[0]; fm.delete(); roi.delete(); gf.delete(); }
      const g = f32(cv, g8); g8.delete();
      res.repeatS = repeatScore(cv, g);
      let sm = g;
      if (pre < 1) { sm = new cv.Mat(); cv.resize(g, sm, new cv.Size(0, 0), pre, pre, cv.INTER_AREA); g.delete(); }
      const o = new cv.Mat(); cv.resize(sm, o, new cv.Size(512, 384), 0, 0, cv.INTER_AREA); res.ord = Float32Array.from(o.data32F); o.delete();
      const c = new cv.Mat(); cv.resize(sm, c, new cv.Size(cw, ch), 0, 0, cv.INTER_AREA); res.clamp = Float32Array.from(c.data32F); c.delete();
      if (a.peek && res.thumb) {                           // where it is sharp: the focus measure, shrunk
        const fm = focusMeasure(cv, sm, 2), ft = new cv.Mat(); cv.resize(fm, ft, new cv.Size(res.thumb.w, res.thumb.h), 0, 0, cv.INTER_AREA); fm.delete();
        const sc = {}; res.focusThumb = peekLog8(ft.data32F, sc); res.focusLog = [sc.lo, sc.hi]; ft.delete();
      }
      const g8s = to8(cv, sm); sm.delete();
      res.gray = { data: new Uint8Array(g8s.data), rows: g8s.rows, cols: g8s.cols }; g8s.delete();
      return res;
    },
    /** one photo's plan maps (see planChoose): its <= 1600 px grey lined up at pw x ph; its
        sharpness (f, zero outside the photo), softened grey (b, 8-bit) and coverage (c) */
    plan(cv, a) {
      const { W, H, pw, ph, pre } = a, p = pw / W;
      const g = cv.matFromArray(a.g.rows, a.g.cols, cv.CV_8U, a.g.data);
      // shrunk first (area average), then warped at plan size: no aliasing from the warp
      const sw = Math.max(8, Math.round(a.g.cols * p / pre)), sh = Math.max(8, Math.round(a.g.rows * p / pre));
      const s = new cv.Mat(); cv.resize(g, s, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
      // sharpness measured on the <= 1600 px grey (at plan size two slices sharp at slightly
      // different depths look the same), then shrunk and lined up like the grey
      const gP = f32(cv, g); g.delete();
      const fp = focusMeasure(cv, gP, 2); gP.delete();
      const fs = new cv.Mat(); cv.resize(fp, fs, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA); fp.delete();
      const sx = sw / (W * p), sy = sh / (H * p);                                  // rounding of the shrunk size
      const Hq = mul3(mul3([p, 0, 0, 0, p, 0, 0, 0, 1], a.Hm), [1 / (p * sx), 0, 0, 0, 1 / (p * sy), 0, 0, 0, 1]);
      const M = cv.matFromArray(3, 3, cv.CV_64F, Hq);
      const w = new cv.Mat(); cv.warpPerspective(s, w, M, new cv.Size(pw, ph), cv.INTER_LINEAR, cv.BORDER_REFLECT);
      // coverage: the clamp mask (photo coordinates) through the same warp, a little inside its edge
      const m0 = unpark(cv, a.mask), ms = new cv.Mat(); cv.resize(m0, ms, new cv.Size(sw, sh), 0, 0, cv.INTER_NEAREST); m0.delete();
      const cm = new cv.Mat(); cv.warpPerspective(ms, cm, M, new cv.Size(pw, ph), cv.INTER_NEAREST, cv.BORDER_CONSTANT, new cv.Scalar(0)); ms.delete();
      const se = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)); cv.erode(cm, cm, se); se.delete();
      s.delete();
      const fm = new cv.Mat(); cv.warpPerspective(fs, fm, M, new cv.Size(pw, ph), cv.INTER_LINEAR, cv.BORDER_REFLECT); fs.delete(); M.delete();
      const F = Float32Array.from(fm.data32F); fm.delete();
      const gF = f32(cv, w); w.delete();
      const bl = new cv.Mat(); cv.GaussianBlur(gF, bl, new cv.Size(0, 0), 1.6, 1.6); gF.delete();
      const b8 = to8(cv, bl); bl.delete();
      const C = Uint8Array.from(cm.data, v => (v ? 1 : 0)); cm.delete();
      for (let k = 0; k < F.length; k++) if (!C[k]) F[k] = 0;
      const res = { f: F, b: Uint8Array.from(b8.data), c: C }; b8.delete();
      return res;
    },
    /** one photo against one candidate base photo, in miniature (see "the rehearsal"): lined up
        to it and corrected locally as the full-size work would, at REH_SIDE. Returns, at half
        that size, the photo's sharpness in the candidate's view (f), what it may contribute
        there (u, 0..1) and, if asked, the candidate's own sharpness (fr). */
    rehearse(cv, a) {
      const { W, H, rw, rh, pre } = a, p = rw / W, qw = Math.ceil(rw / 2), qh = Math.ceil(rh / 2);
      const shrink = (m, w, h, interp) => { const o = new cv.Mat(); cv.resize(m, o, new cv.Size(w, h), 0, 0, interp); return o; };
      const out = (m) => { const o = shrink(m, qw, qh, cv.INTER_AREA), d = Float32Array.from(o.data32F); o.delete(); return d; };
      const focusOf = (g8) => { const f = f32(cv, g8), fm = focusMeasure(cv, f, 2); f.delete(); return fm; };   // measured on the <= 1600 px grey, as the plan does
      // the candidate: its own view, so only shrunk
      const gr = cv.matFromArray(a.gr.rows, a.gr.cols, cv.CV_8U, a.gr.data);
      const r8 = shrink(gr, rw, rh, cv.INTER_AREA), rF = f32(cv, r8); r8.delete();
      const res = {};
      if (a.wantRef) { const fm = focusOf(gr), fs = shrink(fm, rw, rh, cv.INTER_AREA); fm.delete(); res.fr = out(fs); fs.delete(); }
      gr.delete();
      // the photo: shrunk, then lined up at that size (as the plan does), its sharpness and coverage with it
      const gm = cv.matFromArray(a.gm.rows, a.gm.cols, cv.CV_8U, a.gm.data);
      const sw = Math.max(8, Math.round(a.gm.cols * p / pre)), sh = Math.max(8, Math.round(a.gm.rows * p / pre));
      const sx = sw / (W * p), sy = sh / (H * p);
      const M = cv.matFromArray(3, 3, cv.CV_64F, mul3(mul3([p, 0, 0, 0, p, 0, 0, 0, 1], a.Hm), [1 / (p * sx), 0, 0, 0, 1 / (p * sy), 0, 0, 0, 1]));
      const warp = (m, interp, border) => { const o = new cv.Mat(); cv.warpPerspective(m, o, M, new cv.Size(rw, rh), interp, border, new cv.Scalar(0)); return o; };
      const s8 = shrink(gm, sw, sh, cv.INTER_AREA), w8 = warp(s8, cv.INTER_LINEAR, cv.BORDER_REFLECT), mF = f32(cv, w8); s8.delete(); w8.delete();
      const fm0 = focusOf(gm), fms = shrink(fm0, sw, sh, cv.INTER_AREA); fm0.delete(); gm.delete();
      let fw = warp(fms, cv.INTER_LINEAR, cv.BORDER_REFLECT); fms.delete();
      const m0 = unpark(cv, a.mask), cmR = shrink(m0, rw, rh, cv.INTER_NEAREST), ms = shrink(m0, sw, sh, cv.INTER_NEAREST); m0.delete();
      let cmJ = warp(ms, cv.INTER_NEAREST, cv.BORDER_CONSTANT); ms.delete(); M.delete();
      const both = new cv.Mat(); cv.bitwise_and(cmR, cmJ, both); cmR.delete();
      // agreement, as ghostHalf judges it at full size: its blurs (6 and 4 full-size pixels) at this size
      const sg = Math.max(0.8, 6 * p), sp = Math.max(0.6, 4 * p);
      const rB = new cv.Mat(); cv.GaussianBlur(rF, rB, new cv.Size(0, 0), sg, sg);
      const agree = (g) => {
        const b = new cv.Mat(); cv.GaussianBlur(g, b, new cv.Size(0, 0), sg, sg);
        const B = b.data32F, R = rB.data32F;
        for (let i = 0; i < B.length; i++) { const d = Math.abs(B[i] - R[i]); B[i] = Math.min(1, Math.max(0, 1 - (d - 0.06) / 0.06)); }
        cv.GaussianBlur(b, b, new cv.Size(0, 0), sp, sp);
        return b;
      };
      const plain = agree(mF);
      if (a.quick) {
        // the quick look: no local correction, so what the photo may contribute is at its lowest
        // (plain agreement, twice: once for agreement, once in place of the two-way check)
        const cover = coverMap(cv, cmJ, rw, rh), U = plain.data32F, C = cover.data32F, FW = fw.data32F;
        for (let i = 0; i < U.length; i++) { U[i] *= U[i] * C[i]; if (C[i] < 0.999) FW[i] = 0; }
        res.f = out(fw); res.u = out(plain);
        [fw, plain, cover, cmJ, rF, rB, mF, both].forEach(m => m.delete());
        return res;
      }
      // the local correction: the same flow, two-way check, gate and acceptance test as the flow task
      const rc = refCache(cv, rF, qw, qh);
      const fl = denseFlow(cv, rc, mF, both, !!a.repeating), gate = gateFlow(cv, fl, rc, mF);
      const A = new cv.Mat(rh, rw, cv.CV_32FC2), AF = A.data32F, F = fl.fs.data32F, Bm = both.data, maxPx = 0.04 * Math.max(rw, rh);
      let moved = 0, seen = 0;
      for (let i = 0; i < gate.length; i++) {
        let u = F[2 * i], v = F[2 * i + 1]; const m = Math.hypot(u, v);
        if (m > maxPx) { u *= maxPx / m; v *= maxPx / m; }
        u *= gate[i]; v *= gate[i]; AF[2 * i] = u; AF[2 * i + 1] = v;
        if (Bm[i]) { seen++; if (u * u + v * v > 0.01) moved++; }
      }
      let g2 = null;
      if (moved > 0) {
        const cand = remapMat(cv, mF, A, cv.INTER_LINEAR), mH = halfMask(cv, both, rc);
        const nccG = nccWith(cv, rc, mF, null, mH), nccF = nccWith(cv, rc, cand, null, mH); mH.delete();
        if (nccF >= nccG + 0.002) {
          g2 = agree(cand);
          const f2 = remapMat(cv, fw, A, cv.INTER_LINEAR); fw.delete(); fw = f2;
          const cf = new cv.Mat(); cmJ.convertTo(cf, cv.CV_32F, 1 / (cmJ.data.some(v => v > 1) ? 255 : 1));
          const c2 = remapMat(cv, cf, A, cv.INTER_LINEAR); cf.delete();
          const C = c2.data32F, J = cmJ.data; for (let i = 0; i < J.length; i++) J[i] = C[i] > 0.5 ? 1 : 0; c2.delete();
          res.share = moved / Math.max(1, seen);
        }
        cand.delete();
      }
      A.delete(); rc.free(); rF.delete(); rB.delete(); mF.delete(); both.delete();
      if (!g2) g2 = plain.clone();
      // what it may contribute: agreement x coverage x trust (two-way check, or plain agreement), as the select task
      const cover = coverMap(cv, cmJ, rw, rh);
      // (its sharpness counts only a little inside its own edge)
      const se = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)), er = new cv.Mat(); cv.erode(cmJ, er, se); se.delete();
      const U = g2.data32F, C = cover.data32F, T = fl.fb.data32F, P = plain.data32F, FW = fw.data32F, J = er.data;
      for (let i = 0; i < U.length; i++) { U[i] *= C[i] * Math.max(T[i], P[i]); if (!J[i] || C[i] < 0.999) FW[i] = 0; }   // ...where it is fully covered: the eased border is not detail lost
      er.delete();
      res.f = out(fw); res.u = out(g2);
      [fw, g2, cover, plain, cmJ, fl.fs, fl.fb].forEach(m => m.delete());
      return res;
    },
    /** one photo's features (AKAZE, on its <= 1600 px grey) */
    features(cv, a) {
      const g = cv.matFromArray(a.g.rows, a.g.cols, cv.CV_8U, a.g.data), m = unpark(cv, a.mask);
      const f = features(cv, null, 0, g, m, a.pre, !!a.peek); g.delete(); m.delete();
      const out = { s: f.s, pts: f.pts, n: f.n, drows: f.d.rows, dcols: f.d.cols, d: new Uint8Array(f.d.data) };
      if (f.sz) { out.sz = f.sz; out.ang = f.ang; out.resp = f.resp; }
      f.d.delete();
      return out;
    },
    /** the line-ups along one direction of the focus order, from the reference outwards: each
        photo matched with the one before it (and with the reference), then fine-tuned */
    chain(cv, a, report = () => {}) {
      const { dir, order, ref, refPos, repeating, big, pre } = a, n = order.length;
      const mask = unpark(cv, a.mask), grays = new Map(), feats = new Map(), logs = [], done = [];
      const gray = i => { if (!grays.has(i)) { const g = a.grays[i]; grays.set(i, cv.matFromArray(g.rows, g.cols, cv.CV_8U, g.data)); } return grays.get(i); };
      a.feats.forEach((f, i) => feats.set(i, { s: f.s, pts: f.pts, n: f.n, d: f.drows ? cv.matFromArray(f.drows, f.dcols, cv.CV_8U, f.d) : new cv.Mat() }));
      const Hs = new Map([[ref, eye3()]]), peeks = [];
      const steps = dir < 0 ? refPos : n - 1 - refPos;
      let prev = ref, pos = refPos + dir, k = 0;
      while (pos >= 0 && pos < n) {
        const cur = order[pos];
        let h = homography(cv, gray(cur), gray(prev), mask, mask, feats, cur, prev, pre);
        let Hm = mul3(Hs.get(prev), h.H), best = h.inliers;
        // the matched features, in reference coordinates: the fine-tune must still agree with them
        let pairs = { src: h.src || [], dst: (h.dst || []).map((v, j, D) => j % 2 ? null : applyH(Hs.get(prev), v, D[j + 1])).filter(Boolean).flat() };
        let against = prev;
        if (prev !== ref) {
          const d = homography(cv, gray(cur), gray(ref), mask, mask, feats, cur, ref, pre);
          // Lined up through the photo before it, or straight onto the reference? The focus order mixes
          // photos of different moments, so the one before may show the subject somewhere else and
          // hand that on (twoburst: the reference's own burst lined up through the other one, legs
          // smeared). Where both have a solid match, the one that fits the reference better is used.
          const solid = !h.rough && !d.rough && d.inliers >= 40;
          const fits = solid && lineupScore(cv, gray(cur), gray(ref), d.H, mask, big, pre) > lineupScore(cv, gray(cur), gray(ref), Hm, mask, big, pre) + FIT_CLEAR;
          if (solid ? fits : (d.inliers > 1.5 * h.inliers || (h.rough && !d.rough && d.inliers >= 20))) { Hm = d.H; best = d.inliers; pairs = { src: d.src || [], dst: d.dst || [] }; h = d; against = ref; }
        }
        // fine-tuned now only where the plan needs it settled (a rough fit, few matches); otherwise
        // after the plan, and only if the photo is kept (stackFrames, 3a'')
        const wait = a.defer && !h.rough && best >= 15 && !repeating;
        let r;
        if (!wait) r = eccRefine(cv, gray(cur), gray(ref), Hm, mask, pairs, repeating, h.rough, big, pre);
        else {
          // the plan's line-up: the fine-tune's first, half-size stage only (about half its time; plenty
          // for the plan's 640 px maps, and the chain carries on from it); opts.deferAll: features only
          const Hh = a.defer === 'half' ? eccHalf(cv, gray(cur), gray(ref), Hm, mask, pairs, big, pre) : null;
          r = { H: Hh || Hm, ok: true, later: true, half: !!Hh };
        }
        if (a.peek) {
          const pick = (A, B, k) => { const m = A.length / 2, st = Math.max(1, Math.ceil(m / k)), o = [[], []]; for (let j = 0; j < m; j += st) { o[0].push(A[2 * j], A[2 * j + 1]); o[1].push(B[2 * j], B[2 * j + 1]); } return o; };
          const [isrc, idst] = pick(h.src || [], h.dst || [], 160), [osrc, odst] = pick(h.osrc || [], h.odst || [], 60);
          peeks.push({ cur, against, inliers: best, cand: h.cand || best, rough: !!h.rough, isrc, idst, osrc, odst, Hfeat: Hm.slice(), Hmat: r.H.slice(), ecc: r.later ? 'later' : r.skipped ? 'skipped' : r.ok ? 'ok' : 'failed', rho: r.ok && r.rho != null ? r.rho : null,
            fp: h.fp || null, thr: h.thr || 3 });
        }
        if (h.rough && r.ok) logs.push(`photo ${cur + 1}: framed well apart from the others; lined up by its overall shape first`);
        Hs.set(cur, r.H);
        done.push([cur, r.H, best, r.ok || !!r.skipped, !!h.rough, a.defer ? { src: Float64Array.from(pairs.src), dst: Float64Array.from(pairs.dst) } : null, !!r.later, !!r.half]);
        logs.push(`photo ${cur + 1}: ${best} matches${r.skipped || r.later ? '' : `, fine-tune ${r.ok ? 'ok' : 'skipped'}`}`);
        // the next photo is matched against this one only if this one's line-up can be trusted
        // (the rule that keeps a photo, and not a rough guess the fine-tune didn't confirm):
        // otherwise one bumped or blurred photo would hand its error down the rest of the chain
        if ((best >= 15 || r.ok || r.skipped) && (!h.rough || r.ok)) prev = cur;
        pos += dir;
        report(++k / Math.max(1, steps));
      }
      mask.delete(); grays.forEach(g => g.delete()); feats.forEach(f => f.d.delete());
      return { done, logs, peeks };
    },
    /** a photo's line-up fine-tuned against the chain's reference (eccRefine), from the chain's line-up
        (skipHalf: that already came out of the half-size stage) */
    tune(cv, a) {
      const mask = unpark(cv, a.mask), g = cv.matFromArray(a.g.rows, a.g.cols, cv.CV_8U, a.g.data), gr = cv.matFromArray(a.gr.rows, a.gr.cols, cv.CV_8U, a.gr.data);
      const r = eccRefine(cv, g, gr, a.Hm, mask, a.pairs, a.repeating, false, a.big, a.pre, !!a.skipHalf);
      mask.delete(); g.delete(); gr.delete();
      return { H: Array.from(r.H), ok: !!r.ok, skipped: !!r.skipped, rho: r.rho == null ? null : r.rho };
    },
    /** one lined-up photo's whiteness (the lowest of R, G, B) and grey, shrunk to aw x ah (8-bit),
        for the glare and lighting checks (opts.tame); read a band of rows at a time */
    shine(cv, a) {
      const { W, H, aw, ah } = a, N = aw * ah, sL = new Float32Array(N), sY = new Float32Array(N), cnt = new Float32Array(N);
      const ox = new Int32Array(W); for (let x = 0; x < W; x++) ox[x] = Math.min(aw - 1, Math.floor(x * aw / W));
      for (let y0 = 0; y0 < H; y0 += BAND) {
        const y1 = Math.min(H, y0 + BAND), D = STORE.get(a.img.h, y0 * W * 3, (y1 - y0) * W * 3);
        for (let y = y0; y < y1; y++) {
          const oy = Math.min(ah - 1, Math.floor(y * ah / H)) * aw;
          for (let x = 0, p = (y - y0) * W * 3; x < W; x++, p += 3) {
            const r = D[p], g = D[p + 1], b = D[p + 2], q = oy + ox[x];
            sL[q] += r < g ? (r < b ? r : b) : (g < b ? g : b); sY[q] += 0.299 * r + 0.587 * g + 0.114 * b; cnt[q]++;
          }
        }
      }
      const L = new Uint8Array(N), Y = new Uint8Array(N);
      for (let q = 0; q < N; q++) { const c = cnt[q] || 1; L[q] = Math.round(sL[q] / c); Y[q] = Math.round(sY[q] / c); }
      return { L, Y };
    },
    /** a lined-up photo relit in place: each pixel times a.gain (aw x ah, smooth), read
        between its points; a band of rows at a time */
    relight(cv, a) {
      const { W, H, aw, ah, gain } = a;
      const x0 = new Int32Array(W), x1 = new Int32Array(W), fx = new Float32Array(W);
      for (let x = 0; x < W; x++) { const u = Math.min(aw - 1, Math.max(0, (x + 0.5) * aw / W - 0.5)); x0[x] = Math.floor(u); x1[x] = Math.min(aw - 1, x0[x] + 1); fx[x] = u - x0[x]; }
      for (let y0 = 0; y0 < H; y0 += BAND) {
        const y1 = Math.min(H, y0 + BAND), D = STORE.get(a.img.h, y0 * W * 3, (y1 - y0) * W * 3);
        for (let y = y0; y < y1; y++) {
          const v = Math.min(ah - 1, Math.max(0, (y + 0.5) * ah / H - 0.5)), r0 = Math.floor(v), r1 = Math.min(ah - 1, r0 + 1), fy = v - r0;
          const A = r0 * aw, B = r1 * aw;
          for (let x = 0, p = (y - y0) * W * 3; x < W; x++, p += 3) {
            const t = gain[A + x0[x]] + (gain[A + x1[x]] - gain[A + x0[x]]) * fx[x];
            const u = gain[B + x0[x]] + (gain[B + x1[x]] - gain[B + x0[x]]) * fx[x];
            const gg = t + (u - t) * fy;
            const r = D[p] * gg + 0.5, g = D[p + 1] * gg + 0.5, b = D[p + 2] * gg + 0.5;
            D[p] = r > 255 ? 255 : r; D[p + 1] = g > 255 ? 255 : g; D[p + 2] = b > 255 ? 255 : b;
          }
        }
        STORE.set(a.img.h, y0 * W * 3, D);
      }
      return null;
    },
    /** a photo warped onto the reference, a band of rows at a time, into a.img (and its mask into a.msk) */
    warp(cv, a) {
      const { W, H } = a, src = unpark(cv, a.src), mask = unpark(cv, a.mask);
      for (let y0 = 0; y0 < H; y0 += BAND) {
        const y1 = Math.min(H, y0 + BAND), M = cv.matFromArray(3, 3, cv.CV_64F, mul3([1, 0, 0, 0, 1, -y0, 0, 0, 1], a.Hm));
        // bicubic: as sharp as Lanczos here (no visible difference on real stacks; closer to the
        // truth on every synthetic scene, with less ringing on noise) at a quarter of the cost
        const wp = new cv.Mat(); cv.warpPerspective(src, wp, M, new cv.Size(W, y1 - y0), cv.INTER_CUBIC, cv.BORDER_REFLECT);
        parkRows(a.img, y0, wp); wp.delete();
        const wm = new cv.Mat(); cv.warpPerspective(mask, wm, M, new cv.Size(W, y1 - y0), cv.INTER_NEAREST, cv.BORDER_CONSTANT, new cv.Scalar(0));
        parkRows(a.msk, y0, wm); wm.delete();
        M.delete();
      }
      src.delete(); mask.delete();
      return null;
    },
    /** local correction of one photo against the reference: where it can be trusted (half size,
        8-bit) and, if the correction helps, the corrected photo, grey and mask */
    flow(cv, a) {
      const { W, H, hw, hh } = a, rc = refCacheFor(cv, a.wgRef, a.key, hw, hh);
      const wmRef = unpark(cv, a.wmRef), wmCur = unpark(cv, a.wm);
      const both = new cv.Mat(); cv.bitwise_and(wmRef, wmCur, both); wmRef.delete();
      const curF = Fp(cv, a.wg), curH = halfOf(cv, curF, hw, hh);
      const plain = ghostHalf(cv, rc.blurHalf, curH);
      // the flow stays at its working size (~1100 px); full-size values are made a band of
      // rows at a time, only where they are used
      const fl = denseFlow(cv, rc, curF, both, !!a.repeating);
      const field = flowField(fl, gateFlow(cv, fl, rc, curF));
      // the corrected grey (to judge the correction by) and the share of the overlap it moves, in
      // one pass; only the parts it moves are resampled
      let candG = new cv.Mat(H, W, cv.CV_32F);
      const share = field.remap(cv, [{ src: curF, interp: cv.INTER_LINEAR, sink: (y0, m) => candG.data32F.set(m.data32F, y0 * W) }], both);
      if (!(share > 0)) { candG.delete(); candG = null; }
      const mH = halfMask(cv, both, rc), nccG = nccWith(cv, rc, curF, curH, mH);
      curF.delete(); curH.delete();
      const nccF = candG ? nccWith(cv, rc, candG, null, mH) : -1;
      mH.delete();
      const res = { share, nccG, nccF, accepted: false };
      if (a.peek) {                                       // previews: disagreement before and after the correction
        const dis = m => { const D = m.data32F, u = new Uint8Array(D.length); for (let q = 0; q < D.length; q++) u[q] = Math.round(255 * (1 - Math.min(1, Math.max(0, D[q])))); return peekThumb(u, hw, hh, 1, 200); };
        res.disG = dis(plain);
        if (candG) { const cH = halfOf(cv, candG, hw, hh), gF = ghostHalf(cv, rc.blurHalf, cH); res.disF = dis(gF); cH.delete(); gF.delete(); }
      }
      if (candG && nccF >= nccG + 0.002) {
        res.accepted = true;
        // The corrected grey, photo and mask are written straight over this photo's own parked
        // copies (each was read in full above, and no other job touches them), not sent back:
        // 57 MB a 12 MP photo that would sit in the engine's worker until it was parked.
        const g8 = new cv.Mat(); candG.convertTo(g8, cv.CV_8U, 255); parkRows(a.wg, 0, g8); g8.delete();
        candG.delete(); candG = null;                     // before the photo and its mask come in
        // the photo and its mask through the same correction, sharing each band's maps
        const wsrc = unpark(cv, a.img), mf = new cv.Mat(); wmCur.convertTo(mf, cv.CV_32F);
        field.remap(cv, [
          // bicubic, like the warp (the photo is resampled a second time here: Lanczos amplified the
          // first pass's ringing, at about four times the work; bicubic measured as sharp or sharper
          // against the truth on every synthetic scene, +0.05 dB on bark, dense and night)
          { src: wsrc, interp: cv.INTER_CUBIC, sink: (y0, m) => parkRows(a.img, y0, m) },
          { src: mf, interp: cv.INTER_LINEAR, sink: (y0, mr) => {
            const mb = new cv.Mat(); cv.threshold(mr, mb, 0.5, 1, cv.THRESH_BINARY);
            const b8 = new cv.Mat(); mb.convertTo(b8, cv.CV_8U); mb.delete(); parkRows(a.wm, y0, b8); b8.delete();
          } }]);
        wsrc.delete(); mf.delete();
      }
      if (candG) candG.delete();
      if (a.peek) res.grid = peekFlowGrid(fl.fs, fl.s, 28);
      const fbH = new cv.Mat(); cv.resize(fl.fb, fbH, new cv.Size(hw, hh), 0, 0, cv.INTER_LINEAR); fl.fs.delete(); fl.fb.delete();
      const T = fbH.data32F, P = plain.data32F;
      for (let q = 0; q < T.length; q++) T[q] = Math.max(T[q], P[q]);
      const t8 = new cv.Mat(); fbH.convertTo(t8, cv.CV_8U, 255, 0.5); res.trust = new Uint8Array(t8.data); t8.delete();
      fbH.delete(); plain.delete(); both.delete(); wmCur.delete();
      return res;
    },
    /** one photo's measurements for choosing which photos to use: thumbnails for the near-duplicate
        check, its agreement with the reference (m, sm), what it may contribute (usable, half size,
        8-bit) and its sharpness times that at quarter size (for "adds nothing sharp") */
    select(cv, a) {
      const { hw, hh, qs } = a, rc = refCacheFor(cv, a.wgRef, a.key, hw, hh);
      const quarter = m => { const o = new cv.Mat(); cv.resize(m, o, new cv.Size(0, 0), qs, qs, m.type() === cv.CV_8U ? cv.INTER_NEAREST : cv.INTER_AREA); return o; };
      const gF = Fp(cv, a.wg), thumb = quarter(gF), wmi = unpark(cv, a.wm), mT = quarter(wmi);
      const fT = focusMeasure(cv, thumb, 2), bT = nccBand(cv, thumb, 1);
      const res = { maskT: new Uint8Array(mT.data), sharpT: cv.mean(fT)[0], bandT: Float32Array.from(bT.data32F), focusT: Float32Array.from(fT.data32F) };
      mT.delete(); bT.delete(); thumb.delete();
      const curH = halfOf(cv, gF, hw, hh); gF.delete();
      const g = ghostHalf(cv, rc.blurHalf, curH), cover = coverMap(cv, wmi, hw, hh); wmi.delete();
      // shiny subjects (opts.tame): glare in this photo or the reference says nothing about
      // movement (the checks look past it), and this photo's own glare gives way where
      // another photo shows the surface underneath
      const ex = a.shine ? shineHalf(cv, a.shine.E, a.shine.aw, a.shine.ah, hw, hh) : null;
      const pen = a.shine ? shineHalf(cv, a.shine.D, a.shine.aw, a.shine.ah, hw, hh) : null;
      if (ex) lookPast(cv, g, ex);
      if (a.judge) { res.m = maskedMean(g.data32F, cover.data32F); res.sm = subjectAgreement(cv, rc.half, curH, g, cover, ex, rc); }
      const curH2 = a.shine && a.judge ? curH.clone() : null;
      curH.delete(); if (ex) ex.delete();
      const tm = unpark(cv, a.trust), U = g.data32F, C = cover.data32F, T = tm.data;
      if (a.patch) patchRefuse(cv, g, cover, tm, hw, hh);
      for (let q = 0; q < U.length; q++) U[q] *= C[q] * T[q] / 255;
      if (pen) { const P = pen.data32F; for (let q = 0; q < U.length; q++) U[q] *= 1 - GLARE_YIELD * P[q]; pen.delete(); }
      // ...and, since relighting can make a misplaced pale part look like the background it
      // covers, the photo must also have the reference's shapes there (brightness aside)
      if (a.shine && a.judge) { const sa = shapeAgreement(cv, rc.half, curH2), S = sa.data32F; for (let q = 0; q < U.length; q++) U[q] *= S[q]; sa.delete(); }
      if (curH2) curH2.delete();
      tm.delete(); cover.delete();
      const u8 = new cv.Mat(); g.convertTo(u8, cv.CV_8U, 255); g.delete();
      res.usable = new Uint8Array(u8.data);
      const uF = f32(cv, u8); u8.delete();
      const gh = new cv.Mat(); cv.resize(uF, gh, new cv.Size(fT.cols, fT.rows), 0, 0, cv.INTER_AREA); uF.delete();
      cv.multiply(fT, gh, fT); gh.delete();
      res.wf = Float32Array.from(fT.data32F); fT.delete();
      return res;
    },
    /** one photo's sharpest fine detail at every 7th pixel (texture thresholds for the merge) */
    texture(cv, a) {
      const { W, H } = a, texS = new Float32Array(Math.ceil(W * H / 7)), surr = a.silk ? [] : null;
      for (const { y0, y1 } of a.spans) {
        const lo = Math.max(0, y0 - 16), hi = Math.min(H, y1 + 16);
        const im = unpark(cv, a.img, lo, hi), g = toGray(cv, im); im.delete();
        if (surr) {                                       // silk (opts.silk): this photo's surroundings' sharpness, sampled
          const sc = silkScale(cv, g, a.side), f = silkSurround(cv, sc.g), F = f.data32F, w = f.cols;
          const r0 = Math.round((y0 - lo) * sc.s), r1 = Math.min(f.rows, Math.round((y1 - lo) * sc.s));
          for (let k = r0 * w; k < r1 * w; k += 7) surr.push(F[k]);
          f.delete(); if (sc.own) sc.g.delete();
        }
        const f2 = focusMeasure(cv, g, 2), T = f2.data32F; g.delete();
        const V = STORE.get(a.valid.h, y0 * W, (y1 - y0) * W);
        for (let y = y0; y < y1; y++) {
          let k = y * W, k7 = Math.ceil(k / 7) * 7;                   // global index, multiples of 7 only
          const rowEnd = k + W;
          for (; k7 < rowEnd; k7 += 7) { const x = k7 - y * W, t = T[(y - lo) * W + x]; if (V[(y - y0) * W + x] && t > texS[k7 / 7]) texS[k7 / 7] = t; }
        }
        f2.delete();
      }
      return surr ? { tex: texS, surr: Float32Array.from(surr) } : texS;
    },
    /** one photo's noise level in each fine band, from rows e0..e1 */
    noise(cv, a) {
      const { W, e0, e1 } = a, out = new Array(FINE).fill(Infinity);
      const im = unpark(cv, a.img, e0, e1), f = new cv.Mat(); im.convertTo(f, cv.CV_32FC3, 1 / 255); im.delete();
      const lp = lapPyr(cv, f, FINE);
      const wc = unpark(cv, a.weights, e0 / 2, Math.ceil(e1 / 2)), wF = f32(cv, wc); wc.delete();
      const gf = new cv.Mat(); cv.resize(wF, gf, new cv.Size(W, e1 - e0), 0, 0, cv.INTER_LINEAR); wF.delete();
      const gg = gaussPyr(cv, gf, FINE, true);
      for (let L = 0; L < FINE; L++) {
        const C2 = lp[L].data32F, G = gg[L].data32F, smp = [];
        for (let k = 0, q = 0; k < G.length; k += 37, q += 111) if (G[k] > 0.5) smp.push(Math.abs(C2[q]) + Math.abs(C2[q + 1]) + Math.abs(C2[q + 2]));
        if (smp.length > 100) { smp.sort((x, y) => x - y); out[L] = smp[smp.length >> 2]; }
      }
      lp.forEach(m => m.delete()); gg.forEach(m => m.delete());
      return out;
    },
    /** one strip merged and sharpened: its finished rows (8-bit) and its cross-fade zones (float) */
    async strip(cv, a, report = () => {}) {
      const { W, H, sp, s, last } = a, { y0, y1, e0, e1 } = sp, CF = STRIP_CF, row = W * 3;
      const views = a.imgs.map(p => pview(p, e0, e1)), vv = a.valid.map(p => pview(p, e0, e1));
      const ws = a.weights.map(p => unpark(cv, p, e0 / 2, Math.ceil(e1 / 2)));
      const fused = await fuseHybrid(cv, views, ws, vv, report, () => Promise.resolve(), null, a.stats, a.silk || null);
      ws.forEach(m => m.delete());
      const b = sharpenF(cv, fused, a.sharpen === undefined ? 0.35 : a.sharpen); fused.delete();
      const S = b.data32F;
      const plainStart = s ? y0 + CF : 0, plainEnd = last ? H : y1 - CF;
      const plain = new Uint8Array(Math.max(0, plainEnd - plainStart) * row);
      for (let y = plainStart, o = 0; y < plainEnd; y++) { const src = (y - e0) * row; for (let k = 0; k < row; k++, o++) plain[o] = to8px(S[src + k]); }
      const fin = s ? Float32Array.from(S.subarray((y0 - CF - e0) * row, (y0 + CF - e0) * row)) : null;
      const fout = last ? null : Float32Array.from(S.subarray((y1 - CF - e0) * row, (y1 + CF - e0) * row));
      b.delete();
      return { plain, plainStart, fin, fout };
    }
  };

  /** Runs tasks[name] on each argument set: on the pool's helpers when there is a pool and every
      parked image involved is in shared storage, otherwise here, one by one. onDone(count done,
      result, index) as each finishes. Results in the order given. */
  async function runTasks(cv, pool, name, list, onDone = () => {}, onPart = () => {}, before = null, keep = true) {
    const out = new Array(list.length);
    if (pool && list.every(a => sharedOnly(a))) {
      if (STORE.sync) STORE.sync();                       // what this worker wrote, readable by the helpers
      const limit = Math.max(1, Math.min(pool.size, (pool.limits && pool.limits[name]) || pool.size));
      let done = 0, next = 0;
      const lane = async () => { while (next < list.length) { const i = next++; const r = await pool.run(name, list[i], f => onPart(i, f)); if (keep) out[i] = r; onDone(++done, r, i); } };
      await Promise.all([...Array(Math.min(limit, list.length))].map(lane));
    } else {
      for (let i = 0; i < list.length; i++) {
        if (before) await before(list[i], i);
        const r = await tasks[name](cv, list[i], f => onPart(i, f)); list[i].data = null;
        if (keep) out[i] = r;
        await onDone(i + 1, r, i); await tick();
      }
    }
    return out;
  }
  /** true if no parked image in the arguments was kept in this worker's memory (the scratch
      file was full) */
  function sharedOnly(a) {
    if (!a || typeof a !== 'object') return true;
    if (a.h && typeof a.h === 'object' && 'mem' in a.h) return false;
    for (const k in a) if (typeof a[k] === 'object' && !ArrayBuffer.isView(a[k]) && !sharedOnly(a[k])) return false;
    return true;
  }
  /** The reference's flow-stage products (refCache), made once per worker for each run. */
  let RC = null;
  function refCacheFor(cv, wgRef, key, hw, hh) {
    if (RC && RC.key === key) return RC.rc;
    refCacheFree();
    const f = Fp(cv, wgRef), rc = refCache(cv, f, hw, hh); f.delete();
    RC = { key, rc };
    return rc;
  }
  function refCacheFree() { if (RC) { RC.rc.free(); RC = null; } }

  function normalise(maps, N) {
    const S = new Float32Array(N);
    for (const m of maps) { const d = m.data32F; for (let k = 0; k < N; k++) S[k] += d[k]; }
    for (const m of maps) { const d = m.data32F; for (let k = 0; k < N; k++) d[k] /= S[k]; }
  }

  /** Largest rectangle inside the mask whose shape stays within 15% of the frame's
      own (so a landscape burst isn't cropped to a portrait strip), from the maximal
      rectangles of a 1/f-scale mask. */
  function largestRect(cv, common, f = 4) {
    const W = common.cols, H = common.rows, ar = W / H;
    const e = new cv.Mat(); const k = cv.Mat.ones(f, f, cv.CV_8U); cv.erode(common, e, k); k.delete();
    const w = Math.floor(W / f), h = Math.floor(H / f), D = e.data;
    const heights = new Int32Array(w);
    let best = { a: 0 };
    const consider = (x0, y0, x1, y1) => {
      let cw = x1 - x0 + 1, ch = y1 - y0 + 1;
      if (cw / ch > ar * 1.15) cw = Math.floor(ch * ar * 1.15); else if (cw / ch < ar / 1.15) ch = Math.floor(cw * 1.15 / ar);
      if (cw * ch <= best.a) return;
      const cx = x0 + Math.floor((x1 - x0 + 1 - cw) / 2), cy = y0 + Math.floor((y1 - y0 + 1 - ch) / 2);
      best = { a: cw * ch, x0: cx, y0: cy, x1: cx + cw - 1, y1: cy + ch - 1 };
    };
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) heights[c] = D[r * f * W + c * f] ? heights[c] + 1 : 0;
      const st = [];
      for (let c = 0; c <= w; c++) {
        const cur = c < w ? heights[c] : 0; let start = c;
        while (st.length && st[st.length - 1][1] >= cur) {
          const [s0, ht] = st.pop();
          if (ht > 0) consider(s0, r - ht + 1, c - 1, r);
          start = s0;
        }
        st.push([start, cur]);
      }
    }
    e.delete();
    if (!best.a) return { x: 0, y: 0, w: W, h: H };
    const x = best.x0 * f + f, y = best.y0 * f + f;
    const x1 = Math.min(W - 1, (best.x1 + 1) * f - 1 - f), y1 = Math.min(H - 1, (best.y1 + 1) * f - 1 - f);
    return { x, y, w: x1 - x + 1, h: y1 - y + 1 };
  }

  /** for helper workers: run tasks against their own handle on the shared scratch storage */
  function useStore(store) { STORE = store || MEM_STORE; }
  const api = { id: ID, stackFrames, planSize, heapNeedMiB, scratchNeedMiB, tasks, useStore, refCacheFree };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SalticidStacker = api;
})(typeof self !== 'undefined' ? self : this);
