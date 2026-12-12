"""Run from the repository root. --published also compares the public assets."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import os
import subprocess
import time
from urllib.request import urlopen
from urllib.error import URLError

ROOT = Path(__file__).resolve().parents[2]
BASE = 'https://montajun-coder.github.io/weather-board/'
FILES = ['index.html', 'sw.js', 'manifest.webmanifest', 'apple-touch-icon.png']
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
         '.webmanifest': 'application/manifest+json', '.png': 'image/png'}

def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)

def static_checks():
    del FILES[4:]
    manifest = json.loads((ROOT / FILES[2]).read_text(encoding='utf-8'))
    check(manifest['scope'] == manifest['start_url'] == './', 'PWAの公開パスを確認してください')
    for icon in manifest['icons']:
        name = icon['src'].removeprefix('./')
        check(Path(name).name == name and name.endswith('.png'), 'アイコンのパスが不正です')
        data = (ROOT / name).read_bytes()
        size = 'x'.join(str(int.from_bytes(data[i:i+4], 'big')) for i in (16,20))
        check(data[:8] == b'\x89PNG\r\n\x1a\n' and size == icon['sizes'], name)
        FILES.append(name)
    for name in FILES:
        check((ROOT / name).stat().st_size > 0, name)
    html = (ROOT / 'index.html').read_text(encoding='utf-8')
    scripts = re.findall(r'<script\s*>(.*?)</script>', html, re.S|re.I)
    check(scripts, 'インラインスクリプトがありません')
    for source in scripts + [(ROOT / 'sw.js').read_text(encoding='utf-8')]:
        subprocess.run(['node', '--check', '-'], input=source.encode(), check=True)
    version = re.search(r"""const BOARD_VERSION\s*=\s*['"]([^'"]+)""", html).group(1)
    check('ボード ' + version + ' ・' in html, 'バージョン表記が一致しません')
    print('HTML / JS / PWA OK', version, flush=True)
    return version

def local_asset(route):
    url = route.request.url
    if not url.startswith(BASE):
        return route.abort()
    name = url[len(BASE):].split('?')[0] or 'index.html'
    if name not in FILES:
        return route.fulfill(status=404, body='missing')
    path = ROOT / name
    route.fulfill(body=path.read_bytes(), content_type=TYPES[path.suffix])

def smoke(version):
    from playwright.sync_api import sync_playwright, expect
    with sync_playwright() as runtime:
        chromium = os.getenv('BOARD_CHROME_PATH')
        browser = runtime.chromium.launch(executable_path=chromium)
        for w,h in [(390,844),(820,1180),(1440,900)]:
            ctx = browser.new_context(viewport={'width':w,'height':h},
                                      service_workers='block', timezone_id='Asia/Tokyo')
            ctx.route('**/*', local_asset)
            page = ctx.new_page()
            page.set_default_timeout(5000)
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.goto(BASE)
            expect(page.locator('h1')).to_be_visible()
            expect(page.locator('#versionInfo')).to_contain_text(version)
            check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'{w}px 横幅超過')
            def toolbar(selector):
                if not page.locator(selector).is_visible():
                    page.locator('#toolbarMenuBtn').click()
                page.locator(selector).click()
            toolbar('#openSettingsTransferBtn')
            expect(page.locator('#settingsTransferModal')).to_be_visible()
            page.locator('#settingsTransferClose').click()
            expect(page.locator('#settingsTransferModal')).to_be_hidden()
            before = page.evaluate("document.documentElement.classList.contains('dark')")
            toolbar('#themeToggleBtn')
            check(page.evaluate("document.documentElement.classList.contains('dark')") != before, 'テーマ切替')
            page.reload()
            check(page.evaluate("document.documentElement.classList.contains('dark')") != before, 'テーマ保存')
            check(not errors, str(errors))
            print(f'{w}x{h} OK', flush=True)
            ctx.close()
        browser.close()

def verify_live(base=BASE, retries=18):
    expected = {n: hashlib.sha256((ROOT/n).read_bytes()).digest() for n in FILES}
    for attempt in range(retries):
        try:
            for name,digest in expected.items():
                with urlopen(base + ('' if name == 'index.html' else name) +
                             '?check=' + digest.hex()[:16], timeout=10) as response:
                    if hashlib.sha256(response.read()).digest() != digest:
                        break
            else:
                print('公開ファイル一致', len(expected))
                return
            print('反映待ち', name, flush=True)
        except (URLError, TimeoutError) as exc:
            print('公開先の応答を確認できません', exc, flush=True)
        if attempt + 1 < retries:
            time.sleep(15)
    raise RuntimeError('公開ファイルの一致を確認できません。配信状況と最新コミットを確認してください。')

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--published',action='store_true')
    parser.add_argument('--static-only',action='store_true')
    args = parser.parse_args()
    version = static_checks()
    if not args.static_only:
        smoke(version)
    if args.published:
        verify_live()
