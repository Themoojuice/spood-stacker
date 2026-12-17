#!/usr/bin/env node
/* Checks the records' bookkeeping (records.js) without a browser:  node tests/records_check.js
   First stack, a record beaten, a tie at the precision shown, the same burst stacked again,
   eggs kept apart, streaks, ranks and headlines, the record holders' pictures, pruning. */
'use strict';
const assert = require('assert');
const mem = new Map();
globalThis.localStorage = { getItem: k => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
require('../records.js');
const R = globalThis.SpoodRecords;
const DAY = 864e5, T0 = new Date(2026, 11, 1, 10, 0).getTime();
const stats = (o = {}) => ({ n: o.n || 8, used: o.used || 5, landmarks: o.lm || 1000, moved: 1, sharp: o.sharp === null ? null : { stack: o.cover || 0.08, best: o.best || 0.06, bestPhoto: 2 } });
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; };

// a burst is named by its photos' names and sizes, in any order
const fa = [{ name: 'a.jpg', size: 10 }, { name: 'b.jpg', size: 20 }], fb = [fa[1], fa[0]];
ok(R.burstKey(fa) === R.burstKey(fb), 'burst key ignores order');
ok(R.burstKey(fa) !== R.burstKey([{ name: 'a.jpg', size: 11 }, fa[1]]), 'burst key sees sizes');

// 1. first stack: every row is the first on record
let s = R.load();
let r = R.score(s, R.cardOf(stats()), { mode: 'normal', key: 'A', t: T0 });
ok(r.verdict.cls === 'first' && r.verdict.rows.every(x => x.status === 'first'), 'first stack');
ok(s.entries.length === 0, 'the store passed in is left as it was');
s = r.store; ok(s.runs === 1 && s.entries.length === 1, 'one burst kept');
ok(Math.abs(r.verdict.rows[0].v - 0.08 / 0.06) < 1e-9, 'focus gain = stack / best photo');

// 2. a second burst: more gain (new record), less coverage (2nd of 2)
r = R.score(s, R.cardOf(stats({ cover: 0.07, best: 0.04, used: 4 })), { mode: 'normal', key: 'B', t: T0 + DAY });
const row = id => r.verdict.rows.find(x => x.cat.id === id);
ok(row('gain').status === 'new' && row('gain').rank === 1 && row('gain').total === 2, 'gain record beaten');
ok(row('cover').status === 'no' && row('cover').rank === 2, 'coverage 2nd of 2');
ok(row('cover').rec === 0.08 && row('cover').recT === T0, 'coverage record stays with the first burst');
ok(r.verdict.cls === 'new' && /New record for focus gain: 1\.75×, beating 1\.33× \(yesterday\)/.test(r.verdict.headline), 'headline: ' + r.verdict.headline);
ok(r.verdict.short[0] === 'new record: focus gain (was 1.33×)', 'card line: ' + r.verdict.short[0]);
s = r.store;

// 3. a tie at the precision shown is an equal, not a record (8.04% vs 8.0%)
r = R.score(s, R.cardOf(stats({ cover: 0.0804, best: 0.05, used: 3, lm: 10 })), { mode: 'normal', key: 'C', t: T0 + 2 * DAY });
ok(row('cover').status === 'equal' && row('cover').tied, 'coverage tie is equal');
ok(r.verdict.cls === 'equal', 'headline equal: ' + r.verdict.headline);
ok(/Equalled your record for sharp coverage: 8\.0% \(set 1 Dec\)/.test(r.verdict.headline), 'equal headline names the date');
s = r.store;
const holder = R.recordsOf(s, 'bugs').find(x => x.cat.id === 'cover').e;
ok(holder.k === 'bugs:A', 'on a tie the first to get there keeps the record');

// 4. the same burst again: counted once, its best numbers kept
const nB = s.entries.length;
r = R.score(s, R.cardOf(stats({ cover: 0.09, best: 0.04, used: 4 })), { mode: 'tame', key: 'B', t: T0 + 3 * DAY });
ok(r.store.entries.length === nB && r.store.runs === s.runs + 1, 'restack: same burst, one more run');
ok(row('cover').status === 'new', 'restack can set a record');
ok(row('gain').status === 'new' && row('gain').prevOwn, 'beating its own earlier record says so');
ok(/these photos, stacked before/.test(r.verdict.headline) || r.verdict.rows.filter(x => x.status === 'new').length > 1, 'own record named');
const eB = r.store.entries.find(e => e.k === 'bugs:B');
ok(eB.runs === 2 && eB.cover === 0.09 && eB.mode === 'tame', 'merged entry keeps the best and the latest mode');
// a worse restack doesn't lower the burst's numbers
r = R.score(r.store, R.cardOf(stats({ cover: 0.01, best: 0.01, used: 2, lm: 5 })), { mode: 'normal', key: 'B', t: T0 + 3 * DAY + 1000 });
ok(r.store.entries.find(e => e.k === 'bugs:B').cover === 0.09, 'worse restack keeps the best');
s = r.store;

// 5. eggs keep their own records
r = R.score(s, R.cardOf(stats({ cover: 0.6, best: 0.5, used: 12, lm: 9000 })), { mode: 'eggs', key: 'E', t: T0 + 4 * DAY });
ok(r.verdict.cls === 'first' && r.verdict.kind === 'eggs' && /egg stack/.test(r.verdict.headline), 'eggs start their own records');
s = r.store;
ok(R.recordsOf(s, 'bugs').find(x => x.cat.id === 'cover').e.cover === 0.09, 'egg coverage is not a spider record');

