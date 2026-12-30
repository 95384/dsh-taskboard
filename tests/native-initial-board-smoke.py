"""Real native board initialization, delayed/failed snapshots and recovery.

DSH_TEST_CLI=/absolute/@deepseek-ai/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-initial-board-smoke.py /absolute/dsh-taskboard-1.0.31.tgz

Uses an isolated local official DSH host, actual owner authentication, normal
sidebar navigation and authentic task API responses. Browser interception only
holds/releases or aborts real state responses; it never fabricates task data.
No user profile, real provider, or session prompt is involved.
"""
import os, re, socket, sys, tempfile
from pathlib import Path
from importlib.util import spec_from_file_location, module_from_spec
from playwright.sync_api import sync_playwright, expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_usage',HERE/'native-usage-smoke.py')
u1=module_from_spec(sp);sp.loader.exec_module(u1)
n,d,u=u1.n,u1.d,u1.u
PANEL='[data-taskboard-panel="dsh-taskboard-studio"]'
PATTERN=re.compile(r'/studio-taskboard-api/state(?:\?|$)')
TITLE='Persistent task fixture - no execution'
LABELS=['待办','进行中','待验收','已完成']

class StateGate:
    def __init__(self,page):
        self.page=page;self.mode='hold';self.held=[];self.aborted=0;self.released=[]
        page.route(PATTERN,self.intercept)
    def intercept(self,route):
        if not n.is_board_state(route.request):
            route.continue_();return
        if self.mode=='hold':
            self.held.append(route)
        elif self.mode in ('fail','fail-first'):
            self.aborted+=1
            if self.mode=='fail-first':self.mode='hold'
            route.abort('failed')
        else:
            route.continue_()
    def wait_held(self):
        d.wait_for(self.page,lambda:bool(self.held),'actual iframe state GET held',timeout=15)
    def release(self):
        self.mode='pass'
        for route in self.held[:]:
            self.held.remove(route)
            response=route.fetch(max_redirects=0, timeout=5000)
            assert response.status==200,response.status
            body=response.json();assert isinstance(body.get('cards'),list) or body.get('unchanged') is True,body
            self.released.append(body)
            route.fulfill(response=response)
    def close(self):
        for route in self.held[:]:
            try:route.abort()
            except Exception:pass
        self.held.clear();self.page.unroute(PATTERN,self.intercept)


def open_page(browser,origin,login):
    ctx=u.context_for(browser,origin)
    page=ctx.new_page();page.set_default_timeout(10000)
    page.goto(login,wait_until='domcontentloaded')
    expect(page.get_by_role('button',name='任务看板',exact=True)).to_be_visible(timeout=25000)
    u.dismiss_notices(page)
    assert page.evaluate("async()=>await (await fetch('/dsh-taskboard-package-status')).json()")['ready'] is True
    return ctx,page


def enter(page):
    page.get_by_role('button',name='任务看板',exact=True).click()
    expect(page.locator(PANEL)).to_be_visible(timeout=12000)
    expect(page.get_by_role('button',name='返回会话',exact=True)).to_be_visible()
    return page.frame_locator('iframe[title="任务看板内容"]')


def lane_shape(board):
    expect(board.locator('.lane')).to_have_count(4,timeout=3500)
    rows=board.locator('.lane').evaluate_all('''lanes=>lanes.map(l=>{
      const shown=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none';
      const c=l.querySelector('.count'),h=l.querySelector('h2'),e=l.querySelector('.lane-empty');
      return {title:h.textContent,head:shown(h),count:shown(c)?c.textContent.trim():null,empty:shown(e),text:shown(e)?e.innerText:''}
    })''')
    assert [x['title'] for x in rows]==LABELS and all(x['head'] for x in rows),rows
    return rows


def neutral(board):
    rows=lane_shape(board)
    assert all(x['count'] in (None,'') and not x['empty'] for x in rows),rows
    expect(board.locator('#new')).to_be_disabled()
    assert board.locator('.card').count()==0


def actual_empty(board):
    expect(board.locator('.lane-empty:visible')).to_have_count(4,timeout=15000)
    rows=lane_shape(board)
    assert all(x['count']=='0' and x['empty'] and '暂无' in x['text'] for x in rows),rows
    expect(board.locator('#new')).to_be_enabled()


def retained(board,enabled):
    expect(board.get_by_role('button',name=TITLE,exact=True)).to_be_visible(timeout=12000)
    rows=lane_shape(board)
    assert [x['count'] for x in rows]==['1','0','0','0'] and not rows[0]['empty'] and all(x['empty'] for x in rows[1:]),rows
    if enabled:expect(board.locator('#new')).to_be_enabled()
    else:expect(board.locator('#new')).to_be_disabled()


