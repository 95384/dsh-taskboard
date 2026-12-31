"""Actual Chromium visual/interaction regression for numeric-only Token donut.

Uses the standard board iframe with deterministic, synthetic statistics. The
separate native-token-center-smoke covers true official host log projection.
DSH_TEST_CHROMIUM=/tmp/chromium python tests/frontend-token-center-smoke.py
Optional DSH_TEST_TOKEN_SCREENSHOTS=/tmp/... captures the actual ring.
"""
from functools import partial
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from os import environ
from importlib.util import spec_from_file_location,module_from_spec
from urllib.parse import urlparse,parse_qs
import sys
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True

p=Path(__file__).resolve().parent/'frontend-analytics-day-smoke.py'
spec=spec_from_file_location('date_fixtures',p)
fixture=module_from_spec(spec);spec.loader.exec_module(fixture)
DAY,A,B,ZERO,UNKNOWN,PART=(fixture.DAY,fixture.A,fixture.B,fixture.ZERO,fixture.UNKNOWN,fixture.PART)
MAX=9007199254740991
MAX_HISTORY=9876543210000
synthetic={**fixture.base,'total':fixture.usage(MAX)}
hist={**fixture.selected,A:{'day':A,'usage':fixture.usage(MAX_HISTORY),'details':fixture.details('long',MAX_HISTORY,61),'status':'ready'}}
analytics={**fixture.analytics,'periods':{'today':fixture.details('today',163,30),'total':fixture.details('total',MAX,3600)},
           'days':[{'day':v['day'],'tokens':v['usage']['totalTokens'] if v['usage'] is not None else None,'status':v['status']} for v in hist.values()]}

