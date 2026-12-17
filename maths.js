/* "Watch the maths": an animated view of what the stacking engine is doing, drawn from its real
   intermediate data (engine.js opts.onPeek, passed on by worker.js), not a canned animation.
   SpoodMaths.create(canvas, { title, eq, cap, live }) -> view
     view.reset(n)            a new stack of n photos
     view.peek(name, data)    a preview from the engine ('photo', 'order', 'features', 'match',
                              'aligned', 'flow', 'winners', 'box', 'strip')
     view.progress(p, stage)  the engine's progress (0..1) and stage name
     view.log(line)           the engine's log lines (the last one runs along the bottom)
     view.start() / stop()    the animation loop (stop when the panel is hidden)
     view.frame(t)            draw one frame at time t (ms), for tests and picture-in-picture
   How it moves:
   - Pacing: each scene gets a share of the time the stack still needs (from the engine's own
     progress, which is calibrated to time), so a short stack shows every scene briskly and a long
     one lingers. A scene never ends before the next one's data is in; when the engine runs ahead
     (or reaches the merge) the view catches up.
     The focus-map scene is the exception: it tours every photo of the stack, each photo's focus
     map beside the running best of all the photos so far, ends on what no photo had sharp, and
     stays up until that is done; the scenes after it share what time is left.
   - Continuity: each photo is one object ("sprite") that glides between scenes - filmstrip, focus
     line, match pair, deck, legend - under a camera that drifts and pushes in.
   - Touch: tap to hold the current scene (the stack carries on), swipe right to look back at an
     earlier scene, left to come forward again; tap a photo in the filmstrip to see its focus map.
   - With the phone's reduce-motion setting, things cut and cross-fade instead of gliding.
   The title and equation are drawn in the canvas; ui.title / eq / cap / live get the same words
   (for screen readers, and the caption under "What's this?"). Nothing here talks back to the
   engine. */