def run_ui(browser,origin,login,log):
    # Empty is genuine authoritative API data, never supplied as a mock.
    ctx,page=open_page(browser,origin,login)
    try:
        real=n.state(page);assert real['workspaces'] and real['cards']==[],real
        workspace=real['workspaces'][0]['id']
        gate=StateGate(page)
        board=enter(page);gate.wait_held();neutral(board)
        page.wait_for_timeout(550);neutral(board)
        gate.release();assert gate.released[-1]['cards']==[]
        actual_empty(board);gate.close()
        print('PASS: native sidebar first opening holds real empty response; all four headings exist but no numeric count/empty card until valid snapshot; actual zero then shown.',flush=True)
        # One authorized fixture write creates the real persisted task; no prompts.
        reply=d.create_owner_card(page,workspace,{'title':TITLE,'executionPrompt':'','modelSelection':{'provider':'studio-local-fixture','model':'fixture-success','reasoningEffort':'fixture-quick'}})
        assert reply['status']==201,reply
        card=reply['body'];assert card['status']=='todo' and card.get('execution') is None
        retained(board,True)
        assert n.state(page)['cards']==[card],n.state(page)['cards']
    finally:ctx.close()

    # A completely fresh iframe with a real persisted populated snapshot.
    ctx,page=open_page(browser,origin,login)
    writes=[];model_requests=[]
    def observe(req):
        if req.url.split('?')[0].endswith('/api/session/prompt'):model_requests.append(req.url)
        if '/studio-taskboard-api/' in req.url and req.method!='GET':writes.append((req.method,req.url))
    page.on('request',observe)
    gate=StateGate(page)
    try:
        assert n.state(page)['cards']==[card]
        board=enter(page);gate.wait_held();neutral(board)
        page.wait_for_timeout(550);neutral(board)
        gate.release();assert gate.released[-1]['cards']==[card]
        retained(board,True)
        print('PASS: real persisted nonempty board has no 0/empty flash before delayed authenticated first state; exact persisted task and counts appear on release.',flush=True)

        # On a background read failure, do not clear last-authoritative data.
        gate.mode='fail';prior=gate.aborted
        d.wait_for(page,lambda:gate.aborted>prior,'actual passive GET aborted',timeout=10)
        expect(board.locator('#page-error')).to_be_visible(timeout=10000)
        expect(board.locator('#page-error')).to_contain_text('自动重连')
        retained(board,False)
        assert n.state(page)['cards']==[card]
        gate.mode='pass';expect(board.locator('#page-error')).to_be_hidden(timeout=15000)
        retained(board,True)
        print('PASS: passive networking failure keeps last genuine cards and counts, displays retry error, disables mutations, automatically reconnects without changing records.',flush=True)

        # Actual native return/reopen, regardless whether host retains frame.
        page.get_by_role('button',name='返回会话',exact=True).click()
        expect(page.locator(PANEL)).not_to_be_visible()
        gate.mode='hold';board=enter(page);gate.wait_held()
        rows=lane_shape(board)
        if rows[0]['count']=='1':retained(board,True)
        else:neutral(board)
        gate.release();retained(board,True)
        assert not writes and not model_requests and n.state(page)['cards']==[card] and n.read_calls(log)==[]
        print('PASS: native return-to-conversation/reopen is either retained valid board or neutral reinitialization, never fabricated 0; restores same real task with zero user-level writes/model sends.',flush=True)
    finally:gate.close();ctx.close()

    # Fresh first request failing (as distinct from a failure after valid data).
    ctx,page=open_page(browser,origin,login);gate=StateGate(page);gate.mode='fail-first'
    try:
        board=enter(page)
        d.wait_for(page,lambda:gate.aborted>0,'first authenticated iframe state GET aborted',timeout=10)
        expect(board.locator('#page-error')).to_be_visible(timeout=10000)
        expect(board.locator('#page-error')).to_contain_text('自动重连')
        neutral(board)
        gate.mode='hold';gate.wait_held();neutral(board)
        gate.release();retained(board,True)
        expect(board.locator('#page-error')).to_be_hidden()
        assert n.state(page)['cards']==[card] and n.read_calls(log)==[]
        print('PASS: failed very first snapshot displays real failure and no false empty/zero, automatically retries through held GET, then restores genuine task and clears error.',flush=True)
    finally:gate.close();ctx.close()


def run(tgz):
    assert tgz.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-initial-board-131-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=u1.prepare(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-sandbox','--disable-dev-shm-usage','--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:run_ui(browser,origin,login,log)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1]).resolve())
