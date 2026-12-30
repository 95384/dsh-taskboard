"""Controlled initial-load regression of the actual board iframe JS.
DSH_TEST_CHROMIUM=/path/to/chromium python tests/frontend-initial-board-smoke.py
Use DSH_TEST_OLD_BOARD_PUBLIC=/path/to/unchanged-v130/public to reproduce the old bug.
This fixture never calls a model or an existing DSH profile; native acceptance is separate.
"""
from pathlib import Path
from functools import partial
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from os import environ
from playwright.sync_api import sync_playwright, expect
import hashlib,json

STAGES=['todo','doing','review','done']
LABELS=['待办','进行中','待验收','已完成']
EMPTY=['暂无待办任务','暂无进行中的任务','暂无待验收任务','暂无已完成任务']
class Static(SimpleHTTPRequestHandler):
    def log_message(self,*args):pass

def fixture(public,browser,reproduce=False):
    with ThreadingHTTPServer(('127.0.0.1',0),partial(Static,directory=str(public))) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        origin='http://127.0.0.1:'+str(server.server_port)
        page=browser.new_page(viewport={'width':1282,'height':820});page.set_default_timeout(8000)
        requests=[];pending=[];writes=[];errors=[];messages=[]
        mode={'value':'hold'}
        cards=[{'id':s+'-001','workspaceId':'fixture','workspaceTitle':'已授权测试项目','workspaceAvailable':True,'title':'已存在 '+s,
                'version':1,'status':s,'description':'','checklist':[],'sessionId':None,'execution':None,'modelSelection':None,
                'intervention':{'mode':'auto','note':''},'comments':[],'handoffs':[],'updatedAt':'2026-12-31T00:00:00Z','history':[]} for s in STAGES]
        current={'cards':cards,'sessions':[],'workspaces':[{'id':'fixture','title':'已授权测试项目'}]}
        def send(route):
            value={**current};value['revision']=hashlib.sha256(json.dumps(current,sort_keys=True).encode()).hexdigest()
            if 'known='+value['revision'] in route.request.url:route.fulfill(json={'unchanged':True,'revision':value['revision']})
            else:route.fulfill(json=value)
        def handler(route):
            u=route.request.url
            if route.request.method!='GET':writes.append(u);route.fulfill(status=403,json={'error':'unexpected write'});return
            if '/state' not in u:route.fulfill(status=404,json={'error':'unused fixture endpoint'});return
            requests.append(u)
            if mode['value']=='hold':pending.append(route);return
            if mode['value']=='failure':route.fulfill(status=503,json={'error':'模拟同步失败'});return
            if mode['value']=='invalid':route.fulfill(json={'unchanged':True,'revision':'0'*64});return
            send(route)
        def release(value):
            mode['value']=value;held=pending[:];pending.clear()
            for r in held:
                if value=='failure':r.fulfill(status=503,json={'error':'模拟同步失败'})
                elif value=='invalid':r.fulfill(json={'unchanged':True,'revision':'0'*64})
                else:send(r)
        page.route('**/studio-taskboard-api/**',handler)
        page.route('**/fixture-shell',lambda r:r.fulfill(content_type='text/html',body='''<!doctype html><html><body style="margin:0"><script>
        window.boardMessages=[];window.catalogReplies=0;
        addEventListener('message',e=>{if(e.origin!==location.origin||!e.data?.type)return;
          boardMessages.push(e.data.type);
          if(e.data.type==='board-models-request'){
            catalogReplies++;e.source.postMessage({type:'board-models',groups:[],defaultSelection:null},location.origin);
          }
        });</script><iframe id="board" src="/index.html" style="display:block;width:100vw;height:100vh;border:0"></iframe></body></html>'''))
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto(origin+'/fixture-shell',wait_until='domcontentloaded');board=page.frame_locator('#board')
        q=board.locator
        def pump_until(predicate,timeout=12000):
            import time
            end=time.monotonic()+timeout/1000
            while not predicate() and time.monotonic()<end:page.wait_for_timeout(30)
            assert predicate(),'condition not reached'
        def titles():
            expect(q('.lane')).to_have_count(4);expect(q('.lane h2')).to_have_text(LABELS)
        def no_false_empty():
            titles();expect(q('.lane .count:visible')).to_have_count(0);expect(q('.lane-empty:visible')).to_have_count(0)
            expect(q('.card')).to_have_count(0);expect(q('#new')).to_be_disabled()
        def shown(counts):
            titles();expect(q('.lane .count:visible')).to_have_count(4,timeout=17000);expect(q('.lane .count:visible')).to_have_text([str(x) for x in counts],timeout=17000)
        def population():
            shown([1,1,1,1]);expect(q('.card')).to_have_count(4);expect(q('.lane-empty:visible')).to_have_count(0)
            for s in STAGES:expect(q(f'.lane[data-status={s}] .card')).to_contain_text('已存在 '+s)
        def empty():
            shown([0,0,0,0]);expect(q('.lane-empty:visible')).to_have_count(4);expect(q('.lane-empty > span:visible')).to_have_text(EMPTY)
            expect(q('.card')).to_have_count(0)
        try:
            pump_until(lambda:page.evaluate('window.catalogReplies')>=1 and bool(pending))
            page.wait_for_timeout(300) # real early catalog render while actual state response is withheld
            if reproduce:
                titles();shown([0,0,0,0]);expect(q('.lane-empty:visible')).to_have_count(4)
                expect(q('.lane-empty > span:visible')).to_have_text(['暂未加载']*4)
                print('REPRODUCED: v130 early board-models message paints four false 0 counters and 暂未加载 empty frames before the first state response.',flush=True)
                release('normal');population()
                return
            no_false_empty();expect(q('#page-error')).to_be_hidden()
            q('#search').fill('任意内容');no_false_empty();q('#search').fill('');no_false_empty()
            release('normal');population();expect(q('#new')).to_be_enabled()
            print('PASS: early model message + deliberately delayed startup populated snapshot; neutral columns, no false counts/empty, no early create, actual four cards after response.',flush=True)
            # Backoff after a background failure must keep the genuine previous
            # rows/counts, but not permit any stale writes or execution.
            mode['value']='failure';expect(q('#page-error')).to_contain_text('模拟同步失败',timeout=13000)
            population();expect(q('#new')).to_be_disabled()
            q('.card-title').first.click();q('.card .view-detail').count() # no dispatch on expansion
            expect(q('#page-error')).to_contain_text('恢复前暂不可修改')
            mode['value']='normal';expect(q('#page-error')).to_be_hidden(timeout=15000)
            population();expect(q('#new')).to_be_enabled()
            # Simulate retained native iframe while the user switches panels and
            # returns. The host's board-visible event requests an immediate read.
            mode['value']='hold';page.evaluate("document.getElementById('board').style.display='none'")
            before=len(requests);page.evaluate("const b=document.getElementById('board');b.style.display='block';b.contentWindow.postMessage({type:'board-visible'},location.origin)")
            pump_until(lambda:len(requests)>before and bool(pending));population();release('normal');population()
            print('PASS: stale background error retains real rows and count with honest error + write guard; recovery and retained-frame return do not flash an empty board.',flush=True)
            # A brand new iframe has no previous valid data. Reject both an
            # initial transport error and an invalid unchanged response, then
            # show genuine emptiness only once the real empty response arrives.
            mode['value']='hold';current['cards']=[];page.goto(origin+'/fixture-shell',wait_until='domcontentloaded')
            pump_until(lambda:page.evaluate('window.catalogReplies')>=1 and bool(pending));no_false_empty()
            release('failure');expect(q('#page-error')).to_contain_text('模拟同步失败',timeout=10000);no_false_empty()
            mode['value']='invalid';expect(q('#page-error')).to_contain_text('未返回可确认',timeout=13000);no_false_empty()
            mode['value']='normal';empty();expect(q('#new')).to_be_enabled(timeout=13000);expect(q('#page-error')).to_be_hidden()
            print('PASS: recreated iframe cold start with HTTP failure then invalid unchanged response; no invented empty state; confirmed empty snapshot alone displays all 0 and real empty labels.',flush=True)
            # A valid empty board uses normal filtering and, during a later
            # background problem, retains real emptiness with a clear warning.
            mode['value']='failure';expect(q('#page-error')).to_contain_text('模拟同步失败',timeout=13000);empty();expect(q('#new')).to_be_disabled()
            mode['value']='normal';current['cards']=cards;population();expect(q('#new')).to_be_enabled()
            assert not errors and not writes, (errors,writes)
            messages=page.evaluate('window.boardMessages');assert 'board-execute' not in messages and 'board-open-session' not in messages,messages
            print('PASS: subsequent true empty/present transitions and recovery, no task writes, no model dispatch, no JS error.',flush=True)
        finally:page.close();server.shutdown()

if __name__=='__main__':
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True,executable_path=environ.get('DSH_TEST_CHROMIUM') or None,args=['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'])
        try:
            old=environ.get('DSH_TEST_OLD_BOARD_PUBLIC')
            if old:fixture(Path(old),browser,reproduce=True)
            fixture(Path(__file__).resolve().parents[1]/'public',browser)
        finally:browser.close()
