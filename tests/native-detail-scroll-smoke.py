"""Real official DSH native iframe: one vertically scrollable task detail.

Run: DSH_TEST_CLI=/absolute/path/to/dsh/lib/bin.js CHROMIUM_PATH=/usr/bin/chromium
 python tests/native-detail-scroll-smoke.py /absolute/path/to/dsh-taskboard-1.0.23.tgz
Uses isolated profiles and a deterministic offline provider, never a user's DSH.
"""
import json, os, sys, socket, tempfile, uuid, time
from pathlib import Path
from importlib.util import spec_from_file_location, module_from_spec
from playwright.sync_api import sync_playwright, expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('deletion_helpers', HERE/'native-deletion-smoke.py')
d=module_from_spec(spec);spec.loader.exec_module(d)
n=d.native;u=d.util
SCROLL='#detail .detail-body'
PROMPT='\n'.join(f'{i:02d}. Synthetic long instruction: verify the surrounding section.' for i in range(66))
DRAFT='Do not submit this synthetic draft while checking scroll position.'

def long_fixture(base):
    # The official provider uses exactly the same local adapter as the other
    # native suites, with additional synthetic text, not mocked DOM or API.
    source=(HERE/'fixtures/mock-local-llm.mjs').read_text()
    source=source.replace("const text=['## Local fixture delivered", "let text=['## Local fixture delivered",1)
    marker="    const reasoningText="
    extra="""    text += '\\n\\n## Extended synthetic report\\n\\n' +
      Array.from({length:58},(_,i)=>'Synthetic paragraph '+i+': Verify the full scrollable handoff without truncating the content.').join('\\n\\n') +
      '\\n\\n```text\\n' + 'a'.repeat(1400) + '\\n```\\n\\n' +
      '| '+Array.from({length:22},(_,i)=>'Wide column '+i).join(' | ')+' |\\n| '+
      Array(22).fill('---').join(' | ')+' |\\n| '+Array(22).fill('Very wide synthetic value').join(' | ')+' |';
"""
    assert source.count(marker)==1
    source=source.replace(marker,extra+marker)
    p=base/'long-local-provider.mjs';p.write_text(source);return p

def scroll_top(scroller):
    return scroller.evaluate('el=>el.scrollTop')

def geometry(board):
    return board.locator('#detail').evaluate('''dialog=>{
      const rect=el=>{const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height}};
      const scroll=dialog.querySelector('.detail-body'),head=dialog.querySelector('.detail-head'),close=dialog.querySelector('#detail-close');
      const all=[dialog,...dialog.querySelectorAll('*')].filter(el=>el.getBoundingClientRect().height>0);
      const vertical=all.filter(el=>/auto|scroll/.test(getComputedStyle(el).overflowY)&&el.scrollHeight>el.clientHeight+2).map(el=>el.id||el.className||el.tagName);
      return {vertical,dialog:rect(dialog),scroll:rect(scroll),head:rect(head),close:rect(close),top:scroll.scrollTop,
        max:scroll.scrollHeight-scroll.clientHeight,windowY:dialog.ownerDocument.defaultView.scrollY,
        frame:[dialog.ownerDocument.defaultView.innerWidth,dialog.ownerDocument.defaultView.innerHeight],
        horizontal:all.filter(el=>el.matches('.agent-markdown pre,.agent-markdown table')&&el.scrollWidth>el.clientWidth+2&&/auto|scroll/.test(getComputedStyle(el).overflowX)).map(el=>el.tagName)};
    }''')

def assert_fixed(board,baseline):
    g=geometry(board)
    assert abs(g['head']['top']-baseline['head']['top'])<=1,(baseline,g)
    assert abs(g['close']['top']-baseline['close']['top'])<=1,(baseline,g)
    assert g['windowY']==baseline['windowY']==0,g
    assert g['close']['height']>0 and g['dialog']['top']>=-1 and g['dialog']['bottom']<=g['frame'][1]+1,g
    expect(board.locator('#detail-close')).to_be_visible()
    return g

