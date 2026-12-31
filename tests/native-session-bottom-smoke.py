"""Real official DSH session viewport opened from an actual task card.

DSH_TEST_CLI=/absolute/@deepseek-ai/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-session-bottom-smoke.py /absolute/dsh-taskboard-1.0.34.tgz
Pass --baseline with the genuine v1.0.33 package to reproduce restored-middle
navigation. Only isolated workspaces, actual official session APIs and a
credential-free synthetic local provider are used. No user profile or model API.
"""
import json,os,re,socket,sys,tempfile,time,uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('deletion_fixture',HERE/'native-deletion-smoke.py')
d=module_from_spec(sp);sp.loader.exec_module(d)
n,u=d.native,d.util
PANEL=d.PANEL
SCROLL='[data-conversation-scroll]'
DRAFT='Synthetic unsent scroll-test draft; do not submit.'


def synthetic_provider(base):
    # Same offline vendor adapter as other native tests, but create tall,
    # identifiable real messages without links, media, or external requests.
    source=n.fixture.read_text();start=source.index('    const text=[');end=source.index('    // Ensure handoff extraction',start)
    text="""    const text=['## Synthetic Scroll Reply '+title,
      ...Array.from({length:31},(_,i)=>'Native synthetic reading paragraph '+i+' of '+title+'. Fixed local fixture text; check reading-position restoration.').flatMap(x=>['',x]),
      '', 'END_SCROLL_REPLY '+title].join('\\n');
"""
    p=base/'scroll-local-provider.mjs';p.write_text(source[:start]+text+source[end:]);return p


def native_scroll(page):
    # The official chat viewport owns [data-conversation-scroll], and the
    # real ChatView exposes its own following-tail marker. We inspect only.
    return page.locator(SCROLL+':visible').last


def metrics(page):
    return native_scroll(page).evaluate('''s=>{const r=s.getBoundingClientRect();const flow=s.querySelector('[data-chat-flow]');
      const root=flow?.closest('[data-chat-following-tail]');return {top:s.scrollTop,floor:s.scrollHeight-s.clientHeight,viewport:s.clientHeight,
        following:!!root,rect:[r.x,r.y,r.width,r.height],active:document.activeElement?.getAttribute('contenteditable')};}''')


def settled_bottom(page,sid,last=None):
    expect(page.locator(PANEL)).not_to_be_visible(timeout=15000)
    expect(page.locator(f'[data-row-key="session:{sid}"]')).to_have_attribute('aria-selected','true',timeout=15000)
    expect(native_scroll(page)).to_be_visible(timeout=15000)
    if last:
        marker=page.get_by_text('END_SCROLL_REPLY '+last,exact=True).last
        expect(marker).to_be_visible(timeout=18000)
    d.wait_for(page,lambda:(lambda m:m if m['following'] and m['floor']>=400 and m['floor']-m['top']<=4 else None)(metrics(page)),'official conversation at latest floor',timeout=18)
    page.wait_for_timeout(700);m=metrics(page)
    assert m['floor']>=400 and m['floor']-m['top']<=5 and m['following'],m
    return m


def up(page):
    s=native_scroll(page);before=metrics(page);assert before['floor']>800,before
    box=s.bounding_box();page.mouse.move(box['x']+box['width']*.55,box['y']+box['height']*.4)
    page.mouse.wheel(0,-min(1500,int(before['floor']*.4)))
    d.wait_for(page,lambda:(lambda m:m if m['floor']-m['top']>150 and not m['following'] else None)(metrics(page)),'user wheel moves away from official tail',timeout=10)
    page.wait_for_timeout(850);position=metrics(page);assert position['floor']-position['top']>150 and not position['following'],position
    return position


def remains_up(page,seconds=1250):
    page.wait_for_timeout(seconds);m=metrics(page)
    assert m['floor']-m['top']>150 and not m['following'],m
    return m


def enter(page):
    page.get_by_role('button',name='任务看板',exact=True).click()
    expect(page.locator(PANEL)).to_be_visible(timeout=15000)
    board=page.frame_locator('iframe[title="任务看板内容"]');expect(board.locator('#new')).to_be_enabled(timeout=15000)
    return board


