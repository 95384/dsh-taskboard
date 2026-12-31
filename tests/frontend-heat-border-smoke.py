"""Actual Chromium heatmap border/keyboard focus visual regression.

DSH_TEST_CHROMIUM=/path/to/chromium python tests/frontend-heat-border-smoke.py
Optional DSH_TEST_HEAT_SCREENSHOTS=/tmp/... captures actual theme screenshots.
Uses the real board iframe with a deterministic locally served statistics
fixture; native host acceptance is separate. No actual user or model data.
"""
from functools import partial
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from os import environ
from urllib.parse import urlparse,parse_qs
from importlib.util import spec_from_file_location,module_from_spec
from io import BytesIO
from math import floor,ceil
import re
import sys
from playwright.sync_api import sync_playwright,expect
from PIL import Image,ImageChops
sys.dont_write_bytecode=True
p=Path(__file__).resolve().parent/'frontend-analytics-day-smoke.py'
spec=spec_from_file_location('date_fixture',p);fixture=module_from_spec(spec);spec.loader.exec_module(fixture)
DAY,A,B,ZERO,UNKNOWN,PART=(fixture.DAY,fixture.A,fixture.B,fixture.ZERO,fixture.UNKNOWN,fixture.PART)


def contrast(first,second):
    def rgb(color):
        vals=[float(x) for x in re.findall(r'[\d.]+',color)];assert len(vals) in (3,4),color
        return vals[:3]
    def lum(color):
        c=[x/255 for x in rgb(color)];c=[x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4 for x in c]
        return sum(x*y for x,y in zip(c,[.2126,.7152,.0722]))
    a,b=lum(first),lum(second);return (max(a,b)+.05)/(min(a,b)+.05)


