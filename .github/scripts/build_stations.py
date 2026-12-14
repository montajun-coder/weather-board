"""Build the report station index from the JMA historical weather station maps.
Run from the repository root to refresh the JSON, then review it before release.
Only public station metadata is requested, never report data or location history.
"""
from html import unescape
from urllib.request import Request, urlopen
from pathlib import Path
import json
import re
import time

ROOT = 'https://www.data.jma.go.jp/stats/etrn/select/'
REGIONS = [*range(11,25), *range(31,37), *range(40,47), *range(48,58),
           *range(60,70), *range(71,75), *range(81,89), 91]


def read_area(p):
    url = ROOT + f'prefecture.php?prec_no={p}&block_no=&year=&month=&day=&view='
    for delay in (1.5, 5, 12):
        time.sleep(delay)
        try:
            with urlopen(Request(url,headers={'User-Agent':'weather-board station index/1.0'}),timeout=30) as f:
                page = unescape(f.read().decode('utf8'))
            result = {}
            if p==11:
                print('map',len(page),re.findall(r'<area [^>]+>',page,re.I)[:1],re.findall(r'viewPoint.{1,240}',page)[:1],flush=True)
            for match in re.finditer(r'viewPoint\s*\(([^;]+?)\)', page):
                fields = [x.strip().strip(chr(34)+chr(39)) for x in match[1].split(',')]
                if len(fields)<17 or fields[0] not in ('s','a'):
                    continue
                kind,code,name,kana,lat,lm,lon,ln=fields[:8]
                if not re.fullmatch(r'\d{5}' if kind=='s' else r'\d{4}', code):
                    continue
                if '9999' not in fields[13:19]:
                    continue
                y,x = float(lat)+float(lm)/60,float(lon)+float(ln)/60
                if not (19<y<47 and 122<x<155 and name and len(name)<50):
                    raise ValueError((name,y,x))
                result[code]=[str(p),code,name,kana,round(y,5),round(x,5)]
            if not result:
                raise ValueError('no active stations on JMA map')
            return list(result.values())
        except Exception as e:
            print(p, type(e).__name__, str(e)[:120], flush=True)
    raise RuntimeError(f'Could not validate area {p}')


if __name__ == '__main__':
    records=[]
    for p in REGIONS:
        group=read_area(p)
        print('Area',p,len(group),flush=True)
        records.extend(group)
    codes={(p,c):name for p,c,name,*_ in records}
    if len(records)<1000 or len(codes)!=len(records) or codes.get(('14','47412'))!='札幌' or codes.get(('20','0113'))!='新得':
        raise ValueError('station check failed')
    print('Stations',len(records))
    Path('report-stations.json').write_text('[\n'+',\n'.join(json.dumps(row,ensure_ascii=False,separators=(',',':')) for row in sorted(records))+'\n]\n',encoding='utf-8')