def outer_only(board,require_horizontal=True):
    g=geometry(board)
    assert g['vertical']==['detail-body'],g
    assert g['max']>900,g
    if require_horizontal:assert set(g['horizontal'])=={'PRE','TABLE'},g
    for selector in ('#detail-prompt','#detail-messages','#detail-history','#detail-native-questions'):
        bounds=board.locator(selector).evaluate('el=>({h:el.clientHeight,sh:el.scrollHeight,overflow:getComputedStyle(el).overflowY,visible:el.getBoundingClientRect().height>0})')
        if bounds['visible']: assert bounds['sh']<=bounds['h']+2 or not any(x in bounds['overflow'] for x in ('auto','scroll')), (selector,bounds)
    return g

def wheel(page,board,delta):
    # Real parent-pointer wheel reaches the actual native iframe scroll area.
    box=board.locator(SCROLL).bounding_box()
    assert box and box['width']>50 and box['height']>100,box
    page.mouse.move(box['x']+box['width']*.6,box['y']+box['height']*.56)
    page.mouse.wheel(0,delta)
    page.wait_for_timeout(220)

def wheel_until(page,board,selector,direction=1):
    """Reach actual visible target with only wheel events, never scrollIntoView."""
    scroll=board.locator(SCROLL)
    for _ in range(100):
        visible=board.locator(selector).evaluate('''el=>{
          const r=el.getBoundingClientRect(),s=el.closest('.detail-body').getBoundingClientRect();
          return r.top>=s.top-1&&r.bottom<=s.bottom+1&&r.height>0;
        }''')
        if visible:return
        before=scroll_top(scroll)
        wheel(page,board,int(scroll.evaluate('el=>el.clientHeight')*.65)*direction)
        after=scroll_top(scroll)
        if abs(after-before)<1:
            # The receiver may be performing async compositor scroll.
            page.wait_for_timeout(180)
            if abs(scroll_top(scroll)-before)<1:break
    raise AssertionError((selector,direction,geometry(board)))

def lane_acceptance(page,board,workspace):
    # Every lane deliberately overflows even at the largest desktop size.
    for status in ('todo','doing','review','done'):
        rows=n.create_external_cards(page,workspace,[f'Scroll lane {status} {i:02d}' for i in range(26)])
        for step in ('doing','review','done'):
            if status=='todo':break
            rows=n.change_external_cards(page,rows,changes={'status':step})
            if step==status:break
    expect(board.locator('.lane[data-status="done"] .card')).to_have_count(26,timeout=15000)
    for width,height in ((1920,1032),(1282,820),(620,640)):
        page.set_viewport_size({'width':width,'height':height})
        lanes=board.locator('.lanes')
        metrics=lanes.evaluate('''el=>{
          const rows=[...el.querySelectorAll('.lane')].map(l=>({list:l.querySelector('.cards'),head:l.querySelector('.lane-head')}));
          const describe=()=>rows.map(({list,head})=>({top:list.scrollTop,max:list.scrollHeight-list.clientHeight,head:head.getBoundingClientRect().top,oy:getComputedStyle(list).overflowY}));
          rows.forEach(({list})=>list.scrollTop=0);const before=describe();
          rows[1].list.scrollTop=Math.min(160,before[1].max);
          return {before,after:describe(),windowY:el.ownerDocument.defaultView.scrollY};
        }''')
        assert len(metrics['before'])==4 and all(x['max']>20 and x['oy'] in ('auto','scroll') for x in metrics['before']),metrics
        assert all(abs(a['head']-b['head'])<=1 for a,b in zip(metrics['before'],metrics['after'])),metrics
        assert [x['top'] for x in metrics['after']][0]==0 and metrics['after'][1]['top']>0 and all(x['top']==0 for x in metrics['after'][2:]),metrics
        assert metrics['windowY']==0,metrics
    print('PASS: actual four overflowing lanes still scroll independently at 1920x1032,1282x820 and 620x640; headers fixed, page not vertically scrolling.',flush=True)

