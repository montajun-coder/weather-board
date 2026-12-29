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
    shortcuts = manifest.get('shortcuts')
    check(isinstance(shortcuts, list) and len(shortcuts) >= 1, 'manifest shortcuts がありません')
    for sc in shortcuts:
        check(bool(sc.get('name')) and str(sc.get('url', '')).startswith('./'), f'shortcut が不正です: {sc}')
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

# 上部のボタン：表示されていればそのまま、PC の折りたたみメニューならメニューを開いて、
# スマホ幅（v22.30以降）なら下のナビの「その他」から押す
MORE_LABELS = {
    '#openSettingsTransferBtn': '設定の引継ぎ', '#themeToggleBtn': 'ダーク表示', '#sceneMotion': '背景の動き',
    '#autoRefreshToggleBtn': '自動更新', '#boardSettings': '天気の表示設定', '#openCityManagerBtn': '都市・現場の登録',
    '#openDownloadBtn': 'ダウンロード', '#pbOpen': '業務月報', '#openLinksBtn': 'リンク集',
    '#openCompareModalBtn': '都市比較', '#wbnOpen': '通知・観測の記録', '#openBoardMenu': '天気の目次',
}

def unfold_cards(page):
    """スマホ幅で畳まれているカード（v22.x）を開く"""
    for btn in page.locator('.card.is-folded .card-fold-btn').all():
        if btn.is_visible():
            btn.click()

def reveal_click(page, selector):
    if page.locator(selector).is_visible():
        page.locator(selector).click()
        return
    if page.locator('#toolbarMenuBtn').is_visible():
        page.locator('#toolbarMenuBtn').click()
        if page.locator(selector).is_visible():
            page.locator(selector).click()
            return
    label = MORE_LABELS.get(selector)
    if label is None:
        label = page.evaluate("s => (document.querySelector(s + 'Label') || document.querySelector(s)).textContent.trim()", selector)
    # v22.52 以降、切り替え（ダーク表示・背景の動きなど）を押してもシートは閉じないので、開いていればそのまま押す
    if not page.evaluate("!!document.getElementById('moreSheet')?.open"):
        page.locator('#navMoreBtn').click()
    page.locator('#moreSheet .ms-grid button', has_text=label).first.click()


def test_jma_week(page,width):
    from playwright.sync_api import expect
    page.evaluate("""() => {
      const city=getSelectedCity(),data=structuredClone(weatherDataByCity[city.id]);
      const d=data.daily;
      Object.assign(d,{temperature_2m_min:[0,-7.8,-4,-5,-3,-4,-2,-4,-8.3,-21.3,-22.2],
        temperature_2m_max:[0,-0.9,-2,0,5,5,4,1,-3.9,-5.6,-2.1],
        precipitation_probability_max:[0,18,100,100,0,71,91,45,30,31,null],
        snowfall_sum:[0,0,4.7,null,0,0.2,0.5,0,1,12,24],
        weather_code:[0,85,85,71,45,85,85,3,71,71,73]});
      const test=(v,l)=>{if(!v) throw Error(l)};
      const codes=[0,1,2,3,45,48,51,53,55,56,57,61,63,65,66,67,71,73,75,77,80,81,82,85,86,95,96,99];
      for(const code of codes){
        for(const sunlight of [0,1]){
          const info=decodeWeatherCode(code,sunlight), el=document.createElement('div');
          el.innerHTML=weatherSymbol(info);
          test(info.label!=='不明' && weatherShort(info).length<=4,'weather label '+code);
          test(el.querySelector('svg').getAttribute('aria-label')===info.label,'accessible symbol');
          test(el.querySelector('path') && !/NaN|undefined/.test(el.innerHTML),'weather paths');
        }
      }
      test(decodeWeatherCode(null).label==='不明'&&weatherShort(decodeWeatherCode(48))==='着氷霧','fog and missing');
      test([-20,-10,-0.1,0,10,20,30,null].map(dailyTempTone).join()==='polar,frost,cold,cool,mild,warm,hot,missing','temperature boundary');
      const key=jmaCityKey(city);
      const tt=d.time.slice(2,9).map(v=>v+'T00:00:00+09:00');
      const date=tt[0].slice(0,10);
      const station={name:'札幌',code:'14163'};
      const fc=[{reportDatetime:'2026-01-15T05:00:00+09:00',timeSeries:[
        {timeDefines:[0,6,12,18].map(h=>date+'T'+String(h).padStart(2,'0')+':00:00+09:00'),
         areas:[{area:{code:'016020',name:'空知地方'},pops:['100','100','100','100']},
                {area:{code:'016010',name:'石狩地方'},pops:['0','20','40','30']}]},
        {timeDefines:[tt[0],date+'T09:00:00+09:00'],areas:[{area:station,temps:['-4','-2']}]}
      ]},{reportDatetime:'2026-01-15T05:00:00+09:00',timeSeries:[
        {timeDefines:tt,areas:[{area:{code:'016000',name:'石狩・空知・後志地方'},
          weatherCodes:['216','200','209','206','260','204','204'],
          pops:['','80','0','50','60','50','60'],reliabilities:['','','A','C','B','C','B']}]},
        {timeDefines:tt,areas:[{area:station,tempsMin:['','-7','-3','-3','-3','-5','-5'],
          tempsMax:['','-1','4','6','4','-1','-1'],
          tempsMinLower:['','-8','-6','-6','-6','-8','-6'],tempsMinUpper:['','-3','-2','-2','-1','-4','-2'],
          tempsMaxLower:['','-2','3','5','3','-3','-4'],tempsMaxUpper:['','2','6','8','8','2','0']}]}
      ]}];
      const week=jmaWeek(fc,'016010');
      test(week.rows.length===7&&week.rows[0].slots[0].v===0&&week.rows[0].min===-4,'JMA short range');
      test(week.rows[2].pop===0&&week.rows[0].pop===null,'probability and gaps');
      test(week.rows[0].minRange===null&&week.rows[0].maxRange===null,'no bands on short forecast');
      test(week.rows[1].minRange.lower===-8&&week.rows[1].maxRange.upper===2,'min and max limits');
      test(week.rows[6].maxRange.upper===0,'zero endpoint');
      const malformed=structuredClone(fc);
      const md=malformed[1].timeSeries[1].areas[0];
      md.tempsMinUpper[1]='';
      md.tempsMaxLower[1]='3';
      md.tempsMinLower[2]='invalid';
      md.tempsMaxUpper[2]='2';
      const broken=jmaWeek(malformed,'016010').rows;
      test(!broken[1].minRange&&!broken[1].maxRange&&!broken[2].minRange&&!broken[2].maxRange,'invalid bounds');
      test(!/NaN|Infinity|undefined/.test(weekTemperatures({...week.rows[1],min:0,max:0,
        minRange:{lower:0,upper:0},maxRange:{lower:0,upper:0}})),'flat bounds');
      const split=structuredClone(fc);
      split[1].timeSeries[0].areas.unshift({area:{code:'016010'},weatherCodes:['100']});
      const rules=[{week:'016000',srf:'016020',amedas:'14163'}];
      test(jmaWeek(split,'016020',rules).station==='札幌','area mapping');
      test(jmaWeek(split,'999999',rules)===null,'unknown territory');
      test(jmaWeek([fc[0]],'016010')===null,'no weekly bulletin');
      const missing=structuredClone(fc);
      missing[1].timeSeries[1].areas[0].tempsMin[2]='';
      const gap=jmaWeek(missing,'016010');
      test(gap.rows[2].min===null&&!gap.rows[2].minRange&&gap.rows[2].maxRange.lower===3,'blank not zero');
      const render=week=>{
        jmaTempsStore[key]={ts:Date.now(),week,data:null};
        renderDailyList(city,data);
      };
      localStorage.removeItem(dayHistoryKey);
      render(gap);
      test(document.querySelector('.day-entry:nth-of-type(3) [data-temp=missing]').textContent==='—','no model fill');
      render(null);
      test(!wxEl('dailyForecastList').childElementCount&&wxEl('tenTrend').hidden&&
        wxEl('summary10Days').textContent.includes('取得できません'),'no model fallback');
      const earlier=structuredClone(week);
      earlier.clock='2026-01-14T17:00:00+09:00';
      earlier.rows[1].min=-3;
      earlier.rows[1].pop=60;
      localStorage.removeItem(dayHistoryKey);
      render(earlier);render(week);render(week);
      test(wxEl('summary10Days').textContent.includes('最高 6℃')&&wxEl('summary10Days').textContent.includes('最低 -7℃'),'weekly summary');
      test(!/21[.]3|22[.]2|Open-Meteo|降雪量|16[.]3℃/.test(wxEl('dayBoard').textContent),'no external daily values');
      test(!wxEl('dailyForecastList').querySelector('[data-date="'+d.time[9]+'"]'),'cutoff');

      test(wxHolidays.has('20260922') && wxHolidays.has('20270322'),'Japanese holidays');
      test(!buildDailyComment(71,-3,0,0,0).includes('真冬日'),'0 degree boundary');
      const sample=(ymd,next,end,value,stationId='s')=>{
        const src={};
        for(let i=0;i<=end;i++){
          const key=i===24 ? next+'000000' : ymd+String(i).padStart(2,'0')+'0000';
          src[key]={snow:[28+i],snow1h:[i===0?55:value],precipitation1h:[0.5]};
        }
        return {ymd,stationId,snowStationId:stationId,snowStationName:'札幌',stats:{},
          accum:wxAccumHours(src,src,ymd,next+'000000',end),rows1h:[{time:'07:00',snowCm:35}]};
      };
      const t=sample('20260115','20260116',7,0), y=sample('20260114','20260115',24,1);
      const range=(a,b)=>wxAccumRange(t,y,'snow',a,b).value;
      test(range(-24,0)===24 && range(0,7)===0 && range(-17,7)===17 && range(-6,6)===6,'day boundary');
      test(wxAccumRange(t,y,'rain',-17,7).value===12,'rain total');
      test(wxAccumRange(t,{...y,snowStationId:'other'},'snow',-17,7).value===null,'station mismatch');
      t.accum.snow[3]=null;
      test(range(0,7)===null && range(4,7)===0,'gap');
      t.accum.snow[3]=0;
      const derived=wxAccumHours({}, {'20260115000000':{snow:[10]},'20260115010000':{snow:[12]},'20260115030000':{snow:[20]}},'20260115','20260116000000',3);
      test(derived.estimated && derived.snow[1]===2 && derived.snow[3]===null,'depth fallback gap');
      const old=amedas10mCache;
      try {
        amedas10mCache={[city.id+'_today']:t,[city.id+'_yesterday']:y};
        renderAccum(city,data);
      } finally {amedas10mCache=old;}
    }""")
    q=page.locator
    expect(q('#dailyForecastList details')).to_have_count(7)
    expect(q('#dailyForecastList details[open]')).to_have_count(0)
    expect(q('#weekSource')).to_contain_text('気温は札幌')
    expect(q('#dailyMetrics')).to_contain_text('-7℃')
    expect(q('#dailyMetrics')).to_contain_text('4日')
    expect(q('.day-entry:first-of-type summary')).to_contain_text('明日')
    expect(q('.day-entry:nth-of-type(3) .day-icon em')).to_have_text('霧')
    expect(q('.day-entry:nth-of-type(3) .wx-mist')).to_be_visible()
    expect(q('.day-entry:nth-of-type(4) .day-icon em')).to_have_text('曇一時雨か雪')
    expect(q('.day-entry:nth-of-type(2) [data-wet=high]')).to_have_text('80%')
    expect(q('.day-entry:nth-of-type(5) [data-wet=some]')).to_have_text('60%')
    expect(q('.day-entry:nth-of-type(2) [data-rev="↓"]')).to_have_text('-7')
    expect(q('.day-entry:nth-of-type(2) .df-changes')).to_contain_text('60% → 80%')
    expect(q('#dailyLead')).to_contain_text('5.0℃')
    q('.day-entry:first-of-type summary').click()
    expect(q('.week-slots b')).to_have_text(['0%','20%','40%','30%'])
    q('.day-entry:first-of-type summary').click()
    expect(q('#tenMini svg')).to_be_visible()
    q('#tenTrend > summary').click()
    plot=q('#tenCanvas')
    expect(plot.locator('.tt-max')).to_have_count(1)
    expect(plot.locator('.tt-min')).to_have_attribute('stroke-dasharray','5 4')
    expect(plot.locator('.tt-zero')).to_have_count(1)
    expect(plot.locator('.wx-glyph')).to_have_count(7)
    check(page.evaluate("buildSettingsPayload().tenTrendOpen"),'trend setting')
    plot.press('End')
    expect(q('#tenRead')).to_contain_text('最低 -5℃')
    expect(q('#tenNext')).to_be_disabled()
    box=plot.bounding_box()
    plot.click(position={'x':29+(box['width']-29)*.35,'y':60})
    expect(q('#tenRead')).to_contain_text('霧')
    plot.press('Home')
    q('#tenNext').click()
    expect(q('#tenRead')).to_contain_text('最低 -7℃')
    q('#tenJump').click()
    expect(q('.day-entry:nth-of-type(2) .day-more')).to_be_visible()
    q('.tt-back').click()
    expect(plot).to_be_focused()
    q('.day-entry:nth-of-type(2) summary').click()
    q('#tenTrend > summary').click()

    expect(q('.day-entry[data-weekend=sat]').first).to_be_visible()
    expect(q('.day-entry[data-weekend=sun]').first).to_be_visible()
    expect(q('#cityButtons .wx-glyph').first).to_be_visible()
    expect(q('#accValues')).to_contain_text('35')
    expect(q('#accValues')).to_contain_text('07:00まで')
    expect(q('#accValues')).to_contain_text('24 cm')
    q('#snowStrip > summary').click()
    expect(q('#accDetails')).to_contain_text('17 cm')
    expect(q('#accDetails')).to_contain_text('昨夜18時〜今朝6時')
    expect(q('#accDetails')).to_contain_text('出勤前')
    q('#snowStrip > summary').click()
    q('.day-entry:nth-of-type(2) summary').click()
    detail='.day-entry:nth-of-type(2) '
    expect(q(detail+'.week-limits')).to_have_text(['-8〜-3℃','-2〜2℃'])
    expect(q(detail+'.temp-bar-track')).to_have_count(2)
    expect(q(detail+'.temp-bar-track').first).to_be_visible()
    expect(q(detail+'.week-freezing')).to_contain_text('最高気温')
    expect(q(detail+'.week-confidence')).to_have_count(0)
    expect(q('.day-entry:first-of-type .week-ranges')).to_have_count(0)
    expect(q('.day-entry:nth-of-type(3) .week-confidence')).to_contain_text('信頼度 A（高い）')
    expect(q('.day-entry:nth-of-type(4) .week-confidence')).to_contain_text('信頼度 C（やや低い）')
    expect(q('.day-entry:nth-of-type(5) .week-confidence')).to_contain_text('信頼度 B（やや高い）')
    expect(q('.day-entry:nth-of-type(2) .day-more')).to_contain_text('曇り')
    expect(q('.day-entry[open]')).to_have_count(1)
    q('#dailyExtraToggle').click()
    expect(q('.day-entry[open]')).to_have_count(7)
    def fits():
        issues=page.evaluate("""() => Array.from(document.querySelectorAll('.day-cols > span,#accValues > span,.week-estimate,.week-estimate > span,.week-confidence'))
            .filter(el=>el.scrollWidth>el.clientWidth+2).map(el=>[el.textContent,el.clientWidth,el.scrollWidth])""")
        check(not issues, f'forecast clipping {issues}')
        check(page.evaluate('''() => [...document.querySelectorAll('.week-estimate .temp-bar-track')].every(e=>{
          const {left,right}=e.querySelector('.temp-bar-fill').getBoundingClientRect();
          const dot=e.querySelector('b').getBoundingClientRect();
          const center=dot.left+dot.width/2;
          return right>left&&center>=left-1&&center<=right+1;
        })'''),'forecast marker outside range')
        check(page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),'forecast overflow')
    fits()
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        fits()
        page.set_viewport_size({'width':390,'height':844})
    q('#dailyExtraToggle').click()
    expect(q('.day-entry[open]')).to_have_count(0)
    page.evaluate("""() => {
      const city=getSelectedCity(),data=weatherDataByCity[city.id];
      renderDailyList(city,data);renderAccum(city,data);
    }""")
    page.evaluate("""() => {
        delete jmaTempsStore[jmaCityKey(getSelectedCity())];
        localStorage.removeItem(dayHistoryKey);
    }""")
    print(f'{width}px JMA weekly forecast, ranges, confidence, chart, gaps, revisions and snow totals OK',flush=True)


