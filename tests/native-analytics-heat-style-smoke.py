"""Actual official rc.1/rc.2 tiny selected/focused heatmap border acceptance.

DSH_TEST_CLI=/absolute/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-analytics-heat-style-smoke.py /absolute/dsh-taskboard-1.0.33.tgz

Authentic empty isolated workspaces and owner analytics, without model calls,
response fixtures, historical log edits or production changes.
"""
import os, socket, sys, tempfile
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from importlib.util import spec_from_file_location, module_from_spec
from playwright.sync_api import sync_playwright, expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('heat_analytics_helpers',HERE/'native-analytics-smoke.py')
a=module_from_spec(sp);sp.loader.exec_module(a)
n,d,u=a.n,a.d,a.u
API=a.API


def contained(cell, expected='solid'):
    s=cell.evaluate('''el=>{const c=getComputedStyle(el),r=el.getBoundingClientRect();
      return {width:r.width,height:r.height,border:[c.borderTopWidth,c.borderRightWidth,c.borderBottomWidth,c.borderLeftWidth],
      style:c.borderTopStyle,color:c.borderTopColor,bg:c.backgroundColor,outline:c.outlineStyle,shadow:c.boxShadow,
      focus:el.matches(':focus-visible')};}''')
    assert s['border']==['1px']*4 and s['outline']=='none' and s['shadow']=='none',s
    assert s['width']>0 and abs(s['width']-s['height'])<=1,s
    if expected is not None:assert s['style']==expected,s
    return s


def actual_selection(response,day):
    assert response.status==200,response.status
    snapshot=response.json();item=snapshot['analytics']['selectedDay']
    assert item['day']==day and item['status']=='ready' and item['usage']['totalTokens']==0,item
    assert item['usage']['reportedCalls']==0,item['usage']
    assert next(r for r in snapshot['analytics']['days'] if r['day']==day)=={'day':day,'tokens':0,'status':'ready'}


def run_ui(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        page.set_viewport_size({'width':1282,'height':820})
        root=n.state(page)['workspaces'][0]['id']
        first=d.manual_session(page,root);workspace=Path(run_ui.base)/'other-project';workspace.mkdir()
        second=d.rpc(page,'workspace/create',{'path':str(workspace)})['workspace']['workspaceId']
        other=d.manual_session(page,second)
        state=n.state(page);assert {first,other}<={s['id'] for s in state['sessions']} and not state['cards']
        a.auth(browser,ctx,origin)
        def settled():
            snap=a.analytics(page);rows=snap.get('analytics',{}).get('days',[])
            if snap.get('analytics',{}).get('status')=='ready' and rows and snap.get('today') and snap['today']['totalTokens']==0 and all(r['status']=='ready' and r['tokens']==0 for r in rows):return snap
        actual=d.wait_for(page,settled,'actual complete zero-session analytics',timeout=25)
        assert actual['sessions']['total']>=2 and actual['sessions']['unavailable']==0
        days=actual['analytics']['days'];assert 365<=len(days)<=366
        today,older,previous,previous2=map(lambda r:r['day'],[days[-1],days[-2],days[-3],days[-4]])
        modal=board.locator('dialog#token-usage-info[open]');trigger=board.locator('#token-usage')
        heat=board.locator('#analytics-heatmap');center=board.locator('#analytics-composition .chart-center strong')
        def cell(day):return heat.locator(f'button[data-day="{day}"]')
        def only(day):expect(heat.locator('button[aria-pressed="true"]')).to_have_count(1);expect(cell(day)).to_have_attribute('aria-pressed','true')
        def select_response(day):return page.expect_response(lambda r:urlparse(r.url).path==API and parse_qs(urlparse(r.url).query).get('day')==[day] and r.status==200,timeout=15000)
        for scheme in ('light','dark'):
            page.emulate_media(color_scheme=scheme)
            trigger.click();expect(modal).to_be_visible();expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
            expect(heat.locator('button.heat-day')).to_have_count(len(days),timeout=15000);only(today);expect(center).to_have_text('0')
            baseline=contained(cell(previous));active=contained(cell(today));assert active['color']!=baseline['color'] and active['bg']==baseline['bg'] and active['width']==baseline['width'],(active,baseline)
            assert cell(today).get_attribute('data-level')=='0'
            print('PASS:',scheme,'genuine zero today uses own 1px solid selected border, no external outline/box-shadow; same fill and grid size',active,flush=True)
            cell(older).hover();only(today);expect(board.locator('#analytics-heat-detail')).to_contain_text(older)
            with select_response(older) as selected:cell(older).click()
            actual_selection(selected.value,older);only(older);expect(board.locator('#analytics-date')).to_have_text(older);expect(center).to_have_text('0')
            mouse=contained(cell(older));assert not mouse['focus'] and mouse['color']==active['color'],mouse
            assert contained(cell(today))['color']==baseline['color']
            # Arrow movement changes only the roving focus, never selection.
            cell(older).press('ArrowUp');expect(cell(previous)).to_be_focused();only(older)
            keyboard=contained(cell(previous),'dotted');assert keyboard['focus'] and keyboard['color']!=baseline['color'] and keyboard['bg']==active['bg'],keyboard
            assert contained(cell(older))['style']=='solid'
            with select_response(previous) as selected:cell(previous).press('Enter')
            actual_selection(selected.value,previous);only(previous);expect(board.locator('#analytics-date')).to_have_text(previous)
            assert contained(cell(previous),'dotted')['focus']
            cell(previous).press('ArrowUp');expect(cell(previous2)).to_be_focused();only(previous)
            with select_response(previous2) as selected:cell(previous2).press('Space')
            actual_selection(selected.value,previous2);only(previous2);expect(board.locator('#analytics-date')).to_have_text(previous2);expect(center).to_have_text('0')
            assert contained(cell(previous2),'dotted')['focus']
            print('PASS:',scheme,'real historical zero date click, hover & roving keyboard arrows do not alter selection, Enter/Space activate exactly the real date; focus has own dotted 1px stroke without stacking',keyboard,flush=True)
            board.locator('#analytics-total').click();expect(board.locator('#analytics-total')).to_have_attribute('aria-pressed','true');expect(heat.locator('button[aria-pressed="true"]')).to_have_count(0)
            board.locator('#analytics-today').click();only(today);expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true');contained(cell(today))
            board.locator('#analytics-total').click();board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
            trigger.click();expect(modal).to_be_visible();expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true');only(today);contained(cell(today));expect(center).to_have_text('0')
            board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
            print('PASS:',scheme,'authentic cumulative clears marker, today resets, close/reopen defaults today; all real heat dates and zero value retained',flush=True)
        assert not n.read_calls(log) and not n.state(page)['cards']
        print('PASS: actual installed host native sidebar/modal and authenticated owner real empty workspace/session analytics in both themes; zero provider calls and no tasks.',flush=True)
    finally:ctx.close()


def run(tgz):
    assert tgz.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-analytics-heat-133-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=a.usage.prepare(base,env,pkgs,log);run_ui.base=base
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