def ordinary(page,sid):
    row=page.locator(f'[data-row-key="session:{sid}"]')
    expect(row).to_be_visible(timeout=15000);row.click()
    expect(row).to_have_attribute('aria-selected','true',timeout=15000)
    expect(page.locator(PANEL)).not_to_be_visible(timeout=15000)
    expect(native_scroll(page)).to_be_visible(timeout=15000)


def from_card(page,board,card,route='card',waiting=False):
    title=card['title'];label='打开会话处理' if waiting else '打开会话'
    if route=='card':
        tile=n.expand(board,title);link=tile.get_by_role('button',name=label+'：'+title,exact=True)
    elif route=='detail':
        n.detail(board,title);link=board.locator('#detail-open-session');expect(link).to_contain_text(label)
    elif route=='editor':
        n.detail(board,title);board.locator('#detail-edit').click();expect(board.locator('#editor')).to_be_visible();link=board.locator('#open-session')
    else:raise AssertionError(route)
    expect(link).to_be_visible();link.click()
    expect(page.locator(PANEL)).not_to_be_visible(timeout=18000)
    expect(page.locator(f'[data-row-key="session:{card["sessionId"]}"]')).to_have_attribute('aria-selected','true',timeout=18000)


def seed_session(page,workspace,log,count):
    sid=d.manual_session(page,workspace)
    d.rpc(page,'session/selectModel',{'sessionId':sid,'provider':n.provider,'model':'fixture-success','reasoningEffort':'fixture-quick'})
    prompts=[]
    for i in range(count):
        title=d.unique('Fixture success');prompts.append(title)
        d.send_prompt(page,sid,title)
        d.wait_for(page,lambda:any(c['sessionId']==sid and c['userText']==title and c['purpose'] is None for c in n.read_calls(log)),'official synthetic provider received '+title)
        d.wait_for(page,lambda:(lambda x:not x['running'] and not x['queue'])(d.official_state(page,sid)),'official synthetic turn settled')
    return sid,prompts[-1]