def test(page,origin,scheme):
    reads=[];writes=[];bridge=[];errors=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    def route(r):
        u=urlparse(r.request.url)
        if r.request.method!='GET':writes.append(r.request.url);r.abort();return
        if u.path.endswith('/state'):r.fulfill(json={'workspace':'','cards':[],'workspaces':[],'sessions':[],'revision':'fixture'});return
        if u.path.endswith('/usage'):r.fulfill(json=synthetic);return
        if u.path.endswith('/analytics'):
            day=parse_qs(u.query).get('day',[None])[0];reads.append(day)
            assert r.request.headers['x-board-analytics']=='local'
            result={**analytics}
            if day:result['selectedDay']=hist[day]
            r.fulfill(json={**synthetic,'analytics':result});return
        r.fulfill(status=404,json={'error':'fixture only'})
    def on_bridge(m):
        bridge.append(m.get('type'))
        return {'type':'board-models','groups':[]} if m.get('type')=='board-models-request' else None
    page.expose_function('tokenBridge',on_bridge)
    page.route('**/fixture-shell',lambda r:r.fulfill(content_type='text/html',body="""<!doctype html><html><body style="margin:0"><iframe id="board" src="/index.html" style="height:100vh;width:100vw;border:0"></iframe><script>
      addEventListener('message',async e=>{if(e.origin!==location.origin||e.source!==document.querySelector('#board').contentWindow)return;const r=await tokenBridge(e.data);if(r)e.source.postMessage(r,e.origin)});
    </script></body></html>"""))
    page.route('**/studio-taskboard-api/**',route)
    page.goto(origin+'/fixture-shell')
    q=page.frame_locator('#board').locator
    q('#token-usage').click()
    expect(q('#token-usage-info')).to_be_visible()
    expect(q('.heat-day')).to_have_count(365)
    center=q('#analytics-composition .chart-center')
    strong=center.locator('strong');donut=q('#analytics-composition .chart-donut')
    timing=q('#analytics-timing .chart-center')
    def assert_value(text,amount,scope,caption):
        expect(strong).to_have_text(text,timeout=8000)
        expect(center).to_have_text(text)
        expect(center.locator('*')).to_have_count(1)
        expect(center.locator('span')).to_have_count(0)
        title='用量未报告' if amount is None else f'{amount:,} Token'
        label=f'{scope}实际 Token：{title}'
        expect(strong).to_have_attribute('title',title)
        expect(donut).to_have_attribute('role','img')
        expect(donut).to_have_attribute('aria-label',label)
        expect(strong).to_have_attribute('aria-label',label)
        if caption:expect(q('#analytics-date')).to_have_text(scope)
        else:expect(q('#analytics-date')).to_be_hidden()
        m=q('#analytics-composition').evaluate("""card=>{
          // Query the current child within the stable card in one browser task.
          // A background analytics paint may have replaced an old locator.
          const el=card.querySelector('.chart-center strong');
          const center=el.closest('.chart-center'),wrapper=center.closest('.chart-donut');
          const r=document.createRange();r.selectNodeContents(el);
          const b=wrapper.getBoundingClientRect(),t=[...r.getClientRects()];
          const cx=b.left+b.width/2,cy=b.top+b.height/2,rad=b.width*38.5/108;
          const inside=t.every(x=>[x.left,x.right].every(a=>[x.top,x.bottom].every(y=>Math.hypot(a-cx,y-cy)<=rad+1)));
          return {lines:t.length,nowrap:getComputedStyle(el).whiteSpace,inside,
            dx:t.length?Math.abs((t[0].left+t[0].right)/2-cx):99,
            dy:t.length?Math.abs((t[0].top+t[0].bottom)/2-cy):99,
            width:b.width,height:b.height,font:getComputedStyle(el).fontSize,rect:t.map(x=>[x.width,x.height])};
        }""")
        assert m['lines']==1 and m['nowrap']=='nowrap' and m['inside'] and m['dx']<=1.5 and m['dy']<=2.5,(text,m)
        assert m['width'] in (100,108) and abs(m['width']-m['height'])<.1,m
        expect(timing.locator('span')).to_have_count(0)
        return m
    shots=environ.get('DSH_TEST_TOKEN_SCREENSHOTS')
    if shots:Path(shots).mkdir(parents=True,exist_ok=True)
    for w in (1920,1282,360):
        page.set_viewport_size({'width':w,'height':820 if w>360 else 640})
        q('#analytics-today').click()
        assert_value('163',163,'今日',False)
        expect(q(f'.heat-day[data-day="{DAY}"]')).to_have_attribute('aria-pressed','true')
        q('#analytics-total').click()
        long=assert_value('9007199.3B',MAX,'累计',False)
        expect(q('.heat-day[aria-pressed=true]')).to_have_count(0)
        if shots:donut.screenshot(path=str(Path(shots)/f'{scheme}-{w}-max.png'))
        for day,text,n in ((A,'9876.5B',MAX_HISTORY),(ZERO,'0',0),(UNKNOWN,'—',None),(PART,'33',33)):
            q(f'.heat-day[data-day="{day}"]').click()
            assert_value(text,n,day,True)
            expect(q(f'.heat-day[data-day="{day}"]')).to_have_attribute('aria-pressed','true')
            expect(q('.heat-day')).to_have_count(365)
            if shots and day==UNKNOWN:donut.screenshot(path=str(Path(shots)/f'{scheme}-{w}-unknown.png'))
        expect(q('#usage-today')).to_have_text('163')
        print(f'PASS {scheme} {w}px: today/total/exact day/zero/unknown/partial, no caption, one-line text inside ring and centered; MAX geometry {long}',flush=True)
    q('#analytics-close').click()
    q('#token-usage').click();assert_value('163',163,'今日',False)
    assert not writes and not errors and all(m in ('board-models-request','board-theme-request') for m in bridge),(writes,errors,bridge)
    print(f'PASS {scheme}: closing/reopening defaults today; no writes/model requests.',flush=True)

if __name__=='__main__':
    root=Path(__file__).resolve().parents[1]/'public'
    with ThreadingHTTPServer(('127.0.0.1',0),partial(fixture.Static,directory=str(root))) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(headless=True,executable_path=environ.get('DSH_TEST_CHROMIUM') or None,args=['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'])
                try:
                    for scheme in ('light','dark'):
                        page=browser.new_page(viewport={'width':1920,'height':820},color_scheme=scheme)
                        try:test(page,'http://127.0.0.1:'+str(server.server_port),scheme)
                        finally:page.close()
                finally:browser.close()
        finally:server.shutdown()
