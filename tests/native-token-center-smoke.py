"""Real rc.1/rc.2 installed taskboard Token donut center acceptance.

DSH_TEST_CLI=/absolute/@deepseek-ai/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-token-center-smoke.py /absolute/dsh-taskboard-1.0.36.tgz

Actual empty isolated workspace/session analytics (zero Token), no model calls,
API-response fixtures, modified history, or real user data. Today, cumulative
and historical date through the official native board/analytics UI.
"""
import os, socket, sys, tempfile
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from importlib.util import spec_from_file_location, module_from_spec
from playwright.sync_api import sync_playwright, expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_analytics',HERE/'native-analytics-smoke.py')
a=module_from_spec(sp);sp.loader.exec_module(a)
n,d,u=a.n,a.d,a.u
sp=spec_from_file_location('native_theme',HERE/'native-theme-smoke.py')
theme=module_from_spec(sp);sp.loader.exec_module(theme)
API=a.API

def center_proof(board,scope,mode,width):
    comp=board.locator('#analytics-composition')
    center=comp.locator('.chart-center')
    value=center.locator('strong')
    expect(value).to_have_text('0',timeout=20000)
    expect(center).to_have_text('0')
    expect(center.locator('span')).to_have_count(0)
    g=center.evaluate("""el=>{
      const strong=el.querySelector('strong'), donut=el.closest('.chart-donut');
      const rect=donut.getBoundingClientRect(),str=strong.getBoundingClientRect();
      const range=document.createRange();range.selectNodeContents(strong);
      const glyph=range.getBoundingClientRect();
      const css=getComputedStyle(strong);
      return {children:[...el.children].map(x=>x.tagName), center:el.innerText,
        scope:[strong.getAttribute('aria-label'),strong.getAttribute('title'),donut.getAttribute('aria-label'),donut.getAttribute('title'),el.getAttribute('aria-label'),el.getAttribute('title')].filter(Boolean).join(' '),
        donut:[rect.width,rect.height],value:[str.width,str.height],
        x:Math.abs(glyph.x+glyph.width/2-(rect.x+rect.width/2)),
        y:Math.abs(glyph.y+glyph.height/2-(rect.y+rect.height/2)),
        nowrap:css.whiteSpace,lines:range.getClientRects().length,scheme:css.colorScheme,
        overflow:strong.scrollWidth>strong.clientWidth+1,
        date:document.getElementById('analytics-date').hidden?null:document.getElementById('analytics-date').innerText,
        timing:document.querySelector('#analytics-timing .chart-center')?.innerText,
        legend:el.closest('#analytics-composition').querySelectorAll('.chart-legend li').length};
      }""")
    assert g['children']==['STRONG'] and g['center']=='0',g
    assert g['scope'] and '0' in g['scope'] and scope in g['scope'],(scope,g)
    assert g['donut'][0]>0 and g['value'][0]>0 and not g['overflow'],g
    assert g['nowrap']=='nowrap' and g['lines']==1,g
    assert g['x']<=1.1 and g['y']<=2.1,g # text line may round fractional glyph extents
    assert g['scheme']==mode,g
    assert g['legend']==9 and g['timing'] is not None and '\n' not in g['timing'],g
    print('PASS:',width,mode,scope,'visible single numeric glyph, real center, accessible scope and unchanged legend/timing:',g,flush=True)

def run_ui(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        page.set_viewport_size({'width':1282,'height':820})
        root=n.state(page)['workspaces'][0]['id']
        first=d.manual_session(page,root)
        assert first in {s['id'] for s in n.state(page)['sessions']}
        def settled():
            snap=a.analytics(page);rows=snap.get('analytics',{}).get('days',[])
            if snap.get('analytics',{}).get('status')=='ready' and rows and snap.get('today') and snap['today']['totalTokens']==0 and all(r['status']=='ready' and r['tokens']==0 for r in rows):return snap
        snapshot=d.wait_for(page,settled,'native complete zero-session analytics',timeout=25)
        assert snapshot['sessions']['total']>=1 and snapshot['sessions']['unavailable']==0
        rows=snapshot['analytics']['days'];today,older=rows[-1]['day'],rows[-2]['day']
        assert len(rows)>=365 and snapshot['total']['totalTokens']==0
        theme.setting(page,'system')
        modal=board.locator('dialog#token-usage-info[open]')
        trigger=board.locator('#token-usage')
        heat=board.locator('#analytics-heatmap')
        todayBtn=board.locator('#analytics-today');totalBtn=board.locator('#analytics-total')
        close=board.locator('#analytics-close')
        def cell(day):return heat.locator(f'button[data-day="{day}"]')
        def selected(day):
            expect(heat.locator('button[aria-pressed="true"]')).to_have_count(1)
            expect(cell(day)).to_have_attribute('aria-pressed','true')
        for width,height in ((1282,820),(360,700)):
            page.set_viewport_size({'width':width,'height':height})
            for scheme in ('light','dark'):
                page.emulate_media(color_scheme=scheme)
                d.wait_for(page,lambda: theme.get_frame(page).evaluate('()=>getComputedStyle(document.body).colorScheme')==scheme,'actual resolved '+scheme,timeout=12)
                trigger.click();expect(modal).to_be_visible()
                expect(todayBtn).to_have_attribute('aria-pressed','true')
                expect(heat.locator('button.heat-day')).to_have_count(len(rows),timeout=15000)
                selected(today);center_proof(board,'今日',scheme,width)
                totalBtn.click();expect(totalBtn).to_have_attribute('aria-pressed','true')
                expect(heat.locator('button[aria-pressed="true"]')).to_have_count(0)
                center_proof(board,'累计',scheme,width)
                with page.expect_response(lambda r:urlparse(r.url).path==API and parse_qs(urlparse(r.url).query).get('day')==[older] and r.status==200,timeout=15000) as answer:
                    cell(older).click()
                item=answer.value.json()['analytics']['selectedDay']
                assert item['day']==older and item['status']=='ready' and item['usage']['totalTokens']==0,item
                selected(older);expect(board.locator('#analytics-date')).to_have_text(older)
                expect(todayBtn).to_have_attribute('aria-pressed','false')
                expect(totalBtn).to_have_attribute('aria-pressed','false')
                center_proof(board,older,scheme,width)
                close.click();expect(modal).not_to_be_visible()
        assert n.read_calls(log)==[] and not n.state(page)['cards']
        print('PASS: genuine owner analytics via installed official host at desktop/narrow, light/dark, today/total/selected date, no tasks or provider calls.',flush=True)
    finally:ctx.close()

def run(tgz):
    assert tgz.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-token-center-136-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=a.usage.prepare(base,env,pkgs,log)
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