def test_dayview(page,width):
    from playwright.sync_api import expect
    q=page.locator
    page.evaluate("renderHourlyStrip(weatherDataByCity[selectedCityId])")
    expect(q('#dayPlotArt .dp-curve')).to_have_count(1)
    # A vertical SVG line has a zero-width bounding box. Check its paint and coordinates.
    expect(q('#dayPlotArt > svg')).to_be_visible()
    expect(q('#dayPlotArt .wx-glyph').first).to_be_visible()
    check(q('#dayPlotArt .dp-current').evaluate('''line => {
        const css=getComputedStyle(line), x=line.x1.baseVal.value;
        const step=(line.ownerSVGElement.viewBox.baseVal.width-44)/24;
        return css.stroke!=='none' && parseFloat(css.strokeWidth)>0 && css.visibility==='visible'
          && Math.abs(x-(35+step/3))<0.01 && line.getTotalLength()>150;
    }'''),'current time marker at 07:20')
    expect(q('#dayPlotArt .dp-trip')).to_have_count(6)
    expect(q('#dayPlotArt .dp-night').first).to_be_visible()
    expect(q('#dayPlotSnow')).to_have_attribute('aria-pressed','true')
    expect(q('#dayPlotArt .dp-deep')).to_have_count(1)
    q('#dayPlotNext').click()
    q('#dayPlotNext').click()
    expect(q('#dayPlotTitle')).to_contain_text('今日9〜10時')
    expect(q('#dayPlotNumbers')).to_contain_text('2.5cm')
    q('#dayPlotRain').click()
    expect(q('#dayPlotNumbers')).to_contain_text('2.0mm')
    q('#dayPlotCursor').press('End')
    expect(q('#dayPlotTitle')).to_contain_text('明日6〜7時')
    expect(q('#dayPlotNumbers')).to_contain_text('—')
    q('#dayPlotNow').click()
    expect(q('#dayPlotCursor')).to_have_value('0')
    q('#dayListBtn').click()
    expect(q('#dayGraph')).to_be_hidden()
    expect(q('#hourlyStripContainer')).to_be_visible()
    expect(q('[data-forecast-hour="9"]')).to_contain_text('2.5')
    check(page.evaluate('buildSettingsPayload().hourList'),'hour list preference')
    q('#dayGraphBtn').click()
    q('#dayPlotSnow').click()
    expect(q('#dayGraph')).to_be_visible()
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),'graph overflow')
        page.set_viewport_size({'width':390,'height':844})
    page.evaluate("""() => {
      const city=getSelectedCity(), src=weatherDataByCity[city.id], d=structuredClone(src);
      const check=(ok,msg)=>{if(!ok) throw Error(msg)};
      const old=amedas10mCache, el=wxEl('wxCompare');
      try {
        const am={stationId:'s',ymd:'20260115',timeStr:'07:10',temp:-6,wind:2};
        amedas10mCache={[city.id+'_yesterday']:{stationId:'s',ymd:'20260114',
          rows10m:[{time:'07:10',temp:-3,wind:1.5}]}};
        wxCompare(city,d,am);
        check(!el.hidden&&el.textContent.includes('−3.0℃')&&el.textContent.includes('+0.5m/s'),'same time');
        for(const part of [{timeStr:'07:00'},{stationId:'other'},{ymd:'20260114'}]){
          wxCompare(city,d,{...am,...part});
          check(el.hidden,'incorrect comparison');
        }
      } finally {amedas10mCache=old}
      const plan=(hour=7)=>wxSnowPlan(d,{day:'2026-01-15',hour});
      check(plan().total===null,'incomplete snow');
      const h=d.hourly;
      h.snowfall.fill(0);
      h.snowfall[52]=3;h.snowfall[53]=3;h.temperature_2m[55]=-6;
      h.snowfall[45]=12;h.snowfall[56]=14;
      check(plan().total===6 && plan().peakTime==='3時〜5時' && plan().atSeven===-6,'peak');
      check(plan(6).total===0,'before 7');
      h.snowfall[51]=null;
      check(plan().total===null,'missing 1h snow');
      h.snowfall[51]=0;
      try {wxOffline=true;check(plan().total===null,'offline snow')} finally {wxOffline=false}
      h.snowfall[40]=0.5;h.wind_speed_10m[41]=9;
      wxHighlights(d,city);
      check(wxEl('wxChanges').textContent.includes('15時台')&&wxEl('wxChanges').childElementCount===2,'changes');
      window.testDayOriginal=src;
      weatherDataByCity[city.id]=d;
      wxShowPlan(d,true);
    }""")
    expect(q('#planResult')).to_have_attribute('data-over','true')
    expect(q('#planResult')).to_have_attribute('data-level','need')
    expect(q('#planResult')).to_contain_text('雪かき必要')
    q('#snowPlan > summary').click()
    expect(q('#planPeak')).to_contain_text('3時〜5時')
    q('#snowLimit').select_option('10')
    expect(q('#planResult')).to_have_attribute('data-over','false')
    expect(q('#planResult')).to_have_attribute('data-level','none')
    check(page.evaluate('buildSettingsPayload().snowLimit===10'),'snow setting')
    q('#snowLimit').select_option('3')
    expect(q('#planResult')).to_have_attribute('data-level','many')
    q('#snowLimit').select_option('5')
    q('#snowPlan > summary').click()
    page.evaluate("""() => {
      const city=getSelectedCity(), data=window.testDayOriginal;
      weatherDataByCity[city.id]=data;
      delete window.testDayOriginal;
      renderAccum(city,data);wxHighlights(data,city);
    }""")
    print(f'{width}px dayview, comparisons and overnight snow OK',flush=True)



def test_city_scenes(page,width):
    from playwright.sync_api import expect
    q=page.locator
    page.evaluate("""() => {
      const data=weatherDataByCity[selectedCityId], sky=wxEl('wxSky'), host=wxEl('wxScenery');
      const city=DEFAULT_CITIES[0], test=(ok,l)=>{if(!ok)throw Error(l)};
      const at=t=>new Date('2026-01-15T'+t+':00+09:00');
      for(const [t,value] of [['05:49','night'],['06:20','dawn'],['11:45','day'],['16:05','dusk'],['18:00','night']]){
        test(sceneConditions(city,data,at(t)).stage===value,'stage '+t);
      }
      for(const [m,value] of [['01','winter'],['04','spring'],['07','summer'],['10','autumn']]){
        test(sceneConditions(city,data,new Date('2026-'+m+'-15T01:00:00Z')).season===value,'month '+m);
      }
      test(sceneConditions({id:'current_location',areaName:'札幌市中央区'},data,at('12:15')).id==='sapporo','ward');
      test(sceneConditions({id:'another'},data,at('12:00')).id==='landscape','default view');
      const pics=new Set();
      for(const spot of DEFAULT_CITIES){
        updateScene(spot,data,at('12:15'));
        const svg=host.querySelector('svg');
        test(sky.dataset.scene===spot.id&&svg&&svg.clientHeight>0&&svg.clientWidth>0,'city '+spot.id);
        test(!/NaN|undefined|Infinity/.test(svg.outerHTML),'invalid SVG '+spot.id);
        test(svg.querySelectorAll('path').length>5&&!svg.querySelector('image,script,foreignObject'),'local artwork');
        pics.add(svg.innerHTML);
      }
      test(pics.size===10,'distinct city artwork');
      for(const [weather_code,kind] of [[0,'clear'],[1,'clear'],[3,'cloud'],[45,'fog'],[65,'rain'],[75,'snow'],[95,'storm'],[null,'cloud']]){
        updateScene(city,{...data,current:{...data.current,weather_code}},at('16:05'));
        test(sky.dataset.sky===kind,'weather '+kind);
      }
      updateScene(city,data,at('07:20'));
      const svg=host.firstElementChild;
      updateScene(city,data,at('07:21'));
      test(svg===host.firstElementChild&&host.querySelector('text').textContent==='07:21','tower clock');
      updateScene(getSelectedCity(),data);
    }""")
    expect(q('#wxSky')).to_have_attribute('data-scene','sapporo')
    expect(q('#wxScenery svg')).to_be_visible()
    expect(q('#wxScenery')).to_have_attribute('aria-hidden','true')
    expect(q('#wxScenery')).to_have_attribute('data-motion','on')
    reveal_click(page, '#sceneMotion')
    expect(q('#wxScenery')).to_have_attribute('data-motion','off')
    check(page.evaluate("!loadUiState().sceneMotion&&!buildSettingsPayload().sceneMotion"),'motion saved')
    check(page.evaluate("getComputedStyle(wxEl('wxScenery'),'::after').animationPlayState==='paused'"),'paused')
    reveal_click(page, '#sceneMotion')
    expect(q('#wxScenery')).to_have_attribute('data-motion','on')
    check(page.evaluate("getComputedStyle(wxEl('wxScenery'),'::after').animationPlayState==='running'"),'running')
    page.emulate_media(reduced_motion='reduce')
    expect(q('#wxScenery')).to_have_attribute('data-motion','off')
    expect(q('#sceneMotion')).to_be_disabled()
    page.emulate_media(reduced_motion='no-preference')
    expect(q('#wxScenery')).to_have_attribute('data-motion','on')
    page.keyboard.press('Escape')
    def fit():
        check(page.evaluate("""() => {
          const rect=wxEl('wxSky').getBoundingClientRect(),svg=wxEl('wxScenery').firstElementChild.getBoundingClientRect();
          return Math.abs(rect.width-svg.width)<2&&Math.abs(rect.height-svg.height)<2&&
            document.documentElement.scrollWidth<=innerWidth+1&&
            ['currentTemp','currentCondition','wxFeel'].every(id=>wxEl(id).getBoundingClientRect().right<rect.left+rect.width*.8);
        }"""),'city background layout')
    fit()
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        fit()
        page.set_viewport_size({'width':390,'height':844})
    print(f'{width}px city scenes, weather, seasons and reduced motion OK',flush=True)



def test_gallery(page,width):
    from playwright.sync_api import expect
    q=page.locator
    before=page.evaluate("() => [selectedCityId,wxEl('currentTemp').textContent,wxEl('wxSky').dataset.scene]")
    q('#openSceneGallery').click()
    modal=q('#sceneGallery')
    expect(modal).to_be_visible()
    expect(q('#galleryCity')).to_have_value('sapporo')
    expect(q('#galleryArt svg')).to_be_visible()
    expect(q('#galleryArt text')).to_have_text(q('#wxScenery text').text_content())
    expect(q('#galleryCity option')).to_have_count(10)
    def fits():
        check(page.evaluate("""() => {
            const m=wxEl('sceneGallery'), frame=wxEl('galleryFrame'), svg=wxEl('galleryArt').firstElementChild;
            return m.scrollWidth<=m.clientWidth+1 && frame.clientWidth>230 &&
              Math.abs(frame.clientHeight-svg.clientHeight)<2 && Math.abs(frame.clientWidth-svg.clientWidth)<2 &&
              m.getBoundingClientRect().right<=innerWidth+1;
        }"""),'gallery layout')
    fits()
    if width==390:
        page.set_viewport_size({'width':320,'height':640})
        fits()
        page.set_viewport_size({'width':844,'height':390})
        fits()
        page.set_viewport_size({'width':390,'height':844})
    for stage in ['dawn','day','dusk','night']:
        q('#galleryTime [data-stage="'+stage+'"]').click()
        expect(q('#galleryFrame')).to_have_attribute('data-stage',stage)
        expect(q('#galleryTime [aria-pressed=true]')).to_have_count(1)
    expect(q('#galleryArt text')).to_have_text('21:00')
    q('#gallerySeason').select_option('autumn')
    q('#galleryWeather').select_option('snow')
    page.emulate_media(reduced_motion='reduce')
    expect(q('#galleryArt')).to_have_attribute('data-motion','off')
    page.emulate_media(reduced_motion='no-preference')
    expect(q('#galleryArt')).to_have_attribute('data-motion','on')
    for city in page.evaluate("DEFAULT_CITIES.map(c=>c.id)"):
        q('#galleryCity').select_option(city)
        expect(q('#galleryFrame')).to_have_attribute('data-scene',city)
        expect(q('#galleryFrame')).to_have_attribute('data-season','autumn')
        expect(q('#galleryFrame')).to_have_attribute('data-sky','snow')
        check(page.evaluate("""() => {
            const ids=Array.from(document.querySelectorAll('#galleryArt [id],#wxScenery [id]'),e=>e.id);
            return ids.length===new Set(ids).size && !/NaN|undefined|Infinity/.test(wxEl('galleryArt').innerHTML)
              && wxEl('galleryPlace').textContent.length>0;
        }"""),'gallery SVG '+city)
    q('#galleryNext').click()
    expect(q('#galleryCity')).to_have_value('sapporo')
    q('#galleryPrev').click()
    expect(q('#galleryCity')).to_have_value('tokyo')
    page.keyboard.press('ArrowRight')
    expect(q('#galleryCity')).to_have_value('sapporo')
    q('#galleryFrame').evaluate("""el=>{
        for(const [type,clientX] of [['pointerdown',160],['pointerup',50]])
          el.dispatchEvent(new PointerEvent(type,{isPrimary:true,pointerId:2,clientX,clientY:80,button:0}));
    }""")
    expect(q('#galleryCity')).to_have_value('hakodate')
    q('#galleryReset').click()
    expect(q('#galleryCity')).to_have_value('sapporo')
    q('#galleryWeather').select_option('rain')
    q('#galleryNext').click()
    page.keyboard.press('Escape')
    expect(modal).to_be_hidden()
    expect(q('#openSceneGallery')).to_be_focused()
    q('#openSceneGallery').click()
    expect(q('#galleryCity')).to_have_value('sapporo')
    expect(q('#galleryFrame')).to_have_attribute('data-sky',q('#wxSky').get_attribute('data-sky'))
    q('#galleryClose').click()
    expect(modal).to_be_hidden()
    check(page.evaluate("() => [selectedCityId,wxEl('currentTemp').textContent,wxEl('wxSky').dataset.scene]")==before,'gallery isolation')
    print(f'{width}px gallery layout, navigation and isolation OK',flush=True)