(function (root) {
  'use strict';

  // ---------- colour ----------
  const ramp = stops => {                              // 256-entry LUT from [pos, '#rrggbb'] stops
    const lut = new Uint8ClampedArray(256 * 3), rgb = stops.map(([p, h]) => [p, parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]);
    for (let i = 0; i < 256; i++) {
      const t = i / 255; let k = 0; while (k < rgb.length - 2 && t > rgb[k + 1][0]) k++;
      const a = rgb[k], b = rgb[k + 1], f = Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0] || 1)));
      for (let c = 1; c <= 3; c++) lut[i * 3 + c - 1] = a[c] + (b[c] - a[c]) * f;
    }
    return lut;
  };
  const MAGMA = ramp([[0, '#000004'], [0.22, '#311165'], [0.45, '#7b2382'], [0.65, '#c73d73'], [0.82, '#f9795d'], [0.93, '#fec488'], [1, '#fcfdbf']]);
  const DEPTH = ramp([[0, '#ffb35c'], [0.25, '#ff5d8f'], [0.5, '#b26cff'], [0.75, '#4b8dff'], [1, '#2fd3c3']]);
  const TEAL = ramp([[0, '#0b1716'], [0.5, '#1d6f68'], [1, '#9ff5ea']]);
  const css = (lut, t, a = 1) => { const i = Math.max(0, Math.min(255, Math.round(t * 255))) * 3; return `rgba(${lut[i]},${lut[i + 1]},${lut[i + 2]},${a})`; };
  const C = { bg: '#0b1110', ink: '#e6ece8', muted: '#8fa39a', accent: '#4fc2b9', warn: '#ff5d8f', amber: '#ffb35c', grid: 'rgba(143,163,154,.18)', glass: 'rgba(11,17,16,.82)' };
  const MONO = '"JetBrains Mono", ui-monospace, monospace';
  const DISPLAY = '"Bricolage Grotesque", system-ui, sans-serif';
  const SERIF = '"STIX Two Text", "Cambria Math", "Noto Serif", Georgia, serif';

  // ---------- small helpers ----------
  const clamp01 = x => Math.max(0, Math.min(1, x));
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const ease = x => { x = clamp01(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  const lerp = (a, b, t) => a + (b - a) * t;
  const fmt = n => Math.round(n).toLocaleString('en-AU');
  function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
  /** RGB (or grey, ch 1) bytes -> canvas; map(i, rgbaOut) may recolour each pixel */
  function toCanvas(w, h, data, ch, map) {
    const c = canvasOf(w, h), g = c.getContext('2d'), im = g.createImageData(w, h), D = im.data;
    for (let i = 0, q = 0; i < w * h; i++, q += 4) {
      if (ch === 1) { D[q] = D[q + 1] = D[q + 2] = data[i]; } else { D[q] = data[i * ch]; D[q + 1] = data[i * ch + 1]; D[q + 2] = data[i * ch + 2]; }
      D[q + 3] = 255;
      if (map) map(i, D, q);
    }
    g.putImageData(im, 0, 0); return c;
  }
  /** where an image of aspect w:h sits inside rect r (letterboxed) */
  function fit(w, h, r) { const s = Math.min(r.w / w, r.h / h), fw = w * s, fh = h * s; return { x: r.x + (r.w - fw) / 2, y: r.y + (r.h - fh) / 2, w: fw, h: fh, s }; }
  const applyH = (h, x, y) => { const d = h[6] * x + h[7] * y + h[8]; return [(h[0] * x + h[1] * y + h[2]) / d, (h[3] * x + h[4] * y + h[5]) / d]; };
  function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  function label(g, text, x, y, opt = {}) {
    g.save(); g.font = `${opt.weight || 500} ${opt.size || 11}px ${opt.font || MONO}`; g.textAlign = opt.align || 'left'; g.textBaseline = opt.base || 'alphabetic';
    if (opt.alpha != null) g.globalAlpha *= opt.alpha;
    if (opt.bg) { const m = g.measureText(text), pw = m.width + 8, ph = (opt.size || 11) + 6, ox = opt.align === 'center' ? -pw / 2 : opt.align === 'right' ? -pw : 0;
      g.fillStyle = opt.bg; roundRect(g, x + ox - (opt.align ? 0 : 4), y - ph + 4, pw, ph, 4); g.fill(); }
    g.fillStyle = opt.color || C.ink; g.fillText(text, x, y); g.restore();
  }
  /** an equation written with <sub>, <sup> and &nbsp; (as in SCENES), as runs for the canvas */
  function eqRuns(src) {
    const runs = [], re = /<(sub|sup)>(.*?)<\/\1>/g; let last = 0, m;
    const text = s => s.replace(/&nbsp;/g, ' ');
    while ((m = re.exec(src))) { if (m.index > last) runs.push({ t: text(src.slice(last, m.index)), k: 0 }); runs.push({ t: text(m[2]), k: m[1] === 'sub' ? 1 : -1 }); last = m.index + m[0].length; }
    if (last < src.length) runs.push({ t: text(src.slice(last)), k: 0 });
    return runs;
  }
  /** draws an equation in one line, shrinking it (down to 10 px) to fit maxW; returns its width */
  function drawEq(g, src, x, y, maxW, size = 14, color = C.accent) {
    const runs = eqRuns(src);
    const width = s => { let w = 0; for (const r of runs) { g.font = `italic ${r.k ? s * 0.68 : s}px ${SERIF}`; w += g.measureText(r.t).width; } return w; };
    let s = size; while (s > 10 && width(s) > maxW) s -= 0.5;
    let cx = x; g.save(); g.fillStyle = color; g.textBaseline = 'alphabetic';
    for (const r of runs) {
      g.font = `italic ${r.k ? s * 0.68 : s}px ${SERIF}`;
      g.fillText(r.t, cx, y + (r.k === 1 ? s * 0.28 : r.k === -1 ? -s * 0.38 : 0));
      cx += g.measureText(r.t).width;
    }
    g.restore(); return cx - x;
  }

  const inv3 = m => {                                  // 3 x 3 inverse (row-major), or null
    const [a, b, c, d, e, f, g2, h, i] = m, A = e * i - f * h, B = f * g2 - d * i, Cc = d * h - e * g2, det = a * A + b * B + c * Cc;
    if (!det) return null;
    return [A / det, (c * h - b * i) / det, (b * f - c * e) / det, B / det, (a * i - c * g2) / det, (c * d - a * f) / det, Cc / det, (b * g2 - a * h) / det, (a * e - b * d) / det];
  };
  /** a w x h map (ch values a pixel) resampled through Mi (output pixel -> source pixel), bilinear;
      outside the source: NaN (floats) or nothing, with out.inside marking where there was source */
  function warpMap(src, w, h, ch, Mi, floats) {
    const out = floats ? new Float32Array(w * h * ch) : new Uint8ClampedArray(w * h * ch), inside = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const q = y * w + x, d = Mi[6] * x + Mi[7] * y + Mi[8], sx = (Mi[0] * x + Mi[1] * y + Mi[2]) / d, sy = (Mi[3] * x + Mi[4] * y + Mi[5]) / d;
      if (!(sx >= 0 && sy >= 0 && sx <= w - 1 && sy <= h - 1)) { if (floats) for (let c = 0; c < ch; c++) out[q * ch + c] = NaN; continue; }
      const x0 = Math.min(w - 2, sx | 0), y0 = Math.min(h - 2, sy | 0), fx = sx - x0, fy = sy - y0, o = (y0 * w + x0) * ch;
      inside[q] = 1;
      for (let c = 0; c < ch; c++) {
        const v00 = src[o + c], v01 = src[o + ch + c], v10 = src[o + w * ch + c], v11 = src[o + w * ch + ch + c];
        out[q * ch + c] = (v00 * (1 - fx) + v01 * fx) * (1 - fy) + (v10 * (1 - fx) + v11 * fx) * fy;
      }
    }
    out.inside = inside; return out;
  }
  const smooth = (a, b, x) => { const u = clamp01((x - a) / (b - a)); return u * u * (3 - 2 * u); };
  /** a binary fingerprint as a grid of bits (a byte per column, 8 rows), the first `upto` lit;
      `other` marks the bits that differ from another fingerprint */
  function drawBits(g, bytes, x, y, cell, upto = 1e9, other = null, flash = 0, color = 'rgba(79,194,185,.95)') {
    const n = bytes.length;
    for (let b = 0; b < n; b++) for (let k = 0; k < 8; k++) {
      const idx = b * 8 + k; if (idx >= upto) return;
      const on = (bytes[b] >> (7 - k)) & 1, diff = other && (((bytes[b] ^ other[b]) >> (7 - k)) & 1);
      g.fillStyle = diff && flash > 0 ? `rgba(255,93,143,${0.35 + 0.65 * flash})` : on ? color : 'rgba(143,163,154,.16)';
      g.fillRect(x + b * cell, y + k * cell, Math.max(1, cell - 0.6), Math.max(1, cell - 0.6));
    }
  }
  const popXor = (a, b) => { let c = 0; for (let i = 0; i < a.length; i++) { let v = a[i] ^ b[i]; while (v) { c += v & 1; v >>= 1; } } return c; };
  /** the homography through 4 point pairs (direct linear solve, h33 = 1), or null if degenerate */
  function homog4(src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = src[i], [u, v] = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    for (let c = 0; c < 8; c++) {                       // Gaussian elimination, partial pivoting
      let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      if (Math.abs(A[p][c]) < 1e-9) return null;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
    }
    return [...b.map((v, i) => v / A[i][i]), 1];
  }

  // ---------- the scenes, in the engine's order ----------
  // stage: the engine stage names that belong to the scene; nominal: how long it wants (ms) on a
  // stack of ordinary length; weight: its share of the time left
  const SCENES = [
    { id: 'burst', stage: ['Reading photos'], nominal: 5000, weight: 0.7,
      title: 'Your burst, as you took it',
      eq: S => { const t = burstSpan(S); return `${S.photos.filter(Boolean).length || S.n} photos` + (t ? ` &nbsp;·&nbsp; Δt = ${t.toFixed(1)} s` : '') + ' &nbsp;·&nbsp; one plane of focus each'; },
      cap: 'Each photo is sharp in one thin slice of depth. Flicking through them in the order you took them shows that slice sweeping through the spider as you leaned in. The stacker\'s job is to keep each slice\'s sharp part.' },
    { id: 'read', stage: ['Reading photos'], nominal: 7500, weight: 1.1,
      title: 'Where is each photo sharp?',
      eq: 'F = G<sub>σ</sub> ∗ (∇²I)² &nbsp;·&nbsp; F<sub>best</sub> = max<sub>j ≤ k</sub> F<sub>j</sub>',
      cap: 'The Laplacian ∇²I measures how sharply brightness bends from pixel to pixel: each pixel\'s four neighbours minus four times itself. Squared and smoothed, it glows wherever a photo is in focus. Left: one photo at a time, in the order taken. Right: the best any photo so far has done at each spot, which is the most the stack can have there; the cream flash is what the new photo added. Both are on one scale, so a soft photo looks soft. Once the photos are lined up, both are drawn in the reference photo\'s frame. The bars are how much new sharp area each photo added. At the end, what no photo had sharp is tinted magenta: no photo was focused there.' },
    { id: 'order', stage: ['Working out focus order'], nominal: 6500, weight: 0.9,
      title: 'Sorting the photos by depth of focus',
      eq: 'C<sub>ij</sub> = corr(log F<sub>i</sub>, log F<sub>j</sub>) &nbsp;·&nbsp; (D − C) v₂ = λ₂ v₂',
      cap: 'Each pair of photos is scored by how alike their sharp regions are (the grid). The second eigenvector of the graph Laplacian D − C, the Fiedler vector, lines them up from one end of the depth to the other. The photo sharpest in the centre becomes the reference.' },
    { id: 'features', stage: ['Lining up photos'], nominal: 7500, weight: 1.1,
      title: 'Finding landmarks (AKAZE)',
      eq: '∂<sub>t</sub>L = div(g(|∇L<sub>σ</sub>|) ∇L) &nbsp;·&nbsp; det ℋ = L<sub>xx</sub>L<sub>yy</sub> − L<sub>xy</sub>²',
      cap: 'Each photo is blurred by a diffusion that stops at edges, so outlines stay crisp at every scale. Where the Hessian determinant peaks (corners and blobs) a landmark is kept: the circle is its size, the tick its direction. Its fingerprint is 486 yes/no comparisons of the blurred brightness and slope around it.' },
    { id: 'match', stage: ['Lining up photos'], nominal: 10500, weight: 1.5,
      title: 'Matching, then outvoting the liars',
      eq: 'x′ ≃ H x, &nbsp; H ∈ ℝ<sup>3×3</sup> (RANSAC)',
      cap: 'Landmarks pair up with their closest fingerprint: the fewest differing bits (Hamming distance), and clearly closer than the runner-up. RANSAC then fits the homography H to 4 random pairs, counts how many other pairs agree, and repeats thousands of times, keeping the best; the rounds shown are re-run here on the real pairs. The magenta pairs were outvoted.' },
    { id: 'aligned', stage: ['Lining up photos', 'Correcting movement'], nominal: 11000, weight: 1.6,
      title: 'Fine-tuning every line-up (ECC)',
      eq: 'max<sub>H</sub> ρ = ⟨î<sub>ref</sub>, î<sub>H</sub>⟩ / ‖î<sub>ref</sub>‖ ‖î<sub>H</sub>‖',
      cap: 'Your photos as see-through layers: each slides from where it was taken (the misalignment exaggerated) to where it lines up with the reference, while the dial shows their correlation ρ climbing. The fine-tune maximises that correlation, coarse to fine. Then the outlines show where every photo landed, the dotted path is your hand drifting through the burst, and the chart is how much bigger the spider got in frame as you leaned in.' },
    { id: 'flow', stage: ['Correcting movement'], nominal: 9000, weight: 1.3,
      title: 'Correcting what moved (optical flow)',
      eq: 'I(x) ≈ xᵀA x + bᵀx + c &nbsp;⇒&nbsp; d = −½ A⁻¹ Δb',
      cap: 'Each photo flickers against the reference, and the glow is where they still disagree after the line-up. Farnebäck fits a quadratic surface to every neighbourhood of both photos; how the fit shifts is the motion. The arrows pull the photo into place and the glow fades where that worked. It runs both ways: where there-and-back doesn\'t land home (red), the plain line-up is trusted instead.' },
    { id: 'ghosts', stage: ['Choosing photos'], nominal: 7000, weight: 1,
      title: 'Ghosts: where things moved',
      eq: 'u<sub>i</sub>(x) = agree<sub>i</sub>(x) · cover<sub>i</sub>(x) · trust<sub>i</sub>(x)',
      cap: 'Each photo is compared with the reference after blurring both to the same softness, so focus differences don\'t count. Red is where it still disagrees (a moved leg, a ghost), has no pixels of its own, or its line-up can\'t be trusted: it isn\'t used there. A photo that disagrees where it matters most is left out, with its reason.' },
    { id: 'winners', stage: ['Choosing photos'], nominal: 12500, weight: 1.7,
      title: 'Who\'s sharpest where',
      eq: 'w<sub>i</sub>(x) = F<sub>i</sub>(x) u<sub>i</sub>(x) / Σ<sub>j</sub> F<sub>j</sub>(x) u<sub>j</sub>(x)',
      cap: 'Every spot votes for the photo with the most focus energy there, counting only where that photo agrees with the reference and can be trusted (u). Coloured by focus order, the votes make a rough depth map, and then it rises into one: height from focus order, your spider\'s colours on top. A rough 3D model from focus alone.' },
    { id: 'merge', stage: ['Merging', 'Done'], nominal: 12000, weight: 1.6,
      title: 'Blending band by band (Laplacian pyramid)',
      eq: 'L<sub>k</sub> = G<sub>k</sub> − ↑G<sub>k+1</sub> &nbsp;·&nbsp; R = Σ<sub>k</sub> ↑(Σ<sub>i</sub> w<sub>i</sub><sup>k</sup> L<sub>i</sub><sup>k</sup>)',
      cap: 'Each photo is split into bands of detail, from broad shading to single hairs. Broad bands blend smoothly by the weights; the finest come only from photos nearly as sharp as the best at that spot, so noise averages out. The grid re-enacts that on three of your photos at preview size (brightness only); then the real merged rows land.' },
    { id: 'reveal', stage: ['Done'], nominal: 8000, weight: 0,
      title: 'Your stack',
      eq: S => S.sharp ? `sharp across ${Math.round(100 * S.sharp.stack)}% of the frame &nbsp;·&nbsp; best single photo ${Math.round(100 * S.sharp.bestShare)}%` : 'every spot from the photo sharpest there',
      cap: 'Your best single photo, lined up, then the stack pulled across it, then a slow drift onto the stack\'s most detailed spot. For a moment, magenta marks detail that no photo the stack used had sharp (amber: only a photo left out had it), so you can see where another photo would have helped. Sharp means within a factor of ten of the frame\'s sharpest spots, on the focus maps the stacker chose photos by.' }
  ];
  const STAGE_RANK = ['Reading photos', 'Working out focus order', 'Lining up photos', 'Correcting movement', 'Choosing photos', 'Merging', 'Done'];
  const MERGE = SCENES.findIndex(s => s.id === 'merge'), REVEAL = SCENES.findIndex(s => s.id === 'reveal');
  const NOM = id => SCENES.find(s => s.id === id).nominal;
  /** seconds from the first to the last photo of the burst, from the cameras' time stamps */
  function burstSpan(S) { const t = S.photos.filter(p => p && p.taken != null).map(p => p.taken); return t.length > 1 ? (Math.max(...t) - Math.min(...t)) / 1000 : null; }
  const eqOf = (sc, S) => typeof sc.eq === 'function' ? sc.eq(S) : sc.eq;
  const HUD_TOP = 72, HUD_BOTTOM = 34;                 // the glass strips over the picture
  // The focus-map scene ('read') tours EVERY photo of the stack, in the order taken: its focus map
  // on the left, the running best of all the photos so far on the right, the glow sweeping down
  // both. Each photo gets READ_GLOW[0]..READ_GLOW[1] ms depending on how long the stack still
  // needs (the first at least READ_FIRST, to read the two panels). Then the finale (READ_FIN):
  // what no photo had sharp. On a live stack the finale waits up to READ_WAIT for the line-up, so
  // the gaps are drawn in one frame. The scene stays up until that is done, whatever it leaves
  // for the scenes after it (they play short, or are skipped when the stack finishes first: the
  // reveal never waits).
  const READ_FIRST = 2600, READ_GLOW = [1500, 3200], READ_SHARE = 0.75, READ_FIN = [4600, 5600], READ_WAIT = 12000;

  // frame rate and pixel density (localStorage 'spood-maths-tune' = '{"fps":20,"dpr":1.5}' for tests)
  const TUNE = Object.assign({ fps: 30, idle: 12, dpr: 2 }, (() => { try { return JSON.parse(localStorage.getItem('spood-maths-tune') || '{}'); } catch (e) { return {}; } })());

  function create(canvas, ui = {}) {
    const g = canvas.getContext('2d');
    const reduced = !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
    let S, raf = 0, running = false, cssW = 0, cssH = 0, dpr = 1, lastNow = 0;

    function reset(n = 0) {
      const now = performance.now();
      S = { n, photos: [], order: null, feats: null, matches: [], aligned: null, flows: [], ghosts: null, winners: null, box: null,
        strips: [], pyr: null, logs: [], p: 0, stage: 'Reading photos', t0: now, done: false,
        // the scene the engine's pace calls for (auto) and the one on screen (scene: the same,
        // unless the viewer swiped back)
        auto: 0, autoAt: now, autoScale: 1, scene: 0, sceneAt: now, scale: 1, manual: false, held: false,
        spr: [], cam: null, camT: null, trail: null, particles: null, flowShown: -1,
        lastPhoto: -1, lastPhotoAt: 0, pick: -1, pickAt: 0, winMasks: [], shown: new Set([0]), busyUntil: 0 };
      setText();
    }

    // ---------- data in ----------
    function peek(name, d) {
      if (!S) reset();
      if (name === 'photo') {
        const t = d.thumb, f = d.focus, lg = d.focusLog, N = t.w * t.h;
        const thumb = toCanvas(t.w, t.h, t.data, 3);
        // its focus measure as log energy (8-bit from the engine, with the range it spans), so every
        // photo's map can go on one scale; an older engine sends no range: each map is then its own
        const L = new Float32Array(N), lo = lg ? lg[0] : 0, hi = lg ? lg[1] : 1;
        for (let k = 0; k < N; k++) L[k] = f ? lo + (hi - lo) * f[k] / 255 : 0;
        S.n = Math.max(S.n, d.n || 0);
        S.photos[d.i] = { thumb, w: t.w, h: t.h, W: d.W, H: d.H, cf: d.centreFocus, at: performance.now(), taken: d.taken, L, rgb: t.data };
        S.lastPhoto = d.i; S.lastPhotoAt = performance.now();
      } else if (name === 'order') S.order = d;
      else if (name === 'features') S.feats = d;
      else if (name === 'match') S.matches.push(d);
      else if (name === 'tuned') {                       // the fine-tune, done after the plan for the photos it kept
        for (const t of d.list) { const m = S.matches.find(x => x.cur === t.cur); if (m) Object.assign(m, { Hmat: t.Hmat, ecc: t.ecc, rho: t.rho }); }
      }
      else if (name === 'aligned') { S.aligned = d; S.alignedAt = performance.now(); }
      else if (name === 'flow') {
        const tr = d.trust;
        d.trustCanvas = tr ? toCanvas(tr.w, tr.h, tr.data, 1, (i, D, q) => { const v = tr.data[i] / 255; D[q] = 255; D[q + 1] = 60; D[q + 2] = 110; D[q + 3] = Math.round(clamp01((0.6 - v) / 0.6) * 170); }) : null;
        // where the photo still disagrees with the reference, before and after the correction
        const glow = m => m ? toCanvas(m.w, m.h, m.data, 1, (i, D, q) => { const v = m.data[i] / 255, k = Math.round(clamp01(0.45 + v * 0.55) * 255) * 3; D[q] = MAGMA[k]; D[q + 1] = MAGMA[k + 1]; D[q + 2] = MAGMA[k + 2]; D[q + 3] = Math.round(clamp01((v - 0.08) / 0.45) * 225); }) : null;
        d.disGc = glow(d.disG); d.disFc = glow(d.disF);
        S.flows.push(d);
      } else if (name === 'ghosts') {
        for (const o of d.list) { const u = o.usable; o.canvas = toCanvas(u.w, u.h, u.data, 1, (i, D, q) => { const v = u.data[i] / 255; D[q] = 255; D[q + 1] = 55; D[q + 2] = 105; D[q + 3] = Math.round(clamp01((0.8 - v) / 0.8) * 200); }); }
        S.ghosts = d;
      } else if (name === 'winners') {
        S.winners = d;
        const pos = new Map(d.order.map((ph, k) => [ph, d.order.length > 1 ? k / (d.order.length - 1) : 0]));
        d.pos = pos;
        d.canvas = toCanvas(d.w, d.h, d.val, 1, (i, D, q) => {
          const b = d.best[i];
          if (b === 255) { D[q] = 14; D[q + 1] = 20; D[q + 2] = 19; return; }
          const k = Math.round(pos.get(b) * 255) * 3, l = 0.35 + 0.65 * d.val[i] / 255;
          D[q] = DEPTH[k] * l; D[q + 1] = DEPTH[k + 1] * l; D[q + 2] = DEPTH[k + 2] * l;
        });
      } else if (name === 'box') { S.box = d; if (d.best) d.best.canvas = toCanvas(d.best.img.w, d.best.img.h, d.best.img.data, 3); }
      else if (name === 'sharp') S.sharp = d;
      else if (name === 'strip') {
        const c = toCanvas(d.data.w, d.data.h, d.data.data, 3);
        S.strips.push({ c, y0: d.y0, y1: d.y1, W: d.W, H: d.H, rgba: d.rgba, x0: d.x0 || 0, w: d.w || d.W });
      }
    }
    function progress(p, stage) {
      if (!S) reset();
      if (p > S.p || p === 0) S.p = p;
      if (stage) S.stage = stage;
      if (p >= 1) S.done = true;
    }
    function log(m) { if (!S) reset(); S.logs.push(m); if (S.logs.length > 6) S.logs.shift(); }

    // ---------- pacing: which scene, for how long ----------
    const has = {
      burst: () => S.photos.some(Boolean),
      read: () => S.photos.some(Boolean), order: () => !!S.order, features: () => !!S.feats, match: () => S.matches.length > 0,
      aligned: () => !!S.aligned, flow: () => S.flows.length > 0, ghosts: () => !!S.ghosts, winners: () => !!S.winners, merge: () => !!S.box || S.strips.length > 0, reveal: () => !!S.fin
    };
    const engineRank = () => Math.max(0, STAGE_RANK.indexOf(S.stage));
    /** seconds the stack still needs, from its own progress (calibrated to time), or null this early */
    function remaining(now) {
      const el = (now - S.t0) / 1000;
      return S.p >= 0.02 && el > 1 ? Math.max(0, el / S.p - el) : null;
    }
    /** the focus-map tour: ms for the first photo, for each photo after it, for the tour and for
        its finale. Worked out once each time the scene comes up. */
    function readPlan(now) {
      if (S.readPlan) return S.readPlan;
      const n = Math.max(1, S.n || S.photos.filter(Boolean).length), R = S.rep ? null : remaining(now);
      // most of the time the stack still needs goes to this scene, within 1.5-3.2 s a photo
      const glow = S.rep ? READ_GLOW[1] : R === null ? 2400 : clamp(READ_SHARE * R * 1000 / n, READ_GLOW[0], READ_GLOW[1]);
      const first = Math.max(glow, READ_FIRST), tour = first + (n - 1) * glow, fin = n > 1 ? READ_FIN[S.rep ? 1 : 0] : 300;
      return (S.readPlan = { n, glow, first, tour, fin, total: tour + fin });
    }
    /** whether the tour's finale waits for the line-up: only when it's due within READ_WAIT, judged
        from the engine's progress (calibrated to time) and where its line-up ends; decided once */
    function readWaits(now = performance.now()) {
      if (S.aligned || S.rep || (S.n || 0) < 2) return false;
      if (S.readWaitOk == null && S.order && S.order.alignEnd && S.p > 0.01) {
        const el = (now - S.t0) / 1000, due = Math.max(0, S.order.alignEnd - S.p) * el / S.p;
        S.readWaitOk = due * 1000 <= READ_WAIT;
      }
      return S.readWaitOk == null ? !!(S.order && !S.order.alignEnd) && STAGE_RANK.indexOf(S.stage) >= 2 : S.readWaitOk;
    }
    /** how long scene k plays in a replay */
    const replayLength = (k, now) => SCENES[k].id === 'read' ? readPlan(now).total : SCENES[k].nominal;
    /** how long scene k should stay up, given e ms already spent on it */
    function planned(k, e, now) {
      const sc = SCENES[k], R = remaining(now);
      if (sc.id === 'read') {                            // until every photo has been shown, and the finale played
        const P = readPlan(now);
        return S.readFinAt != null ? S.readFinAt + P.fin : P.total + (readWaits() ? READ_WAIT : 0);
      }
      let D = sc.nominal;
      if (R !== null) {
        let W = 0; for (let j = k; j < SCENES.length; j++) W += SCENES[j].weight;
        D = (R * 1000 + e) * sc.weight / W;
      }
      D = clamp(D, sc.nominal * 0.45, sc.nominal * 2.2);
      // the engine is merging and the view hasn't got there: the scenes still to come before the
      // merge share what's left after the merge scene's own minimum, so the merge isn't missed
      // (down to 0.3 x their nominal length: the scene's opening, at double speed)
      if (k < MERGE && R !== null && engineRank() >= STAGE_RANK.indexOf('Merging')) {
        let Wp = 0; for (let j = k; j < MERGE; j++) Wp += SCENES[j].weight;
        D = Math.min(D, Math.max(sc.nominal * 0.3, (R * 1000 + e - SCENES[MERGE].nominal * 0.6) * sc.weight / Wp));
      }
      return D;
    }
    function replayStep(now) {
      const R = S.rep, k = S.auto, e = now - S.autoAt, D = replayLength(k, now);
      R.frac = clamp01((R.before + Math.min(e, D)) / R.total);
      if (k === REVEAL || e < D) return;                 // the reveal ends the replay itself
      let next = k + 1; while (next < REVEAL && !has[SCENES[next].id]()) next++;
      R.before += D;
      if (next >= REVEAL) {
        S.fin = { secs: S.secs || null, done: false, resolve() { if (!this.done) { this.done = true; if (S.rep === R) R.resolve(); } } };
        next = REVEAL;
      }
      S.auto = next; S.autoAt = now; S.shown.add(next);
      if (!S.manual) show(next, now, 1);
    }
    function advance(now, dt) {
      if (S.freeze) return;                              // tests: stay on the scene that was set
      if (S.held) { S.autoAt += dt; if (!S.manual) S.sceneAt += dt; return; }   // held: time stands still for the scene
      if (S.rep) { replayStep(now); return; }
      let avail = S.auto;
      for (let k = S.auto + 1; k < SCENES.length; k++) if (has[SCENES[k].id]()) avail = k;
      if (avail === S.auto) return;
      const e = now - S.autoAt;
      if (e < planned(S.auto, e, now)) return;
      let next = S.auto + 1;
      while (next < avail && !has[SCENES[next].id]()) next++;
      S.auto = next; S.autoAt = now;
      S.readPlan = null;
      S.autoScale = reduced || SCENES[next].id === 'read' ? 1 : clamp(planned(next, 0, now) / SCENES[next].nominal, 0.5, 1.6);
      S.shown.add(next);
      if (!S.manual) show(next, now, S.autoScale);
    }
    /** keep the full frame rate for the next ms (otherwise the view idles at a lower rate) */
    function busy(ms, now = performance.now()) { S.busyUntil = Math.max(S.busyUntil, now + ms); }
    function show(k, now, scale = 1) {
      busy(2600 * scale, now);
      S.scene = k; S.sceneAt = now; S.scale = scale; S.trail = null; S.particles = null; S.flowShown = -1; S.readFinAt = null;
      S.brisk = !S.full && scale < 0.75;                  // a short stack: the scene's close-ups are left out
      setText();
    }
    function setText() {
      const sc = SCENES[S ? S.scene : 0];
      if (ui.title) ui.title.textContent = sc.title;
      if (ui.eq) ui.eq.innerHTML = eqOf(sc, S || { photos: [], n: 0 });
      if (ui.cap) ui.cap.textContent = sc.cap;
    }
    let liveText = '';
    function live(t) { if (t !== liveText) { liveText = t; if (ui.live) ui.live.textContent = t; } }

    // ---------- geometry ----------
    function size() {
      const r = canvas.getBoundingClientRect(), d = Math.min(TUNE.dpr, root.devicePixelRatio || 1);   // 2x is sharp enough and half the pixels of 3x
      const w = Math.max(200, Math.round(r.width || canvas.width)), h = Math.max(200, Math.round(r.height || canvas.height));
      if (w !== cssW || h !== cssH || d !== dpr) { cssW = w; cssH = h; dpr = d; canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); S.trail = null; }
    }
    /** the picture's area, between the glass strips */
    const area = () => ({ x: 10, y: HUD_TOP + 6, w: cssW - 20, h: cssH - HUD_TOP - HUD_BOTTOM - 12 });
    function photoAt(i) { return S.photos[i] || S.photos.find(Boolean); }
    function orderPos(i) { const o = S.order ? S.order.order : null; if (!o || o.length < 2) return S.n > 1 ? i / (S.n - 1) : 0; return o.indexOf(i) / (o.length - 1); }
    /** photo indices in focus order once it's known, else in the order taken */
    function seq() { const ids = S.photos.map((p, i) => p ? i : -1).filter(i => i >= 0); return S.order ? S.order.order.filter(i => S.photos[i]) : ids; }

    // ---------- sprites: one per photo, gliding between the places scenes give them ----------
    function sprite(i) {
      return S.spr[i] || (S.spr[i] = { x: 0, y: 0, w: 0, h: 0, a: 0, look: 0, z: 0, rot: 0, t: null, fresh: true });
    }
    /** scene layouts call this: where photo i should be (rect in picture coordinates) */
    function place(i, r, o = {}) { const s = sprite(i); s.edge = !!o.edge; s.t = { x: r.x, y: r.y, w: r.w, h: r.h, a: o.a == null ? 1 : o.a, look: o.look || 0, z: o.z || 0, rot: o.rot || 0, from: o.from || null }; }
    /** a row of photos (in the given order) at y, h tall; returns their rects by photo index */
    function strip(ids, y, h, x0 = null, w0 = null, gap = 3) {
      const A = area(), x = x0 == null ? A.x : x0, w = w0 == null ? A.w : w0, n = Math.max(1, ids.length);
      const p = S.photos.find(Boolean), asp = p ? p.w / p.h : 4 / 3, cw = Math.min(h * asp, (w - (n - 1) * gap) / n), total = n * cw + (n - 1) * gap;
      const out = {};
      ids.forEach((id, k) => { out[id] = fit(asp, 1, { x: x + (w - total) / 2 + k * (cw + gap), y, w: cw, h }); });
      return out;
    }
    function moveSprites(dt) {
      const k = reduced ? 1 : 1 - Math.exp(-dt / 420), ka = reduced ? 1 : 1 - Math.exp(-dt / 260);
      for (const s of S.spr) {
        if (!s || !s.t) continue;
        if (Math.abs(s.x - s.t.x) + Math.abs(s.y - s.t.y) + Math.abs(s.w - s.t.w) > 0.6 || Math.abs(s.a - s.t.a) > 0.01) busy(60);
        if (s.fresh) { Object.assign(s, s.t, s.t.from || {}, { a: 0 }); s.fresh = false; }   // a new photo fades in where it belongs (or flies in from s.t.from)
        else if (s.a < 0.03 && s.t.a > s.a) Object.assign(s, { x: s.t.x, y: s.t.y, w: s.t.w, h: s.t.h });   // an unseen photo doesn't glide: it appears in its new place
        s.x = lerp(s.x, s.t.x, k); s.y = lerp(s.y, s.t.y, k); s.w = lerp(s.w, s.t.w, k); s.h = lerp(s.h, s.t.h, k);
        s.a = lerp(s.a, s.t.a, ka); s.look = lerp(s.look, s.t.look, ka); s.z = s.t.z; s.rot = lerp(s.rot || 0, s.t.rot || 0, k);
      }
    }
    function drawSprites() {
      const list = S.spr.map((s, i) => [s, i]).filter(([s, i]) => s && s.a > 0.01 && S.photos[i]).sort((a, b) => a[0].z - b[0].z);
      for (const [s, i] of list) {
        const p = S.photos[i];
        g.save(); g.globalAlpha = s.a;
        if (Math.abs(s.rot) > 0.002) { g.translate(s.x + s.w / 2, s.y + s.h / 2); g.rotate(s.rot); g.translate(-s.x - s.w / 2, -s.y - s.h / 2); }
        g.drawImage(p.thumb, s.x, s.y, s.w, s.h);
        if (s.look > 0.01) { const hc = ownHeat(i); if (hc) { g.globalAlpha = s.a * s.look; g.drawImage(hc, s.x, s.y, s.w, s.h); } }
        if (s.edge) { g.globalAlpha = s.a; g.strokeStyle = 'rgba(230,236,232,.55)'; g.strokeRect(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1); }
        g.restore();
      }
    }
    const R = i => S.spr[i] || { x: 0, y: 0, w: 1, h: 1, a: 0 };     // where photo i is drawn right now
    /** within a scene the big picture cross-fades from one photo to the next (the filmstrip stays put);
        returns how far the new one has faded in */
    function swap(key, now) { if (key !== S.mainKey) { S.mainPrev = S.mainKey; S.mainKey = key; S.mainAt = now; busy(key[0] === 'm' ? 3200 : 1800, now); } return reduced ? 1 : ease((now - S.mainAt) / 450); }
    function photoIn(i, r, a) { const p = S.photos[i]; if (!p || a <= 0.01) return; g.save(); g.globalAlpha *= a; g.drawImage(p.thumb, r.x, r.y, r.w, r.h); g.restore(); }
    /** the filmstrip along the bottom of the picture, the photo on show raised and ringed */
    function filmstrip(ids, on, stripH, a = 0.45) {
      const A = area(), slots = strip(ids, A.y + A.h - stripH, stripH);
      for (const j of ids) { const r = Object.assign({}, slots[j]); if (on.includes(j)) r.y -= 4; place(j, r, { a: on.includes(j) ? 1 : a, z: on.includes(j) ? 1 : 0 }); }
      return slots;
    }
    /** amber rings round photos in the filmstrip (drawn where the photos are: outside the camera) */
    function ring(ids) {
      g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const j of ids) { const r = R(j); if (r.a < 0.05) continue; g.strokeStyle = C.amber; g.lineWidth = 1.5; g.strokeRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2); }
      g.restore();
    }

    // ---------- camera ----------
    function moveCamera(dt, now) {
      const A = area(), home = { z: 1, x: A.x + A.w / 2, y: A.y + A.h / 2 };
      const T = Object.assign({}, home, S.camT || {});
      if (!reduced && !T.still) { T.z *= 1 + 0.012 * Math.sin(now / 5300); T.x += 3 * Math.sin(now / 7100); T.y += 2.5 * Math.sin(now / 6100); }   // breathing
      if (!S.cam || reduced) S.cam = Object.assign({}, T);
      const k = 1 - Math.exp(-dt / 900);
      if (Math.abs(S.cam.z - T.z) > 0.004 || Math.abs(S.cam.x - T.x) + Math.abs(S.cam.y - T.y) > 2) busy(60);
      S.cam.z = lerp(S.cam.z, T.z, k); S.cam.x = lerp(S.cam.x, T.x, k); S.cam.y = lerp(S.cam.y, T.y, k);
    }
    function toScreen(x, y) { const A = area(), z = S.cam.z; return [A.x + A.w / 2 + z * (x - S.cam.x), A.y + A.h / 2 + z * (y - S.cam.y)]; }
    const AFF_I = [1, 0, 0, 0, 1, 0];
    /** a homography's affine part (photo -> reference, full size): x' = a x + b y + c, y' = d x + e y + f */
    const affOf = h => [h[0] / h[8], h[1] / h[8], h[2] / h[8], h[3] / h[8], h[4] / h[8], h[5] / h[8]];
    const affMix = (A, B, k) => A.map((v, j) => lerp(v, B[j], k));
    const affMul = (P, T) => [P[0] * T[0] + P[1] * T[3], P[0] * T[1] + P[1] * T[4], P[0] * T[2] + P[1] * T[5] + P[2], P[3] * T[0] + P[4] * T[3], P[3] * T[1] + P[4] * T[4], P[3] * T[2] + P[4] * T[5] + P[5]];
    const affSet = M => g.setTransform(dpr * M[0], dpr * M[3], dpr * M[1], dpr * M[4], dpr * M[2], dpr * M[5]);
    /** photo i's preview drawn through M (its full-size pixels -> screen), with an optional edge */
    function drawAff(i, M, a, edge = null, rel = false) {
      const p = S.photos[i]; if (!p || a <= 0.005) return;
      g.save(); if (rel) g.transform(M[0], M[3], M[1], M[4], M[2], M[5]); else affSet(M); g.globalAlpha = a; g.drawImage(p.thumb, 0, 0, p.W, p.H);
      if (edge) { g.globalAlpha = Math.min(1, a * 2.2); g.strokeStyle = edge; g.lineWidth = 1.3 / Math.sqrt(Math.abs(M[0] * M[4] - M[1] * M[3]) || 1); g.strokeRect(0, 0, p.W, p.H); }
      g.restore();
    }
    /** a paragraph of small text, wrapped to w */
    function wrapLabel(text, x, y, w, opt) {
      g.save(); g.font = `500 ${opt.size}px ${MONO}`; const words = text.split(' '), lines = []; let cur = '';
      for (const wd of words) { const t = cur ? cur + ' ' + wd : wd; if (g.measureText(t).width > w && cur) { lines.push(cur); cur = wd; } else cur = t; }
      if (cur) lines.push(cur); g.restore();
      lines.forEach((ln, k) => label(g, ln, x, y + k * (opt.size + 3), opt));
    }
    function camTransform() {
      const A = area(), z = S.cam.z;
      g.setTransform(dpr * z, 0, 0, dpr * z, dpr * (A.x + A.w / 2 - z * S.cam.x), dpr * (A.y + A.h / 2 - z * S.cam.y));
    }

    // ---------- a frame ----------
    /** the end of the film, once the stack is done: the reveal and the closing card. Resolves when
        it has played (about 8 s) or the picture is tapped. */
    /** the whole film again, every scene at its full length (no close-ups left out), from the
        previews kept since the stack, ending on the reveal. Resolves when the reveal has played. */
    function replay() {
      if (!S) reset();
      return new Promise(res => {
        const now = performance.now();
        if (S.fin && !S.fin.done) S.fin.done = true;
        S.fin = null; S.full = true; S.held = false; S.manual = false;
        const R = S.rep = { before: 0, total: 1, frac: 0, resolve() { if (S.rep === R) { S.rep = null; S.full = false; S.readPlan = null; } res(); } };
        S.readPlan = null;                               // the replay tours every photo at the unhurried pace
        R.total = SCENES.reduce((a, sc, k) => a + (k === REVEAL || has[sc.id]() ? replayLength(k, now) : 0), 0);
        S.auto = 0; S.autoAt = now; S.shown = new Set([0]); show(0, now, 1);
      });
    }
    function finale(o = {}) {
      if (!S) reset();
      if (o.secs) S.secs = o.secs;
      if (o.verdict) S.verdict = o.verdict;              // how it did against your other stacks (records.js): a line on the closing card
      return new Promise(res => {
        const now = performance.now();
        S.fin = { secs: S.secs || null, done: false, resolve() { if (!this.done) { this.done = true; res(); } } };
        S.held = false; S.manual = false; S.auto = REVEAL; S.autoAt = now; S.shown.add(REVEAL); S.revealP = null;
        show(REVEAL, now, 1);
      });
    }
    function frame(now = performance.now()) {
      if (!S) reset();
      const dt = clamp(lastNow ? now - lastNow : 16, 0, 200); lastNow = now;
      size();
      advance(now, dt);
      const sc = SCENES[S.scene], t = (now - S.sceneAt) / (S.manual ? 1 : S.scale);   // scene time, at its nominal pace
      S.camT = null;
      for (const s of S.spr) if (s) s.t = Object.assign({}, s.t || { x: 0, y: 0, w: 0, h: 0 }, { a: 0 });   // unplaced photos fade out where they are
      const L = SCENE[sc.id];
      try { if (L.layout) L.layout(t, now); } catch (e) { /* drawn below */ }
      moveSprites(dt); moveCamera(dt, now);

      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = C.bg; g.fillRect(0, 0, cssW, cssH);
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'medium';   // 'high' costs a lot to draw and looks the same here
      // the picture, under the camera
      g.save();
      g.beginPath(); g.rect(0, HUD_TOP - 8, cssW, cssH - HUD_TOP - HUD_BOTTOM + 16); g.clip();
      drawSprites();                                     // the photos themselves stay out of the camera's moves
      camTransform();
      const fade = reduced ? 1 : ease(t / 450);
      g.globalAlpha = fade;
      try { L.draw(t, now); } catch (e) { g.setTransform(dpr, 0, 0, dpr, 0, 0); label(g, String(e.message || e), 12, HUD_TOP + 20, { color: C.warn }); }
      g.restore();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      hud(now);
      if (S.fin && !S.fin.done && S.scene === REVEAL && t > SCENES[REVEAL].nominal) S.fin.resolve();
    }

    // ---------- the glass strips: title, equation, progress, the engine's own words ----------
    function hud(now) {
      const sc = SCENES[S.scene];
      let gr = g.createLinearGradient(0, 0, 0, HUD_TOP);
      gr.addColorStop(0, 'rgba(11,17,16,.97)'); gr.addColorStop(0.82, 'rgba(11,17,16,.9)'); gr.addColorStop(1, 'rgba(11,17,16,0)');
      g.fillStyle = gr; g.fillRect(0, 0, cssW, HUD_TOP);
      gr = g.createLinearGradient(0, cssH - HUD_BOTTOM - 8, 0, cssH);
      gr.addColorStop(0, 'rgba(11,17,16,0)'); gr.addColorStop(0.3, 'rgba(11,17,16,.9)'); gr.addColorStop(1, 'rgba(11,17,16,.97)');
      g.fillStyle = gr; g.fillRect(0, cssH - HUD_BOTTOM - 8, cssW, HUD_BOTTOM + 8);
      // the engine's real progress (the scene may trail it a little)
      g.fillStyle = 'rgba(79,194,185,.16)'; g.fillRect(0, 0, cssW, 3);
      const pp = S.rep ? S.rep.frac : S.p;
      g.fillStyle = C.accent; g.fillRect(0, 0, cssW * clamp01(pp), 3);
      label(g, S.rep ? `replay · ${Math.round(pp * 100)}%` : `${S.stage.toLowerCase()} · ${Math.round(S.p * 100)}%`, 12, 17, { size: 10, color: C.muted });
      // where we are among the scenes: filled = on screen, ringed = reached
      for (let k = 0; k < SCENES.length; k++) {
        const x = cssW - 14 - (SCENES.length - 1 - k) * 11, y = 13;
        g.beginPath(); g.arc(x, y, k === S.scene ? 3.4 : 2.6, 0, 6.283);
        if (k === S.scene) { g.fillStyle = C.accent; g.fill(); }
        else if (k <= S.auto) { g.strokeStyle = C.muted; g.lineWidth = 1.2; g.stroke(); }
        else { g.fillStyle = 'rgba(143,163,154,.25)'; g.fill(); }
      }
      let ts = 15; g.font = `700 ${ts}px ${DISPLAY}`; while (ts > 11 && g.measureText(sc.title).width > cssW - 24) { ts -= 0.5; g.font = `700 ${ts}px ${DISPLAY}`; }
      label(g, sc.title, 12, 40, { size: ts, weight: 700, font: DISPLAY, color: C.ink });
      drawEq(g, eqOf(sc, S), 12, 61, cssW - 24, 14);
      // the scene's live numbers, then the engine's last log line
      g.save(); g.beginPath(); g.rect(10, cssH - HUD_BOTTOM, cssW - 20, HUD_BOTTOM); g.clip();
      let ls = 10.5; g.font = `500 ${ls}px ${MONO}`; while (ls > 8.5 && g.measureText(liveText).width > cssW - 24) { ls -= 0.5; g.font = `500 ${ls}px ${MONO}`; }
      label(g, liveText, 12, cssH - 19, { size: ls, color: C.amber });
      const last = S.rep ? 'made with Spood Stacker · every picture is this stack\'s own photos' : S.logs[S.logs.length - 1];   // a replay has no engine talking
      if (last) label(g, '› ' + last, 12, cssH - 6, { size: 9.5, color: C.muted });
      g.restore();
      // held, or looking back
      const pill = S.manual ? `looking back · swipe ‹ for now` : S.held ? 'held · tap to go on' : '';
      if (pill) label(g, pill, cssW / 2, HUD_TOP + 14, { size: 10, align: 'center', bg: 'rgba(255,179,92,.92)', color: '#1a1206', weight: 600 });
      void now;
    }

    // ---------- the scenes ----------
    const SCENE = {
      burst: {
        layout(t, now) {
          const A = area(), ids = S.photos.map((p, i) => p ? i : -1).filter(i => i >= 0);
          if (!ids.length) return;
          // capture order: the time stamps if every photo has one, else the order given
          const order = ids.slice().sort((a, b) => (S.photos[a].taken != null && S.photos[b].taken != null ? S.photos[a].taken - S.photos[b].taken : 0) || a - b);
          S.burstOrder = order;
          const n = Math.max(S.n, ids.length), p0 = S.photos[ids[0]], asp = p0.w / p0.h;
          // the hand of cards: a fan along the bottom, dealt from below as each photo is read
          const cw = Math.min(A.w * 0.3, A.w / Math.max(3, n * 0.42)), ch = cw / asp, fanY = A.y + A.h - ch - 10;
          order.forEach((i, k) => {
            const u = n > 1 ? k / (n - 1) - 0.5 : 0, x = A.x + A.w / 2 + u * (A.w - cw - 8) - cw / 2, y = fanY + Math.abs(u) * 18;
            place(i, { x, y, w: cw, h: ch }, { rot: u * 0.55, z: k, edge: true, from: { x: A.x + A.w / 2 - cw / 2, y: A.y + A.h + 20, rot: 0 } });
          });
          // the flipbook above it, once a few are in: a photo every 150 ms, in the order taken
          const main = { x: A.x + A.w * 0.08, y: A.y, w: A.w * 0.84, h: fanY - A.y - 34 };
          S.burstMain = main; S.burstFan = fanY;
          S.burstCur = t > 900 && order.length > 1 ? order[Math.floor((t - 900) / 150) % order.length] : order[order.length - 1];
          S.camT = { z: 1, still: true };
        },
        draw(t) {
          const A = area(), order = S.burstOrder;
          if (!order || !S.photos[S.burstCur]) { label(g, 'opening your burst…', A.x + A.w / 2, A.y + A.h / 2, { align: 'center', color: C.muted }); return; }
          const i = S.burstCur, p = S.photos[i], r = fit(p.w, p.h, S.burstMain);
          g.drawImage(p.thumb, r.x, r.y, r.w, r.h);
          g.strokeStyle = 'rgba(230,236,232,.35)'; g.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
          label(g, `photo ${i + 1}`, r.x + 6, r.y + 16, { size: 11, bg: 'rgba(11,17,16,.7)' });
          // the time line: a tick per photo at its capture time, the one on show lit
          const span = burstSpan(S), ty = r.y + r.h + 16, x0 = A.x + 20, x1 = A.x + A.w - 20;
          const ts = order.map(j => S.photos[j].taken), t0 = Math.min(...ts.filter(v => v != null)), have = span && ts.every(v => v != null);
          g.strokeStyle = C.grid; g.beginPath(); g.moveTo(x0, ty); g.lineTo(x1, ty); g.stroke();
          order.forEach((j, k) => {
            const x = have ? lerp(x0, x1, (S.photos[j].taken - t0) / (span * 1000)) : lerp(x0, x1, order.length > 1 ? k / (order.length - 1) : 0.5);
            g.fillStyle = j === i ? C.amber : C.muted; g.beginPath(); g.arc(x, ty, j === i ? 3.5 : 2, 0, 6.283); g.fill();
          });
          if (have) { label(g, '0 s', x0, ty + 14, { size: 9, color: C.muted }); label(g, `${span.toFixed(1)} s`, x1, ty + 14, { size: 9, align: 'right', color: C.muted }); }
          const got = S.photos.filter(Boolean).length;
          live(got < S.n ? `reading: ${got} of ${S.n} photos in` : `${got} photos${span ? ` over ${span.toFixed(1)} s` : ''} · flicked through in the order taken`);
          void t;
        }
      },

      read: {
        layout(t, now) {
          const A = area(), T = tourData(); if (!T) return;
          const stripH = Math.min(40, A.h * 0.12), minBars = Math.min(28, A.h * 0.085), labH = 15, gap = 8;
          const main = { x: A.x, y: A.y, w: A.w, h: A.h - stripH - minBars - 18 };
          // the two panels side by side, or one above the other: whichever shows them bigger. Each
          // shows the part of the frame where anything has detail (the subject, sharp or not), as
          // much of it as the panel's shape allows, so the panels aren't mostly empty background
          const roi = tourROI(T), slotS = { w: (main.w - gap) / 2, h: main.h - labH }, slotT = { w: main.w, h: (main.h - gap) / 2 - labH };
          const cS = cropTo(T, roi, slotS.w / slotS.h), cT = cropTo(T, roi, slotT.w / slotT.h), side = fit(cS.w, cS.h, slotS), stack = fit(cT.w, cT.h, slotT);
          // what the panels leave goes to the bars (up to 96 px tall), the rest split above and below
          const sideWins = side.w * side.h >= stack.w * stack.h * 0.97, ph = sideWins ? labH + side.h : 2 * (labH + stack.h) + gap;
          const barsBase = A.y + A.h - stripH - 4, barsH = clamp(barsBase - main.y - ph - 30, minBars, 96), spare = Math.max(0, barsBase - barsH - 16 - main.y - ph), y0 = main.y + spare * 0.4;
          let rL, rR, crop;
          if (sideWins) {
            const x0 = main.x + (main.w - 2 * side.w - gap) / 2;
            rL = { x: x0, y: y0 + labH, w: side.w, h: side.h }; rR = { x: x0 + side.w + gap, y: y0 + labH, w: side.w, h: side.h }; crop = cS;
          } else {
            const x = main.x + (main.w - stack.w) / 2;
            rL = { x, y: y0 + labH, w: stack.w, h: stack.h }; rR = { x, y: y0 + 2 * labH + stack.h + gap, w: stack.w, h: stack.h }; crop = cT;
          }
          const slotB = { x: main.x, y: main.y + labH, w: main.w, h: main.h - labH }, cB = cropTo(T, roi, slotB.w / slotB.h), big = fit(cB.w, cB.h, slotB);
          // where the tour is: look k shows the k-th photo taken (one not read yet waits its turn)
          const P = readPlan(now), n = T.order.length;
          if (t < P.tour) S.readWaitOk = null;              // judged when the tour ends
          if (S.readFinAt == null && t >= P.tour && (!readWaits(now) || t >= P.tour + READ_WAIT || (S.alignedAt && now - S.alignedAt > 900)))
            S.readFinAt = Math.max(P.tour, t - (S.alignedAt && !reduced ? Math.min(900, now - S.alignedAt) : 0));
          const fin = S.readFinAt != null && t >= S.readFinAt, ft = fin ? t - S.readFinAt : 0;
          let k = t < P.first ? 0 : Math.min(P.n - 1, 1 + Math.floor((t - P.first) / P.glow));
          if (k >= n) k = n - 1;                           // the latest photo read stays up until the next arrives
          const lt = fin || t >= P.tour ? 1e6 : t < P.first ? t : (t - P.first) % P.glow;
          const picked = S.pick >= 0 && now - S.pickAt < 3200 && S.photos[S.pick];
          const cur = picked ? S.pick : T.order[k];
          S.readK = k; S.readLt = picked ? now - S.pickAt : lt; S.readPicked = !!picked;
          S.readSweep = picked ? 1300 : Math.min(1300, 0.45 * P.glow);
          if (cur !== S.readCur) { S.readPrev = S.readCur; S.readCur = cur; S.readSwap = now; busy(Math.min(2400, S.readSweep + 1300), now); }
          if (fin && ft < 2600) busy(60, now);
          // the finale: the running best takes the whole picture
          const u = fin ? (reduced ? 1 : ease(ft / 800)) : 0, mixR = (a, b) => ({ x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u), w: lerp(a.w, b.w, u), h: lerp(a.h, b.h, u) });
          S.readRL = rL; S.readRR = mixR(rR, big); S.readFin = fin ? ft : -1; S.readMain = main;
          // the crop glides when it changes (a photo arrives, the line-up lands, the finale widens it)
          const cw = fin ? { x: lerp(crop.x, cB.x, u), y: lerp(crop.y, cB.y, u), w: lerp(crop.w, cB.w, u), h: lerp(crop.h, cB.h, u) } : crop, Cr = S.readCrop;
          if (!Cr || reduced) S.readCrop = Object.assign({ key: T.key }, cw);
          else { const kk = 1 - Math.exp(-Math.max(16, now - (Cr.at || now)) / 300); for (const c of ['x', 'y', 'w', 'h']) Cr[c] = Math.abs(Cr[c] - cw[c]) < 0.05 ? cw[c] : lerp(Cr[c], cw[c], kk); Cr.key = T.key; }
          S.readCrop.at = now;
          // the filmstrip: the photos read so far in the order taken, then places for the ones to come
          const todo = [...Array(Math.max(S.n, n)).keys()].filter(i => !T.order.includes(i)), slots = strip(T.order.concat(todo), A.y + A.h - stripH, stripH);
          S.readSlots = slots; S.readBarsY = barsBase; S.readBarsH = lerp(barsH, minBars, u);
          for (const i of T.order) place(i, slots[i], { look: 1, a: fin || T.order.indexOf(i) <= k || i === cur ? 1 : 0.4 });
          S.camT = { z: 1, still: true };
        },
        draw(t, now) {
          const T = tourData(), cur = S.readCur, A = area();
          if (!T || cur == null || !S.readRL) { label(g, 'reading the first photo…', A.x + A.w / 2, A.y + A.h / 2, { align: 'center', color: C.muted }); return; }
          dropPrev(T, now);
          const rL = S.readRL, rR = S.readRR, k = S.readK, lt = S.readLt, fin = S.readFin >= 0, ft = S.readFin, n = T.order.length, cr = S.readCrop;
          const put = (c, r) => g.drawImage(c, cr.x, cr.y, cr.w, cr.h, r.x, r.y, r.w, r.h);
          const sweep = reduced || lt > 1e5 ? 1 : ease((lt - 120) / (S.readSweep || 1300));
          const mix = reduced ? 1 : ease((now - (S.readSwap || 0)) / 450);
          const lined = T.al ? (reduced || !S.alignedAt ? 1 : ease((now - S.alignedAt) / 700)) : 1;   // the line-up just landed: cross-fade into it
          const fadeL = fin ? 1 - (reduced ? 1 : ease(ft / 450)) : 1;
          // ---- left: this photo's focus map, the glow sweeping down ----
          if (fadeL > 0.01) {
            g.save(); g.globalAlpha *= fadeL;
            panelBack(rL);
            if (S.readPrev != null && S.photos[S.readPrev] && mix < 1) { g.save(); g.globalAlpha *= 1 - mix; put(photoHeat(T, S.readPrev), rL); g.restore(); }
            const ph = photoHeat(T, cur), plain = photoPlain(T, cur);
            if (T.prev && lined < 1) { g.save(); g.globalAlpha *= (1 - lined) * mix; put(photoHeat(T.prev, cur), rL); g.restore(); }
            g.save(); g.globalAlpha *= mix * lined;
            put(plain, rL);
            g.save(); g.beginPath(); g.rect(rL.x, rL.y, rL.w, rL.h * sweep); g.clip(); put(ph, rL); g.restore();
            g.restore();
            if (sweep < 1) sweepLine(rL, sweep);
            label(g, S.readPicked ? `photo ${cur + 1} (tapped)` : `photo ${cur + 1}`, rL.x, rL.y - 4, { size: 10.5, color: C.ink, weight: 600 });
            label(g, `${T.order.indexOf(cur) + 1} of ${Math.max(S.n, n)}`, rL.x + rL.w, rL.y - 4, { size: 9.5, align: 'right', color: C.muted });
            g.restore();
          }
          // ---- right: the best any photo so far has done at each spot ----
          const step = fin ? n - 1 : k, before = step > 0 ? cumHeat(T, step - 1) : null, after = cumHeat(T, step);
          panelBack(rR);
          if (T.prev && lined < 1) { g.save(); g.globalAlpha *= 1 - lined; put(cumHeat(T.prev, Math.min(step, T.prev.order.length - 1)), rR); g.restore(); }
          g.save(); g.globalAlpha *= lined;
          put(photoPlain(T, T.ref), rR);
          if (before && sweep < 1 && !S.readPicked) put(before, rR);
          const cs = S.readPicked ? 1 : sweep;
          g.save(); g.beginPath(); g.rect(rR.x, rR.y, rR.w, rR.h * cs); g.clip(); put(after, rR);
          // what this photo added flashes cream as the sweep passes, then settles into the glow
          if (!fin && !S.readPicked && step > 0) {
            const nc = newArea(T, step), bands = 10, yy = rR.y + rR.h * sweep;
            for (let b = 0; b < bands; b++) {
              const y0 = rR.y + rR.h * b / bands, y1 = rR.y + rR.h * (b + 1) / bands; if (y0 > yy) break;
              const since = (yy - y1) / rR.h * (S.readSweep || 1300), a = reduced ? 0.6 : 0.95 * (1 - ease(since / 1400)) * (lt < 1e5 ? 1 - ease((lt - (S.readSweep || 1300) - 400) / 900) : 0);
              if (a <= 0.01) continue;
              g.save(); g.globalAlpha *= a; g.beginPath(); g.rect(rR.x, y0, rR.w, Math.min(y1, yy) - y0); g.clip(); put(nc, rR); g.restore();
            }
          }
          g.restore();
          // the finale: the running best gives way to the photo itself, lit where some photo was
          // sharp and tinted where none was
          if (fin && T.al) {                               // (not from photos that aren't lined up: it would mislead)
            const c = coverage(T), a = reduced ? 1 : ease((ft - 900) / 900);
            if (a > 0.01) { g.save(); g.globalAlpha *= a; put(c.canvas, rR); g.restore(); }
          }
          g.restore();
          if (sweep < 1 && !fin) sweepLine(rR, sweep);
          if (!fin || !T.al) {
            label(g, fin ? 'best of all the photos' : 'best of all so far', rR.x, rR.y - 4, { size: 10.5, color: C.accent, weight: 600 });
            const tag = T.al ? (lined < 1 || now - S.alignedAt < 2600 ? 'lined up ✓' : '') : 'rough: not lined up yet';
            if (tag) label(g, tag, rR.x + 6, rR.y + rR.h - 8, { size: 9.5, color: T.al ? C.accent : C.muted, bg: 'rgba(11,17,16,.8)' });
          } else {
            const a = reduced ? 1 : ease((ft - 1300) / 600);
            label(g, T.al ? 'lit: sharp in at least one photo' : 'lit: sharp in at least one photo (rough)', rR.x, rR.y - 4, { size: 10.5, color: C.accent, weight: 600, alpha: a });
            label(g, 'magenta: detail no photo had sharp', rR.x + 6, rR.y + rR.h - 8, { size: 10, color: C.warn, weight: 600, alpha: a, bg: 'rgba(11,17,16,.8)' });
          }
          this.bars(T, k, fin, now);
          // the one on show is ringed in the filmstrip; empty places are the photos still to come
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          for (const [i, sl] of Object.entries(S.readSlots || {})) if (+i === cur && !fin || !S.photos[i]) { g.strokeStyle = +i === cur ? C.amber : C.grid; g.lineWidth = +i === cur ? 1.5 : 1; g.strokeRect(sl.x - 0.5, sl.y - 0.5, sl.w + 1, sl.h + 1); }
          g.restore();
          // the live line
          const sh = T.share[cur];
          if (fin) live(this.verdict(T));
          else if (readWaits() && t >= readPlan(now).tour) live('lining the photos up, to show exactly what was missed…');
          else if (T.order.indexOf(cur) === 0 && !S.readPicked) live(`photo ${cur + 1} · bright = in focus${n > 1 ? ' · tap a photo below to look' : ''}`);
          else live(`photo ${cur + 1} ` + (sh < 0.03 ? 'adds almost nothing new' : `adds ${pc(sh)} of everything sharp`));
        },
        /** each photo's share of the sharp area (new sharp area it added, in the order taken), as a
            bar over it in the filmstrip; the ones that added almost nothing are flagged at the end */
        bars(T, k, fin, now) {
          const top = S.readBarsY, H = S.readBarsH, mx = Math.max(1e-6, ...T.order.map(i => T.share[i] || 0)), A = area();
          const left = new Set(((S.box && S.box.left) || (S.ghosts && S.ghosts.left) || []).map(l => l.i));
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.strokeStyle = C.grid; g.beginPath(); g.moveTo(A.x, top + 0.5); g.lineTo(A.x + A.w, top + 0.5); g.stroke();
          T.order.forEach((i, j) => {
            const sl = S.readSlots[i]; if (!sl) return;
            const shown = fin || j <= k, sh = T.share[i] || 0, h = Math.max(1.5, (H - 6) * sh / mx), x = sl.x + sl.w * 0.18, w = sl.w * 0.64;
            if (!shown) { g.fillStyle = 'rgba(143,163,154,.18)'; g.fillRect(x, top - 1.5, w, 1.5); return; }
            const grow = reduced || fin ? 1 : j < k ? 1 : ease((S.readLt - (S.readSweep || 1300) * 0.5) / 700);
            const tiny = sh < 0.03, col = j === k && !fin ? C.amber : fin && tiny ? C.warn : C.accent;
            g.fillStyle = col; g.globalAlpha = fin && !tiny ? 0.75 : 1; g.fillRect(x, top - h * grow, w, h * grow); g.globalAlpha = 1;
            if (H > 44 && sl.w > 17 && grow > 0.6) label(g, String(Math.round(100 * sh)), sl.x + sl.w / 2, top - h * grow - 3, { size: 8.5, align: 'center', color: j === k && !fin ? C.amber : C.muted, alpha: grow });
            if (fin && left.has(i)) label(g, '×', sl.x + sl.w / 2, top - h - 3, { size: 9, align: 'center', color: C.warn, weight: 700 });
          });
          label(g, H > 44 ? 'new sharp area each photo added (% of all)' : 'new sharp area each photo added', A.x + A.w, top - H - 6, { size: 8.5, align: 'right', color: C.muted, alpha: 0.85 });
          g.restore();
          void now;
        },
        /** the end of the tour in words: which photos added little, how much was never sharp */
        verdict(T) {
          const tiny = T.order.filter(i => (T.share[i] || 0) < 0.03), n = T.order.length, c = coverage(T);
          const nums = a => a.length <= 4 ? a.map(i => i + 1).join(', ') : `${a.length} photos`;
          let s = tiny.length ? `${tiny.length === 1 ? 'photo' : 'photos'} ${nums(tiny)} added almost nothing new` : `every photo added something new`;
          if (n > 1 && tiny.length === 0 && Math.max(...T.order.map(i => T.share[i] || 0)) > 0.6) s = `one photo did most of the work`;
          void c; return s;
        }
      },

      order: {
        layout(t) {
          const A = area(), o = S.order, n = S.n, side = Math.min(A.h * 0.5, A.w * 0.46);
          const ly = A.y + side + 30, lh = A.y + A.h - ly, ids = [...Array(n).keys()].filter(i => S.photos[i]);
          // first in the order taken, then sliding into focus order
          const into = t > 2600 && o;
          const slots = strip(into ? o.order.filter(i => S.photos[i]) : ids, ly, lh - 14);
          S.orderSlots = slots;
          for (const i of ids) place(i, slots[i], { z: o && i === o.ref ? 1 : 0 });
          S.camT = { z: 1, still: true };
        },
        draw(t, now) {
          const A = area(), o = S.order, n = S.n, C2 = o && o.C;
          const side = Math.min(A.h * 0.5, A.w * 0.46), mx = A.x, my = A.y + 4;
          const settled = t > 4800, pulse = settled && o ? o.order[Math.floor((t - 4800) / 700) % o.order.length] : -1;
          if (C2) {
            // the similarity grid, filling in row by row
            const cell = side / n, shown = (reduced ? 1 : ease(t / 1800)) * n * n;
            let max = 0; for (const row of C2) for (const v of row) if (v > max) max = v;
            for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
              if (i * n + j > shown) continue;
              g.fillStyle = css(TEAL, C2[i][j] / (max || 1)); g.fillRect(mx + j * cell, my + i * cell, Math.ceil(cell), Math.ceil(cell));
            }
            if (pulse >= 0) { g.strokeStyle = C.amber; g.lineWidth = 1.5; g.strokeRect(mx, my + pulse * cell, side, cell); g.strokeRect(mx + pulse * cell, my, cell, side); g.lineWidth = 1; }
            g.strokeStyle = C.grid; g.strokeRect(mx + 0.5, my + 0.5, side, side);
            label(g, 'C (photo × photo)', mx, my + side + 13, { size: 10, color: C.muted });
            // the Fiedler vector as bars beside it
            const fv = o.fiedler, fmax = Math.max(...fv.map(Math.abs)) || 1, bx = mx + side + 14, bw = A.w - side - 14;
            const bh = side / n, grow = reduced ? 1 : ease((t - 1500) / 1500);
            g.strokeStyle = C.grid; g.beginPath(); g.moveTo(bx + bw / 2, my); g.lineTo(bx + bw / 2, my + side); g.stroke();
            for (let i = 0; i < n; i++) {
              const v = fv[i] / fmax * (bw / 2 - 4) * grow;
              g.fillStyle = css(DEPTH, o.order.indexOf(i) / Math.max(1, n - 1), i === pulse ? 1 : 0.85);
              g.fillRect(bx + bw / 2 + Math.min(0, v), my + i * bh + bh * 0.15, Math.abs(v), Math.max(1, bh * 0.7));
            }
            label(g, `v₂ (Fiedler vector)${o.lambda2 ? '' : ''}`, bx, my + side + 13, { size: 10, color: C.muted });
          }
          // the line of photos: depth colour round each, the reference ringed, numbers (on the photos: outside the camera)
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          for (const i of Object.keys(S.orderSlots || {}).map(Number)) {
            const r = R(i), to = o ? o.order.indexOf(i) : i;
            g.strokeStyle = css(DEPTH, to / Math.max(1, n - 1)); g.lineWidth = i === pulse ? 3 : 2; g.strokeRect(r.x, r.y, r.w, r.h); g.lineWidth = 1;
            if (o && i === o.ref && t > 3600) { label(g, 'ref', r.x + r.w / 2, r.y - 3, { size: 9, align: 'center', color: C.amber }); g.strokeStyle = C.amber; g.lineWidth = 2; g.strokeRect(r.x - 2, r.y - 2, r.w + 4, r.h + 4); g.lineWidth = 1; }
            if (r.w > 16) label(g, String(i + 1), r.x + r.w / 2, r.y + r.h + 11, { size: 9, align: 'center', color: i === pulse ? C.amber : C.muted });
          }
          g.restore();
          live(o ? `focus order ${o.order.map(i => i + 1).join(' ')} · reference photo ${o.ref + 1}` : 'working out the focus order');
          void now;
        }
      },

      features: {
        layout(t, now) {
          const A = area(), F = S.feats, ids = seq(), stripH = Math.min(34, A.h * 0.12);
          const per = clamp(NOM('features') / Math.max(1, Math.min(ids.length, 2)), 3600, 5200);
          const k = Math.floor(t / per) % Math.max(1, ids.length), i = ids[k], lt = t % per;
          S.featCur = i; S.featLt = lt; S.featPer = per;
          const main = { x: A.x, y: A.y, w: A.w, h: A.h - stripH - 14 };
          filmstrip(ids, [i], stripH);
          S.featMix = swap('f' + i, now); S.featMain = main;
          // push in towards where the landmarks crowd
          const r = fit(S.photos[i].w, S.photos[i].h, main), pts = F && F.pts[i];
          let cx = 0.5, cy = 0.5;
          if (pts && pts.length) { let sx = 0, sy = 0; for (let j = 0; j < pts.length; j += 2) { sx += pts[j]; sy += pts[j + 1]; } cx = lerp(0.5, sx / (pts.length / 2), 0.5); cy = lerp(0.5, sy / (pts.length / 2), 0.5); }
          // then right in on the strongest landmark, while its fingerprint is read out
          const top = F && F.kp && F.kp[i] && F.kp[i].top, push = top && !reduced && !S.brisk ? ease((lt - per * 0.5) / (per * 0.18)) * (1 - ease((lt - per * 0.9) / (per * 0.1))) : 0;
          S.featPush = push;
          S.camT = { z: 1 + 0.07 * ease(lt / per) + 1.1 * push, x: lerp(r.x + r.w * cx, top ? r.x + r.w * top.x : 0, push), y: lerp(r.y + r.h * cy, top ? r.y + r.h * top.y : 0, push) };
          if (push > 0 && push < 1) busy(60, now);
        },
        draw(t, now) {
          const F = S.feats, i = S.featCur; if (!F || i == null) return;
          const fr = j => fit(S.photos[j].w, S.photos[j].h, S.featMain), r = fr(i), lt = S.featLt, per = S.featPer, mix = S.featMix, A = area();
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.beginPath(); g.rect(A.x - 2, 0, A.w + 4, S.featMain.y + S.featMain.h + 4); g.clip(); camTransform();
          if (S.mainPrev && S.mainPrev[0] === 'f' && mix < 1) photoIn(+S.mainPrev.slice(1), fr(+S.mainPrev.slice(1)), 1 - mix);
          photoIn(i, r, mix);
          ring([i]);
          g.save(); g.globalAlpha *= mix;
          g.save(); g.globalAlpha *= 0.35; g.fillStyle = C.bg; g.fillRect(r.x, r.y, r.w, r.h); g.restore();
          const pts = F.pts[i] || [], m = pts.length / 2, shown = Math.floor((reduced ? 1 : ease(lt / (per * 0.45))) * m);
          const kp = F.kp && F.kp[i], push = S.featPush || 0;
          // each landmark at the size of the patch it describes, with a tick for its direction;
          // the newest few in amber and growing, the rest teal: two paths a frame
          const fresh = shown - m * 0.08;
          g.save(); g.globalAlpha *= 1 - 0.6 * push;
          for (const [from, to, col] of [[0, Math.max(0, Math.floor(fresh)), 'rgba(79,194,185,.85)'], [Math.max(0, Math.floor(fresh)), shown, C.amber]]) {
            g.strokeStyle = col; g.lineWidth = 1 / S.cam.z; g.beginPath();
            for (let j = from; j < to; j++) {
              const age = (shown - j) / m, x = r.x + pts[2 * j] * r.w, y = r.y + pts[2 * j + 1] * r.h;
              const base = kp ? Math.max(2 / S.cam.z, kp.sz[j] * r.w / 2) : 2.2 / S.cam.z, rad = base * (1 + 0.8 * clamp01(1 - age * 8));
              g.moveTo(x + rad, y); g.arc(x, y, rad, 0, 6.283);
              if (kp && rad > 3.5 / S.cam.z) { const a = kp.ang[j] * Math.PI / 180; g.moveTo(x, y); g.lineTo(x + rad * Math.cos(a), y + rad * Math.sin(a)); }
            }
            g.stroke();
          }
          g.restore(); g.lineWidth = 1;
          if (kp && kp.top && push > 0.01) this.fingerprint(kp.top, r, push, (lt - per * 0.55) / (per * 0.3), i);
          const count = Math.round(F.counts[i] * shown / Math.max(1, m)), [lx, ly] = toScreen(r.x + 6, r.y + 16);
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          label(g, `photo ${i + 1}: ${fmt(count)} landmarks`, clamp(lx, A.x + 6, A.x + A.w - 150), clamp(ly, A.y + 16, A.y + A.h), { size: 11, bg: 'rgba(11,17,16,.7)' });
          g.restore();
          g.restore(); g.restore();
          if (push < 0.3) live(`photo ${i + 1}: ${fmt(F.counts[i])} landmarks · ring = patch, tick = angle`);
          void t; void now;
        },
        /** the strongest landmark, ringed, and its fingerprint (binary descriptor) filled in bit by bit */
        fingerprint(top, r, push, u, i) {
          const x = r.x + top.x * r.w, y = r.y + top.y * r.h, rad = Math.max(3 / S.cam.z, top.sz * r.w / 2), a = top.ang * Math.PI / 180;
          g.save(); g.globalAlpha *= push; g.strokeStyle = C.amber; g.lineWidth = 2 / S.cam.z;
          g.beginPath(); g.arc(x, y, rad, 0, 6.283); g.moveTo(x, y); g.lineTo(x + rad * Math.cos(a), y + rad * Math.sin(a)); g.stroke();
          // the fingerprint, in screen space so it stays crisp under the zoom
          const [sx, sy] = toScreen(x, y), A = area(), fp = top.fp, bits = fp.length === 61 ? 486 : fp.length * 8;
          const cell = Math.min(5.5, (A.w - 28) / fp.length), gw = cell * fp.length, gh = cell * 8;
          const bx = A.x + (A.w - gw) / 2, by = sy > A.y + A.h * 0.55 ? A.y + 30 : A.y + A.h - gh - 70;
          g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.fillStyle = 'rgba(11,17,16,.84)'; roundRect(g, bx - 8, by - 20, gw + 16, gh + 30, 7); g.fill();
          g.strokeStyle = 'rgba(255,179,92,.55)'; g.lineWidth = 1; g.beginPath(); g.moveTo(sx, sy + (by > sy ? rad * S.cam.z : -rad * S.cam.z)); g.lineTo(clamp(sx, bx, bx + gw), by > sy ? by - 20 : by + gh + 10); g.stroke();
          const upto = reduced ? bits : Math.floor(ease(u) * bits);
          drawBits(g, fp, bx, by, cell, upto);
          label(g, `its fingerprint: ${upto} of ${bits} bits`, bx, by - 7, { size: 10, color: C.amber });
          g.restore();
          live(`${bits} bits: is patch A brighter (or steeper) than patch B?`);
        }
      },

      match: {
        layout(t, now) {
          const A = area(), list = S.matches, ids = seq(), stripH = Math.min(30, A.h * 0.1);
          const per = clamp(NOM('match') / Math.max(1, Math.min(list.length, 2)), 9000, 10500);
          const m = list[Math.floor(t / per) % list.length]; S.matchCur = m; S.matchLt = t % per;
          const half = (A.w - 10) / 2, ih = A.h - 74 - stripH - 6;
          filmstrip(ids, [m.cur, m.against], stripH, 0.35);
          S.matchMix = swap('m' + list.indexOf(m), now);
          S.matchBoxes = [{ x: A.x, y: A.y + 14, w: half, h: ih }, { x: A.x + half + 10, y: A.y + 14, w: half, h: ih }];
          S.matchBy = A.y + 14 + ih + 16; S.matchFloor = A.y + A.h - stripH - 8;
          S.camT = { z: 1 };
        },
        /** a few rounds of the vote, worked out for real on the pairs shown: four pairs give a
            homography, and every other pair is checked against it */
        rounds(m) {
          if (m._rounds) return m._rounds;
          const src = [], dst = [], ni = m.isrc.length / 2, no = m.osrc.length / 2;
          for (let j = 0; j < ni; j++) { src.push([m.isrc[2 * j], m.isrc[2 * j + 1]]); dst.push([m.idst[2 * j], m.idst[2 * j + 1]]); }
          for (let j = 0; j < no; j++) { src.push([m.osrc[2 * j], m.osrc[2 * j + 1]]); dst.push([m.odst[2 * j], m.odst[2 * j + 1]]); }
          let seed = 7 + m.cur * 31 + m.against;
          const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
          const thr = m.thr || 3, n = src.length;
          const judge = H => src.map(([x, y], j) => { const w = H[6] * x + H[7] * y + H[8], u = (H[0] * x + H[1] * y + H[2]) / w, v = (H[3] * x + H[4] * y + H[5]) / w; return Math.hypot(u - dst[j][0], v - dst[j][1]) <= thr; });
          // ten random rounds, worked out for real; three of them shown, worst first
          const tried = [];
          for (let k = 0; k < 40 && tried.length < 10 && n >= 8; k++) {
            const s4 = new Set(); while (s4.size < 4) s4.add(Math.floor(rnd() * n));
            const pick = [...s4], H = homog4(pick.map(j => src[j]), pick.map(j => dst[j]));
            if (H) { const ok = judge(H); tried.push({ pick, ok, agree: ok.filter(Boolean).length }); }
          }
          tried.sort((a, b) => a.agree - b.agree);
          const list = tried.length >= 3 ? [tried[0], tried[Math.floor(tried.length / 2)], tried[tried.length - 2]] : tried.slice();
          // and the one the stacker kept: its own homography, with four of its agreeing pairs spread out
          const Hm = m.Hmat || m.H;
          if (Hm && Hm.length === 9) { const ok = judge(Hm), pick = [0, 1, 2, 3].map(q => Math.min(ni - 1, Math.floor(q * ni / 4))); list.push({ pick, ok, agree: ok.filter(Boolean).length, kept: true }); }
          return (m._rounds = { src, dst, list, n, thr });
        },
        draw(t, now) {
          const A = area(), m = S.matchCur; if (!m) return;
          const offA = m.fp && !S.brisk ? 2600 : 0, offB = m.isrc.length >= 8 && !S.brisk ? 3800 : 0, off = offA + offB, lt = S.matchLt - off;
          const [ba, bb] = S.matchBoxes, mix = S.matchMix, fr = (j, b) => { const r = fit(S.photos[j].w, S.photos[j].h, b); r.y = b.y + 4; return r; };   // to the top, leaving room below
          const ra = fr(m.cur, ba), rb = fr(m.against, bb);
          if (S.mainPrev && S.mainPrev[0] === 'm' && mix < 1) { const pm = S.matches[+S.mainPrev.slice(1)]; if (pm) { photoIn(pm.cur, fr(pm.cur, ba), 1 - mix); photoIn(pm.against, fr(pm.against, bb), 1 - mix); } }
          photoIn(m.cur, ra, mix); photoIn(m.against, rb, mix);
          ring([m.cur, m.against]);
          g.save(); g.globalAlpha *= mix;
          g.save(); g.globalAlpha *= 0.3; g.fillStyle = C.bg; g.fillRect(ra.x, ra.y, ra.w, ra.h); g.fillRect(rb.x, rb.y, rb.w, rb.h); g.restore();
          label(g, `photo ${m.cur + 1}`, ra.x + ra.w / 2, ra.y - 3, { size: 10, align: 'center', color: C.muted });
          label(g, `photo ${m.against + 1}${S.order && m.against === S.order.ref ? ' (ref)' : ''}`, rb.x + rb.w / 2, rb.y - 3, { size: 10, align: 'center', color: C.muted });
          const W = m.W, H = m.H, P = (pts, r, j) => [r.x + pts[2 * j] / W * r.w, r.y + pts[2 * j + 1] / H * r.h];
          if (lt < 0) {
            const L0 = S.matchLt;
            if (!reduced && L0 < offA && L0 < 2300) busy(60, now);
            if (L0 < offA) this.fps(m, ra, rb, L0, A);
            else this.vote(m, ra, rb, L0 - offA, A, P);
            g.restore(); return;
          }
          const grow = reduced ? 1 : ease(lt / 900), judge = reduced ? 1 : ease((lt - 1000) / 700);
          // outvoted pairs: drawn, then flagged magenta and faded
          const no = m.osrc.length / 2, ni = m.isrc.length / 2;
          g.strokeStyle = judge > 0 ? `rgba(255,93,143,${0.85 * (1 - ease((lt - 2200) / 1200))})` : 'rgba(230,236,232,.35)';
          g.beginPath();
          for (let j = 0; j < no && j / no <= grow; j++) { const [x1, y1] = P(m.osrc, ra, j), [x2, y2] = P(m.odst, rb, j); g.moveTo(x1, y1); g.lineTo(lerp(x1, x2, grow), lerp(y1, y2, grow)); }
          g.stroke();
          g.strokeStyle = judge > 0 ? `rgba(79,194,185,${0.18 + 0.32 * judge})` : 'rgba(230,236,232,.22)'; g.lineWidth = 0.7; g.beginPath();
          for (let j = 0; j < ni && j / ni <= grow; j++) { const [x1, y1] = P(m.isrc, ra, j), [x2, y2] = P(m.idst, rb, j); g.moveTo(x1, y1); g.lineTo(lerp(x1, x2, grow), lerp(y1, y2, grow)); }
          g.stroke(); g.lineWidth = 1;
          g.fillStyle = judge > 0 ? C.accent : C.ink; g.beginPath();
          for (let j = 0; j < ni && j / ni <= grow; j++) { const [x1, y1] = P(m.isrc, ra, j); g.rect(x1 - 1, y1 - 1, 2, 2); if (grow >= 1) { const [x2, y2] = P(m.idst, rb, j); g.rect(x2 - 1, y2 - 1, 2, 2); } }
          g.fill();
          // the homography it found, as numbers
          const Hm = m.Hmat || m.H, rows = [0, 1, 2].map(rw => [0, 1, 2].map(c => { const v = Hm[rw * 3 + c]; return (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4)).padStart(8); }).join(' '));
          const show = reduced ? 1 : ease((lt - 2000) / 800), by = S.matchBy;
          g.save(); g.globalAlpha *= judge;
          label(g, `${fmt(m.inliers)} of ${fmt(m.cand)} pairs agree` + (m.rough ? ' · framed far apart: rough fit first' : m.ecc === 'later' ? ' · fine-tuned later, if kept' : ` · fine-tune ${m.ecc}`), A.x + A.w / 2, by, { size: 10, align: 'center', color: m.rough ? C.amber : C.accent });
          g.globalAlpha = g.globalAlpha / Math.max(judge, 1e-3) * show;
          const mx = A.x + A.w / 2 - 105;
          label(g, 'H =', mx, by + 30, { size: 11, color: C.amber });
          rows.forEach((row, k) => label(g, row, mx + 30, by + 17 + k * 13, { size: 10, color: C.ink }));
          g.restore();
          g.restore();
          live(`photo ${m.cur + 1} → photo ${m.against + 1}: ${fmt(m.inliers)} of ${fmt(m.cand)} pairs agree on one plane`);
        },
        /** one landmark in each photo, their fingerprints stacked, the differing bits counted */
        fps(m, ra, rb, lt, A) {
          const fp = m.fp, W = m.W, H = m.H, pa = [ra.x + fp.pa[0] / W * ra.w, ra.y + fp.pa[1] / H * ra.h], pb = [rb.x + fp.pb[0] / W * rb.w, rb.y + fp.pb[1] / H * rb.h];
          const k = reduced ? 1 : ease(lt / 500);
          g.strokeStyle = C.amber; g.lineWidth = 1.5;
          for (const [x, y] of [pa, pb]) { g.beginPath(); g.arc(x, y, 6, 0, 6.283); g.stroke(); }
          g.beginPath(); g.moveTo(pa[0], pa[1]); g.lineTo(lerp(pa[0], pb[0], k), lerp(pa[1], pb[1], k)); g.stroke(); g.lineWidth = 1;
          const py = Math.max(ra.y + ra.h, rb.y + rb.h) + 10, room = S.matchFloor - py;
          const bytes = fp.a.length, nb = bytes === 61 ? 486 : bytes * 8, cell = Math.max(2.5, Math.min(5, (A.w - 28) / bytes, (room - 58) / 16)), gw = cell * bytes, gh = cell * 8, bx = A.x + (A.w - gw) / 2;
          g.fillStyle = 'rgba(11,17,16,.86)'; roundRect(g, bx - 8, py, gw + 16, 2 * gh + 58, 7); g.fill();
          const flash = reduced ? 1 : ease((lt - 900) / 400), d = popXor(fp.a, fp.b);
          drawBits(g, fp.a, bx, py + 16, cell, 1e9, fp.b, flash);
          drawBits(g, fp.b, bx, py + 22 + gh, cell, 1e9, fp.a, flash, 'rgba(178,108,255,.95)');
          label(g, `photo ${m.cur + 1}`, bx, py + 11, { size: 9, color: C.accent });
          label(g, `photo ${m.against + 1}`, bx + gw, py + 11, { size: 9, align: 'right', color: '#b26cff' });
          const count = Math.round(d * (reduced ? 1 : ease((lt - 1000) / 600))), ratio = fp.d2 ? fp.d1 / fp.d2 : 0;
          if (lt > 900) label(g, `${count} bits differ (the Hamming distance)`, bx, py + 2 * gh + 38, { size: 10, color: C.warn });
          if (lt > 1700 && fp.d2) {
            g.save(); g.globalAlpha *= reduced ? 1 : ease((lt - 1700) / 400);
            label(g, `runner-up: ${fp.d2} bits · ${fp.d1}÷${fp.d2} = ${ratio.toFixed(2)} < 0.8 → kept`, bx, py + 2 * gh + 52, { size: 10, color: C.accent });
            g.restore();
          }
          live(`same spot, two photos: ${d} of ${nb} bits differ`);
        },
        /** the vote, re-enacted: four pairs propose a homography; the rest agree or don't */
        vote(m, ra, rb, lt, A, P) {
          const R = this.rounds(m), per = 820, k = Math.floor(lt / per), u = lt % per, by = S.matchBy;
          const rd = R.list[Math.min(k, R.list.length - 1)];
          if (!rd) return;
          const judged = u > 300 || k >= R.list.length, pt = (q, r) => [r.x + q[0] / m.W * r.w, r.y + q[1] / m.H * r.h];
          // every pair: agreeing ones teal, the rest faint
          for (const [want, col] of [[true, 'rgba(79,194,185,.55)'], [false, judged ? 'rgba(255,93,143,.22)' : 'rgba(230,236,232,.16)']]) {
            g.strokeStyle = col; g.lineWidth = 0.7; g.beginPath();
            for (let j = 0; j < R.n; j++) { if ((judged ? rd.ok[j] : false) !== want) continue; const [x1, y1] = pt(R.src[j], ra), [x2, y2] = pt(R.dst[j], rb); g.moveTo(x1, y1); g.lineTo(x2, y2); }
            g.stroke();
          }
          // the four that proposed it
          g.strokeStyle = C.amber; g.lineWidth = 2; g.beginPath();
          for (const j of rd.pick) { const [x1, y1] = pt(R.src[j], ra), [x2, y2] = pt(R.dst[j], rb); g.moveTo(x1, y1); g.lineTo(x2, y2); }
          g.stroke(); g.lineWidth = 1;
          g.fillStyle = C.amber; for (const j of rd.pick) { const [x1, y1] = pt(R.src[j], ra), [x2, y2] = pt(R.dst[j], rb); g.fillRect(x1 - 2.5, y1 - 2.5, 5, 5); g.fillRect(x2 - 2.5, y2 - 2.5, 5, 5); }
          const kk = Math.min(k, R.list.length - 1) + 1;
          const res = judged ? `${rd.agree} of ${R.n} agree (±${R.thr.toFixed(1)} px)` : '…';
          label(g, rd.kept ? `the round kept · ${res}` : `round ${kk} · 4 pairs → H → ${res}`, A.x + A.w / 2, by, { size: 10, align: 'center', color: rd.kept ? C.accent : C.amber });
          label(g, rd.kept ? 'best of up to 5,000 rounds' : 're-enacted on these pairs', A.x + A.w / 2, by + 16, { size: 9, align: 'center', color: C.muted });
          live(`any 4 pairs fix an H · the H most pairs agree with wins`);
          void P;
        }
      },

      aligned: {
        frame() {
          const A = area(), al = S.aligned, W = al.W, H = al.H;
          let minX = 0, minY = 0, maxX = W, maxY = H;
          al.Hs.forEach(h => { if (!h) return; [[0, 0], [W, 0], [W, H], [0, H]].forEach(([x, y]) => { const [u, v] = applyH(h, x, y); minX = Math.min(minX, u); minY = Math.min(minY, v); maxX = Math.max(maxX, u); maxY = Math.max(maxY, v); }); });
          const r = fit(maxX - minX, maxY - minY, { x: A.x + 4, y: A.y + 4, w: A.w - 8, h: A.h - 8 });
          return { s: r.s, X: x => r.x + (x - minX) * r.s, Y: y => r.y + (y - minY) * r.s };
        },
        /** each photo's line-up as an affine map, where it starts on the deck (its misalignment
            exaggerated), how much bigger it shows the spider than the reference (lean-in) */
        prep() {
          const al = S.aligned; if (al.aff) return al;
          const W = al.W, H = al.H;
          al.aff = al.Hs.map(h => h ? affOf(h) : null);
          let dt = 0, dl = 0;
          al.aff.forEach(T => { if (!T) return; dt = Math.max(dt, Math.hypot(T[0] * W / 2 + T[1] * H / 2 + T[2] - W / 2, T[3] * W / 2 + T[4] * H / 2 + T[5] - H / 2)); dl = Math.max(dl, Math.abs(T[0] - 1), Math.abs(T[1]), Math.abs(T[3]), Math.abs(T[4] - 1)); });
          al.deckMag = Math.max(1, Math.round(Math.min(8, dt > 0 ? 0.1 * Math.min(W, H) / dt : 8, dl > 0 ? 0.15 / dl : 8)));
          al.start = al.aff.map(T => T && T.map((v, j) => v + al.deckMag * (AFF_I[j] - v)));
          al.mag = al.aff.map(T => T ? 1 / Math.sqrt(Math.abs(T[0] * T[4] - T[1] * T[3])) : null);
          al.rho = [];
          // the lean-in: a straight line through size against the order taken
          const pts = al.mag.map((m, i) => m ? [i, m] : null).filter(Boolean);
          if (pts.length > 2) {
            const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length, my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
            const b = pts.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / Math.max(1e-9, pts.reduce((a, p) => a + (p[0] - mx) ** 2, 0));
            al.grow = 100 * b * (pts[pts.length - 1][0] - pts[0][0]) / my;
          } else al.grow = 0;
          return al;
        },
        times() {
          const n = S.aligned.Hs.filter(Boolean).length, step = S.brisk ? clamp(1800 / Math.max(1, n - 1), 70, 300) : clamp(3600 / Math.max(1, n - 1), 110, 450);
          const s0 = S.brisk ? 500 : 900, slide = S.brisk ? 600 : 900, hold = s0 + Math.max(0, n - 2) * step + slide + 600;
          return { step, s0, slide, hold, flat: hold + 900 };
        },
        layout(t) {
          const al = this.prep(), f = this.frame(), W = al.W, H = al.H, rect = { x: f.X(0), y: f.Y(0), w: W * f.s, h: H * f.s }, T = this.times();
          // the photos glide in and give way to the deck; once it lands flat, the reference stays
          for (const i of seq()) place(i, rect, { a: t > T.flat - 300 && i === al.ref ? 1 : 0, z: i === al.ref ? 0 : 1 });
          S.camT = { z: 1, still: true };
        },
        draw(t, now) {
          const T = this.times();
          if (t < T.flat) this.deck(t, now, T); else this.outlines(t - T.flat, now);
        },
        /** the photos as a tilted deck of see-through layers, each sliding from where it was taken
            to where it lines up, the correlation dial climbing as it does; then the deck lands flat */
        deck(t, now, T) {
          const al = this.prep(), f = this.frame(), W = al.W, H = al.H, A = area(), order = seq().filter(i => al.aff[i]), n = order.length;
          if (!reduced) busy(60, now);
          const c = reduced ? (t > T.hold ? 1 : 0) : ease((t - T.hold) / (T.flat - T.hold)), intro = reduced ? 1 : ease(t / 700);
          const sc = f.s * lerp(0.78, 1, c), sq = lerp(0.5, 1, c), sh = lerp(-0.32, 0, c), cx = f.X(W / 2), cy = f.Y(H / 2) + lerp(A.h * 0.03, 0, c);
          const gap = lerp(Math.min(18, A.h * 0.4 / Math.max(1, n - 1)), 0, c) * intro;
          const movers = order.filter(i => i !== al.ref);
          let active = -1, activeK = 0, last = -1;
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          order.forEach((i, j) => {
            const P = [sc, sh * sc, cx - sc * W / 2 - sh * sc * H / 2, 0, sq * sc, cy - sq * sc * H / 2 + (j - (n - 1) / 2) * gap];
            const slot = movers.indexOf(i), t0 = T.s0 + slot * T.step;
            const k = i === al.ref ? 1 : reduced ? (t > t0 ? 1 : 0) : ease((t - t0) / T.slide);
            if (i !== al.ref && t >= t0) { last = i; if (k < 1) { active = i; activeK = k; } }
            const M = affMul(P, affMix(al.start[i], al.aff[i], k)), moving = i === active;
            const a = intro * (i === al.ref ? lerp(0.5, 0, c) : (1 - c) * (moving ? 0.6 : 0.26));
            drawAff(i, M, a, moving ? C.amber : css(DEPTH, orderPos(i), 1));
          });
          g.restore();
          // the dial: the correlation of the photo sliding in with the reference, on the previews
          const show = active >= 0 ? active : last;
          if (show >= 0 && c < 0.6) {
            const m = S.matches.find(x => x.cur === show), kk = show === active ? activeK : 1;
            this.dial(m && m.rho != null ? m.rho * kk : null, m, show, 1 - c / 0.6);
            live(m && m.rho != null ? `photo ${show + 1} sliding into line · fine-tuned to ρ = ${m.rho.toFixed(3)} with photo ${m.against + 1}` : `photo ${show + 1} sliding into line · lined up from its landmarks`);
          } else live(`${n} photos in line with photo ${al.ref + 1}`);
          if (al.deckMag > 1 && c < 0.5) label(g, `misalignment ×${al.deckMag}`, A.x + 4, A.y + A.h - 6, { size: 10, color: C.amber, alpha: 1 - 2 * c, bg: 'rgba(11,17,16,.7)' });
        },
        dial(rho, m, i, a) {
          const A = area(), R = 30, cx = A.x + A.w - R - 14, cy = A.y + R + 12, ang = v => Math.PI + clamp01(v) * Math.PI;
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.globalAlpha *= a;
          g.fillStyle = 'rgba(11,17,16,.82)'; roundRect(g, cx - R - 10, cy - R - 10, 2 * R + 20, R + 40, 8); g.fill();
          g.lineWidth = 5; g.strokeStyle = 'rgba(143,163,154,.25)'; g.beginPath(); g.arc(cx, cy, R, Math.PI, 2 * Math.PI); g.stroke();
          const v = rho == null ? 0 : rho;
          if (rho != null) { g.strokeStyle = C.accent; g.beginPath(); g.arc(cx, cy, R, Math.PI, ang(v)); g.stroke(); }
          g.lineWidth = 2; g.strokeStyle = rho == null ? C.muted : C.amber; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(ang(v)) * (R - 4), cy + Math.sin(ang(v)) * (R - 4)); g.stroke();
          g.fillStyle = C.amber; g.beginPath(); g.arc(cx, cy, 2.5, 0, 6.283); g.fill(); g.lineWidth = 1;
          label(g, rho == null ? 'no fine-tune' : `ρ ${v.toFixed(2)}`, cx, cy + 14, { size: rho == null ? 9 : 11, align: 'center', color: C.ink, weight: 600 });
          label(g, m ? `${i + 1} ↔ ${m.against + 1}` : `photo ${i + 1}`, cx, cy + 25, { size: 8.5, align: 'center', color: C.muted });
          g.restore();
        },
        /** the closing beat: every outline where its photo landed, your hand's path through the
            burst, and the lean-in (how much bigger the spider got in frame) */
        outlines(t3, now) {
          const al = this.prep(), ref = al.ref, W = al.W, H = al.H, f = this.frame(), X = f.X, Y = f.Y;
          g.save(); g.globalAlpha *= 0.45 * (reduced ? 1 : ease(t3 / 500)); g.fillStyle = C.bg; g.fillRect(X(0), Y(0), W * f.s, H * f.s); g.restore();
          const n = al.Hs.length, I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
          // already in line (the deck did that); replayed every few seconds after a while, so it never sits still
          const replay = t3 > 7000, tt = replay ? (t3 - 7000) % 6000 + 400 : 0;
          if (replay ? tt < 3800 : t3 < 2000) busy(60, now);
          al.Hs.forEach((h, i) => {
            if (!h) return;
            const k = !replay || reduced ? 1 : ease((tt - i * 180) / 1400), hh = h.map((v, j) => lerp(I[j], v, k));
            g.strokeStyle = css(DEPTH, orderPos(i), 0.9); g.lineWidth = i === ref ? 2 : 1.2;
            g.beginPath(); [[0, 0], [W, 0], [W, H], [0, H]].forEach(([x, y], j) => { const [u, v] = applyH(hh, x, y); j ? g.lineTo(X(u), Y(v)) : g.moveTo(X(u), Y(v)); }); g.closePath(); g.stroke();
          });
          g.lineWidth = 1;
          // the hand's path: where each photo's centre landed, in the order they were taken,
          // stretched about the reference's centre so a few pixels of drift can be seen
          const raw = al.Hs.map(h => h ? applyH(h, W / 2, H / 2) : null);
          let drift = 0; raw.forEach(c => { if (c) drift = Math.max(drift, Math.hypot(c[0] - W / 2, c[1] - H / 2)); });
          const mag = drift > 0 ? Math.max(1, Math.min(12, Math.round(0.22 * Math.min(W, H) / drift))) : 1;
          const pk = reduced ? 1 : replay ? ease((tt - 1800) / 1800) : ease(t3 / 1800), cs = raw.map(c => c ? [W / 2 + (c[0] - W / 2) * mag, H / 2 + (c[1] - H / 2) * mag] : null);
          g.setLineDash([3, 4]); g.strokeStyle = C.amber; g.beginPath();
          let started = false; const upto = pk * (n - 1);
          cs.forEach((c, i) => { if (!c || i > upto + 1e-6) return; started ? g.lineTo(X(c[0]), Y(c[1])) : (g.moveTo(X(c[0]), Y(c[1])), started = true); });
          g.stroke(); g.setLineDash([]);
          cs.forEach((c, i) => { if (!c || i > upto) return; g.fillStyle = C.amber; g.beginPath(); g.arc(X(c[0]), Y(c[1]), 2.5, 0, 6.283); g.fill(); if (n <= 12 || i % 3 === 0) label(g, String(i + 1), X(c[0]) + 4, Y(c[1]) - 3, { size: 9, color: C.amber }); });
          const A = area();
          if (mag > 1 && pk > 0) label(g, `path ×${mag}`, A.x + A.w - 6, A.y + 16, { size: 10, align: 'right', bg: 'rgba(11,17,16,.7)', color: C.amber });
          this.lean(reduced ? 1 : ease((t3 - 900) / 700));
          live(`${n} photos lined up on photo ${ref + 1} · the hand drifted up to ${fmt(drift)} px` + (Math.abs(al.grow) >= 0.5 ? ` · the spider ${al.grow > 0 ? 'grew' : 'shrank'} ${Math.abs(al.grow).toFixed(1)}% in frame` : ''));
        },
        /** the lean-in chart: how big the spider is in each photo, against the reference, in the order taken */
        lean(a) {
          const al = S.aligned, pts = al.mag.map((m, i) => m ? [i, m] : null).filter(Boolean); if (pts.length < 3 || a <= 0) return;
          const A = area(), w = Math.min(124, A.w * 0.36), h = 38, x = A.x + 10, y = A.y + A.h - h - 26;
          const lo = Math.min(...pts.map(p => p[1])), hi = Math.max(...pts.map(p => p[1])), span = Math.max(hi - lo, 0.004), i0 = pts[0][0], i1 = pts[pts.length - 1][0];
          const X = i => x + (i - i0) / Math.max(1, i1 - i0) * w, Y = m => y + h - (m - (lo + hi) / 2 + span / 2) / span * h;
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.globalAlpha *= a;
          g.fillStyle = 'rgba(11,17,16,.8)'; roundRect(g, x - 6, y - 16, w + 12, h + 38, 6); g.fill();
          label(g, 'spider size in frame', x, y - 5, { size: 8.5, color: C.muted });
          g.strokeStyle = C.accent; g.lineWidth = 1.3; g.beginPath(); pts.forEach(([i, m], k) => k ? g.lineTo(X(i), Y(m)) : g.moveTo(X(i), Y(m))); g.stroke(); g.lineWidth = 1;
          g.fillStyle = C.amber; pts.forEach(([i, m]) => { g.beginPath(); g.arc(X(i), Y(m), 1.8, 0, 6.283); g.fill(); });
          const gr = al.grow;
          label(g, Math.abs(gr) < 0.5 ? 'steady: no lean' : `${gr > 0 ? '+' : '−'}${Math.abs(gr).toFixed(1)}% · ${gr > 0 ? 'you leaned in' : 'you drifted back'}`, x, y + h + 14, { size: 9.5, color: C.amber });
          g.restore();
        }
      },

      flow: {
        layout(t, now) {
          const A = area(), list = S.flows, ids = seq(), stripH = Math.min(30, A.h * 0.1);
          const per = clamp(NOM('flow') / Math.max(1, Math.min(list.length, 3)), 3600, 5000);
          const k = Math.floor(t / per) % list.length, f = list[k];
          S.flowCur = f; S.flowK = k; S.flowLt = t % per;
          const main = { x: A.x, y: A.y, w: A.w, h: A.h - stripH - 14 };
          filmstrip(ids, [f.cur], stripH, 0.4);
          S.flowMix = swap('w' + k, now); S.flowMain = main;
          S.camT = { z: 1.02 };
        },
        draw() {
          const f = S.flowCur, k = S.flowK, lt = S.flowLt; if (!f) return;
          if (!reduced && lt > (S.brisk ? 0 : 1300)) busy(60);             // the particles are always moving (the flicker before them needs no fast frames)
          const fr = j => fit(S.photos[j].w, S.photos[j].h, S.flowMain), r = fr(f.cur), mix = S.flowMix, FL = S.brisk ? 0 : 1300;
          if (S.mainPrev && S.mainPrev[0] === 'w' && mix < 1) { const pf = S.flows[+S.mainPrev.slice(1)]; if (pf) photoIn(pf.cur, fr(pf.cur), 1 - mix); }
          ring([f.cur]);
          if (lt < FL && S.aligned && S.photos[S.aligned.ref]) { this.flicker(f, lt, r, mix); return; }
          photoIn(f.cur, r, mix);
          g.save(); g.globalAlpha *= mix; this.over(f, k, lt - FL, r); this.glow(f, lt - FL, r); g.restore();
        },
        /** the lined-up photo and the reference in turn, and the glow where they still disagree */
        flicker(f, lt, r, mix) {
          const al = SCENE.aligned.prep(), ref = al.ref, on = reduced ? 0 : Math.floor(lt / 300) % 2;
          const R = [r.w / f.W, 0, r.x, 0, r.h / f.H, r.y];
          g.save(); g.globalAlpha *= mix;
          if (on || !al.aff[f.cur]) photoIn(ref, r, 1);
          else { g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip(); g.fillStyle = C.bg; g.fillRect(r.x, r.y, r.w, r.h); g.restore(); const M = affMul(R, al.aff[f.cur]); g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip(); drawAff(f.cur, M, 1, null, true); g.restore(); }
          if (f.disGc) { g.save(); g.globalAlpha *= 0.9 * (reduced ? 1 : ease((lt - 250) / 600)); g.drawImage(f.disGc, r.x, r.y, r.w, r.h); g.restore(); }
          label(g, on ? 'reference' : `photo ${f.cur + 1}, lined up`, r.x + 6, r.y + 16, { size: 11, bg: 'rgba(11,17,16,.7)', color: on ? C.muted : C.ink });
          g.restore();
          live(`photo ${f.cur + 1} ⇄ reference · glow = where they still disagree`);
        },
        /** the disagreement glow fading to what's left after the correction */
        glow(f, lt, r) {
          if (!f.disGc) return;
          const k = reduced ? 1 : ease((lt - 300) / 1500), after = f.accepted && f.disFc ? f.disFc : null;
          g.save(); g.globalCompositeOperation = 'lighter';
          g.globalAlpha *= 0.55 * (after ? 1 - k : 1); g.drawImage(f.disGc, r.x, r.y, r.w, r.h);
          if (after) { g.globalAlpha = g.globalAlpha / Math.max(1e-3, 1 - k) * k; g.drawImage(after, r.x, r.y, r.w, r.h); }
          g.restore();
        },
        over(f, k, lt, r) {
          g.save(); g.globalAlpha *= 0.5; g.fillStyle = C.bg; g.fillRect(r.x, r.y, r.w, r.h); g.restore();
          if (f.trustCanvas) { g.save(); g.globalAlpha *= reduced ? 1 : ease(lt / 800); g.drawImage(f.trustCanvas, r.x, r.y, r.w, r.h); g.restore(); }
          void k;
          const G = f.grid; if (!G) return;
          let max = 0; for (let q = 0; q < G.u.length; q++) max = Math.max(max, Math.hypot(G.u[q], G.v[q]));
          // exaggerated so it can be seen: the largest shift is drawn as 6% of the frame's width.
          // disp: working-size pixels -> exaggerated on-screen pixels
          const gain = max > 1e-6 ? 0.06 * f.W / max : 0, disp = gain * r.w / f.W, cw = r.w / G.gw, ch = r.h / G.gh;
          const field = (x, y) => {                          // bilinear, x and y in grid cells
            const gx = Math.max(0, Math.min(G.gw - 1.001, x - 0.5)), gy = Math.max(0, Math.min(G.gh - 1.001, y - 0.5));
            const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0, at = (a, b) => (b * G.gw + a);
            const i00 = at(x0, y0), i10 = at(Math.min(G.gw - 1, x0 + 1), y0), i01 = at(x0, Math.min(G.gh - 1, y0 + 1)), i11 = at(Math.min(G.gw - 1, x0 + 1), Math.min(G.gh - 1, y0 + 1));
            return [lerp(lerp(G.u[i00], G.u[i10], fx), lerp(G.u[i01], G.u[i11], fx), fy), lerp(lerp(G.v[i00], G.v[i10], fx), lerp(G.v[i01], G.v[i11], fx), fy)];
          };
          if (!reduced) {
            // particles drifting along the (exaggerated) flow, leaving trails. The trail layer is
            // kept at 1x (it's soft anyway) and the strokes are batched by colour: a few paths a frame
            const tw = Math.max(1, Math.round(r.w)), th = Math.max(1, Math.round(r.h));
            if (!S.trail || S.flowShown !== k || Math.abs(S.trail.width - tw) > 4) {
              S.trail = canvasOf(tw, th); S.flowShown = k;
              S.particles = [...Array(200)].map(() => ({ x: Math.random() * G.gw, y: Math.random() * G.gh, life: Math.random() * 60 }));
            }
            const tg = S.trail.getContext('2d'), sx = S.trail.width / G.gw, sy = S.trail.height / G.gh;
            tg.globalCompositeOperation = 'destination-out'; tg.fillStyle = 'rgba(0,0,0,.08)'; tg.fillRect(0, 0, S.trail.width, S.trail.height); tg.globalCompositeOperation = 'source-over';
            tg.lineWidth = 1.3;
            const buckets = new Map();                    // hue (12 steps) x speed (3 steps) -> segments
            for (const q of S.particles) {
              const [u, v] = field(q.x, q.y), sp = Math.hypot(u, v) / (max || 1);
              const nx = q.x + u * disp / cw * 0.045, ny = q.y + v * disp / ch * 0.045;
              const key = (Math.round((Math.atan2(v, u) / 6.283 + 0.5) * 12) % 12) * 3 + Math.min(2, Math.floor(sp * 3));
              let seg = buckets.get(key); if (!seg) buckets.set(key, seg = []);
              seg.push(q.x * sx, q.y * sy, nx * sx, ny * sy);
              q.x = nx; q.y = ny; q.life--;
              if (q.life < 0 || q.x < 0 || q.y < 0 || q.x > G.gw || q.y > G.gh || sp < 0.02 && Math.random() < 0.05) { q.x = Math.random() * G.gw; q.y = Math.random() * G.gh; q.life = 40 + Math.random() * 40; }
            }
            for (const [key, seg] of buckets) {
              const hue = Math.floor(key / 3) * 30, spd = (key % 3 + 0.5) / 3;
              tg.strokeStyle = `hsla(${hue},85%,${55 + 15 * spd}%,${0.25 + 0.7 * spd})`;
              tg.beginPath(); for (let j = 0; j < seg.length; j += 4) { tg.moveTo(seg[j], seg[j + 1]); tg.lineTo(seg[j + 2], seg[j + 3]); } tg.stroke();
            }
            g.drawImage(S.trail, r.x, r.y, r.w, r.h);
          }
          // the field itself as small arrows on a coarser grid
          g.strokeStyle = 'rgba(230,236,232,.55)'; g.lineWidth = 1; g.beginPath();
          for (let y = 0; y < G.gh; y += 2) for (let x = 0; x < G.gw; x += 2) {
            const q = y * G.gw + x, u = G.u[q] * disp, v = G.v[q] * disp;
            const cx = r.x + (x + 0.5) * cw, cy = r.y + (y + 0.5) * ch, ex = cx + u, ey = cy + v;
            if (Math.hypot(ex - cx, ey - cy) < 1.5) continue;
            g.moveTo(cx, cy); g.lineTo(ex, ey);
          }
          g.stroke();
          const ex = Math.round(gain);
          label(g, `photo ${f.cur + 1} vs reference`, r.x + 6, r.y + 16, { size: 11, bg: 'rgba(11,17,16,.7)' });
          if (ex > 1) label(g, `shifts ×${ex}`, r.x + r.w - 6, r.y + 16, { size: 10, align: 'right', bg: 'rgba(11,17,16,.7)', color: C.amber });
          live(`photo ${f.cur + 1}: largest shift ${max.toFixed(1)} px · ` + (f.accepted ? `corrected ${Math.max(1, Math.round(f.share * 100))}% (match ${f.nccG.toFixed(3)} → ${f.nccF.toFixed(3)})` : 'no correction needed'));
        }
      },

      ghosts: {
        left() { return S.box && S.box.left ? S.box.left : S.ghosts.left; },
        peelAt() { return 1300 + S.ghosts.list.length * 120; },
        layout(t) {
          const A = area(), ids = S.photos.map((p, i) => p ? i : -1).filter(i => i >= 0), n = ids.length; if (!n) return;
          const cols = n <= 4 ? n : n <= 9 ? 3 : n <= 16 ? 4 : n <= 25 ? 5 : 6, rows = Math.ceil(n / cols);
          const p0 = S.photos[ids[0]], asp = p0.w / p0.h, gap = 8, labH = 14;
          const cw = Math.min((A.w - (cols - 1) * gap) / cols, ((A.h - 8) / rows - labH - gap) * asp), ch = cw / asp;
          const x0 = A.x + (A.w - cols * cw - (cols - 1) * gap) / 2, y0 = A.y + 4 + Math.max(0, (A.h - 8 - rows * (ch + labH + gap)) / 2);
          const left = this.left(), T0 = this.peelAt();
          S.ghostRects = {};
          ids.forEach((i, k) => {
            const r = { x: x0 + (k % cols) * (cw + gap), y: y0 + Math.floor(k / cols) * (ch + labH + gap), w: cw, h: ch };
            S.ghostRects[i] = r;
            const L = left.findIndex(l => l.i === i);
            // a photo left out peels off the grid, leaving its reason behind
            if (L >= 0 && t > T0 + L * 1100) place(i, { x: r.x + cw * 0.15, y: r.y + A.h * 0.45, w: r.w, h: r.h }, { a: 0, rot: (k % 2 ? 1 : -1) * 0.6, z: 3 });
            else place(i, r, { z: 1 });
          });
          S.camT = { z: 1, still: true };
        },
        draw(t, now) {
          const G = S.ghosts, by = new Map(G.list.map(o => [o.i, o])), left = this.left(), T0 = this.peelAt(), need = G.need;
          if (t < T0 + left.length * 1100 + 800) busy(60, now);
          let shown = null;
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          for (const [is, r] of Object.entries(S.ghostRects || {})) {
            const i = +is, o = by.get(i), sp = sprite(i), k = reduced ? 1 : ease((t - 500 - i * 120) / 600);
            const L = left.findIndex(l => l.i === i), peeled = L >= 0 && t > T0 + L * 1100;
            if (o && k > 0 && sp.a > 0.03) {
              g.save(); g.globalAlpha = k * sp.a;
              if (Math.abs(sp.rot) > 0.002) { g.translate(sp.x + sp.w / 2, sp.y + sp.h / 2); g.rotate(sp.rot); g.translate(-sp.x - sp.w / 2, -sp.y - sp.h / 2); }
              g.drawImage(o.canvas, sp.x, sp.y, sp.w, sp.h); g.restore();
            }
            if (peeled) {
              const a = reduced ? 1 : ease((t - T0 - L * 1100 - 300) / 500);
              g.save(); g.globalAlpha = a; g.setLineDash([3, 3]); g.strokeStyle = 'rgba(255,93,143,.6)'; g.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1); g.setLineDash([]); g.restore();
              label(g, `photo ${i + 1} left out`, r.x + 4, r.y + 12, { size: 9, color: C.warn, alpha: a, weight: 600 });
              wrapLabel(left[L].why, r.x + 4, r.y + 25, r.w - 8, { size: 8.5, color: C.ink, alpha: a });
              if (!shown || L > left.indexOf(shown)) shown = left[L];   // the latest to go
            } else if (k > 0.5) {
              const txt = i === G.ref ? 'reference' : o && o.sm != null ? `photo ${i + 1} · agrees ${o.sm.toFixed(2)}` : `photo ${i + 1}`;
              label(g, txt, r.x + r.w / 2, r.y + r.h + 11, { size: 8.5, align: 'center', color: o && o.sm != null && o.sm < need ? C.warn : C.muted, alpha: k });
            }
          }
          g.restore();
          const n = Object.keys(S.ghostRects || {}).length;
          if (shown) live(`photo ${shown.i + 1} left out: ${shown.why}`);
          else live(left.length && t > T0 - 600 ? `checking which photos to leave out…` : `red = not used there · a photo needs ${need} agreement where sharp`);
          if (!left.length && t > T0) live(`all ${n} photos agree well enough to use · red = not used there`);
        }
      },

      winners: {
        layout(t) {
          const A = area(), wn = S.winners, n = wn.order.length, thumbH = Math.min(34, A.h * 0.11), legendH = thumbH + 30;
          const r = fit(wn.w, wn.h, { x: A.x, y: A.y, w: A.w, h: A.h - legendH - 4 });
          S.winRect = r; S.winLegendY = A.y + A.h - legendH + thumbH + 6;
          // each photo sits above its colour in the legend; the one being shown rises
          const left = new Set(wn.left.map(l => l.i)), cw = A.w / n;
          const settled = t > 2200 && t < this.TR - 300, focus = settled ? wn.used[Math.floor((t - 2200) / 1400) % wn.used.length] : -1;
          if (focus !== S.winFocus) busy(700);
          S.winFocus = focus;
          wn.order.forEach((ph, j) => {
            if (!S.photos[ph]) return;
            const p = S.photos[ph], box = fit(p.w, p.h, { x: A.x + j * cw + 1, y: S.winLegendY - thumbH - 4, w: cw - 2, h: thumbH });
            if (ph === focus) { box.y -= 6; }
            place(ph, box, { a: left.has(ph) ? 0.3 : 1, z: ph === focus ? 2 : 0 });
          });
          S.camT = { z: 1, still: true };
        },
        get TR() { return S.brisk ? 3400 : 5600; },        // when the vote rises into a relief
        draw(t, now) {
          const A = area(), wn = S.winners, r = S.winRect, n = wn.order.length;
          if (t >= this.TR) { this.relief(t - this.TR, now, r); this.legend(A, wn, n, -1); return; }
          // revealed from the centre outwards
          const k = reduced ? 1 : ease(t / 1600), rad = k * Math.hypot(r.w, r.h) / 2;
          g.save(); g.beginPath(); g.arc(r.x + r.w / 2, r.y + r.h / 2, Math.max(0.1, rad), 0, 6.283); g.clip();
          g.imageSmoothingEnabled = false;
          const focus = S.winFocus;
          if (focus >= 0) {
            // once settled: one photo at a time lights up where it won the vote
            g.globalAlpha *= 0.35; g.drawImage(wn.canvas, r.x, r.y, r.w, r.h); g.globalAlpha /= 0.35;
            g.drawImage(winMask(focus), r.x, r.y, r.w, r.h);
          } else g.drawImage(wn.canvas, r.x, r.y, r.w, r.h);
          g.imageSmoothingEnabled = true; g.restore();
          this.legend(A, wn, n, focus);
          wn.left.slice(0, 3).forEach((l, j) => label(g, `photo ${l.i + 1} left out: ${l.why}`, r.x + 6, r.y + 16 + j * 15, { size: 10, bg: 'rgba(11,17,16,.75)', color: C.warn }));
          if (focus >= 0) {
            const share = winShare(focus);
            live(`photo ${focus + 1} is the sharpest across ${share < 1 ? share.toFixed(1) : Math.round(share)}% of what's in focus`);
          } else live(`using ${wn.used.length} of ${n} photos · colour = which photo is sharpest there`);
        },
        /** the colour of each photo in focus order; left-out photos struck through */
        legend(A, wn, n, focus) {
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          const ly = S.winLegendY, cw = A.w / n, left = new Set(wn.left.map(l => l.i));
          wn.order.forEach((ph, j) => {
            g.fillStyle = css(DEPTH, n > 1 ? j / (n - 1) : 0, left.has(ph) ? 0.25 : 1); g.fillRect(A.x + j * cw, ly, Math.ceil(cw), 6);
            if (ph === focus) { g.strokeStyle = C.ink; g.lineWidth = 1.5; g.strokeRect(A.x + j * cw + 0.5, ly - 0.5, cw - 1, 7); g.lineWidth = 1; }
            if (n <= 16 || j % Math.ceil(n / 12) === 0 || ph === focus) label(g, String(ph + 1), A.x + j * cw + cw / 2, ly + 17, { size: 9, align: 'center', color: left.has(ph) ? C.warn : ph === focus ? C.ink : C.muted });
          });
          g.restore();
        },
        /** the vote as a height map: which photo won each spot, in focus order, made smooth, with
            the reference photo's colours on it and light from the upper left (worked out once) */
        reliefPrep(r) {
          const wn = S.winners; if (wn.rel) return wn.rel;
          const w = wn.w, h = wn.h, N = w * h, o = wn.order;
          // which end of the focus order is near: a first guess, the end taken first (leaning in, the
          // nearest parts come into focus first); checked against the frame's edges below
          const nearFirst = o.length < 2 || o[0] <= o[o.length - 1];
          // each spot's height and how sure it is (its focus energy); spots that didn't vote, or barely,
          // take the height of the sure ones around them
          let H = new Float32Array(N), Wt = new Float32Array(N); const ok = new Uint8Array(N).fill(1);
          for (let q = 0; q < N; q++) { const b = wn.best[q]; if (b !== 255 && wn.pos.has(b)) { const p = wn.pos.get(b); H[q] = nearFirst ? 1 - p : p; Wt[q] = 0.05 + wn.val[q] / 255; } }
          const box = (A, r) => {                            // a box sum, rows then columns
            const T = new Float32Array(N), O = new Float32Array(N);
            for (let y = 0; y < h; y++) { let acc = 0; for (let x = -r; x < w; x++) { if (x + r < w) acc += A[y * w + x + r]; if (x - r - 1 >= 0) acc -= A[y * w + x - r - 1]; if (x >= 0) T[y * w + x] = acc; } }
            for (let x = 0; x < w; x++) { let acc = 0; for (let y = -r; y < h; y++) { if (y + r < h) acc += T[(y + r) * w + x]; if (y - r - 1 >= 0) acc -= T[(y - r - 1) * w + x]; if (y >= 0) O[y * w + x] = acc; } }
            return O;
          };
          const r0 = Math.max(2, Math.round(Math.max(w, h) / 60));
          for (let pass = 0; pass < 3; pass++) {
            const HW = H.map((v, q) => v * Wt[q]), sH = box(HW, r0), sW = box(Wt, r0);
            H = H.map((v, q) => sW[q] > 1e-6 ? sH[q] / sW[q] : v); Wt = sW.map(v => v / ((2 * r0 + 1) ** 2));
          }
          let lo = Infinity, hi = -Infinity; for (let q = 0; q < N; q++) { lo = Math.min(lo, H[q]); hi = Math.max(hi, H[q]); }
          if (hi > lo) for (let q = 0; q < N; q++) H[q] = (H[q] - lo) / (hi - lo);
          // the subject is nearer than what's around it: if the frame's edges stand higher than its
          // middle, the guess about which end of the focus order is near was wrong, so turn it over
          let eS = 0, eN = 0, mS = 0, mN = 0;
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const u = Math.min(x, w - 1 - x) / w, v = Math.min(y, h - 1 - y) / h;
            if (u < 0.12 || v < 0.12) { eS += H[y * w + x]; eN++; } else if (u > 0.3 && v > 0.3) { mS += H[y * w + x]; mN++; }
          }
          if (eN && mN && eS / eN > mS / mN) for (let q = 0; q < N; q++) H[q] = 1 - H[q];
          const ref = S.aligned ? S.aligned.ref : wn.used[0], P = S.photos[ref] || S.photos.find(Boolean), D = P.thumb.getContext('2d').getImageData(0, 0, P.w, P.h).data;
          const col = new Uint8ClampedArray(N * 3), vcol = new Uint8ClampedArray(N * 3);
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const q = y * w + x; if (!ok[q]) continue;
            const px = Math.min(P.w - 1, Math.floor((x + 0.5) * P.w / w)), py = Math.min(P.h - 1, Math.floor((y + 0.5) * P.h / h)), d = (py * P.w + px) * 4;
            const hx = (H[Math.min(N - 1, q + 1)] - H[Math.max(0, q - 1)]) * w * 0.05, hy = (H[Math.min(N - 1, q + w)] - H[Math.max(0, q - w)]) * h * 0.05;
            const shade = clamp(0.85 - 0.9 * hx - 1.1 * hy, 0.45, 1.35);
            for (let c = 0; c < 3; c++) col[3 * q + c] = D[d + c] * shade + 12;
            if (wn.best[q] === 255) { vcol[3 * q] = 14; vcol[3 * q + 1] = 20; vcol[3 * q + 2] = 19; continue; }
            const k = Math.round(wn.pos.get(wn.best[q]) * 255) * 3, l = 0.35 + 0.65 * wn.val[q] / 255;
            for (let c = 0; c < 3; c++) vcol[3 * q + c] = DEPTH[k + c] * l;
          }
          const ow = Math.max(60, Math.round(r.w * 1.25)), oh = Math.max(60, Math.round(r.h * 1.25)), cv = canvasOf(ow, oh), cg = cv.getContext('2d'), im = cg.createImageData(ow, oh);
          return (wn.rel = { H, ok, col, vcol, cv, cg, im, U: new Uint32Array(im.data.buffer), Z: new Float32Array(ow * oh), ow, oh });
        },
        /** the relief, as a point cloud with a depth buffer: it rises out of the flat vote map,
            takes on your spider's colours and rocks slowly */
        relief(lt, now, r) {
          const wn = S.winners, R = this.reliefPrep(r), w = wn.w, h = wn.h, ow = R.ow, oh = R.oh, U = R.U, Z = R.Z;
          if (!reduced) busy(60, now);
          const rise = reduced ? 1 : ease(lt / 2200), drape = reduced ? 1 : ease((lt - 700) / 1600);
          const rock = reduced ? 0 : Math.sin(Math.max(0, lt - 2000) / 7000 * 6.283) * 0.4 * ease((lt - 2000) / 1500);
          const pitch = 0.82 * rise, cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(rock), sy = Math.sin(rock);
          const k = Math.min(ow / w, oh / h) * lerp(1, 0.86, rise), zs = 0.22 * Math.max(w, h) * rise, sz = Math.ceil(k) + 1, off = zs * sp * k * 0.5;
          U.fill(0); Z.fill(-1e9);
          const H = R.H, ok = R.ok, col = R.col, vcol = R.vcol;
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const q = y * w + x; if (!ok[q]) continue;
            const X = x - w / 2, Y = y - h / 2, z = H[q] * zs, Xr = X * cy - Y * sy, Yr = X * sy + Y * cy;
            const sx = Math.round(ow / 2 + Xr * k), syy = Math.round(oh / 2 + (Yr * cp - z * sp) * k + off), d = Yr * sp + z * cp;
            const cr = vcol[3 * q] + (col[3 * q] - vcol[3 * q]) * drape, cg2 = vcol[3 * q + 1] + (col[3 * q + 1] - vcol[3 * q + 1]) * drape, cb = vcol[3 * q + 2] + (col[3 * q + 2] - vcol[3 * q + 2]) * drape;
            const px = 0xff000000 | (cb << 16) | (cg2 << 8) | cr;
            for (let dy = 0; dy < sz; dy++) { const yy = syy + dy; if (yy < 0 || yy >= oh) continue; for (let dx = 0; dx < sz; dx++) { const xx = sx + dx; if (xx < 0 || xx >= ow) continue; const pi = yy * ow + xx; if (d > Z[pi]) { Z[pi] = d; U[pi] = px; } } }
          }
          R.cg.putImageData(R.im, 0, 0);
          g.drawImage(R.cv, r.x, r.y, r.w, r.h);
          if (rise > 0.5) label(g, 'a rough 3D model from focus alone', r.x + r.w / 2, r.y + 14, { size: 10, align: 'center', color: C.muted, alpha: (rise - 0.5) * 2 });
          live(`height = focus order · your spider's colours on top`);
        }
      },

      merge: {
        get T1() { return S.brisk ? 2600 : 4600; },        // the band grid gives way to the merged rows
        grid() {
          const A = area(), re = blendRe(), p0 = S.photos[re.ids[0]], asp = p0.w / p0.h, headW = 44, gap = 5, cols = 5, rows = re.ids.length + 1;
          const tw = Math.min((A.w - headW - 6 - (cols - 1) * gap) / cols, ((A.h - 70) / rows - 9) * asp), th = tw / asp;
          return { A, re, headW, gap, tw, th, x0: A.x + headW + 6, y0: A.y + 18, rowH: th + 9 };
        },
        layout(t) {
          const A = area();
          if (t < this.T1) {
            // three photos to the heads of the grid's rows; the rest step aside
            const G = this.grid();
            for (const i of seq()) { const k = G.re.ids.indexOf(i); if (k >= 0) place(i, fit(S.photos[i].w, S.photos[i].h, { x: A.x, y: G.y0 + k * G.rowH, w: G.headW, h: G.th }), { z: 1, a: 1 - ease((t - this.T1 + 500) / 500) }); else place(i, R(i), { a: 0 }); }
          } else {
            // the photos go into the merge: they shrink into the middle of the frame and fade
            const c = { x: A.x + A.w / 2 - 8, y: A.y + A.h / 2 - 6, w: 16, h: 12 };
            for (const i of seq()) place(i, c, { a: 0 });
          }
          S.camT = { z: 1, still: true };
        },
        draw(t, now) {
          const A = area(), T1 = this.T1;
          if (t < T1 + 500) { g.save(); g.globalAlpha *= 1 - ease((t - T1) / 500); this.bands(t, now); g.restore(); }
          if (t > T1) { g.save(); g.globalAlpha *= reduced ? 1 : ease((t - T1) / 500); this.rows(t, now, A); g.restore(); }
        },
        /** the band grid: rows = three of your photos and their blend, columns = detail bands to coarse */
        bands(t, now) {
          const G = this.grid(), re = G.re, n = re.ids.length, names = ['L0 fine', 'L1', 'L2', 'G coarse', '= result'];
          busy(60, now);
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0);
          names.forEach((nm, c) => label(g, nm, G.x0 + c * (G.tw + G.gap) + G.tw / 2, G.y0 - 5, { size: 8.5, align: 'center', color: C.muted }));
          const col = reduced ? 9 : Math.floor((t - 600) / 650);  // the blend fills in a band at a time
          for (let r = 0; r <= n; r++) for (let c = 0; c < 5; c++) {
            const x = G.x0 + c * (G.tw + G.gap), y = G.y0 + r * G.rowH, blendRow = r === n;
            let img = null;
            if (!blendRow && c < 4) img = re.cells[r][c];
            if (blendRow && c < 4 && col >= c) img = re.blend[c];
            if (blendRow && c === 4 && col >= 4) img = re.result;
            if (!blendRow && c === 4) continue;
            g.strokeStyle = blendRow ? (col === c ? C.amber : 'rgba(255,179,92,.35)') : C.grid; g.strokeRect(x - 0.5, y - 0.5, G.tw + 1, G.th + 1);
            if (!img) continue;
            const a = blendRow ? (reduced ? 1 : ease((t - 600 - c * 650) / 400)) : (reduced ? 1 : ease((t - 200) / 400));
            g.save(); g.globalAlpha *= a; g.imageSmoothingEnabled = c > 0 && c < 4 ? false : true; g.drawImage(img, x, y, G.tw, G.th);
            if (blendRow && c < 3) g.drawImage(re.tints[c], x, y, G.tw, G.th);
            g.restore();
          }
          // the row heads: each photo's colour (focus order), and the blend
          re.ids.forEach((ph, r) => { g.fillStyle = css(DEPTH, orderPos(ph)); g.fillRect(G.x0 - 4, G.y0 + r * G.rowH, 2, G.th); });
          label(g, 'blend', G.x0 - 8, G.y0 + n * G.rowH + G.th / 2 + 3, { size: 9, align: 'right', color: C.amber, weight: 600 });
          const ty = G.y0 + (n + 1) * G.rowH + 6, A = G.A;
          wrapLabel('Fine bands: every spot takes the photo with the most detail there (tint = which photo). Broad shading: averaged, weighted by sharpness.', A.x, ty, A.w, { size: 9, color: C.ink });
          label(g, `re-enacted on ${n} of your photos at preview size`, A.x, ty + 40, { size: 8.5, color: C.muted });
          g.restore();
          live(col < 0 ? 'each photo split into bands of detail' : col < 4 ? `blending band ${['L0', 'L1', 'L2', 'G'][col]}` : 'the bands added back up: one picture');
        },
        /** the real merged rows landing (then the finished, cropped stack), under the blend's bands */
        rows(t, now, A) {
          const bx = S.box, W = bx ? bx.W : (S.strips[0] && S.strips[0].W), H = bx ? bx.H : (S.strips[0] && S.strips[0].H);
          const pyrH = Math.min(52, A.h * 0.18), main = { x: A.x, y: A.y + pyrH + 8, w: A.w, h: A.h - pyrH - 8 };
          // the blend's bands across the top, the one in the light changing
          const re = blendRe(), tiles = [...re.blend, re.result], L = tiles.length, tw = (A.w - (L - 1) * 6) / L, hl = Math.floor(now / 900) % L;
          tiles.forEach((c, i) => {
            const rr = fit(c.width, c.height, { x: A.x + i * (tw + 6), y: A.y, w: tw, h: pyrH - 12 });
            g.imageSmoothingEnabled = i === 0 || i === L - 1; g.drawImage(c, rr.x, rr.y, rr.w, rr.h); g.imageSmoothingEnabled = true;
            g.strokeStyle = i === hl ? C.accent : C.grid; g.strokeRect(rr.x - 0.5, rr.y - 0.5, rr.w + 1, rr.h + 1);
            label(g, ['L0', 'L1', 'L2', 'G', '='][i] || '', rr.x + rr.w / 2, A.y + pyrH, { size: 9, align: 'center', color: i === hl ? C.accent : C.muted });
          });
          if (!W) { live('measuring texture and noise before merging'); return; }
          const fin = finalCanvas(now);
          if (fin && S.rep) {
            const r = fit(fin.c.width, fin.c.height, main), q = reduced ? 1 : clamp01((t - this.T1 - 400) / Math.max(1500, SCENES[MERGE].nominal - this.T1 - 2200)), b = bx.box, wn = S.winners;
            if (wn) { g.save(); g.globalAlpha *= 0.45; g.imageSmoothingEnabled = false; g.drawImage(wn.canvas, b.x / W * wn.w, b.y / H * wn.h, b.w / W * wn.w, b.h / H * wn.h, r.x, r.y, r.w, r.h); g.imageSmoothingEnabled = true; g.restore(); }
            g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h * q); g.clip(); g.drawImage(fin.c, r.x, r.y, r.w, r.h); g.restore();
            if (q < 1) {
              busy(60, now);
              const yy = r.y + q * r.h, pulse = 0.5 + 0.5 * Math.sin(now / 260), gr = g.createLinearGradient(0, yy, 0, yy + 18);
              gr.addColorStop(0, `rgba(79,194,185,${0.5 + 0.4 * pulse})`); gr.addColorStop(1, 'rgba(79,194,185,0)'); g.fillStyle = gr; g.fillRect(r.x, yy, r.w, 18);
            }
            live(q < 1 ? `merged rows landing: ${Math.round(q * 100)}%` : `done: ${fmt(fin.w)} × ${fmt(fin.y1 - fin.y0)} px from ${bx.used.length} photos`);
            return;
          }
          if (fin) {
            if (!fin.at) fin.at = now;
            const r = fit(fin.c.width, fin.c.height, main), z = 1 + 0.04 * ease((now - fin.at) / 8000);
            g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip();
            g.drawImage(fin.c, r.x - r.w * (z - 1) / 2, r.y - r.h * (z - 1) / 2, r.w * z, r.h * z); g.restore();
            live(`done: ${fmt(fin.w)} × ${fmt(fin.y1 - fin.y0)} px from ${bx ? bx.used.length : '?'} photos`);
            return;
          }
          const r = fit(W, H, main);
          if (S.winners) { g.save(); g.globalAlpha *= 0.45; g.imageSmoothingEnabled = false; g.drawImage(S.winners.canvas, r.x, r.y, r.w, r.h); g.imageSmoothingEnabled = true; g.restore(); }
          let lowest = 0;
          for (const st of S.strips) { const y0 = r.y + st.y0 / H * r.h, h = (st.y1 - st.y0) / H * r.h; g.drawImage(st.c, r.x, y0, r.w, h + 0.5); lowest = Math.max(lowest, st.y1); }
          if (bx) { g.setLineDash([4, 4]); g.strokeStyle = 'rgba(255,179,92,.7)'; const b = bx.box; g.strokeRect(r.x + b.x / W * r.w, r.y + b.y / H * r.h, b.w / W * r.w, b.h / H * r.h); g.setLineDash([]); }
          if (lowest < H) {
            busy(60, now);                               // the edge of the merged rows pulses
            const yy = r.y + lowest / H * r.h, pulse = 0.5 + 0.5 * Math.sin(now / 260);
            const gr = g.createLinearGradient(0, yy, 0, yy + 18); gr.addColorStop(0, `rgba(79,194,185,${0.5 + 0.4 * pulse})`); gr.addColorStop(1, 'rgba(79,194,185,0)');
            g.fillStyle = gr; g.fillRect(r.x, yy, r.w, 18);
          }
          live(S.strips.length ? `merged rows 0–${fmt(lowest)} of ${fmt(H)}` : bx ? 'merging: the rows land as they\'re finished' : 'measuring texture and noise before merging');
          void t;
        }
      },

      reveal: {
        layout() { for (const i of seq()) place(i, R(i), { a: 0 }); S.camT = { z: 1, still: true }; },
        /** the stack, the best single photo (lined up and cropped the same), the stack's most detailed spot */
        prep(now) {
          if (S.revealP) return S.revealP;
          const fin = finalCanvas(now); if (!fin) return null;
          const c = fin.c, w = c.width, h = c.height, D = c.getContext('2d').getImageData(0, 0, w, h).data, gr = new Float32Array(w * h), E = new Float32Array(w * h);
          for (let q = 0; q < w * h; q++) gr[q] = 0.299 * D[4 * q] + 0.587 * D[4 * q + 1] + 0.114 * D[4 * q + 2];
          for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const q = y * w + x, l = gr[q - 1] + gr[q + 1] + gr[q - w] + gr[q + w] - 4 * gr[q]; E[q] = l * l; }
          const r0 = Math.max(4, Math.round(w / 14)), B = boxBlur(E, w, h, r0);
          let bq = 0; for (let y = r0; y < h - r0; y++) for (let x = r0; x < w - r0; x++) { const q = y * w + x; if (B[q] > B[bq]) bq = q; }
          const best = S.box && S.box.best && S.box.best.canvas ? S.box.best : null;
          return (S.revealP = { fin: c, best: best && best.canvas, bestI: best ? best.i : -1, spot: [(bq % w + 0.5) / w, (Math.floor(bq / w) + 0.5) / h] });
        },
        draw(t, now) {
          const A = area(), P = this.prep(now);
          if (!P) { label(g, 'putting your stack together…', A.x + A.w / 2, A.y + A.h / 2, { align: 'center', color: C.muted }); return; }
          if (!reduced) busy(60, now);
          const r = fit(P.fin.width, P.fin.height, A), hasBest = !!P.best, t0 = hasBest ? 0 : 3200;
          const tt = t + t0, zk = reduced ? 0 : ease((tt - 3200) / 3800), z = 1 + 0.6 * zk;
          // zoomed about the most detailed spot, which drifts towards the middle; the frame always covered
          const fx = r.x + P.spot[0] * r.w, fy = r.y + P.spot[1] * r.h;
          let dx = fx - (fx - r.x) * z + (r.x + r.w / 2 - fx) * 0.5 * zk, dy = fy - (fy - r.y) * z + (r.y + r.h / 2 - fy) * 0.5 * zk;
          dx = clamp(dx, r.x + r.w - r.w * z, r.x); dy = clamp(dy, r.y + r.h - r.h * z, r.y);
          const at = img => g.drawImage(img, dx, dy, r.w * z, r.h * z);
          g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip();
          const e = reduced ? (tt > 2300 ? 1 : 0) : ease((tt - 1400) / 1800), edge = r.x - 30 + e * (r.w + 60);
          if (hasBest && e < 1) at(P.best);
          if (e > 0) {
            g.save(); if (e < 1) { g.beginPath(); g.rect(r.x, r.y, edge - r.x, r.h); g.clip(); } at(P.fin); g.restore();
            if (e < 1) { const gr = g.createLinearGradient(edge - 14, 0, edge + 2, 0); gr.addColorStop(0, 'rgba(255,179,92,0)'); gr.addColorStop(1, 'rgba(255,179,92,.85)'); g.fillStyle = gr; g.fillRect(edge - 14, r.y, 16, r.h); }
          }
          // then, for a moment, what no photo had sharp, laid over the stack (the tour's finale, now on the result)
          const bx = S.box, GV = bx ? gapVeil() : null, hasVeil = !!(GV && GV.soft + GV.lost > 0.01), va = this.veilA(tt), V = hasVeil && va > 0.01 ? GV : null;
          if (V) {
            const T = tourData(), b = bx.box, fx = T.w / bx.W, fy = T.h / bx.H;
            g.save(); g.globalAlpha *= va; g.drawImage(V.canvas, b.x * fx, b.y * fy, b.w * fx, b.h * fy, dx, dy, r.w * z, r.h * z); g.restore();
          }
          g.restore();
          const sh = S.sharp;
          if (V) {
            label(g, 'magenta: soft in every photo used', r.x + 6, r.y + 16, { size: 10, bg: 'rgba(11,17,16,.75)', color: C.warn, alpha: va, weight: 600 });
            if (V.lost > 0.005) label(g, 'amber: sharp only in photos left out', r.x + 6, r.y + 34, { size: 10, bg: 'rgba(11,17,16,.75)', color: C.amber, alpha: va, weight: 600 });
            live(V.lost > 0.005 ? 'amber: only a photo that was left out had it sharp' : 'magenta: no photo was sharp there');
          } else if (hasBest && tt < 1400 + 1800) {
            const bl = `your best single photo (photo ${P.bestI + 1})`, bs = sh ? ` · sharp across ${pc(sh.bestShare)}` : '';
            g.font = `500 10px ${MONO}`;
            label(g, g.measureText(bl + bs).width < r.w - 16 ? bl + bs : `best single photo (${P.bestI + 1})` + (sh ? ` · ${pc(sh.bestShare)} sharp` : ''), r.x + 6, r.y + 16, { size: 10, bg: 'rgba(11,17,16,.75)', alpha: 1 - e });
            if (e > 0.15) label(g, 'the stack' + (sh ? ` · ${pc(sh.stack)}` : ''), r.x + 6, r.y + 34, { size: 10, bg: 'rgba(11,17,16,.75)', color: C.accent, alpha: e });
            live(e > 0 ? 'pulling focus from your best photo into the stack' : 'your best single photo, lined up and cropped like the stack');
          } else live(sh ? `${(sh.stack / Math.max(1e-3, sh.bestShare)).toFixed(1)}× the sharp area of your best photo` : 'your stack');
          this.card(tt, hasVeil);
        },
        /** how strongly the gaps' veil shows at reveal time tt: after the stack is pulled across, for about 2 s */
        veilA(tt) { return reduced ? (tt > 3300 && tt < 5300 ? 1 : 0) : ease((tt - 3300) / 450) * (1 - ease((tt - 4900) / 600)); },
        /** the closing card: what went into it, in numbers */
        card(tt, afterVeil) {
          const t0 = afterVeil ? 5200 : 3400, t1 = afterVeil ? 7400 : 5800;   // after the gaps' veil, when there is one
          const a = reduced ? (tt > t0 && tt < t1 + 400 ? 1 : 0) : ease((tt - t0) / 500) * (1 - ease((tt - t1) / 500)); if (a <= 0.01) return;
          const A = area(), sh = S.sharp, used = S.box ? S.box.used.length : S.photos.filter(Boolean).length, n = S.n || used;
          const lm = S.matches.reduce((acc, m) => acc + (m.inliers || 0), 0), moved = S.flows.filter(f => f.accepted).length, secs = S.fin && S.fin.secs;
          const head = sh ? `${(sh.stack / Math.max(1e-3, sh.bestShare)).toFixed(1)}× the sharp area of your best photo` : 'your stack';
          // how it did against your other stacks on this phone: the longest wording that fits
          const vd = S.verdict, hot = vd && /^(new|equal|first)$/.test(vd.cls);
          g.save(); g.font = `600 10.5px ${MONO}`;
          const vt = vd && vd.short ? vd.short.map(t => (vd.cls === 'new' ? '★ ' : '') + t).find(t => g.measureText(t).width <= A.w - 34) : null;
          g.restore();
          const lines = [`${used} of ${n} photos used`, lm ? `${fmt(lm)} landmarks matched` : null,
            moved ? `moved parts corrected in ${moved} photo${moved > 1 ? 's' : ''}` : 'nothing needed correcting for movement',
            sh ? `sharp across ${Math.round(100 * sh.stack)}% of the frame (best photo ${Math.round(100 * sh.bestShare)}%)` : null,
            secs ? `stacked in ${secs} s` : null].filter(Boolean);
          const vh = vt ? 17 : 0, h = 30 + vh + lines.length * 15, y = A.y + A.h - h - 6 + (1 - a) * 18;
          g.save(); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.globalAlpha *= a;
          g.fillStyle = 'rgba(11,17,16,.86)'; roundRect(g, A.x + 6, y, A.w - 12, h, 9); g.fill();
          g.strokeStyle = 'rgba(79,194,185,.45)'; g.stroke();
          label(g, head, A.x + 16, y + 19, { size: 11.5, color: C.amber, weight: 600 });
          if (vt) label(g, vt, A.x + 16, y + 37, { size: 10.5, color: hot ? C.accent : C.muted, weight: 600 });
          lines.forEach((ln, k) => label(g, ln, A.x + 16, y + 37 + vh + k * 15, { size: 10, color: C.ink }));
          g.restore();
        }
      }
    };

    /** the vote map with only photo ph's wins lit (made once per photo) */
    function winMask(ph) {
      if (S.winMasks[ph]) return S.winMasks[ph];
      const wn = S.winners, k = Math.round(wn.pos.get(ph) * 255) * 3;
      let won = 0;
      const c = toCanvas(wn.w, wn.h, wn.val, 1, (i, D, q) => {
        if (wn.best[i] !== ph) { D[q + 3] = 0; return; }
        won++; const l = 0.55 + 0.45 * wn.val[i] / 255; D[q] = DEPTH[k] * l + 40; D[q + 1] = DEPTH[k + 1] * l + 40; D[q + 2] = DEPTH[k + 2] * l + 40;
      });
      let any = 0; for (let i = 0; i < wn.best.length; i++) if (wn.best[i] !== 255) any++;
      c.share = 100 * won / Math.max(1, any);
      return (S.winMasks[ph] = c);
    }
    const winShare = ph => winMask(ph).share;

    // ---------- the focus-map tour's working ----------
    const pc = v => `${Math.round(100 * v)}%`;
    const MAG = [255, 93, 143], CREAM = [254, 226, 170];
    /** every photo's focus map in the frame shown (the reference photo's once the line-up is known),
        one scale for all of them, and each photo's share of the sharp area. Remade when a photo
        arrives or the line-up lands (the rough version is kept a moment, for the cross-fade). The
        pictures are made as they're needed. */
    function tourData() {
      const ids = S.photos.map((p, i) => p ? i : -1).filter(i => i >= 0); if (!ids.length) return null;
      const al = S.aligned && S.aligned.Hs && S.photos[S.aligned.ref] ? S.aligned : null, key = ids.length + (al ? 'a' : 'r');
      if (S.tour && S.tour.key === key) return S.tour;
      const prev = S.tour && !S.tour.al && al ? S.tour : null;
      if (prev) prev.prev = null;
      const p0 = S.photos[ids[0]], w = p0.w, h = p0.h, N = w * h, sx = w / p0.W, sy = h / p0.H;
      const order = ids.slice().sort((a, b) => (S.photos[a].taken != null && S.photos[b].taken != null ? S.photos[a].taken - S.photos[b].taken : 0) || a - b);
      let ref = al ? al.ref : S.order && S.photos[S.order.ref] ? S.order.ref : order[Math.floor((order.length - 1) / 2)];
      // reference preview -> photo i's preview: the inverse of Hs[i] (photo -> reference, full size), rescaled
      const Mi = [], L = [];
      for (const i of ids) {
        const H3 = al && i !== al.ref ? al.Hs[i] : null;
        Mi[i] = H3 ? inv3([H3[0], H3[1] * sx / sy, H3[2] * sx, H3[3] * sy / sx, H3[4], H3[5] * sy, H3[6] / sx, H3[7] / sy, H3[8]]) : null;
        L[i] = Mi[i] ? warpMap(S.photos[i].L, w, h, 1, Mi[i], true) : S.photos[i].L;
      }
      // one scale for all: from the best any photo does at each spot, its top 0.5% the top of the
      // glow and its 30th percentile the bottom (the frame's softest stretch stays dark)
      const mx = new Float32Array(N).fill(-Infinity);
      for (const i of ids) { const a = L[i]; for (let q = 0; q < N; q++) if (a[q] > mx[q]) mx[q] = a[q]; }
      const vals = []; for (let q = 0; q < N; q += 3) if (mx[q] > -Infinity) vals.push(mx[q]);
      vals.sort((a, b) => a - b);
      const HI = vals.length ? vals[Math.floor((vals.length - 1) * 0.995)] : 1; let LO = vals.length ? vals[Math.floor((vals.length - 1) * 0.3)] : 0;
      if (!(HI - LO > 1)) LO = HI - 1;
      const glow = v => clamp01(((v - LO) / (HI - LO) - 0.28) / 0.6);
      // each photo's share of the sharp area: how much it raised the running best's glow, in the order taken
      const best = new Float32Array(N), share = []; let total = 0;
      for (const i of order) { const a = L[i]; let s = 0; for (let q = 0; q < N; q++) { const v = a[q]; if (!(v > -Infinity)) continue; const gl = glow(v); if (gl > best[q]) { s += gl - best[q]; best[q] = gl; } } share[i] = s; total += s; }
      for (const i of order) share[i] = total > 0 ? share[i] / total : 0;
      // pictures are made as they're needed and only the last few kept (a 50-photo stack would
      // otherwise hold a few hundred of them)
      return (S.tour = { key, al: !!al, prev, ref, w, h, N, order, Mi, L, LO, HI, glow, share, rgb: new Map(), heat: new Map(), plain: new Map(), own: [], cum: new Map(), nw: new Map(), cov: null });
    }
    /** where anything has detail, sharp or not (plain background has none), in the tour's frame:
        the middle 98% of it each way, with a margin */
    function tourROI(T) {
      if (T.roi) return T.roi;
      const b = bestOf(T, T.order), xs = [], ys = [];
      for (let y = 0; y < T.h; y += 2) for (let x = 0; x < T.w; x += 2) { const v = b[y * T.w + x]; if (v > -Infinity && (v - T.LO) / (T.HI - T.LO) > 0.12) { xs.push(x); ys.push(y); } }
      if (xs.length < 30) return (T.roi = { x: 0, y: 0, w: T.w, h: T.h });
      xs.sort((a, c) => a - c); ys.sort((a, c) => a - c);
      const q = (a, f) => a[Math.floor((a.length - 1) * f)], mx = 0.07 * T.w, my = 0.07 * T.h;
      const x0 = Math.max(0, q(xs, 0.01) - mx), x1 = Math.min(T.w, q(xs, 0.99) + mx), y0 = Math.max(0, q(ys, 0.01) - my), y1 = Math.min(T.h, q(ys, 0.99) + my);
      return (T.roi = { x: x0, y: y0, w: Math.max(T.w * 0.3, x1 - x0), h: Math.max(T.h * 0.3, y1 - y0) });
    }
    /** the region shown in a panel of aspect asp: the ROI grown to that shape where the frame allows */
    function cropTo(T, r, asp) {
      let w = r.w, h = r.h;
      if (w / h < asp) w = Math.min(T.w, h * asp); else h = Math.min(T.h, w / asp);
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      return { x: clamp(cx - w / 2, 0, T.w - w), y: clamp(cy - h / 2, 0, T.h - h), w, h };
    }
    /** a small cache: keeps the last few pictures made */
    function keep(map, k, make) { if (map.has(k)) return map.get(k); const v = make(); map.set(k, v); if (map.size > 4) map.delete(map.keys().next().value); return v; }
    /** the rough tour's pictures are let go once the cross-fade into the lined-up one is over */
    function dropPrev(T, now) { if (T.prev && S.alignedAt && now - S.alignedAt > 1500) T.prev = null; }
    /** photo i's preview in the tour's frame (RGB; .inside marks where the photo has pixels) */
    function tourRGB(T, i) {
      const p = S.photos[i];
      if (!T.Mi[i]) { if (!p.rgb.inside) p.rgb.inside = new Uint8Array(T.N).fill(1); return p.rgb; }
      return keep(T.rgb, i, () => warpMap(p.rgb, T.w, T.h, 3, T.Mi[i], false));
    }
    /** a picture of focus energy Lm over the photo rgb: the photo darkened, the glow over it (magma:
        dark = soft, bright = sharp); transparent where there's no photo */
    function heatPicture(T, Lm, rgb) {
      const c = canvasOf(T.w, T.h), cg = c.getContext('2d'), im = cg.createImageData(T.w, T.h), D = im.data;
      for (let q = 0, o = 0; q < T.N; q++, o += 4) {
        const v = Lm[q]; if (!(v > -Infinity) || !rgb.inside[q]) continue;
        const u = clamp01((v - T.LO) / (T.HI - T.LO)), a = clamp01((u - 0.28) / 0.6), m = Math.round(u * 255) * 3;
        D[o] = rgb[3 * q] * 0.32 * (1 - a) + MAGMA[m] * a; D[o + 1] = rgb[3 * q + 1] * 0.32 * (1 - a) + MAGMA[m + 1] * a; D[o + 2] = rgb[3 * q + 2] * 0.32 * (1 - a) + MAGMA[m + 2] * a; D[o + 3] = 255;
      }
      cg.putImageData(im, 0, 0); return c;
    }
    const photoHeat = (T, i) => keep(T.heat, i, () => heatPicture(T, T.L[i], tourRGB(T, i)));
    /** photo i, dimmed, where the glow hasn't swept yet */
    function photoPlain(T, i) { return keep(T.plain, i, () => plainPicture(T, i)); }
    function plainPicture(T, i) {
      const rgb = tourRGB(T, i), c = canvasOf(T.w, T.h), cg = c.getContext('2d'), im = cg.createImageData(T.w, T.h), D = im.data;
      for (let q = 0, o = 0; q < T.N; q++, o += 4) if (rgb.inside[q]) { D[o] = rgb[3 * q] * 0.45; D[o + 1] = rgb[3 * q + 1] * 0.45; D[o + 2] = rgb[3 * q + 2] * 0.45; D[o + 3] = 255; }
      cg.putImageData(im, 0, 0); return c;
    }
    /** photo i's own focus map (its own frame) on the tour's scale, for the filmstrip */
    function ownHeat(i) {
      const T = tourData(); if (!T || !S.photos[i]) return null;
      if (T.own[i]) return T.own[i];
      const p = S.photos[i]; if (!p.rgb.inside) p.rgb.inside = new Uint8Array(T.N).fill(1);
      const big = heatPicture(T, p.L, p.rgb), f = Math.min(1, 96 / Math.max(T.w, T.h)), c = canvasOf(Math.max(1, Math.round(T.w * f)), Math.max(1, Math.round(T.h * f)));   // drawn small: kept small
      c.getContext('2d').drawImage(big, 0, 0, c.width, c.height);
      return (T.own[i] = c);
    }
    /** the running best after the first step+1 photos taken: the most focus energy any of them has at each spot */
    function bestOf(T, ids) {
      const b = new Float32Array(T.N).fill(-Infinity);
      for (const i of ids) { const a = T.L[i]; for (let q = 0; q < T.N; q++) if (a[q] > b[q]) b[q] = a[q]; }
      return b;
    }
    const cumHeat = (T, step) => keep(T.cum, step, () => heatPicture(T, bestOf(T, T.order.slice(0, step + 1)), tourRGB(T, T.ref)));
    /** what photo order[step] added to the running best: cream where it raised the glow */
    function newArea(T, step) {
      return keep(T.nw, step, () => {
        const b = bestOf(T, T.order.slice(0, step)), a = T.L[T.order[step]], c = canvasOf(T.w, T.h), cg = c.getContext('2d'), im = cg.createImageData(T.w, T.h), D = im.data;
        for (let q = 0, o = 0; q < T.N; q++, o += 4) {
          if (!(a[q] > -Infinity)) continue;
          const d = T.glow(a[q]) - (b[q] > -Infinity ? T.glow(b[q]) : 0); if (d <= 0.1) continue;
          D[o] = CREAM[0]; D[o + 1] = CREAM[1]; D[o + 2] = CREAM[2]; D[o + 3] = Math.round(235 * clamp01((d - 0.1) / 0.35));
        }
        cg.putImageData(im, 0, 0); return c;
      });
    }
    /** the reference photo, lit where photos `ids` were sharp and tinted magenta (hatched) where none
        was; amber where only photos `also` (and none of ids) were. Returns the picture and the share
        of the frame tinted (soft) and amber (lost) */
    function litMap(T, ids, also, alpha) {
      // glow and detail maps, softened a little so the verdict comes in patches, not speckle
      const soft2 = (b, f) => boxBlur(Float32Array.from(b, v => v > -Infinity ? f(v) : 0), T.w, T.h, 2);
      const bU = bestOf(T, ids), gU = soft2(bU, T.glow), dU = soft2(bU, v => clamp01((v - T.LO) / (T.HI - T.LO))), gA = also ? soft2(bestOf(T, also), T.glow) : null, rgb = tourRGB(T, T.ref);
      const c = canvasOf(T.w, T.h), cg = c.getContext('2d'), im = cg.createImageData(T.w, T.h), D = im.data;
      // near what did get sharp: holes in the subject and its soft ends, rather than the far background
      const litM = Float32Array.from(gU, v => smooth(0.05, 0.3, v)), R = Math.max(3, Math.round(0.07 * Math.max(T.w, T.h))), env = boxBlur(litM, T.w, T.h, R);
      let soft = 0, lost = 0, all = 0;
      for (let y = 0; y < T.h; y++) for (let x = 0; x < T.w; x++) {
        const q = y * T.w + x, o = 4 * q; if (!rgb.inside[q]) continue; all++;
        const m = smooth(0.05, 0.3, gU[q]), ma = gA ? smooth(0.05, 0.3, gA[q]) : 0;
        // how much detail there was, sharp or not (plain background has none): the tint is strong
        // where something was there but no photo had it sharp, faint over plain background
        const det = smooth(0.04, 0.3, dU[q]) * smooth(0.03, 0.2, env[q]);
        const hatch = ((x + y) >> 2) & 1, r = rgb[3 * q], gg = rgb[3 * q + 1], b = rgb[3 * q + 2];
        if (ma - m > 0.5) { lost++; D[o] = 255; D[o + 1] = 179; D[o + 2] = 92; D[o + 3] = alpha ? (hatch ? 190 : 110) : 255; if (!alpha) { D[o] = lerp(r * 0.4, 255, 0.55); D[o + 1] = lerp(gg * 0.4, 179, 0.55); D[o + 2] = lerp(b * 0.4, 92, 0.55); } continue; }
        if (m < 0.5 && det > 0.5) soft++;
        const k = (1 - m) * det * (hatch ? 0.5 : 0.16);
        if (alpha) { D[o] = MAG[0]; D[o + 1] = MAG[1]; D[o + 2] = MAG[2]; D[o + 3] = Math.round(255 * k * 0.85); continue; }
        const lit = 0.3 + 0.7 * m, grey = (0.3 * r + 0.59 * gg + 0.11 * b) * (1 - m);   // soft: dimmed and greyed
        D[o] = lerp(r * m * lit + grey * lit, MAG[0], k); D[o + 1] = lerp(gg * m * lit + grey * lit, MAG[1], k); D[o + 2] = lerp(b * m * lit + grey * lit, MAG[2], k); D[o + 3] = 255;
      }
      cg.putImageData(im, 0, 0);
      return { canvas: c, soft: soft / Math.max(1, all), lost: lost / Math.max(1, all) };
    }
    /** the tour's finale: lit where some photo was sharp, magenta where none was */
    const coverage = T => T.cov || (T.cov = litMap(T, T.order, null, false));
    /** the reveal's veil, in the stack's frame: magenta where every photo the stack used was soft,
        amber where only photos left out were sharp (null until the photos are lined up) */
    function gapVeil() {
      const T = tourData(); if (!T || !T.al) return null;
      if (T.veil) return T.veil;
      const used = (S.box && S.box.used ? S.box.used.map(u => u - 1) : S.winners ? S.winners.used : T.order).filter(i => S.photos[i]);
      const rest = T.order.filter(i => !used.includes(i));
      return (T.veil = litMap(T, used.length ? used : T.order, rest.length ? rest : null, true));
    }
    function panelBack(r) { g.fillStyle = 'rgba(230,236,232,.035)'; g.fillRect(r.x, r.y, r.w, r.h); g.strokeStyle = C.grid; g.lineWidth = 1; g.strokeRect(r.x - 0.5, r.y - 0.5, r.w + 1, r.h + 1); }
    /** the leading edge of the glow sweeping down a panel */
    function sweepLine(r, k) {
      const yy = r.y + r.h * k; g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip();
      const gr = g.createLinearGradient(0, yy - 14, 0, yy + 2); gr.addColorStop(0, 'rgba(254,196,136,0)'); gr.addColorStop(1, 'rgba(254,196,136,.85)');
      g.fillStyle = gr; g.fillRect(r.x, yy - 14, r.w, 16); g.restore();
    }

    /** a Laplacian pyramid of a photo's thumbnail: detail bands L0 (finest) .. and the coarse rest */
    const pdown = a => { const w = a.w >> 1, h = a.h >> 1, d = new Float32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const q = 2 * y * a.w + 2 * x; d[y * w + x] = (a.d[q] + a.d[q + 1] + a.d[q + a.w] + a.d[q + a.w + 1]) / 4; } return { w, h, d }; };
    const pup = (a, w, h) => { const d = new Float32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const sx = Math.min(a.w - 1, (x - 0.5) / 2), sy = Math.min(a.h - 1, (y - 0.5) / 2), x0 = Math.max(0, Math.floor(sx)), y0 = Math.max(0, Math.floor(sy)), x1 = Math.min(a.w - 1, x0 + 1), y1 = Math.min(a.h - 1, y0 + 1), fx = clamp01(sx - x0), fy = clamp01(sy - y0); d[y * w + x] = lerp(lerp(a.d[y0 * a.w + x0], a.d[y0 * a.w + x1], fx), lerp(a.d[y1 * a.w + x0], a.d[y1 * a.w + x1], fx), fy); } return d; };
    /** a box blur (mean over (2r+1)^2), rows then columns */
    function boxBlur(A, w, h, r) {
      const T = new Float32Array(w * h), O = new Float32Array(w * h), n = (2 * r + 1) ** 2;
      for (let y = 0; y < h; y++) { let acc = 0; for (let x = -r; x < w; x++) { const xa = Math.min(w - 1, x + r); acc += A[y * w + xa]; if (x - r - 1 >= 0) acc -= A[y * w + x - r - 1]; if (x >= 0) T[y * w + x] = acc; } }
      for (let x = 0; x < w; x++) { let acc = 0; for (let y = -r; y < h; y++) { const ya = Math.min(h - 1, y + r); acc += T[ya * w + x]; if (y - r - 1 >= 0) acc -= T[(y - r - 1) * w + x]; if (y >= 0) O[y * w + x] = acc / n; } }
      return O;
    }
    /** a preview's brightness as a Laplacian pyramid: three detail bands and the coarse rest (cached) */
    function bandsOf(p) {
      if (p.bands) return p.bands;
      const w0 = p.w, h0 = p.h, src = p.thumb.getContext('2d').getImageData(0, 0, w0, h0).data;
      let G = { w: w0, h: h0, d: new Float32Array(w0 * h0) }; const L = [];
      for (let i = 0; i < w0 * h0; i++) G.d[i] = 0.299 * src[4 * i] + 0.587 * src[4 * i + 1] + 0.114 * src[4 * i + 2];
      for (let k = 0; k < 3; k++) { const nx = pdown(G), u = pup(nx, G.w, G.h), d = new Float32Array(G.w * G.h); for (let i = 0; i < d.length; i++) d[i] = G.d[i] - u[i]; L.push({ w: G.w, h: G.h, d }); G = nx; }
      return (p.bands = { L, G });
    }
    const bandCanvas = (b, k) => toCanvas(b.w, b.h, Uint8Array.from(b.d, v => clamp(128 + v * [7, 4.5, 3.5][k], 0, 255)), 1);
    const greyCanvas = b => toCanvas(b.w, b.h, Uint8Array.from(b.d, v => clamp(v, 0, 255)), 1);
    /** the merge re-enacted on three of your photos at preview size: each detail band takes, at every
        spot, the photo with the most energy there; the coarse rest is averaged, weighted by how sharp
        each photo is around the spot; collapsed back into one picture */
    function blendRe() {
      if (S.blendRe) return S.blendRe;
      let ids = S.winners ? S.winners.used.filter(i => S.photos[i]).sort((a, b) => winShare(b) - winShare(a)).slice(0, 3) : [];
      if (ids.length < 2) ids = seq().slice(0, 3);
      const w0 = S.photos[ids[0]].w; ids = ids.filter(i => S.photos[i].w === w0 && S.photos[i].h === S.photos[ids[0]].h);
      ids.sort((a, b) => orderPos(a) - orderPos(b));
      const B = ids.map(i => bandsOf(S.photos[i])), g0 = B[0].G;
      const blendL = B[0].L.map((s0, k) => {
        const N = s0.w * s0.h, E = B.map(b => boxBlur(Float32Array.from(b.L[k].d, v => v * v), s0.w, s0.h, 1)), d = new Float32Array(N), who = new Uint8Array(N);
        for (let q = 0; q < N; q++) { let bi = 0; for (let j = 1; j < B.length; j++) if (E[j][q] > E[bi][q]) bi = j; d[q] = B[bi].L[k].d[q]; who[q] = bi; }
        return { w: s0.w, h: s0.h, d, who };
      });
      const l0 = B[0].L[0], Wt = B.map(b => { const e = boxBlur(Float32Array.from(b.L[0].d, v => v * v), l0.w, l0.h, 6), o = new Float32Array(g0.w * g0.h); for (let y = 0; y < g0.h; y++) for (let x = 0; x < g0.w; x++) o[y * g0.w + x] = e[Math.min(l0.h - 1, Math.floor((y + 0.5) * l0.h / g0.h)) * l0.w + Math.min(l0.w - 1, Math.floor((x + 0.5) * l0.w / g0.w))]; return o; });
      const Gd = new Float32Array(g0.w * g0.h);
      for (let q = 0; q < Gd.length; q++) { let sw = 0, sm = 0; for (let j = 0; j < B.length; j++) { const w = Wt[j][q] + 1e-6; sw += w; sm += w * B[j].G.d[q]; } Gd[q] = sm / sw; }
      let R = { w: g0.w, h: g0.h, d: Gd };
      for (let k = 2; k >= 0; k--) { const u = pup(R, blendL[k].w, blendL[k].h); for (let q = 0; q < u.length; q++) u[q] += blendL[k].d[q]; R = { w: blendL[k].w, h: blendL[k].h, d: u }; }
      const tint = bl => toCanvas(bl.w, bl.h, bl.who, 1, (i, D, q) => { const kk = Math.round(orderPos(ids[bl.who[i]]) * 255) * 3; D[q] = DEPTH[kk]; D[q + 1] = DEPTH[kk + 1]; D[q + 2] = DEPTH[kk + 2]; D[q + 3] = 50; });
      return (S.blendRe = { ids, cells: B.map(b => [...b.L.map((x, k) => bandCanvas(x, k)), greyCanvas(b.G)]),
        blend: [...blendL.map((x, k) => bandCanvas(x, k)), greyCanvas({ w: g0.w, h: g0.h, d: Gd })], tints: blendL.map(tint), result: greyCanvas(R) });
    }
    /** the finished stack, put together from the merged rows and cropped as the app crops it */
    function finalCanvas(now) {
      const bx = S.box; let fin = S.strips.find(s => s.rgba);
      if (!fin && bx && S.strips.length && Math.max(...S.strips.map(s => s.y1)) >= bx.H) {
        const W = bx.W, H = bx.H, sw = S.strips[0].c.width, sh = Math.round(H * sw / W), all = canvasOf(sw, sh), ag = all.getContext('2d');
        for (const st of S.strips) { const y0 = Math.floor(st.y0 / H * sh); ag.drawImage(st.c, 0, y0, sw, Math.max(1, Math.ceil(st.y1 / H * sh) - y0 + 1)); }   // a row's overlap: no seams
        const b = bx.box, cw2 = Math.max(1, Math.round(b.w / W * sw)), ch2 = Math.max(1, Math.round(b.h / H * sh)), crop = canvasOf(cw2, ch2);
        crop.getContext('2d').drawImage(all, Math.round(b.x / W * sw), Math.round(b.y / H * sh), cw2, ch2, 0, 0, cw2, ch2);
        fin = { c: crop, rgba: true, w: b.w, y0: 0, y1: b.h, assembled: true, at: now };
        S.strips = [fin];
      }
      return fin || null;
    }

    // ---------- touch: tap to hold, swipe to look back ----------
    let down = null;
    canvas.style.touchAction = 'pan-y';                  // vertical drags still scroll the page
    canvas.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
    canvas.addEventListener('pointerup', e => {
      if (!down || !S) return;
      const dx = e.clientX - down.x, dy = e.clientY - down.y, dt = performance.now() - down.t, now = performance.now();
      down = null;
      if (S.fin && !S.fin.done && S.scene === REVEAL) { S.fin.resolve(); return; }   // a tap skips the reveal
      if (Math.abs(dx) > 40 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
        // right = back to an earlier scene, left = forward again, as far as the engine has got
        const reached = [...S.shown].sort((a, b) => a - b), at = reached.indexOf(S.scene);
        const to = dx > 0 ? reached[Math.max(0, at - 1)] : reached[Math.min(reached.length - 1, at + 1)];
        if (to === S.auto) { S.manual = false; show(S.auto, now, S.autoScale); S.sceneAt = S.autoAt; }
        else if (to != null && to !== S.scene) { S.manual = true; show(to, now, 1); }
        return;
      }
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && dt < 500) {
        // a tap on a photo in the reading filmstrip shows that photo; anywhere else holds or releases
        if (SCENES[S.scene].id === 'read' && S.readSlots) {
          const rc = canvas.getBoundingClientRect(), px = e.clientX - rc.left, py = e.clientY - rc.top;
          for (const [i, sl] of Object.entries(S.readSlots)) {
            if (S.photos[i] && px >= sl.x - 2 && px <= sl.x + sl.w + 2 && py >= sl.y - 4 && py <= sl.y + sl.h + 4) { S.pick = +i; S.pickAt = now; return; }
          }
        }
        S.held = !S.held;
      }
    });

    let lastFrame = 0, lastT = 0, timer = 0, inView = true;
    // ~30 frames a second while something moves, ~12 while the scene only breathes. Between frames
    // the page asks for nothing (a timer wakes it just before the next one is due), rather than
    // waking on every refresh of a 120 Hz screen only to skip it; and while the picture is
    // scrolled out of sight the scenes keep time but nothing is drawn (except when recording or
    // popped out, where the picture is seen elsewhere)
    const rate = () => 1000 / (S && (S.rec || performance.now() < S.busyUntil) ? TUNE.fps : TUNE.idle);
    function loop(now) {
      raf = 0;
      if (!running) return;
      if (S && S.rec) {
        // recording: checked on every refresh, so the video gets its full frame rate
        if (now - lastT >= rate() - 2) { lastT = now; lastFrame = performance.now(); frame(now); }
        raf = requestAnimationFrame(loop); return;
      }
      lastT = now; lastFrame = performance.now();
      const seen = inView || (root.document && document.pictureInPictureElement);
      if (seen) frame(now); else unseen(now);
      // the next frame: a timer to just before it's due, then the screen's next refresh (out of
      // sight, four times a second is plenty to keep time)
      clearTimeout(timer);
      timer = setTimeout(() => { timer = 0; if (running && !raf) raf = requestAnimationFrame(loop); }, Math.max(0, lastFrame + (seen ? rate() : 250) - performance.now() - 4));
    }
    /** time passes for the scenes; nothing is drawn */
    function unseen(now) {
      if (!S) return;
      const dt = clamp(lastNow ? now - lastNow : 16, 0, 200); lastNow = now;
      advance(now, dt);
      const t = (now - S.sceneAt) / (S.manual ? 1 : S.scale);
      if (S.fin && !S.fin.done && S.scene === REVEAL && t > SCENES[REVEAL].nominal) S.fin.resolve();
    }
    if (root.IntersectionObserver) new IntersectionObserver(es => {
      const was = inView; inView = es[es.length - 1].isIntersecting;
      if (inView && !was && running && timer) { clearTimeout(timer); timer = 0; if (!raf) raf = requestAnimationFrame(loop); }   // back in sight: draw now
    }).observe(canvas);
    reset();
    return {
      reset, peek, progress, log, frame, finale, replay,
      /** while a video is being recorded: draw every frame */
      recording(on) { if (S) S.rec = !!on; },
      /** whether there's a whole stack's worth of previews to replay */
      get canReplay() { return !!(S && S.photos.some(Boolean) && S.strips.length && S.box); },
      start() { if (running) return; running = true; lastNow = 0; raf = requestAnimationFrame(loop); },
      stop() { running = false; cancelAnimationFrame(raf); raf = 0; clearTimeout(timer); timer = 0; },
      get state() { return S; },
      scenes: SCENES
    };
  }

  root.SpoodMaths = { create, SCENES };
})(typeof self !== 'undefined' ? self : this);