def acceptance(browser,origin,login,base,log,baseline=False):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        page.set_viewport_size({'width':1282,'height':820})
        w1=n.state(page)['workspaces'][0]['id']
        s1,last1=seed_session(page,w1,log,5)
        c1=d.fixture_card(board,page,w1,'Scroll test card one',session=s1)
        before=n.read_calls(log);assert len(before)==5,before
        # First normal open reveals existing conversation. Use the official
        # native Return-to-bottom button if starting near a saved anchor.
        from_card(page,board,c1)
        expect(native_scroll(page)).to_be_visible(timeout=15000)
        settled_bottom(page,s1,last1)
        position=up(page)
        board=enter(page)
        if baseline:
            from_card(page,board,c1);expect(native_scroll(page)).to_be_visible();m=remains_up(page)
            print('BASELINE: actual v133 card reopens same native session at saved reading position, gap '+str(m['floor']-m['top'])+'px (formerly '+str(position['floor']-position['top'])+'px).',flush=True)
            # Independently inspect the official native relationship without
            # altering the viewport: exact slot and package marker + action.
            shape=page.evaluate('''()=>{const row=e=>({slot:e.getAttribute('data-slot'),plugin:e.getAttribute('data-plugin'),entry:e.getAttribute('data-slot-entry'),rect:e.getBoundingClientRect().width});
              return {main:[...document.querySelectorAll('[data-slot=main]')].map(row),views:[...document.querySelectorAll('[data-slot="conversation.view"]')].map(v=>({...row(v),buttons:[...v.querySelectorAll('button[aria-label]')].map(b=>b.getAttribute('aria-label')).filter(s=>/回到底部|Back to bottom/i.test(s)),children:[...v.querySelectorAll('[data-plugin]')].map(row).slice(0,8)}))};}''')
            print('OFFICIAL BASELINE SCROLL SLOT:',json.dumps(shape,ensure_ascii=False),flush=True)
            expect(page.get_by_role('button',name='回到底部',exact=True)).to_be_visible()
            page.get_by_role('button',name='回到底部',exact=True).click();settled_bottom(page,s1,last1)
            print('PASS: native official Back to bottom button alone reaches real latest floor.',flush=True)
            assert n.read_calls(log)==before
            return
        from_card(page,board,c1);m=settled_bottom(page,s1,last1)
        print('PASS: actual expanded card reopen same long session scrolls from saved middle to native latest floor: '+str(m),flush=True)
        up(page);remains_up(page,1900)
        print('PASS: user wheel after card landing cancels tail-follow normally; no continued forced scrolling.',flush=True)
        board=enter(page);from_card(page,board,c1,'detail');settled_bottom(page,s1,last1)
        print('PASS: actual task detail Open Session reaches same exact session and latest floor.',flush=True)
        up(page);board=enter(page);from_card(page,board,c1,'editor');settled_bottom(page,s1,last1)
        print('PASS: actual task edit Open Session uses the same latest landing.',flush=True)
        up(page);board=enter(page);page.get_by_role('button',name='返回会话',exact=True).click();remains_up(page)
        # Multi-project setup after the first same-session assertions.
        board=enter(page);other=base/'other-workspace';other.mkdir()
        w2=d.rpc(page,'workspace/create',{'path':str(other)})['workspace']['workspaceId']
        assert w1!=w2
        s2,last2=seed_session(page,w2,log,4)
        c2=d.fixture_card(board,page,w2,'Scroll test card two',session=s2)
        before=n.read_calls(log);assert len(before)==9,before
        from_card(page,board,c2);settled_bottom(page,s2,last2);up(page)
        board=enter(page);from_card(page,board,c1);settled_bottom(page,s1,last1);up(page)
        board=enter(page);from_card(page,board,c2,'detail');settled_bottom(page,s2,last2)
        print('PASS: board cross-project navigation lands at latest exact target, including saved middle from prior visits.',flush=True)
        # Ordinary native session row must still restore the reader's own
        # position. S1 was manually scrolled up when we left for S2.
        ordinary(page,s1);remains_up(page)
        ordinary(page,s2);settled_bottom(page,s2,last2);ordinary(page,s1);remains_up(page)
        print('PASS: ordinary official sidebar navigation and plain return retain prior reading position; only board open is special.',flush=True)
        # An unsent native input must survive card navigation; no new request.
        entry=page.locator('[contenteditable="true"]:visible').last
        expect(entry).to_be_visible();entry.fill(DRAFT)
        board=enter(page);from_card(page,board,c1,'detail');settled_bottom(page,s1,last1)
        expect(page.locator('[contenteditable="true"]:visible').last).to_contain_text(DRAFT)
        assert n.read_calls(log)==before
        print('PASS: opening latest does not submit or replace unsent native conversation composer input.',flush=True)
        # A real running native ask-user tool keeps its original session and
        # exposes the card's special Open Session To Handle route. No answer
        # is sent, and no extra prompt is issued by navigation.
        d.rpc(page,'session/selectModel',{'sessionId':s2,'provider':n.provider,'model':'fixture-waiting','reasoningEffort':'fixture-quick'})
        wait_title=d.unique('Fixture waits');d.send_prompt(page,s2,wait_title)
        d.wait_for(page,lambda:(lambda x:x['running'] and x['pendingInput'])(d.official_state(page,s2)),'actual native question waiting')
        d.wait_for(page,lambda:any(c['sessionId']==s2 and c['userText']==wait_title for c in n.read_calls(log)),'only explicit wait prompt seen')
        before=n.read_calls(log);assert len(before)==10,before
        board=enter(page);from_card(page,board,c2,'card',waiting=True);settled_bottom(page,s2)
        up(page);board=enter(page);from_card(page,board,c2,'detail',waiting=True);settled_bottom(page,s2)
        assert n.read_calls(log)==before and d.official_state(page,s2)['running']
        print('PASS: actual waiting/running native question special card/detail open lands at bottom, without answering, cancelling or issuing prompts.',flush=True)
    finally:ctx.close()


def run(tgz,baseline=False):
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai';assert tgz.is_file()
    with tempfile.TemporaryDirectory(prefix='dsh-native-session-bottom-134-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl';provider=synthetic_provider(base)
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js')})
        patch=base/'test-only.patch.yml';patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-native-scroll\n      name: '+json.dumps(str(provider))+'\n')
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking','--no-sandbox','--disable-dev-shm-usage'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:acceptance(browser,origin,login,base,log,baseline)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1]).resolve(), '--baseline' in sys.argv[2:])