def test_board_layout(page,width):
    from playwright.sync_api import expect
    q=page.locator
    page.evaluate("scrollTo(0,0)")
    expect(q('#wxDock')).to_be_hidden()
    pin=q('#cityButtons [data-city-id="hakodate"] .city-pin')
    pin.click()
    expect(pin).to_have_attribute('aria-pressed','true')
    expect(q('#cityButtons .city-tile').first).to_have_attribute('data-city-id','hakodate')
    check(page.evaluate("loadUiState().boardPrefs.pinned[0]==='hakodate'&&selectedCityId==='sapporo'"),'pin without selecting')
    pin.click()
    expect(q('#cityButtons .city-tile').first).to_have_attribute('data-city-id','sapporo')
    q('#wxSky').evaluate("""el=>{
       for(const [type,clientX] of [['pointerdown',230],['pointerup',80]])
         el.dispatchEvent(new PointerEvent(type,{isPrimary:true,pointerId:2,clientX,clientY:80,button:0}));
    }""")
    expect(q('#wxSky')).to_have_attribute('data-city','hakodate')
    reveal_click(page, '#openBoardMenu')
    q('#bmFeed [data-target="dayPanel"]').click()
    expect(q('#wxDock')).to_be_visible()
    expect(q('#dockName')).to_have_text('函館市')
    q('#dockSelect').select_option('sapporo')
    expect(q('#dockName')).to_have_text('札幌市')
    expect(q('#dockTemp')).to_have_text(q('#currentTemp').inner_text()+'℃')
    check(page.evaluate("(()=>{const d=wxEl('dayPanel').getBoundingClientRect().top-boardEdge()-54;const end=scrollY>=document.documentElement.scrollHeight-innerHeight-1;return Math.abs(d)<6||(end&&d>0)})()"),'preserve position')
    page.evaluate("wxShowWarnings('warning',['大雪警報'])")
    expect(q('#dockAlert')).to_contain_text('警報')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        page.evaluate("boardJump('dayPanel')")
        check(page.evaluate("wxEl('wxDock').scrollWidth<=innerWidth+1&&wxEl('dockName').clientWidth>40"),'narrow dock')
        page.set_viewport_size({'width':390,'height':844})
        page.evaluate("boardJump('dayPanel')")
    q('#dockAlert').click()
    expect(q('#jmaWarningBox')).to_have_js_property('open',True)
    page.evaluate("wxEl('jmaWarningBox').open=false;wxShowWarnings('none',['テスト']);boardJump('dayPanel')")
    q('#dockJump').click()
    # 表示の編集（v2 の3段構成：同じ段の中で並べ替え、カードごとに表示・非表示）
    q('#bmEdit').click()
    q('#bmRows [data-card="dayBoard"] button').last.click()  # 週間予報を「この先」の段で下へ
    q('#bmRows [data-card="conditionDetailCard"] input').uncheck()
    q('#bmApply').click()
    expect(q('#conditionDetailCard')).to_be_hidden()
    expect(q('#nowCard')).to_be_visible()
    check(page.evaluate("""() => {
      const p=loadUiState().boardPrefs;
      return p.order.indexOf('hourlyCard')<p.order.indexOf('dayBoard') && buildSettingsPayload().boardPrefs.hidden.includes('conditionDetailCard');
    }"""),'layout prefs')
    page.evaluate("boardJump('hourlyCard')")
    q('#dockJump').click()
    expect(q('#bmFeed [data-target="conditionDetailCard"]')).to_have_count(0)
    q('#bmFeed [data-target="radarCard"]').click()
    expect(q('#radarCard')).to_be_in_viewport()
    # 横長画面ではレーダーが上の方にあり、移動後は先頭バーが出ないことがある
    if q('#dockTop').is_visible():
        q('#dockTop').click()
    else:
        page.evaluate("boardJump('top')")
    expect(q('#wxDock')).to_be_hidden()
    reveal_click(page, '#openBoardMenu')
    q('#bmEdit').click()
    q('#bmReset').click()
    q('#bmApply').click()
    expect(q('#conditionDetailCard')).to_be_visible()
    check(page.evaluate("(()=>{const p=loadUiState().boardPrefs;return p.order.indexOf('dayBoard')<p.order.indexOf('hourlyCard')&&!p.hidden.length})()"),'layout reset')
    q('#wxBrief > summary').click()
    page.wait_for_function("loadUiState().boardPrefs.expanded.includes('wxBrief')")
    q('#wxBrief > summary').click()
    page.wait_for_function("!loadUiState().boardPrefs.expanded.includes('wxBrief')")
    check(page.evaluate("""() => {
      const p=boardPreferences({order:['bad','dayPanel','dayPanel'],hidden:['nowCard','jmaWarningBox'],pinned:[null,'bad']});
      return p.order.length===6&&!p.hidden.length&&!p.pinned.length;
    }"""),'layout import')
    print(f'{width}px board layout, dock, favorites, swipe and shortcuts OK',flush=True)



def test_overview(page,width):
    from playwright.sync_api import expect
    q=page.locator
    check(page.evaluate("""() => {
      for(let i=0;i<24;i++){
        const slots=dayPlot.rows.map((r,j)=>({...r,hour:i+j}));
        const groups=groupHours(slots);
        if(groups.length<4||groups.length>5||groups.flatMap(g=>g.slots).some((r,j)=>r!==slots[j])||
           groups.flatMap(g=>g.slots).length!==24) return false;
      }
      const stamp=Date.now();
      return ageState(stamp-30*60000,30)==='ok' && ageState(stamp-31*60000,30)==='late'
        && ageState(stamp-16*60000,15)==='late' && ageState(null,30)==='missing'
        && ageState(stamp-25*3600000,1440)==='late'
        && amTime({ymd:'20260115',timeStr:'07:20'})===stamp;
    }"""),'period boundaries and source timestamps')
    # スマホ幅ではカードが畳まれている（v22.x）。時間帯の表示を見るため 24時間予報 を開く
    if page.evaluate("wxEl('dayPanel').classList.contains('is-folded')"):
        q('#dayPanel .card-fold-btn').click()
    expect(q('#periodView')).to_be_visible()
    expect(q('#periodGrid button')).to_have_count(5)
    expect(q('#periodGrid button').first).to_contain_text('2.5cm')
    expect(q('#periodGrid button').last.locator('.ph-amount')).to_have_text('—')
    q('#periodGrid button').first.click()
    expect(q('#periodDetail tbody tr')).to_have_count(5)
    expect(q('#periodDetail')).to_contain_text('2.5')
    q('#periodGrid button').nth(3).click()
    expect(q('#periodDetail tbody tr')).to_have_count(10)
    expect(q('#periodDetail')).to_contain_text('翌0時')
    if width==390:
        page.set_viewport_size({'width':320,'height':700})
        check(page.evaluate("wxEl('periodView').scrollWidth<=wxEl('periodView').clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1"),'small periods')
        page.set_viewport_size({'width':390,'height':844})
    q('#dayGraphBtn').click()
    expect(q('#periodView')).to_be_hidden()
    q('#dayPeriodBtn').click()
    check(page.evaluate("loadUiState().periodView && buildSettingsPayload().periodView"),'period saved')
    page.evaluate("""() => {
      window.demo213={data:weatherDataByCity,am:amedasLatestByCity,pins:boardPrefs.pinned};
      const d=structuredClone(weatherDataByCity.sapporo);
      d.boardFetchedAt=Date.now();
      const h=structuredClone(d);
      h.daily.snowfall_sum[1]=8.5;
      const a=structuredClone(d);
      a.daily.snowfall_sum[1]=null;
      weatherDataByCity={sapporo:d,hakodate:h,asahikawa:a};
      amedasLatestByCity={sapporo:{at:Date.now(),timeStr:'07:20',temp:-1,snow:12,wind:2},
        hakodate:{at:Date.now(),timeStr:'07:20',temp:3,snow:0,wind:7},
        asahikawa:{at:Date.now(),timeStr:'07:20',temp:-8,snow:45,wind:4}};
      boardPrefs.pinned=['hakodate','asahikawa'];
      amFailedCities.delete('sapporo');
      refreshFreshness();
    }""")
    q('#freshOpen').click()
    expect(q('#freshDialog')).to_be_visible()
    expect(q('#freshItems > div')).to_have_count(5)
    expect(q('#freshItems [data-source="obs"]')).to_contain_text('07:20')
    expect(q('#freshItems [data-source="forecast"] [data-state]')).to_have_attribute('data-state','ok')
    page.evaluate("weatherDataByCity.sapporo.boardFetchedAt-=3600000;refreshFreshness()")
    expect(q('#freshItems [data-source="forecast"]')).to_contain_text('更新遅れ')
    page.evaluate("wxOffline=true;refreshFreshness()")
    expect(q('#freshItems [data-source="forecast"]')).to_contain_text('取得失敗')
    page.evaluate("wxOffline=false;weatherDataByCity.sapporo.boardFetchedAt=Date.now()")
    q('#freshClose').click()
    reveal_click(page, '#openCompareModalBtn')
    rows=q('#cityCompareTableBody tr')
    expect(q('#cmpHighlights')).to_contain_text('旭川市')
    expect(q('#cmpHighlights')).to_contain_text('函館市')
    for mode,name in [('temp-asc','旭川市'),('temp-desc','函館市'),('depth-desc','旭川市'),('wind-desc','函館市'),('snow-desc','函館市')]:
        q('#cmpSort').select_option(mode)
        expect(rows.first).to_contain_text(name)
    expect(rows.first).to_contain_text('+4.0°')
    expect(rows.nth(1).locator('[data-metric="snow"]')).to_have_text('0')
    expect(rows.nth(2).locator('[data-metric="snow"]')).to_have_text('—')
    q('#cmpFavorites').click()
    expect(rows).to_have_count(2)
    if width==390:
        page.set_viewport_size({'width':320,'height':700})
        check(page.evaluate("Array.from(document.querySelectorAll('.cmp-scroll,.cmp-window')).every(el=>el.scrollWidth<=el.clientWidth+1)"),'small comparison')
        page.set_viewport_size({'width':390,'height':844})
    q('#cmpFavorites').click()
    q('#cityCompareClose').click()
    page.evaluate("""() => {
      weatherDataByCity=demo213.data;amedasLatestByCity=demo213.am;boardPrefs.pinned=demo213.pins;
      delete window.demo213;
    }""")
    q('#dayGraphBtn').click()
    print(f'{width}px overview periods, freshness and comparison OK',flush=True)



def test_places(page,width,assets):
    from playwright.sync_api import expect
    q=page.locator
    page.add_style_tag(content=assets[0])
    page.add_script_tag(content=assets[1])
    page.evaluate("""() => {
      const real=window.fetch;
      const table=(name,cols)=>'<h3>'+name+'（十勝地方）2025年12月（日ごとの値）</h3><table><tr><th>降水量 気温 風速 積雪</th></tr><tr><td>'+cols.split('|').join('</td><td>')+'</td></tr></table>';
      window.fetch=async (url,...args)=>{
        if(String(url).includes('address-search/AddressSearch'))return new Response(JSON.stringify([{properties:{title:'北海道新得町'},geometry:{coordinates:[142.84,43.07667]}}]));
        if(String(url).includes('block_no=0113'))return new Response(table('新得','1|3.5|2.5|0.5|16.2|17.9|14.7|91|66|0.7|2.3|南|3.9|南南東|南|0.0|0|0'));
        if(String(url).includes('block_no=47417'))return new Response(table('帯広','1|1006.3|1009.5|1.5|1.0|0.5|6.7|14.7|1.5|59|42|5.1|12.4|西|25.0|西南西|5.5|--|--|晴時々曇|曇'));
        return real(url,...args);
      };
      Object.defineProperty(navigator,'geolocation',{configurable:true,value:{getCurrentPosition:cb=>cb({coords:{latitude:43.07667,longitude:142.84}})}});
      wxEl('pbOpen').click();
      pbMonth.value='2025-12';pbChangeMonth();
    }""")
    expect(q('#pbStation option[value=shintoku]')).to_have_count(0)
    check(page.evaluate("""() => {
      if(pbCatalog.size<1000||new Set([...pbCatalog.values()].map(s=>s.region)).size!==60)return false;
      for(const s of pbCatalog.values()){
        if(!pbCoords(s.lat,s.lon)||!s.region||pbFromUrl(pbUrl(s.k,'2025-12')).key!==s.k)return false;
      }
      return pbFind('さっぽろ')[0].name==='札幌'&&pbFind('新得町')[0].k==='shintoku'&&
        pbFind('おびひろ')[0].name==='帯広'&&pbFind('那覇')[0].name==='那覇'&&
        !pbReference({name:'池田'})&&pbReference({name:'新得'}).k==='shintoku';
    }"""),'station roster and names')
    q('#pbPlace > summary').click()
    q('#pbQuery').fill('しんとく')
    expect(q('#pbHits strong').first).to_contain_text('新得')
    q('#pbQuery').fill('新得町')
    q('#pbTown').click()
    q('#pbTowns button').filter(has_text='北海道新得町').click()
    expect(q('#pbHits strong').first).to_contain_text('100 m未満')
    q('#pbHere').click()
    expect(q('#pbFindNote')).to_contain_text('現在地')
    q('#pbLat').fill('43.07667')
    q('#pbLon').fill('142.84')
    q('#pbCoord').click()
    expect(q('#pbHits strong').first).to_contain_text('新得')
    q('#pbMapToggle').click()
    expect(q('#pbMap')).to_be_visible()
    page.evaluate("pbMap.fire('click',{latlng:L.latLng(43.07667,142.84)})")
    expect(q('#pbFindNote')).to_contain_text('地図')
    q('#pbMapToggle').click()
    q('[data-check=shintoku]').click()
    expect(q('#pbHits .pb-check').first).to_contain_text('天気推定可 1日')
    if width==390:
        page.set_viewport_size({'width':320,'height':700})
        check(q('#pastBoard').evaluate('e=>e.scrollWidth<=e.clientWidth+1'),'320px station search')
        page.set_viewport_size({'width':390,'height':844})
    q('[data-pick=shintoku]').click()
    expect(q('#pbSelection')).to_contain_text('雨（推定）')
    q('#pbCompare summary').click()
    q('#pbNeighbor').select_option('obihiro')
    q('#pbMatch').click()
    expect(q('#pbCompareRows .pb-diff')).to_contain_text('晴時々曇')
    expect(q('#pbSelection')).to_contain_text('雨（推定）')
    check(page.evaluate("""() => !pbCSV(pbStore.get(pbToken()),pbDates()).includes('晴時々曇')"""),'compare never changes report')
    q('#pbManage summary').click()
    q('#pbUp').click()
    q('#pbStar').click()
    expect(q('#pbStation option').nth(1)).to_have_text('★ 新得（北海道・十勝）')
    q('#pbJobName').fill('地点テスト')
    q('#pbJobSave').click()
    q('#pbRemove').click()
    expect(q('#pbManageNote')).to_contain_text('業務に登録中')
    q('#pbStation').select_option('sapporo')
    q('#pbProject').select_option('地点テスト')
    expect(q('#pbStation')).to_have_value('shintoku')
    expect(q('#pbSelection')).to_contain_text('雨（推定）')
    check(page.evaluate("""() => {
      for (const k of pbDefaults.slice(0,7))pbChoose(k);
      pbChoose('shintoku','地点テスト');
      const backup=buildSettingsPayload().reportPlaces;
      if(backup.recent.length!==5||backup.recent[0]!=='shintoku'||backup.jobs.length!==1)return false;
      const empty=pbPrefs({version:2,stars:[],jobs:[],recent:[],stations:[]});
      pbImport(empty);
      if(pbPlaces.order.length)return false;
      pbImport(pbPrefs(JSON.parse(JSON.stringify(backup))));
      let rejected=false;
      try{pbPrefs({...backup,stations:[['x','bad','url']]})}catch{rejected=true}
      return rejected&&JSON.stringify(pbBackup())===JSON.stringify(backup)&&pbStation.value==='shintoku';
    }"""),'station preferences backup and validation')
    q('#pbClose').click()
    page.reload()
    check(page.evaluate("pbStation.value==='shintoku'&&pbStarred('shintoku')&&pbPlaces.jobs[0][0]==='地点テスト'"),'station persistence')
    print(f'{width}px station search, GPS, map, project, comparison and backup OK',flush=True)


