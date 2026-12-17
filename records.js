/* Spood Stacker: your records, kept on this phone.

   Every finished stack leaves a scorecard (engine.js, out.stats): the numbers the maths view's
   closing card shows. They are kept here so the app can say how a stack did against your others,
   and which records it set.
   - Backlit eggs keep records of their own (a frame full of lit eggs would out-score any spider);
     every other mode (spider or bug, wet or shiny, silk) shares one set.
   - A burst counts once: stacking the same photos again (in another mode, or after an update)
     keeps its best number in each category. A burst is known by its photos' names and sizes.
   - A record is beaten only by more than the screen shows: 1.62× doesn't beat 1.62×.
   - Kept in localStorage (about 200 bytes a burst), under keys "Clear temporary memory" leaves
     alone, with a small picture (about 6 KB) of each stack that holds a record.
   Nothing here touches the stack itself. */
(function (root) {
  'use strict';
  const KEY = 'spood-records', THUMBS = 'spood-record-thumbs', MAX_ENTRIES = 4000;
  const KINDS = [{ id: 'bugs', name: 'Spiders and bugs' }, { id: 'eggs', name: 'Backlit eggs' }];
  const kindOf = mode => mode === 'eggs' ? 'eggs' : 'bugs';
  const kindName = id => (KINDS.find(k => k.id === id) || KINDS[0]).name;
  /** categories a mode doesn't count for: wet or shiny matches on contrast-evened greys (about twice the landmarks) */
  const SKIP = { tame: ['lm'] };
  const pct = v => (100 * v).toFixed(1) + '%';
  const int = v => Math.round(v).toLocaleString('en-AU');
  /** the categories, in the order listed. key(): the value as compared, to the precision shown */
  const CATS = [
    { id: 'gain', name: 'Focus gain', short: 'focus gain', fmt: v => v.toFixed(2) + '×', key: v => Math.round(v * 100),
      about: 'The stack\'s sharp area over your best single photo\'s (the closing card\'s "1.2× the sharp area of your best photo"). It grows when each photo is sharp where the others aren\'t, and stays near 1× when one photo did all the work.' },
    { id: 'cover', name: 'Sharp coverage', short: 'sharp coverage', fmt: pct, key: v => Math.round(v * 1000),
      about: 'How much of the frame the stack has sharp. A bigger subject in frame and more of it in focus both raise it.' },
    { id: 'best', name: 'Best single photo', short: 'best single photo', fmt: pct, key: v => Math.round(v * 1000),
      about: 'The same, for your sharpest photo on its own.' },
    { id: 'used', name: 'Photos used', short: 'photos used', fmt: int, key: v => v,
      about: 'Photos that each added sharp detail the others lacked (the stacker leaves the rest out), so more means more slices of the subject in focus.' },
    { id: 'lm', name: 'Landmarks matched', short: 'landmarks', fmt: int, key: v => v,
      about: 'Features the photos were lined up by. Texture, overlap between photos and steady hands all raise it. Wet or shiny stacks match on contrast-evened photos (about twice the landmarks), so they don\'t count for this one.' }
  ];
  const ABOUT_SHARP = 'Sharp means within a factor of ten of the frame\'s sharpest spots, so it is measured against each stack\'s own best: a soft burst can still score. Each burst counts once (stacking the same photos again keeps its best numbers), and backlit eggs keep records of their own.';

  // ---------- keeping them ----------
  const blank = () => ({ v: 1, since: null, runs: 0, days: [], entries: [] });
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s && s.v === 1 && Array.isArray(s.entries)) return Object.assign(blank(), s);
    } catch (e) { /* private mode, or not JSON */ }
    return blank();
  }
  function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); return true; } catch (e) { return false; } }
  function forget() { try { localStorage.removeItem(KEY); localStorage.removeItem(THUMBS); } catch (e) { /* private mode */ } }

  /** a burst's name: its photos' names and sizes (in any order), hashed */
  function burstKey(files) {
    const s = files.map(f => `${f.name}|${f.size}`).sort().join('/');
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x85ebca6b) ^ (b >>> 13); }
    return files.length + '-' + (a >>> 0).toString(36) + (b >>> 0).toString(36);
  }
  /** the engine's scorecard (out.stats) as the numbers kept */
  function cardOf(stats) {
    if (!stats) return null;
    const sh = stats.sharp;
    return { n: stats.n, used: stats.used, lm: stats.landmarks, moved: stats.moved,
      gain: sh ? sh.stack / Math.max(1e-3, sh.best) : null, cover: sh ? sh.stack : null, best: sh ? sh.best : null };
  }

  const pad = x => String(x).padStart(2, '0');
  const dayOf = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const dayNo = s => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); };
  /** days in a row with a stack: the run going now (it lasts until a day is missed) and the longest */
  function streaks(days, now = Date.now()) {
    const ns = [...new Set(days)].map(dayNo).sort((a, b) => a - b);
    let best = 0, run = 0, prev = null;
    for (const d of ns) { run = prev !== null && d === prev + 1 ? run + 1 : 1; best = Math.max(best, run); prev = d; }
    const gap = ns.length ? dayNo(dayOf(now)) - ns[ns.length - 1] : Infinity;
    return { now: gap <= 1 ? run : 0, best, days: ns.length };
  }
  /** each record's holder, per kind: the highest value (to the precision shown); on a tie, the first to get there */
  function recordsOf(store, kind) {
    return CATS.map(c => {
      let h = null;
      for (const e of store.entries) {
        if (e.kind !== kind || e[c.id] == null) continue;
        const d = h ? c.key(e[c.id]) - c.key(h[c.id]) : 1;
        if (d > 0 || (d === 0 && e.t < h.t)) h = e;
      }
      return { cat: c, e: h };
    });
  }
  /** the bursts that hold any record (their pictures are kept) */
  function holders(store) {
    const out = new Set();
    for (const k of KINDS) for (const r of recordsOf(store, k.id)) if (r.e) out.add(r.e.k);
    return out;
  }
  const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const ord = n => n + ((n % 100 >= 11 && n % 100 <= 13) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  function when(t, now = Date.now()) {
    const d = new Date(t), n = new Date(now), day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(n) - day(d)) / 864e5);
    if (diff === 0) return 'today';
    if (diff === 1) return 'yesterday';
    return d.toLocaleDateString('en-AU', d.getFullYear() === n.getFullYear() ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /** A finished stack, scored against the bursts before it and added to them.
      card: cardOf(out.stats); ctx: { mode, key (burstKey), t (ms) }.
      Returns { store (the updated copy; the one passed in is left as it was), verdict }. */
  function score(store0, card, ctx) {
    const store = JSON.parse(JSON.stringify(store0)), t = ctx.t || Date.now(), kind = kindOf(ctx.mode), k = kind + ':' + ctx.key;
    const before = store.entries.filter(e => e.kind === kind), others = before.filter(e => e.k !== k);
    const rec0 = recordsOf(store, kind), skip = SKIP[ctx.mode] || [];
    const rows = CATS.map((c, ci) => {
      const v = card[c.id], h = rec0[ci].e;
      if (v == null || skip.includes(c.id)) return { cat: c, v: v == null ? null : v, skip: v != null, rec: h ? h[c.id] : null, recT: h ? h.t : null };
      const kv = c.key(v), ov = others.map(e => e[c.id]).filter(x => x != null).map(c.key);
      const rank = 1 + ov.filter(x => x > kv).length, tied = ov.includes(kv);
      const status = !h ? 'first' : kv > c.key(h[c.id]) ? 'new' : kv === c.key(h[c.id]) ? 'equal' : 'no';
      return { cat: c, v, rank, tied, total: ov.length + 1, status, prev: h ? h[c.id] : null, prevT: h ? h.t : null, prevOwn: !!h && h.k === k,
        rec: status === 'new' || status === 'first' ? v : h[c.id], recT: status === 'new' || status === 'first' ? t : h.t, recNow: status === 'new' || status === 'first' };
    });
    // this burst: added, or (stacked before) its best number in each category kept
    const old = before.find(e => e.k === k), e = old ? Object.assign({}, old) : { k, kind, t, runs: 0 };
    e.mode = ctx.mode; e.runs = (e.runs || 0) + 1; e.last = t; e.n = card.n;
    for (const c of CATS) { const v = card[c.id]; if (v != null && !skip.includes(c.id) && (e[c.id] == null || v > e[c.id])) e[c.id] = v; }
    if (old) store.entries[store.entries.indexOf(store.entries.find(x => x.k === k))] = e; else store.entries.push(e);
    if (store.entries.length > MAX_ENTRIES) {               // the oldest go first; record holders stay
      const keep = holders(store);
      const drop = new Set(store.entries.filter(x => !keep.has(x.k)).sort((a, b) => a.t - b.t).slice(0, store.entries.length - MAX_ENTRIES).map(x => x.k));
      store.entries = store.entries.filter(x => !drop.has(x.k));
    }
    store.runs = (store.runs || 0) + 1; store.since = store.since || t;
    const today = dayOf(t); if (!store.days.includes(today)) store.days.push(today);
    return { store, verdict: verdictOf(store, rows, kind, before.length === 0, t, k) };
  }

  /** the one-line answer to "how did I do?", and shorter ones for the maths view's closing card */
  function verdictOf(store, rows, kind, first, t, k) {
    const got = rows.filter(r => r.v != null && !r.skip), news = got.filter(r => r.status === 'new'), eq = got.filter(r => r.status === 'equal');
    const ofKind = store.entries.filter(e => e.kind === kind).length;
    let headline, cls, short;
    if (first) {
      cls = 'first';
      headline = `Your first ${kind === 'eggs' ? 'egg stack' : 'stack'} on record: every number below is now the one to beat.`;
      short = ['first stack on record: the one to beat', 'first stack on record'];
    } else if (news.length === 1) {
      const r = news[0];
      cls = 'new';
      headline = `New record for ${r.cat.short}: ${r.cat.fmt(r.v)}, beating ${r.cat.fmt(r.prev)} (${r.prevOwn ? 'these photos, stacked before' : when(r.prevT, t)}).`;
      short = [`new record: ${r.cat.short} (was ${r.cat.fmt(r.prev)})`, `new record: ${r.cat.short}`, 'new record'];
    } else if (news.length > 1) {
      const names = news.map(r => r.cat.short);
      cls = 'new';
      headline = `${news.length} new records: ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}.`;
      short = [`${news.length} new records: ${names.join(', ')}`, `${news.length} new records`];
    } else if (eq.length) {
      const r = eq[0];
      cls = 'equal';
      headline = `Equalled your record for ${r.cat.short}: ${r.cat.fmt(r.v)} (set ${r.prevOwn ? 'by these photos before' : when(r.prevT, t)}).`;
      short = [`equalled your ${r.cat.short} record`, 'equalled a record'];
    } else {
      const top = got.find(r => r.rank <= 3 && r.total >= 4);
      const g = got.find(r => r.cat.id === 'gain'), others = store.entries.filter(e => e.kind === kind && e.k !== k && e.gain != null).map(e => e.gain);
      if (top) {
        cls = 'top';
        headline = `Your ${r2(top)} best ${top.cat.short} of ${top.total} stacks.`;
        short = [`your ${r2(top)} best ${top.cat.short} of ${top.total}`, `${r2(top)} best ${top.cat.short}`];
      } else if (g && others.length) {
        const med = median(others), d = g.cat.key(g.v) - g.cat.key(med);
        cls = 'plain';
        headline = `Focus gain ${g.cat.fmt(g.v)}: ${d > 0 ? 'above' : d < 0 ? 'below' : 'level with'} your usual ${g.cat.fmt(med)} (${ord(g.rank)} of ${g.total}).`;
        short = [`focus gain: ${ord(g.rank)} of ${g.total} stacks`];
      } else {
        const r = got[0];
        cls = 'plain';
        headline = r ? `${r.cat.name}: ${ord(r.rank)} of ${r.total} stacks.` : 'Scored and kept with your others.';
        short = r ? [`${r.cat.short}: ${ord(r.rank)} of ${r.total}`] : [];
      }
    }
    const st = streaks(store.days, t);
    return { kind, kindName: kindName(kind), rows, headline, cls, short, run: store.runs, bursts: ofKind,
      photos: store.entries.reduce((a, e) => a + (e.n || 0), 0), streak: st, t };
  }
  const r2 = r => (r.tied ? '=' : '') + ord(r.rank);

  // ---------- record holders' pictures ----------
  function loadThumbs() { try { return JSON.parse(localStorage.getItem(THUMBS) || '{}') || {}; } catch (e) { return {}; } }
  /** keeps the pictures of the bursts that hold a record (adding this one's, add: { key, url }) and drops the rest */
  function keepThumbs(store, add) {
    const h = holders(store), t = loadThumbs(), out = {};
    for (const k of h) if (t[k]) out[k] = t[k];
    if (add && h.has(add.key)) out[add.key] = add.url;
    try { localStorage.setItem(THUMBS, JSON.stringify(out)); } catch (e) { /* full: the records are kept without it */ }
    return out;
  }

  // ---------- on screen ----------
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function about() {
    const d = el('details', 'maths-more hd-about'); d.appendChild(el('summary', null, 'What do these mean?'));
    for (const c of CATS) { const p = el('p', 'maths-cap'); p.appendChild(el('b', null, c.name + ': ')); p.appendChild(document.createTextNode(c.about)); d.appendChild(p); }
    d.appendChild(el('p', 'maths-cap', ABOUT_SHARP));
    return d;
  }
  function tally(v) {
    const bits = [`Stack ${int(v.run)} on this phone`, `${int(v.photos)} photos in all`];
    if (v.streak.now >= 2) bits.push(`${v.streak.now} days in a row`);
    return bits.join(' · ');
  }
  /** "How you did": the verdict, then each category against its record. onAll: show every record */
  function renderHow(box, v, onAll) {
    box.textContent = '';
    const top = el('div', 'hd-top'); top.appendChild(el('h2', null, 'How you did')); top.appendChild(el('span', 'tag', v.kindName)); box.appendChild(top);
    box.appendChild(el('p', 'hd-head ' + v.cls, v.headline));
    const tb = el('table', 'hd-t'), hr = el('tr');
    hr.appendChild(el('th', null, '')); hr.appendChild(el('th', null, 'this stack')); hr.appendChild(el('th', null, 'record'));
    const th = el('thead'); th.appendChild(hr); tb.appendChild(th);
    const body = el('tbody');
    for (const r of v.rows) {
      const tr = el('tr', r.status === 'new' ? 'new' : r.status === 'equal' ? 'equal' : null), name = el('th', null, r.cat.name); name.scope = 'row'; tr.appendChild(name);
      const a = el('td');
      if (r.v == null) a.textContent = '–';
      else {
        a.appendChild(document.createTextNode(r.cat.fmt(r.v)));
        if (r.status === 'new') a.appendChild(el('b', 'hd-badge', 'new'));
        else if (r.status === 'equal') a.appendChild(el('b', 'hd-badge eq', 'equal'));
        if (r.skip) a.appendChild(el('small', null, 'not counted in wet mode'));
        else if (r.status !== 'first') a.appendChild(el('small', null, `${r2(r)} of ${r.total}`));
      }
      const b = el('td');
      if (r.rec == null) b.textContent = '–';
      else { b.appendChild(document.createTextNode(r.cat.fmt(r.rec))); b.appendChild(el('small', null, r.recNow ? 'this stack' : when(r.recT, v.t))); }
      tr.appendChild(a); tr.appendChild(b); body.appendChild(tr);
    }
    tb.appendChild(body); box.appendChild(tb);
    box.appendChild(el('p', 'hd-tally', tally(v)));
    const row = el('div', 'row work-links'), all = el('button', 'linkbtn', 'All your records'); all.type = 'button'; all.addEventListener('click', onAll);
    row.appendChild(all); box.appendChild(row);
    box.appendChild(about());
  }
  /** every record on this phone, with a picture of the stack that holds it. h: { onClose, onReset } */
  function renderAll(box, store, thumbs, kind, h) {
    box.textContent = '';
    const top = el('div', 'hd-top'); top.appendChild(el('h2', null, 'Your records'));
    const close = el('button', 'linkbtn', 'Close'); close.type = 'button'; close.addEventListener('click', h.onClose); top.appendChild(close);
    box.appendChild(top);
    if (!store.entries.length) {
      box.appendChild(el('p', 'note', 'No stacks on record yet. From now on every stack is scored against your others, here on this phone, and the best in each category is kept.'));
      box.appendChild(about());
      return;
    }
    const kinds = KINDS.filter(k => store.entries.some(e => e.kind === k.id));
    if (!kinds.some(k => k.id === kind)) kind = kinds[0].id;
    if (kinds.length > 1) {
      const f = el('div', 'rec-kinds');
      for (const k of kinds) { const b = el('button', 'rec-kind', k.name); b.type = 'button'; b.setAttribute('aria-pressed', String(k.id === kind)); b.addEventListener('click', () => renderAll(box, store, thumbs, k.id, h)); f.appendChild(b); }
      box.appendChild(f);
    } else box.appendChild(el('span', 'tag', kinds[0].name));
    const list = el('ul', 'rec-list');
    for (const { cat, e } of recordsOf(store, kind)) {
      if (!e) continue;
      const li = el('li'), pic = thumbs[e.k];
      if (pic) { const im = el('img'); im.src = pic; im.alt = ''; im.width = 52; im.height = 52; li.appendChild(im); } else li.appendChild(el('span', 'rec-ph'));
      const tx = el('div'); tx.appendChild(el('b', null, cat.name)); tx.appendChild(el('span', 'rec-v', cat.fmt(e[cat.id])));
      tx.appendChild(el('small', null, `${when(e.t)} · ${e.used != null ? `${e.used} of ${e.n}` : e.n} photos`));
      li.appendChild(tx); list.appendChild(li);
    }
    box.appendChild(list);
    const st = streaks(store.days), n = store.entries.filter(e => e.kind === kind).length, since = when(store.since);
    const lines = [`${int(store.runs)} stack${store.runs === 1 ? '' : 's'} on this phone ${since === 'today' ? 'today' : 'since ' + since}, ${int(store.entries.reduce((a, e) => a + (e.n || 0), 0))} photos in all${st.days > 1 ? `, on ${int(st.days)} days` : ''}.`,
      `${int(n)} burst${n === 1 ? '' : 's'} of ${kindName(kind).toLowerCase()} scored.`,
      st.best >= 2 ? (st.now >= 2 && st.now === st.best ? `${st.now} days in a row now, your longest run yet.` : `${st.now >= 2 ? `${st.now} days in a row now; your` : 'Your'} longest run is ${st.best} days in a row.`) : null].filter(Boolean);
    for (const l of lines) box.appendChild(el('p', 'hd-tally', l));
    box.appendChild(about());
    const reset = el('button', 'linkbtn hd-reset', 'Start the records afresh'); reset.type = 'button'; reset.addEventListener('click', h.onReset);
    const r = el('div', 'row'); r.appendChild(reset); box.appendChild(r);
  }

  root.SpoodRecords = { CATS, KINDS, kindOf, load, save, forget, burstKey, cardOf, score, streaks, recordsOf, holders, loadThumbs, keepThumbs, renderHow, renderAll, when, ord };
})(typeof self !== 'undefined' ? self : globalThis);