def run(page,origin,scheme):
    reads=[];writes=[];messages=[];errors=[]
    def route(r):
        u=urlparse(r.request.url)
        if r.request.method!='GET':writes.append(r.request.url);r.abort();return
        if u.path.endswith('/state'):r.fulfill(json={'cards':[],'workspaces':[],'sessions':[],'revision':'fixture'});return
        if u.path.endswith('/usage'):r.fulfill(json=fixture.base);return
        if u.path.endswith('/analytics'):
            assert r.request.headers['x-board-analytics']=='local'
            day=parse_qs(u.query).get('day',[None])[0];reads.append(day)
            analytics={**fixture.analytics}
            if day:analytics['selectedDay']=fixture.selected[day]
            r.fulfill(json={**fixture.base,'analytics':analytics});return
        r.fulfill(status=404,json={'error':'unused fixture endpoint'})
    def bridge(m):
        messages.append(m.get('type'));return {'type':'board-models','groups':[]} if m.get('type')=='board-models-request' else None
    page.expose_function('heatBridge',bridge)
    page.route('**/fixture-shell',lambda r:r.fulfill(content_type='text/html',body='''<!doctype html><html><body style="margin:0"><iframe id="board" src="/index.html" style="width:100vw;height:100vh;border:0"></iframe><script>
    addEventListener('message',async e=>{if(e.origin!==location.origin)return;const r=await heatBridge(e.data);if(r)e.source.postMessage(r,e.origin)});
    </script></body></html>'''))
    page.route('**/studio-taskboard-api/**',route)
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.goto(origin+'/fixture-shell');frame=page.frame_locator('#board');q=frame.locator
    q('#token-usage').click();expect(q('#analytics-composition .chart-center strong')).to_have_text('163')
    calendar=q('#analytics-heatmap');expect(q('.heat-day')).to_have_count(365)
    cell=lambda day:q('#analytics-heatmap .heat-day[data-day="'+day+'"]')
    active=lambda day:expect(q('#analytics-heatmap .heat-day[aria-pressed="true"]')).to_have_attribute('data-day',day)
    def style(day):
        return cell(day).evaluate('''e=>{const s=getComputedStyle(e),r=e.getBoundingClientRect(),g=e.closest('#analytics-heatmap').getBoundingClientRect(),bg=s.backgroundColor;
          return {border:s.borderTopColor,borderStyle:s.borderTopStyle,width:s.borderTopWidth,outline:s.outlineStyle,outlineWidth:s.outlineWidth,shadow:s.boxShadow,
            bg,paint:bg==='rgba(0, 0, 0, 0)'?getComputedStyle(e.closest('.analytics-card')).backgroundColor:bg,level:e.dataset.level,status:e.dataset.status,
            focus:e.matches(':focus-visible'),shape:[r.x-g.x,r.y-g.y,r.width,r.height]};}''')
    def fine(s,kind,baseline):
        assert s['width']=='1px' and s['outline']=='none' and s['shadow']=='none',s
        assert s['borderStyle']==kind,s
        assert s['bg']==baseline['bg'] and s['level']==baseline['level'] and s['status']==baseline['status'],(s,baseline)
        assert all(abs(x-y)<.05 for x,y in zip(s['shape'],baseline['shape'])),(s,baseline)
        assert contrast(s['border'],s['paint'])>=3,(s,contrast(s['border'],s['paint']))
    # The default current day already selects the right existing square,
    # without any mouse or keyboard focus ring at all.
    active(DAY);now=style(DAY);assert not now['focus'];fine(now,'solid',now)
    out=environ.get('DSH_TEST_HEAT_SCREENSHOTS')
    if out:
        Path(out).mkdir(parents=True,exist_ok=True)
        q('.analytics-activity').screenshot(path=str(Path(out)/f'{scheme}-default.png'),animations='disabled')
    q('#analytics-total').click();expect(q('.heat-day[aria-pressed="true"]')).to_have_count(0)
    base={d:style(d) for d in (DAY,A,B,ZERO,UNKNOWN,PART)}
    assert set(v['level'] for v in base.values())=={'0','1','2','3','4','unknown'},base
    assert base[UNKNOWN]['borderStyle']=='dashed' and base[UNKNOWN]['bg']=='rgba(0, 0, 0, 0)',base[UNKNOWN]
    assert base[ZERO]['bg']!=base[UNKNOWN]['bg']
    before=Image.open(BytesIO(calendar.screenshot(animations='disabled'))).convert('RGB')
    # Highest dark/bright heat level selected by actual pointer. No pixel
    # outside that one cell should change, even though the date scope changes.
    cell(A).click();active(A);expect(q('#analytics-date')).to_have_text(A)
    expect(q('#analytics-composition .chart-center strong')).to_have_text('1k')
    q('#analytics-date').hover();a=style(A);fine(a,'solid',base[A]);assert not a['focus']
    after=Image.open(BytesIO(calendar.screenshot(animations='disabled'))).convert('RGB')
    assert before.size==after.size
    bounds=ImageChops.difference(before,after).getbbox();assert bounds is not None
    x,y,w,h=base[A]['shape'];assert bounds[0]>=floor(x)-1 and bounds[1]>=floor(y)-1 and bounds[2]<=ceil(x+w)+1 and bounds[3]<=ceil(y+h)+1,(bounds,base[A]['shape'])
    if out:q('.analytics-activity').screenshot(path=str(Path(out)/f'{scheme}-selected.png'),animations='disabled')
    # Mouse selection of every actual level, including genuine zero and
    # unknown: keep the original fill/status, use dark/light fine contrast.
    contrast_by_level={}
    for day in (A,B,PART,ZERO,UNKNOWN,DAY):
        cell(day).click();active(day);expect(q('#analytics-date')).to_have_text(day)
        q('#analytics-date').hover();s=style(day);assert not s['focus'];fine(s,'dashed' if day==UNKNOWN else 'solid',base[day])
        assert s['border']!=base[day]['border'],(s,base[day]);contrast_by_level[s['level']]=round(contrast(s['border'],s['paint']),2)
    # A hovered date stays unselected. Keyboard navigation moves focus
    # visibly, without firing a date read; only Enter/Space activate.
    expect(q('#analytics-composition .chart-center strong')).to_have_text('163');cell(A).hover();active(DAY);fine(style(DAY),'solid',base[DAY]);read_count=len(reads)
    cell(A).focus();cell(A).press('ArrowDown');expect(cell(B)).to_be_focused();active(DAY)
    focused=style(B);assert focused['focus'];fine(focused,'dotted',base[B]);assert len(reads)==read_count
    if out:q('.analytics-activity').screenshot(path=str(Path(out)/f'{scheme}-keyboard.png'),animations='disabled')
    cell(B).press('Enter');active(B);s=style(B);assert s['focus'];fine(s,'dotted',base[B]);expect(q('#analytics-date')).to_have_text(B)
    cell(B).press('ArrowDown');expect(cell(ZERO)).to_be_focused();active(B);fine(style(B),'solid',base[B]);fine(style(ZERO),'dotted',base[ZERO])
    cell(ZERO).press('Space');active(ZERO);fine(style(ZERO),'dotted',base[ZERO]);expect(q('#analytics-date')).to_have_text(ZERO)
    # Theme/selected state remain intact at narrow widths; no outer ring.
    page.set_viewport_size({'width':360,'height':640});expect(q('#analytics-date')).to_have_text(ZERO)
    z=style(ZERO);assert z['width']=='1px' and z['outline']=='none' and z['shadow']=='none',z
    q('#analytics-close').click();q('#token-usage').click();active(DAY);assert style(DAY)['borderStyle']=='solid'
    assert not errors and not writes and all(m in ('board-models-request','board-theme-request') for m in messages),(errors,writes,messages)
    print(f'PASS: {scheme}: six real heat levels retain original fill and geometry, 1px selected/focus border contrast {contrast_by_level}, actual raster diff only selected cell {bounds}, no outer outline or shadow, keyboard dotted/hover/activation/default/reopen; zero model/writes.',flush=True)

if __name__=='__main__':
    with ThreadingHTTPServer(('127.0.0.1',0),partial(fixture.Static,directory=str(Path(__file__).resolve().parents[1]/'public'))) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(headless=True,executable_path=environ.get('DSH_TEST_CHROMIUM') or None,args=['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'])
                try:
                    for theme in ('light','dark'):
                        page=browser.new_page(viewport={'width':1920,'height':1032},device_scale_factor=1,color_scheme=theme)
                        try:run(page,f'http://127.0.0.1:{server.server_port}',theme)
                        finally:page.close()
                finally:browser.close()
        finally:server.shutdown()