def test_past(page,width):
    from playwright.sync_api import expect
    from pathlib import Path
    q=page.locator
    reveal_click(page, '#pbOpen')
    expect(q('#pastBoard')).to_be_visible()
    check(page.evaluate("""() => {
      const a=pbCell('rain','--'),b=pbCell('rain','0.0'),c=pbCell('rain','1.0]'),missing=pbCell('rain','///');
      const sum=x=>pbSummary(x.map(rain=>({rain})),'rain','sum');
      const cols='1|1006.3|1009.5|1.5|1.0|0.5|6.7|14.7|1.5|59|42|5.1|12.4|西|25.0|西南西|5.5|--|--|雨時々晴|曇'.split('|');
      const html='<h3>札幌（石狩地方)　2025年12月（日ごとの値）</h3><table><tr><th>降水量 気温 風速 積雪</th></tr><tr><td>'+cols.join('</td><td>')+'</td></tr></table>';
      const row=pbHtml(html,'sapporo','2025-12').rows['2025-12-01'];
      let reject=false;
      try{pbHtml(html,'obihiro','2025-12')}catch{reject=true}
      return reject&&row.wind.num===12.4&&row.hi.num===14.7&&row.sky.value==='雨時々晴'&&row.snow.value==='--'&&
        a.value==='--'&&b.value==='0.0'&&sum([a,b])==='0 mm'&&sum([b,c])==='集計対象外'&&sum([missing])==='集計対象外'&&
        pbDays('2024-02')===29&&pbDays('2025-02')===28;
    }"""),'monthly source and quality')
    sample=('ダウンロードした時刻：2026/01/15 07:10:00\n\n,札幌,札幌,札幌,札幌,札幌,札幌,札幌\n'
            '年月日,最高気温(℃),最高気温(℃),降水量の合計(mm),降水量の合計(mm),降水量の合計(mm),天気概況(昼),天気概況(昼)\n'
            ',,品質情報,,現象なし情報,品質情報,,品質情報\n'
            '2025/12/1,4.0,8,0.0,1,8,晴,8\n2025/12/2,-3.0,5,0.0,0,8,雪,8\n2025/12/3,1,4,, ,1,,1\n')
    def upload(txt,enc):
        q('#pbFile').set_input_files({'name':'obs.csv','mimeType':'text/csv','buffer':txt.encode(enc)})
    upload(sample,'cp932')
    expect(q('#pbSource')).to_contain_text('3/31日分')
    expect(q('#pbGrid button')).to_have_count(31)
    expect(q('#pbMetric')).to_have_value('weather')
    expect(q('#pbGrid button').first).to_contain_text('晴れ')
    expect(q('#pbGrid button').nth(2)).to_contain_text('要確認')
    expect(q('#pbCounts')).to_contain_text('3日分')
    check(page.evaluate(r"""() => {
      const verify=(value,label)=>{if(!value)throw Error(label)};
      const cols='1|3.5|2.5|0.5|16.2|17.9|14.7|91|66|0.7|2.3|南|3.9|南南東|南|0.0|0|0'.split('|');
      const html='<h3>新得（十勝地方)　2025年12月（日ごとの値）</h3><table><tr><th>降水量 気温 風速 積雪</th></tr><tr><td>'+cols.join('</td><td>')+'</td></tr></table>';
      const s=pbHtml(html,'shintoku','2025-12'),d='2025-12-01',row=s.rows[d];
      verify(!row.sky&&row.sun.num===0&&row.gust.num===3.9&&pbReport(s,d,'simple').text==='雨（推定）','Shintoku column order');
      verify(pbReport(s,d,'raw').text===''&&pbFromUrl(s.origin).key==='shintoku','raw / station URL');
      let reject=false;
      try{pbFromUrl('https://example.com/stats/etrn/?prec_no=20&block_no=0113')}catch{reject=true}
      verify(reject,'reject third-party URL');
      for(const [sky,main,label] of [['晴後一時曇','晴れ','晴れのち一時曇り'],['曇時々晴','曇り','曇り時々晴れ'],['曇一時雨','曇り','曇り一時雨'],['雨後晴','雨','雨のち晴れ'],['雪時々曇','雪','雪時々曇り'],['霧雨','雨','霧雨'],['霧','霧','霧'],['快晴','晴れ','快晴']]){
        const w=pbAuto({sky:pbCell('sky',sky)});
        verify(w.short===main&&w.long===label,sky);
      }
      const guess=(r,h,n)=>pbAuto({rain:pbCell('rain',r),sun:pbCell('sun',h),snow:pbCell('snow',n)}).short;
      verify(guess('0','6','0')==='晴れ'&&guess('0','1','0')==='曇り'&&guess('0','3','0')==='要確認'&&guess('0','7]','0')==='要確認'&&guess('1','3','1')==='雪','daily estimates');
      verify(pbAuto({night:{value:'晴'}}).short==='要確認'&&pbAuto({...row,sky:pbCell('sky','晴','4')}).short==='要確認','missing/quality');
      const csv=pbReadCsv(',新得,新得,新得,新得\n年月日,日照時間(時間),日照時間(時間),降水量の合計(mm),降水量の合計(mm)\n,,品質情報,,品質情報\n2025/12/1,8.0,8,0,8\n');
      verify(pbReport(csv,d,'simple').text==='晴れ（推定）','sunshine CSV');
      const src=pbStore.get(pbToken()),dates=pbDates();
      const rows=pbTSV(src,dates,'simple','weather').split('\r\n');
      verify(rows.length===31&&rows.slice(0,4).join('|')==='晴れ|雪|要確認|'&&rows[30]==='','Excel vertical alignment');
      verify(pbTSV(src,dates,'simple','date').startsWith('2025/12/01\t晴れ\r\n2025/12/02\t雪')&&pbTSV(src,dates,'simple','all').split('\r\n').length===32,'Excel full paste');
      verify(pbSafe('=1+2')==="'=1+2"&&pbSafe('-3.0')==='-3.0','formula protection');
      return true;
    }"""),'monthly weather and nearby stations')
    q('#pbGrid button').first.click()
    q('#pbEditor [data-weather="霧"]').click()
    expect(q('#pbSelection')).to_contain_text('手動')
    expect(q('#pbGrid button').first).to_contain_text('霧')
    check(page.evaluate("""() => {
      const src=pbStore.get(pbToken()),d=pbFocus;
      return pbManual(src,d)==='霧'&&!pbManual({...src,name:'網走'},d)&&!pbManual({...src,station:'sapporo'},d)&&pbCSV(src,pbDates()).includes('"霧","手動","晴"');
    }"""),'manual attribution')
    q('#pbFormat').select_option('raw')
    expect(q('#pbSelection')).to_contain_text('晴')
    expect(q('#pbEditor')).to_be_hidden()
    q('#pbFormat').select_option('long')
    q('#pbFree').fill('曇りのち雪')
    q('#pbSave').click()
    expect(q('#pbSelection')).to_contain_text('曇りのち雪')
    q('#pbUndo').click()
    q('#pbFormat').select_option('simple')
    expect(q('#pbSelection')).to_contain_text('晴れ')
    if width==390:
        page.evaluate("""() => {
          Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{window.copiedWeather=t}}});
        }""")
        q('#pbCopy [data-copy=weather]').click()
        expect(q('#pbCopyStatus')).to_contain_text('コピーしました')
        check(page.evaluate('window.copiedWeather').splitlines()[:3]==['晴れ','雪','要確認'],'copy button')
        page.evaluate('delete navigator.clipboard')
        q('#pbPlace > summary').click()
        q('#pbByUrl summary').click()
        q('#pbNameInput').fill('テスト')
        q('#pbUrlInput').fill('https://www.data.jma.go.jp/stats/etrn/index.php?prec_no=20&block_no=0000')
        q('#pbAdd').click()
        expect(q('#pbStation')).to_have_value('jma_20_0000')
        q('#pbManage summary').click()
        q('#pbRemove').click()
        expect(q('#pbStation option[value=jma_20_0000]')).to_have_count(0)
        q('#pbManage summary').click()
        q('#pbStation').select_option('file')
    q('#pbMetric').select_option('rain')
    q('#pbGrid button').first.click()
    expect(q('#pbDetail')).to_contain_text('現象なし')
    q('#pbGrid button').nth(1).click()
    expect(q('#pbDetail')).to_contain_text('準正常')
    expect(q('#pbGrid button').nth(1)).to_contain_text('0.0')
    expect(q('#pbStats')).to_contain_text('集計対象外')
    q('#pbList summary').click()
    expect(q('#pbTable tbody tr')).to_have_count(31)
    expect(q('#pbTable tbody tr').nth(1)).to_contain_text('雪')
    if width==390:
        page.set_viewport_size({'width':320,'height':700})
        check(q('#pastBoard').evaluate('e=>e.scrollWidth<=e.clientWidth+1'),'monthly 320px width')
        page.set_viewport_size({'width':390,'height':844})
    check(q('#pastBoard').evaluate('e=>e.scrollWidth<=e.clientWidth+1'),'monthly width')
    with page.expect_download() as event:
        q('#pbExport').click()
    data=Path(event.value.path()).read_bytes()
    check(data.startswith(b'\xef\xbb\xbf') and len(data.decode('utf-8-sig').splitlines())==32 and
          '2025/12/31' in data.decode() and '未取得' in data.decode() and '資料不足' in data.decode(),'monthly export')
    upload(sample.replace('札幌','釧路',1),'utf8')
    expect(q('#pbStatus')).to_contain_text('1地点')
    q('#pbClose').click()
    page.evaluate("document.querySelector('#pbObs').click()")
    expect(q('#pbGrid button').first).to_contain_text('--')
    q('#pbClose').click()
    check(page.evaluate("""() => {
      const city=getSelectedCity(),now=Date.now();
      const id='board-prior22/'+city.id+'/unit';
      localStorage.removeItem(id);
      const prev=(at,v)=>wxPrior(city,'unit',at,v,'test');
      const ok=prev(now-500,3)===null&&prev(now,6)===3&&prev(now,6)===3;
      localStorage.removeItem(id);
      wxNotices(city,'week',['a','b','c','d']);wxNotices(city,'warning',['新たに発表']);
      const lines=wxEl('wxNotices').querySelectorAll('div');
      const top=lines.length===3&&lines[0].textContent==='新たに発表';
      wxNotices(city,'week',[]);wxNotices(city,'warning',[]);
      return ok&&top&&shLine([1,null,4]).includes('最高4cm');
    }"""),'snow hub and notice scope')
    print(f'{width}px monthly / weather changes OK',flush=True)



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
    expect(page.locator('#wxHeadline')).to_contain_text('9時台に雨・雪の予想')
    expect(page.locator('#wxHeadline')).to_contain_text('11時台に風速11.0m/s')
    expect(page.locator('#wxStamp')).to_contain_text('モデル値')
    expect(page.locator('#wxSnow')).to_be_hidden()
    expect(page.locator('#mainObsPanel')).to_be_hidden()
    expect(page.locator('#tomorrowMax')).to_be_hidden()
    expect(page.locator('#wxWorkPreview')).to_be_hidden()
    page.evaluate("""() => {
      const data=weatherDataByCity[selectedCityId];
      const check=(pass,label)=>{if(!pass) throw Error(label)};
      const row={precip:0,snow:0,rain:0,wind:0,hour:23};
      check(wxHeadlineFor([row])==='雨・雪の予想なし','dry');
      check(wxHeadlineFor([row,{...row,hour:24,snow:1}])==='翌0時台に雪の予想','next day');
      check(wxHeadlineFor([{...row,snow:null}])==='降水データ不足','missing snow');
      check(wxHeadlineFor([{...row,precip:null}])==='降水データ不足','missing precip');
      wxOffline=true;
      check(wxHeadlineFor([row]).includes('取得できません'),'offline forecast');
      wxOffline=false;
      wxNowValues(data,1.2,73,36,0);
      check(wxEl('wxNowLabel').textContent==='積雪深' && wxEl('wxNowValue').textContent==='36','snow depth');
      wxNowValues(data,1.2,73,0,0);
      check(wxEl('wxNowLabel').textContent==='積雪深' && wxEl('wxNowValue').textContent==='0','zero depth');
      wxNowValues(data,null,73,null,null);
      check(wxEl('wxNowLabel').textContent==='湿度' && wxEl('wxNowWind').textContent==='—','fallback');
      wxShowWarnings('advisory',['なだれ注意報']);
    }""")
    expect(page.locator('#jmaWarningBadges')).to_have_text('なだれ注意報')
    expect(page.locator('#jmaWarningBadges')).to_be_visible()
    page.locator('#jmaWarningBox > summary').click()
    expect(page.locator('#currentJmaWarningLink')).to_be_visible()
    expect(page.locator('#currentKikikuruLink')).to_be_visible()
    page.locator('#jmaWarningBox > summary').click()
    page.evaluate("wxShowWarnings('warning',['大雪警報','なだれ注意報','強風注意報'])")
    expect(page.locator('#jmaWarningBadges > span')).to_have_count(3)
    expect(page.locator('#jmaWarningBadges > span').last).to_be_visible()
    page.evaluate("wxShowWarnings('unknown',['警報・注意報を取得できません'])")
    expect(page.locator('#jmaWarningBadges')).to_contain_text('取得できません')
    page.locator('#wxTomorrow > summary').click()
    expect(page.locator('#tomorrowMax')).to_be_visible()
    page.locator('#wxTomorrow > summary').click()
    page.locator('#wxBrief > summary').click()
    expect(page.locator('#wxSnow')).to_be_visible()
    page.locator('#wxBrief > summary').click()
    page.locator('#wxToday > summary').click()
    expect(page.locator('#mainObsPanel')).to_be_visible()
    expect(page.locator('#currentMoonChip')).to_be_visible()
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
    def check_size():
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'{width}px forecast overflow')
        if page.locator('#errorBanner').is_visible():
            raise RuntimeError(page.locator('#errorMessage').inner_text())
    check_size()
    page.locator('#wxOpenSite').click()
    expect(page.locator('#wxWorkPreview')).to_be_visible()
    expect(page.locator('#wxWorkPreview')).to_contain_text('11時台')
    expect(page.locator('#wxHourDetail')).to_contain_text('中止検討')
    check_size()
    page.locator('#wxTrack [data-hour="9"]').click()
    expect(page.locator('#wxHourDetail')).to_contain_text('時間雨量')
    page.locator('#siteDays [data-day="2"]').click()
    expect(page.locator('#wxHourDetail')).to_contain_text('判定不能')
    page.locator('#siteDays [data-day="3"]').click()
    expect(page.locator('#wxDailyRisk')).to_contain_text('日降雪')
    expect(page.locator('#wxHourDetail')).to_contain_text('基準内')
    page.locator('[data-tab="forecast"]').click()
    page.locator('#modeSimpleBtn').click()
    expect(page.locator('#wxOpenSite')).to_be_hidden()
    expect(page.locator('#wxSky')).to_be_visible()
    check_size()
    page.locator('#modeFullBtn').click()
    expect(page.locator('#wxOpenSite')).to_be_visible()
    page.locator('#wxToday > summary').click()
    expect(page.locator('#wxOpenSite')).to_be_hidden()
    page.clock.set_fixed_time("2026-07-15T00:00:00Z")
    page.evaluate("""() => {
      const summer=structuredClone(weatherDataByCity[selectedCityId]);
      summer.daily.snowfall_sum.fill(0);
      wxNowValues(summer,1.2,73,0,0);
      renderAccum(getSelectedCity(),summer);
      renderDailyList(getSelectedCity(),summer);
    }""")
    expect(page.locator('#accValues')).to_contain_text('今日の降水')
    expect(page.locator('#dailyForecastList details')).to_have_count(0)
    expect(page.locator('#wxNowLabel')).to_have_text('湿度')
    expect(page.locator('#wxNowValue')).to_have_text('73')
    page.clock.set_fixed_time("2026-01-14T22:20:00Z")
    print(f'{width}px forecast, missing values and work hours OK',flush=True)


def leaflet_assets():
    """Load the same pinned Leaflet distribution as the board, never a live forecast."""
    from tempfile import TemporaryDirectory
    with TemporaryDirectory() as tmp:
        subprocess.run(['npm','install','--ignore-scripts','--no-audit','--no-fund',
                        '--prefix',tmp,'leaflet@1.9.4'],check=True,timeout=90)
        dist = Path(tmp) / 'node_modules/leaflet/dist'
        return [(dist / ('leaflet.'+ext)).read_text(encoding='utf-8') for ext in ('css','js')]