// 6. streaks: 1-5 Dec every day (the restacks on day 4 don't count twice)
let st = R.streaks(s.days, T0 + 4 * DAY);
ok(st.now === 5 && st.best === 5 && st.days === 5, 'five days in a row: ' + JSON.stringify(st));
st = R.streaks(s.days, T0 + 5 * DAY); ok(st.now === 5, 'still going the next day');
st = R.streaks(s.days, T0 + 6 * DAY); ok(st.now === 0 && st.best === 5, 'broken after a missed day');
st = R.streaks(s.days.concat(['2026-12-09', '2026-12-10']), T0 + 9 * DAY); ok(st.now === 2 && st.best === 5, 'a new run');

// 7. ranks and headlines with more stacks: a 2nd-best, then a plain one against the median
for (let i = 0; i < 5; i++) s = R.score(s, R.cardOf(stats({ cover: 0.05, best: 0.04 + 0.001 * i, used: 2, lm: 100 })), { mode: 'normal', key: 'F' + i, t: T0 + 5 * DAY }).store;
r = R.score(s, R.cardOf(stats({ cover: 0.085, best: 0.05, used: 2, lm: 50 })), { mode: 'normal', key: 'G', t: T0 + 5 * DAY });
ok(r.verdict.cls === 'top' && /2nd best focus gain of 9 stacks/.test(r.verdict.headline), 'top headline: ' + r.verdict.headline);
r = R.score(s, R.cardOf(stats({ cover: 0.03, best: 0.03, used: 1, lm: 1 })), { mode: 'normal', key: 'H', t: T0 + 5 * DAY });
ok(r.verdict.cls === 'plain' && /below your usual 1\.23× \(9th of 9\)/.test(r.verdict.headline), 'plain headline: ' + r.verdict.headline);
// a stack with no sharp-area numbers is still scored on the rest
r = R.score(s, R.cardOf(stats({ sharp: null, used: 9 })), { mode: 'normal', key: 'I', t: T0 + 5 * DAY });
ok(r.verdict.rows[0].v === null && row('used').status === 'new', 'no sharp numbers: scored on the rest');

// 8. pictures: only record holders keep one
R.save(s);
let th = R.keepThumbs(s, { key: 'bugs:B', url: 'data:B' });
ok(th['bugs:B'] === 'data:B', 'holder keeps its picture');
th = R.keepThumbs(s, { key: 'bugs:F0', url: 'data:F0' });
ok(!th['bugs:F0'] && th['bugs:B'], 'a non-holder\'s picture is not kept');
ok(R.load().entries.length === s.entries.length, 'saved and loaded');

// 9. pruning at 4000 bursts: the oldest go, record holders stay
let big = R.load();
for (let i = 0; i < 4010; i++) big.entries.push({ k: 'bugs:x' + i, kind: 'bugs', t: T0 - (5000 - i) * 1000, n: 2, used: 1, gain: 1, cover: 0.001, best: 0.001, lm: 1 });
big.entries.find(e => e.k === 'bugs:x0').lm = 1e6;                                 // the oldest holds the landmarks record
r = R.score(big, R.cardOf(stats()), { mode: 'normal', key: 'Z', t: T0 + 7 * DAY });
ok(r.store.entries.length === 4000, 'pruned to 4000');
ok(r.store.entries.some(e => e.k === 'bugs:x0'), 'the oldest record holder stays');
ok(!r.store.entries.some(e => e.k === 'bugs:x1') && r.store.entries.some(e => e.k === 'bugs:Z'), 'the oldest non-holders go, the new one stays');

// 10. dates and ordinals
ok(R.ord(1) === '1st' && R.ord(2) === '2nd' && R.ord(3) === '3rd' && R.ord(11) === '11th' && R.ord(12) === '12th' && R.ord(22) === '22nd' && R.ord(113) === '113th', 'ordinals');
ok(R.when(T0, T0 + 3600e3) === 'today' && R.when(T0, T0 + DAY) === 'yesterday' && R.when(T0, T0 + 3 * DAY) === '1 Dec', 'dates: ' + R.when(T0, T0 + 3 * DAY));
ok(R.when(T0 - 365 * DAY, T0) === '1 Dec 2025', 'older years carry the year: ' + R.when(T0 - 365 * DAY, T0));

// wet or shiny: landmarks (matched on contrast-evened greys) are shown but not counted
mem.clear();
let w = R.score(R.load(), R.cardOf(stats({ lm: 500 })), { mode: 'normal', key: 'W', t: T0 });
w = R.score(w.store, R.cardOf(stats({ lm: 5000 })), { mode: 'tame', key: 'W', t: T0 + 1000 });
const wl = w.verdict.rows.find(x => x.cat.id === 'lm');
ok(wl.skip && wl.v === 5000 && !wl.status, 'wet mode: landmarks skipped');
ok(w.store.entries[0].lm === 500, 'wet mode: the burst keeps its other landmarks');
ok(!/landmarks/.test(w.verdict.headline), 'wet mode: no landmark record in the headline: ' + w.verdict.headline);
w = R.score(R.load(), R.cardOf(stats({ lm: 5000 })), { mode: 'tame', key: 'V', t: T0 });
ok(w.store.entries[0].lm === undefined && w.verdict.cls === 'first', 'a first wet stack holds no landmarks record');

// a broken store doesn't break the app
mem.set('spood-records', '{not json'); ok(R.load().entries.length === 0, 'unreadable store: starts afresh');
console.log(`records_check: ${pass} checks passed`);