def acceptance(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        page.set_viewport_size({'width':1920,'height':1032})
        workspace=n.state(page)['workspaces'][0]['id']
        title=d.unique('Fixture success')
        c=n.create(board,page,title,'fixture-success',prompt=PROMPT,checklist=True)
        n.start(board,title)
        c=n.await_card(page,title,'finished')
        c=n.await_field(page,title,lambda c:c.get('handoffs') and 'Synthetic paragraph 57' in c['handoffs'][-1]['text'])
        # Use authenticated real card metadata writes to create a long audit
        # history without extra model calls or synthetic execution state.
        for i in range(24):
            c=n.api_write(page,c,'',{'version':c['version'],'executionPrompt':PROMPT+'\nAudit fixture '+str(i)},'PATCH')
            assert c['status']==200,c
            c=c['body']
        assert len(c['history'])>=24
        assert len(n.calls_for(log,title))==1
        original_calls=n.read_calls(log)
        lane_acceptance(page,board,workspace)
        for width,height in ((1920,1032),(1282,820),(620,640)):
            page.set_viewport_size({'width':width,'height':height})
            # A fresh detail must open at its top, not with handoff autoscroll.
            n.detail(board,title)
            scroller=board.locator(SCROLL)
            expect(board.locator('#detail')).to_be_visible()
            assert scroll_top(scroller)<=2,geometry(board)
            baseline=outer_only(board)
            # Expand the long real execution history: it is part of the same
            # outer vertical scroll, not another nested viewport.
            board.locator('#execution-records').evaluate('el=>{el.open=true;}')
            outer_only(board)
            wheel_until(page,board,'#detail-feedback')
            expect(board.locator('#detail-feedback')).to_be_visible()
            assert scroll_top(scroller)>500
            assert_fixed(board,baseline)
            # Fill and leave a draft at the scrolled position, then induce an
            # actual remote storage change and reflected handoff/history paint.
            board.locator('#detail-feedback').fill(DRAFT)
            board.locator('#detail-feedback').evaluate('el=>el.blur()')
            preserved=scroll_top(scroller)
            current=n.card_of(page,title)
            resp=n.api_write(page,current,'',{'version':current['version'],'executionPrompt':current['executionPrompt'].rsplit('\n',1)[0]+'\nLive revision '+str(width)},'PATCH')
            assert resp['status']==200,resp
            expect(board.locator('#detail-prompt')).to_contain_text('Live revision '+str(width),timeout=15000)
            expect(board.locator('#detail-feedback')).to_have_value(DRAFT)
            assert abs(scroll_top(scroller)-preserved)<=3,(width,preserved,scroll_top(scroller))
            assert_fixed(board,baseline)
            # Clearing the draft is not dispatch. Reach checklist/acceptance
            # and the final audit by real mouse wheel scrolling from here.
            board.locator('#detail-feedback').fill('')
            wheel_until(page,board,'#feedback-approve')
            expect(board.locator('#feedback-approve')).to_be_disabled()
            last=board.locator('#detail-history li').last
            assert last.count()
            wheel_until(page,board,'#detail-history li:last-child')
            at_bottom=assert_fixed(board,baseline)
            assert at_bottom['top']>preserved,at_bottom
            outer_only(board)
            assert n.read_calls(log)==original_calls
            n.close_detail(board)
            print(f'PASS: native {width}x{height} (actual panel {baseline["frame"]}) single vertical detail scroller; wheel reaches feedback, approval and open history, fixed close/header, Markdown code/table horizontal only, live update keeps unsent draft and scrollTop.',flush=True)
        # Actually perform ordinary approval after two real checkbox updates,
        # so the new scroll layout has not left an inaccessible action.
        page.set_viewport_size({'width':1282,'height':820})
        n.detail(board,title);wheel_until(page,board,'#detail-check-wrap')
        for i in range(2):
            current=n.card_of(page,title)
            expected=n.checklist_patch(board,page,current,i,200)
            n.await_field(page,title,lambda c:c['checklist']==expected)
        wheel_until(page,board,'#feedback-approve')
        expect(board.locator('#feedback-approve')).to_be_enabled()
        n.approve(board,title,already_open=True)
        n.await_field(page,title,lambda c:c['status']=='done')
        assert n.read_calls(log)==original_calls
        print('PASS: actual review checklist and human acceptance remain usable at the end of the outer scroll; no additional provider calls.',flush=True)
    finally:ctx.close()

def run(tgz):
    cli=u.executable()
    pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    assert tgz.is_file()
    with tempfile.TemporaryDirectory(prefix='dsh-native-detail-scroll-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base)
        log=base/'calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js')})
        fixture=long_fixture(base);patch=base/'test-only.patch.yml'
        patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(fixture))+'\n')
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:acceptance(browser,origin,login,log)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1]).resolve())