def test_point(page,width):
    """A single known pixel in Sapporo, independent of the map zoom and display palette."""
    from playwright.sync_api import expect
    import base64
    from datetime import datetime,timedelta
    base=datetime(2026,1,14,22,20)
    root='https://www.jma.go.jp/bosai/jmatile/data/nowc/'
    headers={'Access-Control-Allow-Origin':'*'}
    times=[(base+timedelta(minutes=5*i)).strftime('%Y%m%d%H%M%S') for i in range(13)]
    frames=[dict(basetime=times[0],validtime=t,elements=['hrpns','hrpns_nd']) for t in times]
    wet,dry=[base64.b64decode(s) for s in page.evaluate("""() => {
      const c=document.createElement('canvas');
      c.width=c.height=256;
      const g=c.getContext('2d');
      const png=()=>c.toDataURL().split(',')[1];
      const dry=png();
      g.fillStyle='#f2f2ff';g.fillRect(15,8,1,1);
      return [png(),dry];
    }""")]
    mode='onset'
    def respond(route):
        path=route.request.url[len(root):]
        if path.startswith('targetTimes'):
            available = frames[:-1] if mode in ('short','short_wet') else frames
            return route.fulfill(json=frames[:1] if 'N1' in path else available[:0:-1],headers=headers)
        parts=path.split('/')
        idx=times.index(parts[2])
        if parts[4]=='hrpns_nd':
            if mode=='missing' and idx==1:
                return route.fulfill(body=wet,content_type='image/png',headers=headers)
            return route.fulfill(status=404,headers=headers)
        if mode=='missing' and idx==2:
            return route.fulfill(status=404,headers=headers)
        rain=mode=='short_wet' or (mode=='onset' and idx>=3) or (mode=='ending' and idx<4)
        body=wet if rain and path.endswith('/10/914/376.png') else dry
        return route.fulfill(body=body,content_type='image/png',headers=headers)
    page.route(root+'**',respond)
    page.evaluate("loadRadarFrames(true)")
    loc=page.locator
    expect(loc('#prSummary')).to_contain_text('07:35ごろから降水')
    expect(loc('#prStory')).to_contain_text('降る時間は約45分')  # v22.37：降り方の説明
    expect(loc('#prTrack button')).to_have_count(13)
    expect(loc('#prJump')).to_have_text('07:35の雲を見る')  # v22.68：押すと出る雲の時刻
    loc('#prJump').click()
    expect(loc('#radarClock')).to_contain_text('予想07:35')
    expect(loc('#prDetail')).to_contain_text('1 mm/h未満')
    loc('#prTrack button').nth(12).click()
    expect(loc('#radarClock')).to_contain_text('予想08:20')
    loc('#radarNowBtn').click()
    expect(loc('#prDetail')).to_contain_text('実況 07:20')
    mode='ending'
    page.evaluate("loadRadarFrames(true)")
    expect(loc('#prSummary')).to_contain_text('07:40ごろにいったんやむ')
    mode='missing'
    page.evaluate("loadRadarFrames(true)")
    expect(loc('#prSummary')).to_contain_text('不明')
    expect(loc('#prTrack .pr-missing')).to_have_count(2)
    mode='short'
    page.evaluate("loadRadarFrames(true)")
    expect(loc('#prSummary')).to_have_text('08:15まで降水の表示なし。以降は不明')
    expect(loc('#prTrack button').nth(12)).to_be_disabled()
    mode='short_wet'
    page.evaluate("loadRadarFrames(true)")
    expect(loc('#prSummary')).to_have_text('08:15まで降水が続く予想。以降は不明')
    mode='dry'
    page.evaluate("loadRadarFrames(true)")
    expect(loc('#prSummary')).to_contain_text('08:20まで降水の表示なし')
    expect(loc('#prStory')).to_be_hidden()
    check(page.evaluate("""() => {
      const t0=Date.now(), mk=v=>v.map((x,i)=>({value:x,time:new Date(t0+i*300000)}));
      const a=pointStory(mk([0,0,0,1,1,2,3,4,4,2,1,1,0])), b=pointStory(mk([1,1,1,1,1,1,1,1,1,1,1,1,1]));
      return a.includes('いちばん強い（10～20 mm/h）') && a.includes('弱まる') && b.includes('約60分') && pointStory(mk(Array(13).fill(0)))==='';
    }"""),'radar story')
    check(page.evaluate("""() => {
      const unknown=pointClass([123,123,123,255])===null && pointClass([0,0,0,0])===0;
      const stale=pointIsOld(new Date(Date.now()-16*60*1000));
      const slots=prState.slots.map(s=>({...s,value:2}));
      const continuous=pointMessage(slots,Date.now()).text.includes('続く');
      slots[0].value=null;
      const uncertain=!pointMessage(slots,Date.now()).text.includes('ごろから');
      prState.base=new Date(Date.now()-16*60*1000);
      tickPointForecast();
      return unknown && stale && continuous && uncertain;
    }"""),'unknown colors, stale or missing observation')
    expect(loc('#prSummary')).to_contain_text('更新')
    expect(loc('#prChart')).to_be_hidden()
    print(f'{width}px point nowcast, jump, gap, 55min, dry, stale and masked pixel OK',flush=True)



def test_charts(page, width):
    """Test the six shared charts without timing or external data dependencies."""
    from playwright.sync_api import expect
    loc=page.locator
    auto=2 if width<700 else 1
    unfold_cards(page)

    def inspect(selector, panels):
        root=loc(selector)
        expect(root.locator('.met-graph')).to_have_count(panels)
        expect(root.locator('.met-stat')).to_have_count(2)
        problems=root.evaluate("""el => {
          const bad=[];
          for(const row of el.querySelectorAll('.met-toolbar,.met-stat,.met-axis,.met-foot,.met-plots')) {
            if(row.scrollWidth>row.clientWidth+2) bad.push([row.className,row.clientWidth,row.scrollWidth]);
          }
          for(const svg of el.querySelectorAll('svg.met-graph')) {
            const w=svg.viewBox.baseVal.width;
            if(Math.abs(svg.getBoundingClientRect().width-w)>2) bad.push(['width',w]);
            if(/NaN|Infinity|undefined/.test(svg.innerHTML)) bad.push(['invalid number']);
            for(const t of svg.querySelectorAll('text')) {
              const box=t.getBBox();
              if(box.x < -2 || box.x+box.width>w+2) bad.push([t.textContent,box.x,box.width,w]);
            }
          }
          return bad;
        }""")
        check(not problems, f'{width}px {selector} labels and width {problems[:6]}')

    hour='#hourlyChartBox'
    obs='#obsChartBox'
    frost='#frostChartBox'
    inspect(hour,auto)
    expect(loc(hour+' .met-stat').nth(1)).to_contain_text('降水確率')
    loc('#chartModePressureBtn').click()
    expect(loc(hour+' .met-stat').first).to_contain_text('海面気圧')
    inspect(hour,auto)
    loc(hour+' [data-layout="split"]').click()
    inspect(hour,2)
    loc(hour+' .met-graph').first.press('Home')
    expect(loc(hour+' .met-label')).to_have_text('昨日 00:00')
    loc(hour+' .met-graph').last.press('ArrowRight')
    for g in loc(hour+' .met-graph').all():
        expect(g).to_have_attribute('aria-valuenow','1')
    loc(hour+' .met-return').click()
    loc('#chartModeTempBtn').click()
    inspect(hour,auto)
    page.evaluate("""async () => {
      document.getElementById('tab-observations').classList.remove('hidden');
      document.getElementById('tab-site').classList.remove('hidden');
      const rows=Array.from({length:9},(_,i)=>({
        time:String(i).padStart(2,'0')+':00',temp:i-8,precip:i===2?null:i%3,wind:[.6,1.9,5.5,3,3.8,1.5,3.1,1.6,1][i],
        snowCm:[38,38,37,37,36,36,36,36,36][i]
      })).reverse();
      lastObsCompareData={todayRows:rows,yesterdayRows:[{time:'09:00',temp:2},...rows.map(r=>({...r,temp:r.temp-2}))]};
      lastObsRows=rows;
      renderObsChart(rows);
      const city=getSelectedCity(),key=city.id+'_'+toIsoLocalDay(new Date());
      frostCache[key]={dates:['2026-01-10','2026-01-11','2026-01-12','2026-01-14'],means:[-10,0,4,-5],expected:5};
      await loadAndRenderFrost(city);
    }""")
    inspect(frost,auto)
    expect(loc(frost+' .met-stat').first).to_contain_text('15℃・日')
    loc(frost+' .met-graph').first.press('End')
    loc(frost+' .met-graph').first.press('ArrowLeft')
    expect(loc(frost+' .met-num').first).to_have_text('—')
    inspect(obs,auto)
    loc(obs+' .met-graph').first.press('Home')
    # 0:00 は気象庁の区切りでは前日の24時なので、グラフは 01:00 から始まる（v22.60）
    expect(loc(obs+' .met-label')).to_have_text('01:00')
    loc(obs+' .met-graph').first.press('ArrowRight')
    expect(loc(obs+' .met-num').last).to_have_text('—')
    # 雷の時間は「所により」の後の言葉から読む。天気のほうの時間と混ぜない（v22.60）
    for text,level,start,end in [
        ('くもり 明け方 から 朝 雨か雪 所により 昼前 まで 雷 を伴う','caution',0,13),
        ('くもり時々雪 所により 明け方 まで 雷 を伴う','caution',0,7),
        ('晴れ 所により 夕方 から 夜のはじめ頃 雷を伴う','caution',14,22),
        ('雨 昼過ぎ まで 雷を伴い 激しく 降る','stop',0,16),
        ('雪 所により 雷を伴う','caution',0,24)]:
        got=page.evaluate('t=>wxThunderText(t)',text)
        check([got['level'],got['from'],got['to']]==[level,start,end],f'thunder hours {text} {got}')
    loc('[data-obschart="compare"]').click()
    inspect(obs,auto)
    expect(loc(obs+' .met-label')).to_have_text('08:00')
    expect(loc(obs+' .met-comment')).to_contain_text('2℃')
    check(loc(obs+' .met-graph [stroke-dasharray="6 5"]').count()==1,'yesterday dashed')
    expect(loc(obs+' .cmp-diff')).to_contain_text('+2℃')
    for key,unit in [('wind','m/s'),('snowCm','cm'),('precip','mm'),('temp','℃')]:
        loc('#obsMetric').select_option(key)
        expect(loc(obs+' .met-num').first).to_contain_text(unit)
        expect(loc(obs+' .cmp-diff')).to_contain_text(unit)
    loc('[data-obschart="snow"]').click()
    inspect(obs,auto)
    expect(loc(obs+' .met-num').first).to_have_text('36cm')
    expect(loc(obs+' .met-num').last).to_have_text('1m/s')
    expect(loc(obs+' .met-comment')).to_contain_text('2cm減りました')
    expect(loc(obs+' .met-comment')).to_contain_text('5.5m/s')
    loc(obs+' .met-stat').last.click()
    inspect(obs,1)
    expect(loc(obs+' .met-axis')).to_contain_text('風速')
    loc(obs+' .met-both').click()
    loc(obs+' [data-layout="overlay"]').click()
    inspect(obs,1)
    expect(loc(obs+' .met-hint').first).to_contain_text('左目盛')
    expect(loc(obs+' .met-hint').last).to_contain_text('右目盛')
    loc(obs+' [data-layout="split"]').click()
    inspect(obs,2)
    graph=loc(obs+' .met-graph').last
    graph.click()
    check(len(set(loc(obs+' .met-graph').evaluate_all("els=>els.map(e=>e.getAttribute('aria-valuenow'))")))==1,'time alignment')
    loc(obs+' .met-expand').click()
    expect(loc('#metDialog')).to_be_visible()
    inspect('#metDialog',2)
    if width==390:
        page.set_viewport_size({'width':844,'height':390})
        page.wait_for_function("document.querySelector('#metDialog .met-graph').viewBox.baseVal.width>700")
        inspect('#metDialog',2)
        page.set_viewport_size({'width':390,'height':844})
        page.wait_for_function("document.querySelector('#metDialog .met-graph').viewBox.baseVal.width<400")
    page.keyboard.press('Escape')
    expect(loc('#obsChartWrap .met-expand')).to_be_visible()
    loc('[data-obschart="hide"]').click()
    expect(loc(obs)).to_be_hidden()
    loc('[data-obschart="snow"]').click()
    page.evaluate("""() => {
      const mixed=lastObsRows.map((r,i)=>({...r,snowCm:i===0?null:r.snowCm}));
      renderObsChart(mixed);
    }""")
    expect(loc(obs+' .met-delta').first).to_contain_text('07:00')
    page.evaluate("renderObsChart(lastObsRows.map(r=>({...r,snowCm:null})))")
    inspect(obs,1)
    expect(loc(obs+' .met-num').first).to_have_text('—')
    expect(loc(obs+' .met-axis')).to_contain_text('風速')
    page.evaluate("""() => {
      document.getElementById('tab-observations').classList.add('hidden');
      document.getElementById('tab-site').classList.add('hidden');
      if(buildSettingsPayload().metPrefs.snow.layout!=='split') throw Error('chart export');
    }""")
    print(f'{width}px six charts, selection, axes, missing readings, comparison, landscape OK',flush=True)



