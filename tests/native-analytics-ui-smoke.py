"""Short actual official DSH native analytics UI smoke, no model calls.

DSH_TEST_CLI=/absolute/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-analytics-ui-smoke.py /absolute/dsh-taskboard-1.0.27.tgz

First verifies real local owner/app APIs and empty sessions. Then only the
browser's analytics responses are controlled test fixtures to distinguish
today/all-time, partial/unknown/zero days, loading and network failures.
The real native plugin panel, browser interactions, and host authentication
are not mocked. Synthetic display values are NOT real provider measurements.
"""
import copy, json, os, re, socket, sys, tempfile, uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('analytics_helpers',HERE/'native-analytics-smoke.py')
a=module_from_spec(sp);sp.loader.exec_module(a)
n,d,u=a.n,a.d,a.u
API=a.API
LONG_MS=1234*3600000+56*60000+7*1000

def no_progress(board):
    assert not board.locator('#analytics-scan-progress,.analytics-scan-progress,#analytics-status').count()
    a.compact_card_notes(board,check_methods=False)

def scope(board,selected):
    expect(board.locator('#analytics-'+selected)).to_have_attribute('aria-pressed','true')
    expect(board.locator('#analytics-'+('today' if selected=='total' else 'total'))).to_have_attribute('aria-pressed','false')

