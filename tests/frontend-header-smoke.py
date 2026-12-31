"""Actual iframe header geometry, noninteractive project box and token entry.
Deterministic state/usage fixture; official native host separately verified.
DSH_TEST_CHROMIUM=/tmp/chromium python tests/frontend-header-smoke.py
"""
from functools import partial
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from os import environ
from importlib.util import spec_from_file_location,module_from_spec
from urllib.parse import urlparse
import sys
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
p=Path(__file__).resolve().parent/'frontend-analytics-day-smoke.py'
spec=spec_from_file_location('date_fixture',p);f=module_from_spec(spec);spec.loader.exec_module(f)
MAX=9007199254740991

def run(page,origin,scheme):
    count=12;amount=34567890
    reads=[];writes=[];messages=[];errors=[]
    def route(r):
        u=urlparse(r.request.url)
        if r.request.method!='GET':writes.append(r.request.url);r.abort();return
        if u.path.endswith('/state'):
            rows=[{'id':'p'+str(i),'title':'Project '+str(i),'name':'Project '+str(i)} for i in range(count)]
            r.fulfill(json={'cards':[],'workspaces':rows,'sessions':[],'revision':'count-'+str(count)})
            return
        usage={**f.base,'today':f.usage(amount),'total':f.usage(amount)}
        if u.path.endswith('/usage'):r.fulfill(json=usage);return
        if u.path.endswith('/analytics'):
            reads.append(u.query);r.fulfill(json={**usage,'analytics':f.analytics});return
        r.fulfill(status=404,json={'error':'fixture-only'})
    page.on('pageerror',lambda e:errors.append(str(e)))
    def bridge(m):
        messages.append(m['type'])
        return {'type':'board-models','groups':[]} if m['type']=='board-models-request' else None
    page.expose_function('headerBridge',bridge)
    page.route('**/fixture-shell',lambda r:r.fulfill(content_type='text/html',body='''<!doctype html><html><body style="margin:0"><iframe id="board" src="/index.html" style="height:100vh;width:100vw;border:0"></iframe><script>
    addEventListener('message',async e=>{if(e.origin!==location.origin||e.source!==document.querySelector('#board').contentWindow)return;let r=await headerBridge(e.data);if(r)e.source.postMessage(r,e.origin)});
    </script></body></html>'''))
    page.route('**/studio-taskboard-api/**',route)
    page.goto(origin+'/fixture-shell')
    q=page.frame_locator('#board').locator
    expect(q('#project-count')).to_have_text('全部项目 · 12 个可用')
    expect(q('#usage-today')).to_have_text('34.6M')
    expect(q('.lane')).to_have_count(4)
    expect(q('.identity')).to_have_text('DSH 任务看板')
    expect(q('.identity .brandmark,.identity svg')).to_have_count(0)
    expect(q('.identity > span')).to_have_count(1)
    expect(q('#token-usage')).to_have_attribute('aria-haspopup','dialog')
    def metrics(width):
        result=q('.topbar').evaluate('''header=>{
          const identity=header.querySelector('.identity'),label=identity.firstElementChild,token=header.querySelector('#token-usage'),project=header.querySelector('.project');
          const caption=project.querySelector('#project-count'),tval=token.querySelector('strong');
          const rect=e=>{const r=e.getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom,w:r.width,h:r.height,cy:r.top+r.height/2}};
          const colors=e=>{const s=getComputedStyle(e);return {bg:s.backgroundColor,border:s.borderTopColor,width:s.borderTopWidth,radius:s.borderTopLeftRadius,padding:s.paddingInlineStart}};
          return {header:rect(header),identity:rect(identity),label:rect(label),search:rect(document.querySelector('.search')),lane:rect(document.querySelector('.lane')),token:rect(token),project:rect(project),caption:rect(caption),tval:rect(tval),
            tokenStyle:colors(token),projectStyle:colors(project),titleFit:label.scrollWidth<=label.clientWidth+1,textFit:caption.scrollWidth<=caption.clientWidth+1,noOverflow:header.scrollWidth<=header.clientWidth+1&&token.scrollWidth<=token.clientWidth+1,
            icon:getComputedStyle(project.querySelector('svg')).display,
            inert:project.tagName==='DIV'&&!project.hasAttribute('role')&&!project.hasAttribute('tabindex')&&project.tabIndex<0&&!project.querySelector('button,a,input,select,[tabindex]')&&getComputedStyle(project).cursor==='default'};
        }''')
        a,t,p,label,search,lane,h=[result[k] for k in ('identity','token','project','label','search','lane','header')]
        assert result['inert'] and result['noOverflow'],result
        assert abs(label['l']-search['l'])<=1 and abs(label['l']-lane['l'])<=1,result
        assert a['r']<=t['l']+.2 and t['r']<=p['l']+.2 and p['r']<=h['r']+1,result
        assert 5<=p['l']-t['r']<=13,result
        assert abs(t['h']-32)<.1 and abs(p['h']-32)<.1 and abs(t['cy']-p['cy'])<.1 and abs(label['cy']-t['cy'])<1,result
        assert abs(h['h']-(48 if width<=480 else 52))<.1,result
        assert result['tokenStyle']==result['projectStyle'],result
        assert result['tokenStyle']['width']=='1px' and result['tokenStyle']['radius']=='6px' and result['tokenStyle']['bg']!='rgba(0, 0, 0, 0)',result
        assert result['tval']['l']>=t['l']+1 and result['tval']['r']<=t['r']-1,result
        assert (result['icon']=='none')==(width<=420),result
        return result
    for width in (1920,1282,760,540,420,360):
        page.set_viewport_size({'width':width,'height':820 if width>540 else 700})
        m=metrics(width)
        assert m['titleFit'] and m['textFit'],(width,m)
        print(f'PASS {scheme} {width}px full title+12 projects, both 32px bordered boxes and left alignment; x={m["label"]["l"]} gap={m["project"]["l"]-m["token"]["r"]}',flush=True)
    # Both numeric values can expand; they may elide peripheral text in the
    # narrowest layout but cannot hide the token value or overflow the header.
    count=1250;amount=MAX
    expect(q('#project-count')).to_have_text('全部项目 · 1250 个可用',timeout=12000)
    expect(q('#usage-today')).to_have_text('9007199.3B',timeout=12000)
    for width in (1282,360,320):
        page.set_viewport_size({'width':width,'height':700})
        m=metrics(width)
        if width>=1282:assert m['titleFit'] and m['textFit'],m
        print(f'PASS {scheme} {width}px stress long real text and maximum safe numeric fixture, no overlap/truncated Token',flush=True)
    # Project count is truly inert, not an alternate statistics trigger.
    expect(q('#token-usage-info')).to_be_hidden()
    before=len(reads)
    q('.project').click()
    expect(q('#token-usage-info')).to_be_hidden()
    assert len(reads)==before
    q('#token-usage').focus();q('#token-usage').press('Enter')
    expect(q('#token-usage-info')).to_be_visible()
    expect(q('#analytics-composition .chart-center strong')).to_have_text('9007199.3B')
    assert q('#token-usage-info h3 svg').count()>=7
    q('#analytics-close').click()
    assert not errors and not writes and all(x in ('board-models-request','board-theme-request') for x in messages),(errors,writes,messages)
    print(f'PASS {scheme}: inert project click, native Token keyboard dialog, chart icons, no writes or model requests.',flush=True)

if __name__=='__main__':
    with ThreadingHTTPServer(('127.0.0.1',0),partial(f.Static,directory=str(Path(__file__).resolve().parents[1]/'public'))) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            with sync_playwright() as p:
                b=p.chromium.launch(headless=True,executable_path=environ.get('DSH_TEST_CHROMIUM') or None,args=['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'])
                try:
                    for scheme in ('light','dark'):
                        page=b.new_page(viewport={'width':1920,'height':820},color_scheme=scheme)
                        try:run(page,f'http://127.0.0.1:{server.server_port}',scheme)
                        finally:page.close()
                finally:b.close()
        finally:server.shutdown()