def test_radar(page, width, assets):
    """Exercise real Leaflet with synthetic frames and no weather API dependency."""
    from playwright.sync_api import expect
    page.add_style_tag(content=assets[0])
    page.add_script_tag(content=assets[1])
    # Native JMA colors sampled around Sapporo, plus a strong and a transparent area.
    fixture_png = page.evaluate("""() => {
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const g = c.getContext('2d');
      ['#f2f2ff','#a0d2ff','#218cff','#0041ff','#faf500','#ff9900','#ff2800','#b40068'].forEach((color,i) => {
        g.fillStyle=color;
        g.fillRect(i*32,10,32,200);
      });
      return c.toDataURL().split(',')[1];
    }""")
    import base64
    page.route('https://example.invalid/radar/**',lambda route:route.fulfill(
        body=base64.b64decode(fixture_png),content_type='image/png',
        headers={'Access-Control-Allow-Origin':'*'}))

    page.evaluate("""() => {
      if (radarPreferences({radarOpacity:.65}).radarOpacity!==1 ||
          radarPreferences({radarStyle:'rain',radarOpacity:.85,radarLevels:{rain:.45}}).radarLevels.rain!==.35 ||
          radarPreferences({radarStyle:'rain',radarOpacity:.85}).radarOpacity!==1 ||
          radarPreferences({radarOpacity:0}).radarOpacity!==0 ||
          radarPreferences({radarStyle:'night',radarInk:'night',radarOpacity:.65}).radarOpacity!==.65)
        throw Error('opacity migration');
      const old={radarStyle:'rain',radarLevels:{rain:.35},radarOpacity:1,radarInk:'clear',radarOutline:true,radarLabels:true};
      for(const prefs of [{},old,radarPreferences(old)]){
        const d=radarPreferences(prefs);
        if(d.radarStyle!=='gray'||d.radarInk!=='mist'||d.radarOutline||d.radarOpacity!==1||d.radarLevels.gray!==1)
          throw Error('grey radar default');
      }
      for(const override of [{radarLabels:false},{radarOutline:false},{radarInk:'contrast'},{radarOpacity:0},
        {radarLevels:{rain:.21}},{radarLevels:{rain:.35,gray:1}}]){
        if(radarPreferences({...old,...override}).radarStyle!=='rain')throw Error('radar customization lost');
      }
      initRadarMap({lat:43.06,lon:141.35,name:'札幌'});
      ++radarLoadSeq;
      clearRadarFrameLayers();
      radarProvider='jma';
      radarFrames=['実況','予想'].map((kind,i)=>({kind,date:new Date(2026,0,15,7,20+5*i),
        tileUrl:'https://example.invalid/radar/{z}/{x}/{y}.png'}));
      radarFrameIdx=radarLatestObsIdx=0;
      syncRadarSliderBounds();
      showRadarFrame(0);
    }""")
    loc=page.locator
    def style(key):
        sel='[data-radar-base="'+key+'"]'
        loc(sel).click()
        expect(loc(sel)).to_have_attribute('aria-pressed','true')
    def level(name,value):
        loc('#radar'+name+'Level').evaluate("""(el,value)=>{
          el.value=value;
          for(const event of ['input','change']) el.dispatchEvent(new Event(event,{bubbles:true}));
        }""",value)
    def fullscreen():
        expect(loc('#radarDialog')).to_be_visible()
        page.wait_for_function("""() => {
          const r=document.getElementById('radarCard');
          const m=document.getElementById('radarMap').getBoundingClientRect();
          return r.scrollWidth<=innerWidth+1 && r.scrollHeight<=innerHeight+2 &&
            m.height>innerHeight*.50 && m.width>innerWidth*.52 &&
            Math.abs(radarMap.getSize().y - m.height)<4 &&
            document.getElementById('radarSlider').getBoundingClientRect().bottom<=innerHeight+1;
        }""")
    expect(loc('#radarClock')).to_contain_text('07:20')
    check(page.evaluate("""radarBaseLayer.options.opacity===1 && radarOverlayLayer.options.opacity===1 &&
        radarStyle==='gray' && radarInk==='mist' && !radarOutline &&
        getComputedStyle(radarMap.getPane('tilePane')).filter.includes('grayscale') &&
        getComputedStyle(radarMap.getPane('tilePane')).filter.includes('brightness(0.66)') &&
        getComputedStyle(radarMap.getPane('radarPrecip')).filter==='none' &&
        getComputedStyle(radarMap.getPane('radarPrecip')).mixBlendMode==='normal'"""),'gray background only')
    expect(loc('#radarMap .r-location span')).to_have_text('札幌')
    # 気温の表示が「なし」でも、選択中の地点は赤い点で出し、雲を隠す名前の札は出さない（v22.65）
    check(page.evaluate("radarPinMode==='off'"),'radar temperatures off')
    expect(loc('#radarMap .r-location span')).to_be_hidden()
    expect(loc('#radarMap .radar-pin.is-selected.is-dot .radar-dot')).to_be_visible()
    expect(loc('#radarCard .r-words')).to_contain_text('猛烈')
    expect(loc('[data-radar-preset="gray"]')).to_have_attribute('aria-pressed','true')
    if width==390:
        page.set_viewport_size({'width':320,'height':700})
        check(loc('#radarMap').evaluate('e=>e.clientHeight>=396'),'taller mobile radar')
        check(page.evaluate("""['.r-tools','.r-words','.r-key'].every(s=>{
          const e=document.querySelector('#radarCard '+s);
          return e.scrollWidth<=e.clientWidth+1;
        })"""),'narrow radar toolbar')
        page.set_viewport_size({'width':390,'height':844})
    loc('#radarExpand').click()
    fullscreen()
    loc('#radarNextBtn').click()
    expect(loc('#radarClock')).to_contain_text('予想07:25')
    def palette(key,preset=None):
        if preset:
            b=loc('[data-radar-preset="'+preset+'"]')
            b.click()
            expect(b).to_have_attribute('aria-pressed','true')
        else:
            loc('[data-radar-ink="'+key+'"]').click()
        page.wait_for_function("""k => {
          const c=radarOverlayLayer.getContainer().querySelector('canvas.leaflet-tile-loaded');
          if (!c || !radarSources.has(c)) return false;
          const g=c.getContext('2d');
          const expected = RADAR_INKS[k].colors.concat(RADAR_STRONG);
          const pixel = (x,y) => Array.from(g.getImageData(x,y,1,1).data);
          const rgb=(x,y) => pixel(x,y).slice(0,3).reduce((n,v)=>n*256+v,0);
          return expected.every((hex,i)=>rgb(i*32+10,20)===parseInt(hex.slice(1),16)
            && document.querySelectorAll('#radarKey span')[i].style.getPropertyValue('--ink')===hex)
            && pixel(10,9)[3]===0 && pixel(10,10)[3]===255 && rgb(0,20)===rgb(10,20)
            && (rgb(10,10)!==rgb(10,20))===(k!=='original' && radarOutline)
            && rgb(138,10)===0xfaf500;
        }""",arg=key)
    palette('mist','gray')
    check(page.evaluate("RADAR_INKS.mist.colors.join(',')==='#e0e1ea,#a2c8e8,#218cff,#0041ff'"),'reference colors')
    palette('clear','rain')
    check(page.evaluate("radarBaseLayer.options.opacity===.35 && radarOutline"),'legacy rain profile')
    palette('original','detail')
    palette('night','night')
    check(page.evaluate("radarStyle==='night'"),'night base')
    palette('clear','rain')
    loc('#radarRingsBtn').click()
    check(page.evaluate("""() => {
      const circles=radarRingLayer.getLayers().filter(l=>l instanceof L.Circle);
      return circles.length===3 && circles.every((c,i)=>c.getRadius()===[10000,30000,50000][i]
        && c.getLatLng().equals(radarCityMarker.getLatLng()));
    }"""),'distances and center')
    check(page.evaluate("""() => {
      const pin=document.querySelector('#radarMap .r-location svg').getBoundingClientRect();
      const labels=Array.from(document.querySelectorAll('#radarMap .r-km span'));
      return labels.some(e=>e.textContent==='10 km') && labels.every(e=>{
        const box=e.getBoundingClientRect();
        return box.right<pin.left || box.left>pin.right || box.bottom<pin.top || box.top>pin.bottom;
      });
    }"""),'ring label clear of selected pin')
    loc('#radarRingsBtn').click()
    check(page.evaluate('radarRingLayer.getLayers().length===0'),'rings off')
    loc('#radarRingsBtn').click()
    print(f'{width}px radar pixel colors, legend, boundary mask and distances OK',flush=True)

    loc('#radarSettings summary').click()
    palette('original')
    palette('mist')
    palette('contrast')
    palette('night')
    palette('clear')
    style('night')
    style('blank')
    check(page.evaluate("radarBaseLayer.options.source==='blank' && radarPlaceLayer.getLayers().length>0"), 'blank')
    style('detail')
    check(page.evaluate("radarBaseLayer.options.source==='pale' && radarBaseLayer.options.opacity===1"),'detail')
    style('rain')
    loc('#radarOutline').uncheck()
    palette('contrast')
    loc('#radarLabels').uncheck()
    check(page.evaluate("radarBaseLayer.options.source==='blank'"),'labels off')
    expect(loc('#radarMap .r-location span')).to_be_hidden()
    level('Base',20)
    level('Rain',0)
    expect(loc('#radarClock')).to_contain_text('非表示')
    level('Rain',88)
    check(page.evaluate("""radarBaseLayer.options.opacity===.2 && radarOverlayLayer.options.opacity===.88 &&
          radarFrameLayers[0].options.opacity===0 && buildSettingsPayload().radarLevels.rain===.2"""),'independent layers')
    loc('#radarSettings summary').click()
    if width==390:
        page.set_viewport_size({'width':844,'height':390})
        fullscreen()
        page.set_viewport_size({'width':390,'height':844})
        fullscreen()
    page.keyboard.press('Escape')
    expect(loc(':is(#forecastLeftCol,#forecastRightCol) > #radarCard')).to_be_visible()  # 列は画面幅で変わる（v22.x）
    loc('#radarExpand').click()
    loc('#radarExpand').click()
    expect(loc('#radarDialog')).to_be_hidden()
    expect(loc(':is(#forecastLeftCol,#forecastRightCol) #radarClock')).to_contain_text('予想07:25')
    test_point(page,width)
    fixture = page.evaluate("weatherDataByCity[selectedCityId]")
    page.reload()
    check(page.evaluate('radarLevels.rain===.2 && radarOpacity===.88 && !radarLabels && radarRings && !radarOutline && radarInk==="contrast"'),'saved radar preferences')
    check(page.evaluate("metPrefs.snow.layout==='split' && metPrefs.pressure.layout==='split' && metPrefs.forecast.layout==='auto'"),'chart persistence')
    # Network is blocked, so restore the forecast fixture after navigation.
    page.evaluate('''data => {
      weatherDataByCity[selectedCityId]=data;
      wxOffline=false;
      renderAll();
    }''',fixture)
    loc('#radarSettings summary').click()
    loc('#radarDefault').click()
    check(page.evaluate('radarStyle==="gray" && radarLevels.gray===1 && radarOpacity===1 && radarLabels && !radarRings && !radarOutline && radarInk==="mist"'),'reset radar preferences')
    # Ctrl＋ホイール：速く続けても1目盛り1段階、地図の上のボタンでも効き、ページ全体は拡大させない（v22.62）
    # ここには地図の部品がないので、「動いている間の指示を無視する」地図の代役で確かめる
    got=page.evaluate("""async () => {
      const wait=ms=>new Promise(r=>setTimeout(r,ms)), on={}, area=document.createElement('div'), box=document.createElement('div'), over=document.createElement('button');
      area.className='r-viewport'; area.append(box,over); document.body.append(area);
      let zoom=8, moving=false;
      const map={getContainer:()=>box,getZoom:()=>zoom,getMinZoom:()=>5,getMaxZoom:()=>13,scrollWheelZoom:{disable(){}},
        on:(k,f)=>{on[k]=f},mouseEventToContainerPoint:()=>[0,0],
        setZoomAround:(p,z)=>{if(moving)return;moving=true;setTimeout(()=>{moving=false;zoom=z;on.zoomend()},250)}};
      mapWheel(map);
      const turn=(el,dy,ctrlKey=true)=>{const e=new WheelEvent('wheel',{deltaY:dy/devicePixelRatio,ctrlKey,bubbles:true,cancelable:true});el.dispatchEvent(e);return e.defaultPrevented};
      const out={first:turn(box,-100)}; await wait(60); turn(box,-100); await wait(60); turn(box,-100); await wait(900); out.fast=zoom;
      out.overStop=turn(over,100); await wait(500); out.over=zoom;
      out.plainStop=turn(box,100,false); await wait(400); out.plain=zoom;
      area.remove(); return out;
    }""")
    check(got=={'first':True,'fast':11,'overStop':True,'over':10,'plainStop':False,'plain':10},f'radar wheel {got}')
    check(page.locator('#radarResetBtn').count()==1,'radar reset button')
    # 路面凍結：モデルと気象庁の低いほうで判定する（v22.70）
    got=page.evaluate("""() => {
      const f=(low,jl,wet=0.5)=>{const t=[],T=[],P=[],Z=[],Q=[];for(let i=0;i<72;i++){t.push(new Date(Date.UTC(2026,11,24,i)).toISOString().slice(0,16));T.push(i<=40?3:low);P.push(i>30&&i<38?wet:0);Z.push(0);Q.push(1010)}
        const r=evaluateWinterAndPressureConditions({current:{time:t[40]},hourly:{time:t,temperature_2m:T,precipitation:P,snowfall:Z,snow_depth:Z,pressure_msl:Q}},3,0,null,jl).ice;return r.level+'/'+r.src+'/'+/判定は気象庁/.test(r.text)};
      const j=(v)=>({v,when:'明日の朝'});
      return [f(2.5,j(-1)),f(0.8,j(-3)),f(-2,j(1)),f(2.5,null),f(2.5,j(4)),f(2.5,j(-1),0)];
    }""")
    check(got==['high/気象庁＋実測/true','high/気象庁＋実測/true','high/モデル＋実測/false','low/モデル＋実測/false','low/モデル＋実測/false','low/気象庁＋実測/true'],f'ice by the lower forecast {got}')
    # 気温の判定：使った値を先に、比べる値を「別の予想」として後に書く（v22.69）
    got=page.evaluate("""() => {
      const th=loadWorkThresholds(), f=(...a)=>wxCheckTemp('気温',...a).margin;
      return [f(-5,-3,th,'気象庁「札幌」の予想',[-9,-4]),f(-5,-3,th,'気象庁「札幌」の予想',[-5,-3]),f(-5,-3,th,'',[-5,-3]),f(-5,-3,th,'気象庁の気温の予想地点「帯広」が約45km離れているため、モデルの気温で判定',[-5,-3])];
    }""")
    check(got==['判定は気象庁「札幌」の予想・別の予想：モデルは -9.0〜-4.0℃','判定は気象庁「札幌」の予想','判定はモデルの気温','判定はモデルの気温（気象庁の気温の予想地点「帯広」が約45km離れているため）'],f'temperature source wording {got}')
    # 気温ピン：札の枠に重なる雨雲の割合（画像の左半分だけ降水）と、前の版の ON/OFF の引き継ぎ（v22.63）
    got=page.evaluate("""() => {
      const canvas=document.createElement('canvas'); canvas.width=canvas.height=256; const g=canvas.getContext('2d'); g.fillStyle='#a0d2ff'; g.fillRect(0,0,128,256);
      const r={left:100,right:356,top:0,bottom:256,width:256,height:256}, f=(l,rr)=>Math.round(radarWetShare({l,r:rr,t:10,b:30},[{canvas,r}])*100);
      return [f(120,200),f(188,268),f(260,340),f(0,90),radarPinModeOf({showRadarCityPins:true}),radarPinModeOf({}),radarPinModeOf({showRadarCityPins:true,radarPinMode:'tag'}),radarPinModeOf({radarPinMode:'toString'})];
    }""")
    check(got==[100,50,0,0,'auto','off','tag','off'],f'radar temperature pins {got}')
    print(f'{width}px radar display, timeline, settings and dialog OK',flush=True)


def test_quake(page,width):
    from playwright.sync_api import expect
    q=page.locator
    # 震度5弱（45）が震度5強と同じ赤系、震度6弱以上（55）が紫系になり、scaleToTextの戻り値は維持される（v22.89）
    got=page.evaluate("""() => ({
      t45: scaleToText(45),
      c45: scaleToBadgeClass(45).includes('bg-rose-600'),
      c55: scaleToBadgeClass(55).includes('quake-sc-6'),
      bg45: scaleToColors(45).bg,
      bg55: scaleToColors(55).bg,
    })""")
    check(got=={'t45':'5弱','c45':True,'c55':True,'bg45':'#e11d48','bg55':'#7e22ce'},f'quake scale colors {got}')
    # モックデータを投入して地震タブへ切替（外部APIへのfetchを抑止）
    info=page.evaluate("""() => {
      const city=getSelectedCity()||cities[0];
      const pref=resolveCityPref(city);
      const otherPref=pref==='宮城県'?'岩手県':'宮城県';
      const fmt=(ms)=>{
        const d=new Date(ms),p=(n)=>String(n).padStart(2,'0');
        return `${d.getFullYear()}/${p(d.getMonth()+1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      };
      const now=Date.now();
      const extra=[];
      for(let i=1;i<=15;i++){
        extra.push({pref:otherPref,addr:`テスト観測点${i}町`,scale:30});
      }
      const mock=[
        {
          id:'mock-q1',
          time:fmt(now-2*3600e3),
          issue:{type:'DetailScale',time:fmt(now-2*3600e3)},
          earthquake:{
            time:fmt(now-2*3600e3),
            maxScale:45,
            domesticTsunami:'None',
            hypocenter:{name:'テスト沖地震',magnitude:5.8,depth:30,latitude:42.5,longitude:142.0}
          },
          points:[
            {pref,addr:`${city.name}テスト区`,scale:30},
            {pref,addr:'別市町村A',scale:45},
            {pref:otherPref,addr:'他県B市',scale:40},
            ...extra
          ]
        },
        {
          id:'mock-q2',
          time:fmt(now-10*3600e3),
          issue:{type:'DetailScale',time:fmt(now-10*3600e3)},
          earthquake:{
            time:fmt(now-10*3600e3),
            maxScale:20,
            domesticTsunami:'None',
            hypocenter:{name:'テスト遠地地震',magnitude:3.5,depth:50,latitude:38.3,longitude:141.5}
          },
          points:[{pref:otherPref,addr:'遠地観測点',scale:20}]
        },
        {
          id:'mock-q3',
          time:fmt(now-36*3600e3),
          issue:{type:'DetailScale',time:fmt(now-36*3600e3)},
          earthquake:{
            time:fmt(now-36*3600e3),
            maxScale:40,
            domesticTsunami:'None',
            hypocenter:{name:'テスト前日地震',magnitude:4.9,depth:20,latitude:41.8,longitude:140.7}
          },
          points:[{pref,addr:'県内別地区Z町',scale:40}]
        }
      ];
      quakeFilter='all';
      quakeModalMode='scale';
      quakeMapMode='single';
      quakeTsunamiList=[];
      quakeDataList=mergeQuakeReports(mock);
      selectedQuakeId=quakeDataList[0].id;
      quakeLoaded=true;
      document.getElementById('quakeLoading').classList.add('hidden');
      setActiveTab('quake');
      renderQuakeList();
      return {cityName:city.name,pref};
    }""")
    expect(q('#quakeLatestBox')).to_be_visible()
    expect(q('#quakeLatestBox')).to_contain_text('テスト沖地震')
    expect(q('#quakeLatestBox')).to_contain_text('5弱')
    expect(q('#quakeLatestBox')).to_contain_text(f"{info['cityName']}の観測")
    expect(q('#quakeList .quake-list-sep')).to_have_text(['直近24時間以内','24時間以前'])
    expect(q('#quakeList .select-quake-btn')).to_have_count(3)
    expect(q('.qfilter-btn[data-qfilter="all"] .qfilter-cnt')).to_have_text('3')
    expect(q('.qfilter-btn[data-qfilter="recent24"] .qfilter-cnt')).to_have_text('2')
    expect(q('#quakeCityFilterBtn .qfilter-cnt')).to_have_text('1')
    expect(q('#quakePrefFilterBtn .qfilter-cnt')).to_have_text('2')
    expect(q('.qfilter-btn[data-qfilter="scale3"] .qfilter-cnt')).to_have_text('2')
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px quake overflow')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px quake overflow')
        page.set_viewport_size({'width':390,'height':844})
    # 5種のフィルタ動作
    q('.qfilter-btn[data-qfilter="recent24"]').click()
    expect(q('#quakeList .select-quake-btn')).to_have_count(2)
    q('#quakeCityFilterBtn').click()
    expect(q('#quakeList .select-quake-btn')).to_have_count(1)
    q('#quakePrefFilterBtn').click()
    expect(q('#quakeList .select-quake-btn')).to_have_count(2)
    q('.qfilter-btn[data-qfilter="scale3"]').click()
    expect(q('#quakeList .select-quake-btn')).to_have_count(2)
    q('.qfilter-btn[data-qfilter="all"]').click()
    expect(q('#quakeList .select-quake-btn')).to_have_count(3)
    # 詳細モーダル：震度順デフォルト、選択都市ハイライト、12地点超の展開、都道府県別切替
    q('#quakeLatestDetailBtn').click()
    expect(q('#quakeModal')).to_be_visible()
    expect(q('.quake-modal-mode-btn[data-qmodal-mode="scale"]')).to_have_attribute('aria-pressed','true')
    expect(q('#quakeModalPoints .quake-modal-group').first).to_contain_text('震度5弱')
    expect(q('#quakeModalPoints .quake-pt-hit')).to_have_count(1)
    expect(q('#quakeModalPoints .quake-more-details')).to_have_count(1)
    q('#quakeModalPoints .quake-more-details > summary').click()
    expect(q('#quakeModalPoints .quake-more-details[open]')).to_have_count(1)
    expect(q('#quakeModalPoints .quake-more-details')).to_contain_text('テスト観測点15町')
    q('.quake-modal-mode-btn[data-qmodal-mode="pref"]').click()
    expect(q('.quake-modal-mode-btn[data-qmodal-mode="pref"]')).to_have_attribute('aria-pressed','true')
    expect(q('#quakeModalPoints .quake-modal-group').first).to_contain_text(info['pref'])
    if width==390:
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'390px quake modal overflow')
    q('#quakeModalClose').click()
    expect(q('#quakeModal')).to_be_hidden()
    # 状態クリーンアップ
    page.evaluate("""() => {
      quakeLoaded=false;
      quakeDataList=[];
      quakeTsunamiList=[];
      quakeFilter='all';
      quakeModalMode='scale';
      quakeMapMode='single';
      selectedQuakeId=null;
      setActiveTab('forecast');
    }""")
    print(f'{width}px quake tab, filters, scale colors and modal OK',flush=True)


