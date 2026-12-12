#!/usr/bin/env python3
"""
Three stacks in a row in headless Chromium: the second straight after the first (its helpers
are started on demand), the third after the page has sat idle (the helpers have started again
by themselves). Each must use the helpers and finish without page errors.

    python -m http.server 8765 --bind 127.0.0.1     # from the repo root, in another window
    python tests/restack_check.py tests/bursts/legs
"""
import glob, os, re, sys, time
from playwright.sync_api import sync_playwright

burst = sys.argv[1] if len(sys.argv) > 1 else 'tests/bursts/legs'
photos = sorted(glob.glob(os.path.join(burst, '*.jpg')))
URL = os.environ.get('APP_URL', 'http://127.0.0.1:8765/')

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 412, 'height': 860}, device_scale_factor=2, is_mobile=True,
                        has_touch=True, accept_downloads=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: m.type == 'error' and errors.append(m.text))
    page.goto(URL)
    page.wait_for_function("document.getElementById('engine').textContent.includes('ready')", timeout=120000)

    def stack(label):
        page.set_input_files('#file', photos)
        page.evaluate("document.getElementById('log').textContent = ''")
        t0 = time.time()
        with page.expect_download(timeout=900000):
            page.click('#go')
        new = page.text_content('#log')
        mem = [l for l in new.split('\n') if l.startswith('memory: main')]
        cores = [l for l in new.split('\n') if 'core' in l]
        print(f'{label}: {time.time() - t0:.0f} s, {mem[-1] if mem else "no helpers used"}', '|', '; '.join(cores)[:200])

    stack('first stack')
    page.click('#again'); stack('straight after')
    page.click('#again'); page.wait_for_timeout(16000); stack('after a 16 s rest')
    print('page errors:', errors or 'none')
    b.close()
