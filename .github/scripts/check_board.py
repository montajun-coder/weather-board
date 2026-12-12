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

def test_forecast(page, width):
    """Deterministic local forecast, no accounts, location or API traffic."""
    from playwright.sync_api import expect
    page.clock.set_fixed_time("2026-01-14T22:20:00Z")  # 15日 07:20 JST
    page.evaluate("""() => {
      const days = Array.from({length:11},(_,i)=>'2026-01-'+String(14+i));
      const series = n => Array(264).fill(n);
      const h = Object.fromEntries(OM_HOURLY_VARS.map(k=>[k,series(0)]));
      h.time = days.flatMap(d=>Array.from({length:24},(_,i)=>d+'T'+String(i).padStart(2,'0')+':00'));
      h.wind_speed_10m[35] = 11;
      h.wind_gusts_10m[37] = 16;
      h.snowfall[34] = 2.5;
      h.precipitation[34] = 2;
      h.rain[34] = 2;
      for (const k of OM_HOURLY_VARS) h[k].fill(null,48,72);
      const d = Object.fromEntries(OM_DAILY_VARS.map(k=>[k,Array(11).fill(0)]));
      d.time = days;
      d.sunrise = days.map(day=>day+'T06:20');
      d.sunset = days.map(day=>day+'T16:45');
      d.snowfall_sum[2]=null;
      d.snowfall_sum[3]=26;
      const cur = Object.fromEntries(OM_CURRENT_VARS.map(k=>[k,0]));
      Object.assign(cur,{temperature_2m:-3,apparent_temperature:-6,time:days[1]+'T07:15',is_day:1,weather_code:71});
      const data={hourly:h,current:cur,daily:d,utc_offset_seconds:32400};
      const now=new Date();
      const test=(value,msg)=>{if(!value)throw Error(msg)};
      wxOffline=false;
      const today=evaluateWorkDay(data,1,workThresholds,now);
      test(today.status==='stop' && today.slots[1].rain===2 && today.slots[1].status==='caution','rain interval');
      test(today.slots[0].status==='ok' && today.slots[4].gust===16,'zero and gust');
      test(evaluateWorkDay(data,2,workThresholds,now).status==='unknown','missing');
      const partial=structuredClone(data);
      partial.hourly.wind_speed_10m[56]=12;
      const warning=evaluateWorkDay(partial,2,workThresholds,now);
      test(warning.status==='stop'&&warning.reasons.some(x=>x.includes('欠測')),'known warning and missing');
      const normal=structuredClone(data);
      normal.daily.snowfall_sum[3]=0;
      normal.hourly.time.splice(80,1);
      test(evaluateWorkDay(normal,3,workThresholds,now).status==='unknown','missing timestamp');
      test(evaluateWorkDay(data,1,workThresholds,new Date('2026-01-15T09:00:00Z')).ended,'end of shift');
      test(evaluateWorkDay(data,1,workThresholds,new Date('2026-01-16T00:00:00Z')).status==='unknown','old date');
      wxOffline=true;
      test(evaluateWorkDay(data,1,workThresholds,now).status==='unknown','connection error');
      wxOffline=false;
      weatherDataByCity=Object.fromEntries(cities.map(c=>[c.id,data]));
      lastFetchedAt=now;
      wxEl('errorBanner').classList.add('hidden');
      wxEl('citySelectorSection').classList.remove('hidden');
      wxEl('loadingState').classList.add('hidden');
      renderAll();
    }""")
    expect(page.locator('#wxSky')).to_have_attribute('data-sky','snow')
    expect(page.locator('#wxSnow')).to_contain_text('2.5')
    expect(page.locator('[data-forecast-hour="9"]')).to_contain_text('2.5')
    expect(page.locator('#dryWindowBanner')).to_contain_text('データ不足')
    expect(page.locator('#condNightSnowBadge')).to_contain_text('データ不足')
    page.evaluate("""() => {
      const base=weatherDataByCity[selectedCityId];
      const sample=structuredClone(base);
      sample.hourly.snowfall[34]=null;
      renderBrief(sample);
      if (wxEl('wxSnow').textContent !== '—') throw Error('missing cannot be a zero sum');
      const late=new Date('2026-01-15T14:00:00Z');
      const c=wxClock(base,late);
      if (c.hour!==23 || wxTime(c.day,c.hour+1)!=='2026-01-16T00:00') throw Error('day crossing');
      renderBrief(base);
    }""")
    expect(page.locator('#wxWorkPreview')).to_contain_text('11時台')
    def check_size():
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'{width}px forecast overflow')
        if page.locator('#errorBanner').is_visible():
            raise RuntimeError(page.locator('#errorMessage').inner_text())
    check_size()
    page.locator('#wxOpenSite').click()
    expect(page.locator('#wxHourDetail')).to_contain_text('中止検討')
    check_size()
    page.locator('#wxTrack [data-hour="9"]').click()
    expect(page.locator('#wxHourDetail')).to_contain_text('時間雨量')
    page.locator('#wxDays [data-day="2"]').click()
    expect(page.locator('#wxHourDetail')).to_contain_text('判定不能')
    page.locator('#wxDays [data-day="3"]').click()
    expect(page.locator('#wxDailyRisk')).to_contain_text('日降雪')
    expect(page.locator('#wxHourDetail')).to_contain_text('基準内')
    page.locator('[data-tab="forecast"]').click()
    page.locator('#modeSimpleBtn').click()
    expect(page.locator('#wxOpenSite')).to_be_hidden()
    expect(page.locator('#wxSky')).to_be_visible()
    check_size()
    page.locator('#modeFullBtn').click()
    expect(page.locator('#wxOpenSite')).to_be_visible()
    print(f'{width}px forecast, missing values and work hours OK',flush=True)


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
            test_forecast(page,w)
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