def test_forecast_ux(page,width):
    from playwright.sync_api import expect
    q=page.locator
    # 未使用だった #weatherAlerts が削除され、レーダー外部リンクが下部へ移動している（v22.90）
    check(q('#weatherAlerts').count()==0,'dead #weatherAlerts removed')
    check(q('#radarCard .r-play a').count()==0,'radar external links moved out of toolbar')
    check(q('#radarCard .r-ext-links a').count()==3,'radar external links present in footer')
    # 上部1行の現場判断バー（#wxSiteStrip）：通常版で表示・簡易版で非表示・クリックで現場タブへ
    page.evaluate("wxPreview(weatherDataByCity[selectedCityId])")
    expect(q('#wxSiteStrip')).to_be_visible()
    q('#modeSimpleBtn').click()
    expect(q('#wxSiteStrip')).to_be_hidden()
    q('#modeFullBtn').click()
    expect(q('#wxSiteStrip')).to_be_visible()
    q('#wxSiteStrip').click()
    expect(q('#tab-site')).to_be_visible()
    page.evaluate("setActiveTab('forecast')")
    expect(q('#tab-forecast')).to_be_visible()
    # 瞬間風速チップ（#wxNowGust）：10m/s以上かつ風速+1.5m/s以上で表示、通常時は非表示
    page.evaluate("wxNowValues(weatherDataByCity[selectedCityId], 5.0, 70, null, 0, 13.5)")
    expect(q('#wxNowWind')).to_have_text('5.0')
    expect(q('#wxNowGust')).to_be_visible()
    expect(q('#wxNowGust')).to_contain_text('13.5')
    # 雨雲接近1行チップ（#wxSkyRainChip）
    page.evaluate("""() => {
      const t=new Date();
      syncSkyRainChip({text:'07:35ごろから降水の予想',jump:3},[
        {time:t,idx:0,value:0},{time:t,idx:1,value:0},{time:t,idx:2,value:0},{time:t,idx:3,value:2}
      ]);
    }""")
    expect(q('#wxSkyRainChip')).to_be_visible()
    expect(q('#wxSkyRainChip')).to_contain_text('07:35ごろから降水')
    # 今日の注意（#todayAlerts）：警戒項目クリックで折りたたみカードを開き、注意なし時は data-calm="true"
    was_folded = page.evaluate("""() => {
      const c=wxEl('conditionDetailCard');
      const was=c ? c.classList.contains('is-folded') : true;
      if(c && !was){
        const b=c.querySelector(':scope .card-fold-btn');
        if(b) b.click();
      }
      renderTodayAlerts({ice:{level:'high',text:'テスト凍結',src:'モデル'},pressure:{level:'low'},nightSnow:{level:'low',cm:0}},2,0);
      return was;
    }""")
    check(q('#todayAlerts').get_attribute('data-calm') is None,'active alert not calm')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px forecast UX overflow')
        page.set_viewport_size({'width':390,'height':844})
    q('#todayAlerts button.ta-item[data-target="conditionDetailCard"]').click()
    check(not page.evaluate("wxEl('conditionDetailCard').classList.contains('is-folded')"),'alert opened conditionDetailCard')
    # その他指標サブ折りたたみ（#condExtraDetails）
    check(not page.evaluate("wxEl('condExtraDetails').open"),'condExtraDetails starts closed')
    q('#condExtraDetails > summary').click()
    expect(q('#detailPressure')).to_be_visible()
    q('#condExtraDetails > summary').click()
    # クリーンアップ：平常状態へ戻す
    page.evaluate("""was => {
      const c=wxEl('conditionDetailCard');
      if(was && c && !c.classList.contains('is-folded')){
        const b=c.querySelector(':scope .card-fold-btn');
        if(b) b.click();
      }
      wxNowValues(weatherDataByCity[selectedCityId], 5.0, 70, null, 0, 7.0);
      syncSkyRainChip(null);
      renderTodayAlerts({ice:{level:'low'},pressure:{level:'low'},nightSnow:{level:'low',cm:0}},2,0);
    }""", was_folded)
    expect(q('#wxNowGust')).to_be_hidden()
    expect(q('#wxSkyRainChip')).to_be_hidden()
    expect(q('#todayAlerts')).to_have_attribute('data-calm','true')
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px forecast UX overflow')
    page.evaluate("renderCurrentCard(getSelectedCity(), weatherDataByCity[selectedCityId], { skipJmaWarning: true })")
    print(f'{width}px forecast UX polish, site strip, gust, rain chip and alerts OK',flush=True)


def test_other_tabs(page,width):
    from playwright.sync_api import expect
    q=page.locator
    # 1. 道路・ライブタブ（#tab-road）
    page.evaluate("() => { roadLiveCameras = []; activeLiveCamId = null; setActiveTab('road'); renderRoadSection(); }")
    expect(q('#tab-road')).to_be_visible()
    expect(q('#roadCondBanner')).to_be_visible()
    check(q('#roadCondBanner .road-cond-pill').count()==1,'road condition pill rendered')
    check(q('#roadPortalLinksCard a').count()==3,'duplicate MLIT national card removed from portal card')
    check(q('#roadLocalLinksCard .road-sub-links a').count()==3,'road sub-links present')
    check(not page.evaluate("wxEl('roadLiveCard').classList.contains('has-cams')"),'has-cams off when empty')
    check(page.evaluate("wxEl('roadLiveAddDetails').open"),'roadLiveAddDetails open when empty')
    # カメラ登録 → CSS order で優先表示・登録フォーム自動折りたたみ・削除で復帰
    page.evaluate("""() => {
      roadLiveCameras = [{ id:'tcam1', title:'テストカメラ', videoId:'dQw4w9WgXcQ' }];
      activeLiveCamId = 'tcam1';
      renderRoadLiveList();
    }""")
    check(page.evaluate("wxEl('roadLiveCard').classList.contains('has-cams')"),'has-cams on when registered')
    check(not page.evaluate("wxEl('roadLiveAddDetails').open"),'roadLiveAddDetails auto-collapsed when registered')
    order_ok = page.evaluate("""() => {
      const cond = getComputedStyle(wxEl('roadCondCard')).order;
      const live = getComputedStyle(wxEl('roadLiveCard')).order;
      return Number(cond) < Number(live) && Number(live) < 0;
    }""")
    check(order_ok,'road live card ordered right below cond card via CSS order')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px road tab overflow')
        page.set_viewport_size({'width':390,'height':844})
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px road tab overflow')
    page.evaluate("""() => {
      roadLiveCameras = [];
      activeLiveCamId = null;
      const ifr = wxEl('roadLiveIframe');
      if (ifr) ifr.src = '';
      renderRoadLiveList();
    }""")

    # 2. 天気図タブ（#tab-wxmap）
    page.evaluate("() => { setActiveTab('wxmap'); }")
    expect(q('#tab-wxmap')).to_be_visible()
    check(q('#wxmapSingleControls .wxmap-ctrl-row').count()==1,'wxmap ctrl row present')
    check(q('#wxmapSingleControls .wxmap-jump-row button').count()==3,'wxmap jump row present')
    # 長文概況は自動で折りたたみ + リード文表示
    page.evaluate("""() => {
      wxOverviewSeq++;
      wxEl('wxOverviewAi').hidden = true;
      wxEl('wxOverviewText').textContent = '北日本は冬型の気圧配置が続き、強い寒気が流れ込んでいます。'.repeat(6);
      syncWxOverviewFold();
    }""")
    check(not page.evaluate("wxEl('wxOverviewDetails').open"),'long wxOverview auto-folded')
    expect(q('#wxOverviewLead')).to_be_visible()
    # アプリ内拡大モーダル（#wxmapZoomDlg）
    page.evaluate("""() => {
      const svg = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#eee"/></svg>');
      wxEl('wxmapImg').src = svg;
      wxEl('wxmapImgLink').href = svg;
      wxEl('wxmapLabel').textContent = 'テスト時刻';
    }""")
    q('#wxmapZoomBtn').click()
    check(page.evaluate("wxEl('wxmapZoomDlg').open"),'wxmapZoomDlg opened via button')
    q('#wxmapZoomClose').click()
    check(not page.evaluate("wxEl('wxmapZoomDlg').open"),'wxmapZoomDlg closed')
    q('#wxmapImgLink').click()
    check(page.evaluate("wxEl('wxmapZoomDlg').open"),'wxmapZoomDlg opened via image link click')
    q('#wxmapZoomClose').click()
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px wxmap tab overflow')
        page.set_viewport_size({'width':390,'height':844})
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px wxmap tab overflow')

    # 3. 実測タブ（#tab-observations）
    page.evaluate("""() => {
      obsSortMode = 'newest';
      obsFilterMode = 'all';
      setActiveTab('observations');
      obsRenderSeq++;
      wxEl('obsLoadingState')?.classList.add('hidden');
      document.documentElement.dataset.season = 'warm';
      renderObsRowsToTable([
        { time:'12:00', temp:15.2, precip:2.0, wind:9.5, windArrow:'↑', sunMin:0, snowCm:null, humidity:80, pressure:1005.1 },
        { time:'11:00', temp:16.0, precip:0.0, wind:3.2, windArrow:'↗', sunMin:30, snowCm:null, humidity:65, pressure:1006.4 },
        { time:'10:00', temp:14.5, precip:0.0, wind:2.1, windArrow:'→', sunMin:45, snowCm:null, humidity:70, pressure:1007.0 }
      ], wxEl('obsTableBody'));
    }""")
    expect(q('#tab-observations')).to_be_visible()
    check(page.evaluate("wxEl('tab-observations').classList.contains('obs-no-snow')"),'warm season hides snow col')
    check(q('#obsSummaryMax .wx-unit').count()==1,'obs summary uses .wx-unit')
    check(q('#obsTableBody tr').first.locator('td').first.inner_text().startswith('12:00'),'newest row first')
    check(q('[data-obsfilter="rough"] .obs-cnt').inner_text()=='1','rough count badge accurate')
    q('[data-obssort="chrono"]').click()
    check(q('#obsTableBody tr').first.locator('td').first.inner_text().startswith('10:00'),'chrono sort reverses rows')
    q('[data-obsfilter="rough"]').click()
    check(q('#obsTableBody tr').count()==1,'rough filter keeps only precip/wind row')
    tsv_check = page.evaluate("buildObsTsv(obsFilterAndSortRows(lastObsRows, obsSortMode, obsFilterMode), lastObsHideSnow)")
    check('12:00' in tsv_check and '積雪深' not in tsv_check,'TSV omits snow column in warm season')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px obs tab overflow')
        page.set_viewport_size({'width':390,'height':844})
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px obs tab overflow')
    page.evaluate("""() => {
      obsRenderSeq++;
      obsSortMode = 'newest';
      obsFilterMode = 'all';
      document.documentElement.dataset.season = 'winter';
      wxEl('tab-observations').classList.remove('obs-no-snow');
      renderObsRowsToTable([], wxEl('obsTableBody'));
    }""")

    # 4. 過去データタブ（#tab-history）
    page.evaluate("() => { initHistoryControls(); setActiveTab('history'); }")
    expect(q('#tab-history')).to_be_visible()
    max_attr = page.evaluate("wxEl('histCustomYearInput').max")
    cur_year = page.evaluate("String(new Date().getFullYear())")
    check(max_attr == cur_year,f'histCustomYearInput dynamic max ({max_attr} != {cur_year})')
    copy_sample = page.evaluate("""() => {
      histMode = 'day';
      const orig = wxEl('histDayCards').innerHTML;
      wxEl('histDayCards').innerHTML = '<div>去年 2.0℃</div><div>平年 0.5℃</div>';
      const txt = buildHistCopyText();
      wxEl('histDayCards').innerHTML = orig;
      return txt;
    }""")
    check('去年 2.0℃' in copy_sample and '平年 0.5℃' in copy_sample,'buildHistCopyText summarizes active pane')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px history tab overflow')
        page.set_viewport_size({'width':390,'height':844})
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px history tab overflow')

    # 5. 月齢カレンダータブ（#tab-moon）
    page.evaluate("() => { setActiveTab('moon'); renderMoonSection(); }")
    expect(q('#tab-moon')).to_be_visible()
    check(q('.moon-next-strip #nextFullMoonText').count()==1 and q('.moon-next-strip #nextNewMoonText').count()==1,'moon next strip present')
    sun_before_sky = page.evaluate("""() => {
      const sun = wxEl('sunTwilightRange');
      const sky = wxEl('moonSkyScoreBox');
      return !!(sun && sky && (sun.compareDocumentPosition(sky) & Node.DOCUMENT_POSITION_FOLLOWING));
    }""")
    check(sun_before_sky,'sun/twilight card placed before night sky card')
    if width==390:
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'320px moon tab overflow')
        page.set_viewport_size({'width':390,'height':844})
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),f'{width}px moon tab overflow')

    page.evaluate("setActiveTab('forecast')")
    expect(q('#tab-forecast')).to_be_visible()

    # 6. モバイル下部ナビ既定（現場）・移行・天気図導線（v22.92）
    nav_check = page.evaluate("""() => ({
      def: NAV_TAB_DEFAULT,
      migrated: boardPreferences({layoutV:2, navTabs:['wxmap','quake','road']}).navTabs,
      custom: boardPreferences({layoutV:2, navTabs:['wxmap','observations','quake']}).navTabs,
      pinnedOld: boardPreferences({layoutV:2, navTabsV:2, navTabs:['wxmap','quake','road']}).navTabs
    })""")
    check(nav_check['def'] == ['site','quake','road'], f"NAV_TAB_DEFAULT mismatch: {nav_check['def']}")
    check(nav_check['migrated'] == ['site','quake','road'], f"migration failed: {nav_check['migrated']}")
    check(nav_check['custom'] == ['wxmap','observations','quake'], f"custom nav overwritten: {nav_check['custom']}")
    check(nav_check['pinnedOld'] == ['wxmap','quake','road'], f"explicit old default overwritten: {nav_check['pinnedOld']}")
    if width == 390:
        expect(q('#mainTabsNav .tab-btn[data-tab="site"]')).to_be_visible()
        check(q('#mainTabsNav .tab-btn[data-tab="wxmap"]').get_attribute('data-nav-hide') == 'true', 'wxmap moved to moreSheet on mobile default')
        q('#navMoreBtn').click()
        expect(q('#moreSheet')).to_be_visible()
        expect(q('#moreTabs button').first).to_contain_text('天気図')
        expect(q('#moreNavEditBtn')).to_be_visible()
        q('#moreNavEditBtn').click()
        expect(q('#boardMenu')).to_be_visible()
        expect(q('#bmNav0')).to_be_visible()
        q('#bmClose').click()
        expect(q('#boardMenu')).to_be_hidden()
    # 天気タブ内の天気図ショートカット（レーダー下部・気圧アラート）
    check(q('#radarCard .r-ext-links a').count() == 3, 'radar external link count preserved')
    q('#radarWxmapBtn').scroll_into_view_if_needed()
    q('#radarWxmapBtn').click()
    expect(q('#tab-wxmap')).to_be_visible()
    page.evaluate("setActiveTab('forecast')")
    expect(q('#tab-forecast')).to_be_visible()
    was_cond_folded = page.evaluate("""() => {
      const c = wxEl('conditionDetailCard');
      const was = c ? c.classList.contains('is-folded') : false;
      if (was) { const b = c.querySelector(':scope .card-fold-btn'); if (b) b.click(); }
      return was;
    }""")
    q('#condWxmapBtn').scroll_into_view_if_needed()
    q('#condWxmapBtn').click()
    expect(q('#tab-wxmap')).to_be_visible()
    page.evaluate("""was => {
      setActiveTab('forecast');
      const c = wxEl('conditionDetailCard');
      if (was && c && !c.classList.contains('is-folded')) {
        const b = c.querySelector(':scope .card-fold-btn');
        if (b) b.click();
      }
    }""", was_cond_folded)
    expect(q('#tab-forecast')).to_be_visible()
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'{width}px nav/wxmap jump overflow')
    print(f'{width}px other 5 tabs (road/wxmap/obs/history/moon) and v22.92 nav OK',flush=True)


