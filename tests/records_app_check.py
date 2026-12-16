#!/usr/bin/env python3
"""
Drives the real app in headless Chromium at phone size through the records (records.js):
a first stack (maths on: the closing card's line), a second (maths off), the same burst again
in another mode (counted once), an egg stack (records of their own), the records view, a fresh
page, Clear temporary memory (records kept) and Start the records afresh.

    python -m http.server 8765 --bind 127.0.0.1     # from the repo root, in another window
    python tests/make_synthetic.py legs moved bark  # once
    python tests/records_app_check.py [out folder] [dark|light]
"""
import json, os, sys, time
from playwright.sync_api import sync_playwright

out = sys.argv[1] if len(sys.argv) > 1 else 'records-check-out'
scheme = sys.argv[2] if len(sys.argv) > 2 else 'dark'
os.makedirs(out, exist_ok=True)
URL = os.environ.get('APP_URL', 'http://127.0.0.1:8765/')
B = lambda name: sorted(os.path.join('tests/bursts', name, f) for f in os.listdir(os.path.join('tests/bursts', name)) if f.endswith('.jpg'))
fails = []
def check(ok, what):
    print(('ok    ' if ok else 'FAIL  ') + what)
    if not ok: fails.append(what)

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 412, 'height': 860}, device_scale_factor=2, is_mobile=True,
                        has_touch=True, accept_downloads=True, color_scheme=scheme)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: m.type == 'error' and errors.append(m.text))
    page.on('dialog', lambda d: d.accept())
    page.goto(URL)
    page.wait_for_function("document.getElementById('engine').textContent.includes('ready')", timeout=180000)
    page.evaluate("localStorage.removeItem('spood-records'); localStorage.removeItem('spood-record-thumbs')")
    store = lambda: page.evaluate("JSON.parse(localStorage.getItem('spood-records') || 'null')")

    def stack(burst, mode='normal', maths=True, tag='', again=None):
        if again:
            page.click(again)
        else:
            page.check(f'input[name=subject][value={mode}]', force=True)
            page.set_input_files('#file', B(burst))
            page.wait_for_function("!document.getElementById('go').disabled", timeout=180000)
            page.click('#go')
        page.wait_for_function("!document.getElementById('work').hidden")
        on = page.evaluate("!document.getElementById('maths').hidden")
        if on != maths: page.click('#mathsToggle')
        t0 = time.time(); shots = 0
        # the reveal: the closing card comes up a few seconds after the stack is saved
        while page.evaluate("document.getElementById('done').hidden"):
            if maths and page.evaluate("document.getElementById('pct').textContent") == '100%' and shots < 14:
                page.locator('#mathsCanvas').screenshot(path=f'{out}/{tag}-card-{shots:02d}.png'); shots += 1
                page.wait_for_timeout(450)
            else:
                page.wait_for_timeout(300)
            if time.time() - t0 > 900: raise SystemExit('stack took too long')
        page.wait_for_timeout(600)
        page.locator('#howDid').screenshot(path=f'{out}/{tag}-howdid.png')
        print(f'{tag}: stacked in {time.time() - t0:.0f}s ·', page.inner_text('#howDid .hd-head'))
        return page.inner_text('#howDid')

    # 1. first stack, maths on
    t = stack('legs', 'normal', True, '1-legs')
    check('first stack on record' in t, 'first stack: headline')
    check(page.evaluate("document.querySelectorAll('#howDid tbody tr').length") == 5, 'five categories listed')
    s = store(); check(s and s['runs'] == 1 and len(s['entries']) == 1, 'one stack kept')
    check(page.evaluate("Object.keys(JSON.parse(localStorage.getItem('spood-record-thumbs')||'{}')).length") == 1, 'record holder\'s picture kept')

    # 2. another burst (maths on: the closing card's line for a record)
    page.click('#again')
    t = stack('moved', 'normal', True, '2-moved')
    s = store(); check(s['runs'] == 2 and len(s['entries']) == 2, 'second burst kept')
    check(all(e.get('gain') for e in s['entries']), 'every burst scored')
    check(page.evaluate("document.querySelectorAll('#howDid .hd-badge').length") >= 1 and ' of 2' in t, 'records marked, ranks out of 2')

    # 3. the same burst again, as a wet or shiny subject, maths off: counted once, scored all the same
    page.evaluate("document.getElementById('tameBox').scrollIntoView()")
    t = stack(None, maths=False, tag='3-moved-again', again='#tameAgain')
    s = store(); check(s['runs'] == 3 and len(s['entries']) == 2, 'restack: one more stack, same burst')
    check('How you did' in t and page.evaluate('localStorage.getItem("spood-maths")') == '0', 'scored with the maths view off')
    e = [x for x in s['entries'] if x['runs'] == 2]; check(len(e) == 1 and e[0]['mode'] == 'tame', 'restack merged into its burst')
    check('not counted in wet mode' in t, 'wet mode: landmarks shown, not counted')

    # 4. eggs: records of their own
    page.click('#again')
    t = stack('bark', 'eggs', True, '4-bark-eggs')
    check('first egg stack on record' in t and 'backlit eggs' in t.lower(), 'eggs start their own records')
    s = store(); check(sorted(x['kind'] for x in s['entries']) == ['bugs', 'bugs', 'eggs'], 'kinds kept apart')

    # 5. every record, from the result
    page.click('#howDid .linkbtn')
    page.wait_for_function("!document.getElementById('records').hidden")
    page.wait_for_timeout(500)
    page.locator('#records').screenshot(path=f'{out}/5-records-eggs.png')
    check(page.evaluate("document.querySelectorAll('#records .rec-kind').length") == 2, 'switch between the two kinds')
    page.click('#records .rec-kind[aria-pressed=false]')
    page.wait_for_timeout(300)
    page.locator('#records').screenshot(path=f'{out}/5-records-bugs.png')
    n = page.evaluate("document.querySelectorAll('#records .rec-list li').length")
    imgs = page.evaluate("document.querySelectorAll('#records .rec-list img').length")
    check(n == 5 and imgs == 5, f'spiders: 5 records, each with its picture ({n}, {imgs})')
    page.click('#records .hd-top .linkbtn')
    check(page.evaluate("document.getElementById('records').hidden"), 'Close hides them')

    # 6. a fresh page: Your records at the foot of the start screen
    page.goto(URL)
    page.wait_for_function("document.getElementById('engine').textContent.includes('ready')", timeout=180000)
    check(page.is_visible('#recordsBtn'), 'Your records on the start screen')
    page.click('#recordsBtn'); page.wait_for_timeout(500)
    page.screenshot(path=f'{out}/6-start-records.png', full_page=True)
    check('Spiders and bugs' in page.inner_text('#records') or 'Backlit eggs' in page.inner_text('#records'), 'records shown after a reload')

    # 7. Clear temporary memory keeps them
    page.click('#clearMem')
    page.wait_for_function("!document.getElementById('clearedNote').hidden", timeout=60000)
    note = page.inner_text('#clearedNote'); print('cleared note:', note)
    check('your records' in note and store() and len(store()['entries']) == 3, 'Clear temporary memory keeps the records')

    # 8. Start the records afresh (the confirm is accepted)
    page.click('#recordsBtn'); page.wait_for_timeout(300)
    page.click('#records .hd-reset'); page.wait_for_timeout(300)
    check(store() is None and 'No stacks on record yet' in page.inner_text('#records'), 'records started afresh')
    page.locator('#records').screenshot(path=f'{out}/8-empty.png')

    check(not errors, 'no page errors' + ('' if not errors else ': ' + '; '.join(errors[:5])))
    b.close()
print('FAILED:', fails if fails else 'none')
sys.exit(1 if fails else 0)