def fixture(real,workspace_ids,generation=0,state='ready'):
    def bucket(value):
        return {'reportedCalls':1,'missingCalls':0,'incompleteCalls':0,'cacheReadIncomplete':0,'cacheWriteIncomplete':0,'unclassifiedCacheTokens':0,
          'totalTokens':value,'inputTokens':value*3//4,'outputTokens':value//4,'uncachedInputTokens':value//2,'cacheReadTokens':value//4,'cacheWriteTokens':0}
    def period(value,label):
        counts={k:1 for k in ('steps','modelCalls','timedModelCalls','toolCalls','timedToolCalls','reasoningBlocks','replyBlocks','argumentBlocks')}
        c={k:0 for k in a.COMPOSITION};c['systemPrompt']=value//4;c['toolDefinitions']=value//4;c['modelReply']=value//4;c['userMessage']=value-sum(c.values())
        long=label=='TOTAL';active=LONG_MS if long else 225
        return {'composition':c,'compositionEstimated':True,'compositionPartial':long,'coverage':{'covered':2,'expected':2},'countsPartial':False,
          'timing':{'modelWait':active-150,'modelReasoning':50,'modelReply':50,'toolArguments':15,'toolExecution':30,'other':5,'activeMs':active,'outputTokens':value//4,'outputMs':100,'partial':long,'counts':counts},
          'projects':[{'id':workspace_ids[0],'name':label+'-fixture-'+str(generation),'sessions':1,'tokens':value-1,'status':'ready'},
                      {'id':workspace_ids[1],'name':'Other-project-fixture','sessions':1,'tokens':1,'status':'ready'}],
          'skills':[{'name':'safe-fixture-skill','count':1}],'tools':[{'name':'safe-fixture-tool','count':2}],'commands':[{'name':'printf','count':1}]}
    value=copy.deepcopy(real);days=copy.deepcopy(real['analytics']['days'])
    assert 365<=len(days)<=366
    for row in days:row.update(tokens=0,status='ready')
    days[-1].update(tokens=2000,status='ready')
    days[-2].update(tokens=8000,status='partial')
    days[-3].update(tokens=None,status='unknown')
    value.update(status='ready',today=bucket(2000),total=bucket(10000))
    value['analytics']={'status':state,'periods':{'today':period(2000,'TODAY'),'total':period(10000,'TOTAL')},'days':days}
    if state=='loading':
        value['analytics']['periods']={'today':None,'total':None}
    return value

def verify_calendar(board,data):
    days=data['analytics']['days']
    expect(board.locator('#analytics-heatmap button.heat-day')).to_have_count(len(days),timeout=15000)
    legend=board.locator('.analytics-heat-legend')
    assert re.sub(r'\s+','',legend.inner_text())=='少多'
    expect(legend.locator('.heat-swatch')).to_have_count(4)
    assert not legend.locator('.heat-unknown,.heat-0').count()
    for level in range(1,5):expect(legend.locator('.heat-swatch.heat-'+str(level))).to_have_count(1)
    for row,level,detail in ((days[-1],'1','2k Token'),(days[-2],'4','部分'),(days[-3],'unknown','未知'),(days[-4],'0','0 Token')):
        cell=board.locator(f'#analytics-heatmap button[data-day="{row["day"]}"]')
        expect(cell).to_have_attribute('data-status',row['status'])
        # Actual numeric 2,000 and 8,000 both share the quartile palette.
        # With two samples quartiles are [2000,2000,8000], hence level 3 for 8000.
        if row['status']=='partial':level='3'
        expect(cell).to_have_attribute('data-level',level)
        title=cell.get_attribute('title')
        assert title and row['day'] in title and detail in title and cell.get_attribute('aria-label')==title,title
        if row['tokens'] and row['tokens']>1000:assert f"{row['tokens']:,}" in title,title
        cell.hover()
        expect(board.locator('#analytics-heat-detail')).to_have_text(title)
    print('PASS: native rolling calendar retains all 365/366 date cells, solid partial/known numeric levels, date exact counts, unknown/zero and hover/ARIA data. Legend only low→high, no separate unknown/zero marks (browser fixture values).',flush=True)


def today_button_acceptance(board,page,actual,workspace_ids,log):
    # The settled empty real endpoint is tested separately. The intercepted
    # display examples here are synthetic browser responses, never model
    # measurements, and no dispatch path is involved.
    before=n.read_calls(log)
    underlying_today=(actual.get('today') or {}).get('totalTokens')
    a.usage.assert_today_header(board,underlying_today)
    cfg={'status':'ready','today':12345,'total':987654}
    reads=[]
    def snapshot():
        base=fixture(actual,workspace_ids)
        base.pop('analytics',None)
        def bucket(number):
            if number is None:return None
            return dict(base['today'],totalTokens=number,inputTokens=number,uncachedInputTokens=number,outputTokens=0,cacheReadTokens=0,cacheWriteTokens=0,
                        missingCalls=1 if cfg['status']=='partial' else 0)
        base.update(status=cfg['status'],today=bucket(cfg['today']),total=bucket(cfg['total']))
        return base
    pattern='**/studio-taskboard-api/usage'
    def route_usage(route):
        assert route.request.method=='GET'
        body=snapshot();reads.append((cfg['status'],cfg['today'],cfg['total']))
        route.fulfill(status=200,content_type='application/json',body=json.dumps(body))
    page.route(pattern,route_usage)
    modal=board.locator('dialog#token-usage-info[open]')
    trigger=board.locator('#token-usage')
    try:
        first=a.usage.assert_today_header(board,12345,exact_display='12.3k')
        assert '987,654' not in trigger.get_attribute('title')
        assert '987.7k' not in trigger.inner_text()
        assert '12,345' in board.locator('#usage-today').get_attribute('title')
        # Real click of the small native header button, not the fixture API.
        trigger.click();expect(modal).to_be_visible();scope(board,'today')
        board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
        cfg.update(status='partial',today=23456,total=987655)
        partial=a.usage.assert_today_header(board,23456,'partial',exact_display='23.5k')
        assert '23,456' in board.locator('#usage-today').get_attribute('title') and '部分' in board.locator('#usage-today').get_attribute('title')
        # A partial day without recorded usage is unknown, never substitute
        # the available cumulative amount or report a fabricated zero.
        cfg.update(status='partial',today=None,total=987656)
        a.usage.assert_today_header(board,None,'partial')
        assert '用量未报告' in board.locator('#usage-today').get_attribute('title')
        cfg.update(status='unavailable',today=None,total=None)
        # Unknown text is unchanged from the preceding partial snapshot, so
        # wait for a *real* changed tooltip to confirm a poll applied it.
        expect(trigger).to_have_attribute('title',re.compile('暂不可用'),timeout=25000)
        a.usage.assert_today_header(board,None,'unavailable')
        # A later metered zero is explicit and distinct from unavailable.
        cfg.update(status='ready',today=0,total=987657)
        a.usage.assert_today_header(board,0,exact_display='0')
        cfg.update(status='ready',today=34567,total=987658)
        wide=a.usage.assert_today_header(board,34567,exact_display='34.6k')
        # Native keyboard activation of the very same compact button.
        trigger.focus();trigger.press('Enter');expect(modal).to_be_visible();scope(board,'today')
        board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
        for width,height in ((620,640),(360,700)):
            page.set_viewport_size({'width':width,'height':height})
            g=a.usage.assert_today_header(board,34567,exact_display='34.6k')
            if g['W']<=420:assert 'Token' not in trigger.inner_text(),trigger.inner_text()
            print('PASS: native',width,height,'compact today-only button, complete numeric text bounds and right-adjacent project, no overlaps:',g['button'],flush=True)
        trigger.focus();trigger.press('Space');expect(modal).to_be_visible();scope(board,'today')
        board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
        assert reads and {'ready','partial','unavailable'}<={r[0] for r in reads}
        assert n.read_calls(log)==before
        print('PASS: compact today-only native header 116×32 desktop, exact ready/partial/unavailable/unknown/zero titles and accessible labels, updates automatically and keeps cumulative absent; mouse+Enter+Space open actual modal on today. Browser fixture values, zero provider calls.',flush=True)
    finally:
        page.unroute(pattern,route_usage)
        page.set_viewport_size({'width':1282,'height':820})


def run_ui(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        page.set_viewport_size({'width':1282,'height':820})
        root=n.state(page)['workspaces'][0]['id']
        other_dir=Path(run_ui.base)/'other-project';other_dir.mkdir()
        second=d.rpc(page,'workspace/create',{'path':str(other_dir)})['workspace']['workspaceId']
        main_session=d.manual_session(page,root);other_session=d.manual_session(page,second)
        visible=n.state(page)
        assert {root,second}<={w['id'] for w in visible['workspaces']}
        assert {main_session,other_session}<={s['id'] for s in visible['sessions']}
        assert not visible['cards'] and not n.read_calls(log)
        a.auth(browser,ctx,origin)
        # Genuine owner endpoint over the actual DSH host; no model input.
        def settled():
            value=a.analytics(page)
            status=value.get('analytics',{}).get('status')
            return value if status in ('ready','partial') and value.get('analytics',{}).get('days') else None
        actual=d.wait_for(page,settled,'actual empty-session analytics',timeout=25)
        assert actual['scope']=='retained-profile-sessions'
        assert actual['sessions']['total']>=2 and actual['sessions']['unavailable']==0
        for period in ('today','total'):
            value=actual.get(period)
            assert value is None or value['totalTokens']==0 and value['reportedCalls']==0,value
        assert 365<=len(actual['analytics']['days'])<=366
        modal=board.locator('dialog#token-usage-info[open]')
        with page.expect_response(lambda r:r.url.split('?')[0].endswith(API) and r.status==200,timeout=15000):
            board.locator('#token-usage').click()
        expect(modal).to_be_visible();scope(board,'today');no_progress(board)
        board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
        print('PASS: actual official host owner endpoint, two workspaces and empty sessions, no metered usage; real embedded statistics initially opens today, no progress bar or model call.',flush=True)
        today_button_acceptance(board,page,actual,[root,second],log)

        # Controlled, browser-only fixtures below test visual discrimination,
        # not actual metering. We never send model input. The actual native host
        # and installed plugin code continue to serve the real entry point.
        cfg={'mode':'hold','gen':0};routed=[];held=[]
        ids=[root,second]
        def route_analytics(route):
            assert route.request.method=='GET' and route.request.headers.get('x-board-analytics')=='local'
            routed.append((cfg['mode'],cfg['gen']))
            if cfg['mode']=='hold':
                held.append(route);return
            if cfg['mode']=='error':
                cfg['mode']='hold';route.abort('failed');return
            route.fulfill(status=200,content_type='application/json',body=json.dumps(fixture(actual,ids,cfg['gen'],cfg['mode'])))
        def release(mode):
            cfg['mode']=mode
            for route in held[:]:
                held.remove(route)
                route.fulfill(status=200,content_type='application/json',body=json.dumps(fixture(actual,ids,cfg['gen'],mode)))
        pattern='**/studio-taskboard-api/analytics'
        page.route(pattern,route_analytics)
        try:
            # First real UI GET deliberately held in flight. No visible scan
            # text or marker can appear even before its fixture response.
            board.locator('#token-usage').click()
            d.wait_for(page,lambda:len(held)>0,'first intercepted frontend analytics request')
            scope(board,'today');no_progress(board)
            release('loading')
            expect(board.locator('#analytics-heatmap button.heat-day')).to_have_count(len(actual['analytics']['days']))
            no_progress(board);scope(board,'today')
            cfg['mode']='ready'
            expect(board.locator('#analytics-projects')).to_contain_text('TODAY-fixture-0',timeout=15000)
            scope(board,'today');no_progress(board)
            a.compact_card_notes(board)
            a.timing_center_single_line(board,expected='<1s',period='今日')
            verify_calendar(board,fixture(actual,ids))
            board.locator('#analytics-total').click()
            scope(board,'total');expect(board.locator('#analytics-projects')).to_contain_text('TOTAL-fixture-0')
            a.compact_card_notes(board,partial=True)
            a.timing_center_single_line(board,expected='1234h 56m',period='累计')
            cfg['gen']=1
            expect(board.locator('#analytics-projects')).to_contain_text('TOTAL-fixture-1',timeout=15000)
            scope(board,'total');no_progress(board)
            verify_calendar(board,fixture(actual,ids,1))
            print('PASS: manual cumulative selection survives real frontend poll with changed browser fixture, rolling calendar remains global.',flush=True)
            cfg['mode']='error'
            d.wait_for(page,lambda:any(x[0]=='error' for x in routed),'actual intercepted browser network failure',timeout=15)
            page.wait_for_timeout(200)
            scope(board,'total');no_progress(board)
            cfg['gen']=2;release('ready')
            expect(board.locator('#analytics-projects')).to_contain_text('TOTAL-fixture-2',timeout=15000)
            scope(board,'total');no_progress(board)
            print('PASS: delayed, loading and actually failed frontend request remain silent with no loading row/marker; successful poll recovers selected scope.',flush=True)
            # A new opening always starts TODAY, no memory of prior total.
            for width,height in ((1920,1032),(1282,820),(620,640)):
                board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
                page.set_viewport_size({'width':width,'height':height})
                board.locator('#token-usage').click();expect(modal).to_be_visible()
                scope(board,'today');no_progress(board)
                expect(board.locator('#analytics-projects')).to_contain_text('TODAY-fixture-2',timeout=15000)
                verify_calendar(board,fixture(actual,ids,2))
                ranks=a.ranking_geometry(modal)
                assert len(ranks)==4 and max(x['height'] for x in ranks)-min(x['height'] for x in ranks)<=1,ranks
                if width>=1282:assert all(abs(x['height']-460)<=1 for x in ranks),ranks
                else:assert all(239<=x['height']<=361 for x in ranks),ranks
                assert all(x['focusable'] and x['overflow']=='auto' and x['contain']=='contain' for x in ranks),ranks
                a.compact_card_notes(board)
                short=a.timing_center_single_line(board,expected='<1s',period='今日')
                board.locator('#analytics-total').click();scope(board,'total')
                a.compact_card_notes(board,partial=True)
                long=a.timing_center_single_line(board,expected='1234h 56m',period='累计')
                print(f'PASS: native {width}x{height} removed visible heatmap help, Token/timing footnotes and output speed; title/ARIA retain methods and partial caveats; time donut only single uncut number (today {short}, all-time {long}). Browser fixture durations, zero models.',flush=True)
            board.locator('#analytics-close').click()
            print('PASS: closing while cumulative and reopening always selects today; desktop 460px four independent ranking panels retained, narrow equally sized.',flush=True)
        finally:
            page.unroute(pattern,route_analytics)
            for route in held:
                try:route.abort()
                except Exception:pass
        assert not n.state(page)['cards'] and not n.read_calls(log)
        print('PASS: actual installed native UI smoke, controlled browser-only snapshots, zero provider calls, no task/session dispatch.',flush=True)
    finally:ctx.close()

def run(tgz):
    assert tgz.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-analytics-ui-127-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=a.usage.prepare(base,env,pkgs,log);run_ui.base=base
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:run_ui(browser,origin,login,log)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1]).resolve())