def test_global_ux(page,width):
    from playwright.sync_api import expect
    q=page.locator
    # 1. タブ異常・注意ドットバッジ
    page.evaluate("""() => {
      setTabStatusDot('forecast', 'high');
      setTabStatusDot('site', 'mid');
      setTabStatusDot('wxmap', 'high');
    }""")
    check(q('#mainTabsNav .tab-btn[data-tab="forecast"]').get_attribute('data-status-dot') == 'high', 'forecast high dot')
    check(q('#mainTabsNav .tab-btn[data-tab="site"]').get_attribute('data-status-dot') == 'mid', 'site mid dot')
    check(q('#mainTabsNav .tab-btn[data-tab="wxmap"]').get_attribute('data-status-dot') == 'high', 'wxmap high dot')
    if width == 390:
        check(q('#navMoreBtn').get_attribute('data-status-dot') == 'high', 'more btn reflects hidden wxmap dot')
        q('#navMoreBtn').click()
        expect(q('#moreSheet')).to_be_visible()
        check(q('#moreTabs button', has_text='天気図').first.get_attribute('data-status-dot') == 'high', 'moreTabs item shows dot')
        q('#moreSheetClose').click()
        expect(q('#moreSheet')).to_be_hidden()
    page.evaluate("() => { ['forecast','site','wxmap','quake','road'].forEach(t => setTabStatusDot(t, '')); }")
    check(q('#mainTabsNav .tab-btn[data-status-dot]').count() == 0, 'dots cleared')
    check(q('#navMoreBtn').get_attribute('data-status-dot') is None, 'more dot cleared')

    # 2. アクティブタブ再タップで先頭へ戻る
    page.evaluate("window.scrollTo(0, 450)")
    check(page.evaluate("window.scrollY > 100"), 'scrolled down before re-tap')
    q('#mainTabsNav .tab-btn[data-tab="forecast"]').click()
    page.wait_for_function("() => window.scrollY < 40")

    # 3. バージョン比較 & 自動更新お知らせバー
    cmp_ok = page.evaluate("""() => (
      compareBoardVersion('v22.94', 'v22.93') > 0 &&
      compareBoardVersion('v23.0', 'v22.99') > 0 &&
      compareBoardVersion('v22.93', 'v22.93') === 0 &&
      compareBoardVersion('v22.92', 'v22.93') < 0
    )""")
    check(cmp_ok, 'compareBoardVersion ordering')
    page.evaluate("() => { localStorage.removeItem('wb_update_dismissed'); showUpdateToast('v99.9'); }")
    expect(q('#updateToast')).to_be_visible()
    expect(q('#updateToastText')).to_contain_text('v99.9')
    q('#updateToastClose').click()
    expect(q('#updateToast')).to_be_hidden()
    check(page.evaluate("localStorage.getItem('wb_update_dismissed') === 'v99.9'"), 'dismissed version saved')
    page.evaluate("showUpdateToast('v99.9')")
    expect(q('#updateToast')).to_be_hidden()
    page.evaluate("localStorage.removeItem('wb_update_dismissed')")

    # 4. 文字大きめ & 屋外くっきり表示
    page.evaluate("() => { fontLarge = false; outdoorContrast = false; applyDisplayPrefs(); toggleFontLarge(); toggleOutdoorContrast(); }")
    check(page.evaluate("document.documentElement.classList.contains('font-lg')"), 'font-lg applied')
    check(page.evaluate("document.documentElement.classList.contains('outdoor-contrast')"), 'outdoor-contrast applied')
    if width == 390:
        q('#navMoreBtn').click()
        expect(q('#moreSheet')).to_be_visible()
        expect(q('#moreSettings button', has_text='文字大きめ')).to_be_visible()
        expect(q('#moreSettings button', has_text='屋外くっきり')).to_be_visible()
        q('#moreSheetClose').click()
        page.set_viewport_size({'width':320,'height':720})
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), '320px font-lg/contrast overflow')
        page.set_viewport_size({'width':390,'height':844})
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'{width}px font-lg/contrast overflow')
    page.evaluate("() => { toggleFontLarge(); toggleOutdoorContrast(); }")
    check(not page.evaluate("document.documentElement.classList.contains('font-lg')"), 'font-lg removed')
    check(not page.evaluate("document.documentElement.classList.contains('outdoor-contrast')"), 'outdoor-contrast removed')
    print(f'{width}px global UX (status dots, re-tap top, update toast, font-lg/contrast) OK',flush=True)


def test_site_judgement(page,width):
    """現場タブの中止検討・判定不能・真冬の道路・地震後の点検と、並び順・文字大きめ（v22.95）"""
    from playwright.sync_api import expect
    q=page.locator
    page.goto(BASE)
    expect(q('h1')).to_be_visible()
    page.evaluate("""() => {
      window.__mk = (w, gust, temp, depth, gap) => {
        const n = new Date(Date.now() + 9 * 36e5); n.setUTCHours(0, 0, 0, 0);
        const t = [], d = [];
        for (let i = -24; i < 240; i++) t.push(new Date(n.getTime() + i * 36e5).toISOString().slice(0, 16));
        for (let i = -1; i < 9; i++) d.push(new Date(n.getTime() + i * 864e5).toISOString().slice(0, 10));
        const f = (v) => t.map(() => v), k = (v) => d.map(() => v), x = (v) => gap ? null : v;
        return { utc_offset_seconds: 32400, boardFetchedAt: Date.now(),
          current: { time: new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 16), temperature_2m: temp, apparent_temperature: temp, precipitation: 0, rain: 0, snowfall: 0, wind_speed_10m: w, wind_gusts_10m: gust, wind_direction_10m: 300, weather_code: 3, relative_humidity_2m: 60, pressure_msl: 1012 },
          hourly: { time: t, temperature_2m: f(x(temp)), apparent_temperature: f(x(temp)), precipitation: f(x(0)), rain: f(x(0)), snowfall: f(x(0)), snow_depth: f(depth), pressure_msl: f(1012), wind_speed_10m: f(x(w)), wind_gusts_10m: f(x(gust)), wind_direction_10m: f(300), weather_code: f(x(3)), relative_humidity_2m: f(60), precipitation_probability: f(0) },
          daily: { time: d, weather_code: k(x(3)), temperature_2m_max: k(x(temp)), temperature_2m_min: k(x(temp)), precipitation_sum: k(x(0)), snowfall_sum: k(x(0)), wind_speed_10m_max: k(x(w)), precipitation_probability_max: k(0) } };
      };
      const site = { id: 'site_check1', name: '点検用の現場', jobNo: '', kind: 'site', lat: 43.0767, lon: 142.84, officeCode: '014030', muniName: '新得町' };
      cities.push(site);
      for (const c of cities) weatherDataByCity[c.id] = __mk(2, 4, 5, 0);
      selectedCityId = site.id; lastFetchedAt = new Date();
      wxSiteQuake = { ok: true, at: Date.now(), list: [] };
      window.__show = (...a) => { const d = weatherDataByCity[selectedCityId] = __mk(...a); wxPreview(d); setActiveTab('site'); renderSiteSection(); };
    }""")
    dot=lambda tab: q(f'#mainTabsNav .tab-btn[data-tab="{tab}"]').get_attribute('data-status-dot')
    for args,level,mark in (('12,20,5,0','high','中止検討'),('9,12,5,0','mid','注意'),('2,4,5,0,true','unknown','判定不能'),('2,4,5,0',None,'基準内')):
        page.evaluate(f"__show({args})")
        expect(q('#wxWorkPreview')).to_contain_text(mark)
        check(dot('site')==level, f'site dot {mark}: {dot("site")}')
        check(page.evaluate("wxEl('wxSiteStrip').dataset.status")=={'high':'stop','mid':'caution','unknown':'unknown',None:'ok'}[level], f'site strip {mark}')
    # 判定 → 今日の記録 → 作業ごとの目安 → 登録・同期 の順
    order=page.evaluate("['wxWorkPreview','wxTrack','wxHourDetail','siteToday','wxWorks','siteLogCard','siteRegCard'].map(id => wxEl(id).getBoundingClientRect().top)")
    check(order==sorted(order) and len(set(order))==len(order), f'site tab order {order}')
    q('#siteToday [data-act="start-today"]').click()
    q('#siteToday [data-act="quick"][data-v="work"]').click()
    check(page.evaluate("siteLog.site_check1.days[slogToday()].act")=='work', 'today record')
    expect(q('#siteToday [data-act="quick"][data-v="work"]')).to_have_attribute('aria-pressed','true')
    q('#wxHourDetail .wx-hour-more > summary').click()
    expect(q('#wxHourDetail .wx-check')).to_be_visible()
    page.evaluate("renderTimeline(weatherDataByCity[selectedCityId])")
    expect(q('#wxHourDetail .wx-check')).to_be_visible()
    # 地震後の点検は、登録した現場の市町村名で突き合わせる
    page.evaluate("""() => {
      const now = new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 19).replace(/-/g, '/').replace('T', ' ');
      window.__q = (addr, scale) => { wxSiteQuake = { ok: true, at: Date.now(), list: [{ time: now, earthquake: { time: now, maxScale: scale, hypocenter: {} }, points: [{ pref: '北海道', addr, scale }] }] }; return wxSiteExtraRules(1).map((r) => r.level).join(); };
    }""")
    check(page.evaluate("__q('新得町２条', 40)")=='caution' and page.evaluate("__q('新得町２条', 45)")=='stop', 'site quake rule')
    check(page.evaluate("__q('十勝清水町南４条', 50)")=='' and page.evaluate("__q('新得町２条', 30)")=='', 'site quake rule other town / small')
    check(page.evaluate("quakeMuniHit('札幌北区太平','札幌市') && quakeMuniHit('北見市常呂町','北見市北見') && quakeMuniHit('十勝清水町南４条','清水町') && !quakeMuniHit('江別市緑町','札幌市') && !quakeMuniHit('釧路市清水町','清水町') && !quakeMuniHit('新得町２条','')"), 'quake municipality match')
    page.evaluate("wxSiteQuake = { ok: true, at: Date.now(), list: [] }")
    # 真冬の道路：氷点下で雪があれば注意。値がなければ「？」
    road=lambda a: page.evaluate(f"(() => {{ const c = getSelectedCity(); weatherDataByCity[c.id] = __mk({a}); delete amedasLatestByCity[c.id]; renderRoadCondBanner(c); return [wxEl('roadCondBanner').dataset.level, wxEl('roadCondBanner').innerText]; }})()")
    lv,txt=road('2,4,-7,0.2')
    check(lv=='mid' and '圧雪・凍結' in txt and dot('road')=='mid', f'winter road {lv} {txt}')
    lv,txt=road('null,null,null,0')
    check(lv=='unknown' and '情報不足' in txt and dot('road')=='unknown', f'unknown road {lv} {txt}')
    lv,txt=road('2,4,8,0')
    check(lv=='ok' and dot('road') is None, f'dry road {lv} {txt}')
    if width==390:
        page.evaluate("() => { ['forecast','site','wxmap','quake','road'].forEach((t) => setTabStatusDot(t, '')); setTabStatusDot('wxmap', 'unknown'); }")
        check(q('#navMoreBtn').get_attribute('data-status-dot')=='unknown', 'more btn unknown mark')
        page.evaluate("setTabStatusDot('quake', 'mid'); setTabStatusDot('wxmap', 'mid')")
        check(q('#navMoreBtn').get_attribute('data-status-dot')=='mid', 'more btn mid over unknown')
    # 文字大きめ：現場タブの文字がすべて大きくなり、はみ出さない
    small=page.evaluate("""() => {
      setActiveTab('site'); __show(9, 12, 5, 0);
      const el = [...document.querySelectorAll('#tab-site *')].filter((e) => e.getClientRects().length && !e.closest('svg') && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
      const size = () => el.map((e) => parseFloat(getComputedStyle(e).fontSize));
      document.documentElement.classList.remove('font-lg'); const a = size();
      document.documentElement.classList.add('font-lg'); const b = size();
      return { n: el.length, same: el.filter((e, i) => b[i] <= a[i] + 0.2).map((e) => e.className || e.tagName).slice(0, 5), min: Math.min(...a) };
    }""")
    check(small['n']>100 and not small['same'] and small['min']>=11.5, f'site font {small}')
    check(page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), f'{width}px site font-lg overflow')
    page.evaluate("document.documentElement.classList.remove('font-lg')")
    print(f'{width}px site judgement (stop/unknown/quake), winter road, order and large text OK',flush=True)


def smoke(version):
    from playwright.sync_api import sync_playwright, expect
    assets=leaflet_assets()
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
            toolbar = lambda selector: reveal_click(page, selector)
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
            test_forecast_ux(page,w)
            test_other_tabs(page,w)
            test_global_ux(page,w)
            test_city_scenes(page,w)
            test_gallery(page,w)
            test_board_layout(page,w)
            test_overview(page,w)
            test_past(page,w)
            test_jma_week(page,w)
            test_dayview(page,w)
            test_charts(page,w)
            test_radar(page,w,assets)
            test_places(page,w,assets)
            test_quake(page,w)
            test_site_judgement(page,w)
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
