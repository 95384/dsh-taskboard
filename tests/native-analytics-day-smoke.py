"""Actual official DSH date-select analytics smoke (rc.1 and rc.2).
DSH_TEST_CLI=/absolute/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-analytics-day-smoke.py /absolute/dsh-taskboard-1.0.32.tgz

All model calls are local deterministic fixture calls. Historical log events are
produced by actual DSH hosts whose test-only wall clocks run at local 00:15 in
Asia/Shanghai on earlier dates. No journal/cache edits or fabricated HTTP data.
"""
import json, os, re, socket, sys, tempfile
from datetime import datetime,timedelta,time as daytime,timezone
from zoneinfo import ZoneInfo
from urllib.parse import urlencode
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_analytics',HERE/'native-analytics-smoke.py')
a=module_from_spec(sp);sp.loader.exec_module(a)
usage,d,n,u=a.usage,a.d,a.n,a.u
ZONE=ZoneInfo('Asia/Shanghai')
API='/studio-taskboard-api/analytics'


def dated_env(base,env,day):
    # Adjust only Date.now() and implicit new Date() in the disposable host.
    # Historical settlement times are genuine native events at the chosen
    # local calendar date (00:15 local is the PREVIOUS UTC calendar date).
    target=datetime.combine(day,daytime(hour=0,minute=15),tzinfo=ZONE)
    shift=int(datetime.now(timezone.utc).timestamp()*1000-target.timestamp()*1000)
    shim=base/('clock-'+str(day)+'.mjs')
    shim.write_text(f'''const D=globalThis.Date,shift={shift};
      globalThis.Date=new Proxy(D,{{
        construct(target,args,nt){{return Reflect.construct(target,args.length?args:[D.now()-shift],nt)}},
        apply(){{return new D(D.now()-shift).toString()}},
        get(target,prop,rec){{if(prop==='now')return ()=>D.now()-shift;return Reflect.get(target,prop,rec)}}
      }});''')
    return {**env,'NODE_OPTIONS':(env.get('NODE_OPTIONS','')+' --import '+shim.as_uri()).strip()}


def selected(page,day):
    result=page.evaluate('''async day=>{const r=await fetch('/studio-taskboard-api/analytics?'+new URLSearchParams({day}),{headers:{'X-Board-Analytics':'local'}});return {status:r.status,body:await r.json()}}''',str(day))
    assert result['status']==200,result
    assert result['body']['timezone']=='Asia/Shanghai',result['body']['timezone']
    item=result['body']['analytics'].get('selectedDay')
    assert item is not None and item['day']==str(day),result['body']['analytics'].keys()
    row=next((r for r in result['body']['analytics']['days'] if r['day']==str(day)),None)
    assert row is not None and item['status']==row['status'],(item,row)
    assert (item['usage']['totalTokens'] if item['usage'] is not None else None)==row['tokens'],(item,row)
    return item,result['body']


def auth(browser,ctx,origin,day,start):
    url=origin+API+'?'+urlencode({'day':str(day)})
    h={'X-Board-Analytics':'local'}
    guest=u.context_for(browser,origin)
    try:assert guest.request.get(url,headers=h,max_redirects=0).status!=200
    finally:guest.close()
    assert ctx.request.get(url,max_redirects=0).status!=200
    assert ctx.request.get(url,headers={**h,'Origin':'https://untrusted.example.invalid'},max_redirects=0).status!=200
    assert ctx.request.get(url,headers=h,max_redirects=0).status==200
    for query in ('day=2026-02-30','day=2026-2-03','day=not-a-date','day=','day='+str(day)+'&day='+str(day),
                  'day='+str(day+timedelta(days=1)),'day='+str(start-timedelta(days=1))):
        response=ctx.request.get(origin+API+'?'+query,headers=h,max_redirects=0)
        assert response.status==400,(query,response.status,response.text()[:300])
    print('PASS: date-specific native analytics owner/marker/origin permissions; malformed, future, duplicate and outside rolling year dates rejected.',flush=True)


def evidence_by_day(result,older,missing,empty,today):
    dates={r['day']:r for r in result['analytics']['days']}
    want=usage.expected(['TOOLS','TOOLS'])['totalTokens']
    assert dates[str(older)]=={'day':str(older),'tokens':want,'status':'partial'},dates[str(older)]
    assert dates[str(missing)]=={'day':str(missing),'tokens':None,'status':'unknown'},dates[str(missing)]
    assert dates[str(empty)]=={'day':str(empty),'tokens':0,'status':'ready'},dates[str(empty)]
    assert dates[str(today)]=={'day':str(today),'tokens':usage.expected(['LIVE','ZERO','B'])['totalTokens'],'status':'ready'},dates[str(today)]
    assert not [r for r in dates.values() if r['day'] not in [str(older),str(missing),str(empty),str(today)] and r['tokens'] not in (0,None)]


def compare_details(page,result,older,missing,empty,today):
    old,_=selected(page,older);none,_=selected(page,missing);zero,_=selected(page,empty);current,_=selected(page,today)
    usage.verify_bucket(old['usage'],['TOOLS','TOOLS'],1)
    assert old['status']=='partial'
    p=a.verify_period(old['details'],old['usage'])
    assert a.rank_count(p['skills'],a.SKILL)==1,a.rank_count(p['skills'],a.SKILL)
    assert a.rank_count(p['tools'],'skill')==1 and a.rank_count(p['tools'],'bash')==1,p['tools']
    assert a.rank_count(p['commands'],'printf')==1,p['commands']
    assert p['timing'] and p['timing']['activeMs']>0 and p['timing']['modelReasoning']>0 and p['timing']['toolExecution']>0,p['timing']
    assert len(p['projects'])==1 and p['projects'][0]['sessions']==1 and p['projects'][0]['tokens']==old['usage']['totalTokens'],p['projects']
    assert none['status']=='unknown' and none['usage'] is None,none
    assert none['details']['composition'] is None and none['details']['timing']['activeMs']>0,none
    assert none['details']['projects'][0]['tokens'] is None and not any(none['details'][kind] for kind in ('skills','tools','commands')),none
    assert zero['status']=='ready' and zero['usage']['reportedCalls']==0 and zero['usage']['totalTokens']==0,zero
    p=a.verify_period(zero['details'],zero['usage']);assert sum(p['composition'].values())==0 and p['timing'] is None,p
    assert not any(p[k] for k in ('projects','skills','tools','commands')),p
    assert current['usage']==result['today']
    assert current['details']==result['analytics']['periods']['today']
    p=current['details'];assert len(p['projects'])==2 and not any(p[k] for k in ('skills','tools','commands')),p
    print('PASS: native API date slices exact official Token/cache/missing and matching heatmap; prior-day partial has measured timing, nine-category pie, original project, actual skill/tool/printf; missing-only day keeps unknown Token but actual measured timing; genuine zero day has empty ranks; current day exact two-project detail with no historical ranks.',flush=True)
    return {str(older):old,str(missing):none,str(empty):zero,str(today):current}


def checked_ui(board,page,snapshot,dates):
    today=snapshot['day'];older,missing,empty=list(dates)[:3]
    trigger=board.locator('#token-usage');usage.assert_today_header(board,snapshot['today']['totalTokens'])
    trigger.click();modal=board.locator('dialog#token-usage-info[open]');expect(modal).to_be_visible()
    expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
    cells=board.locator('#analytics-heatmap button.heat-day');count=len(snapshot['analytics']['days'])
    expect(cells).to_have_count(count)
    center=board.locator('#analytics-composition .chart-center strong')
    expect(center).to_have_text(usage.compact_tokens(snapshot['today']['totalTokens']),timeout=20000)
    def cell(day):return board.locator(f'#analytics-heatmap button[data-day="{day}"]')
    def check(day,action='click'):
        item=dates[day];node=cell(day)
        if action=='click':node.click()
        else:node.focus();node.press(action)
        expect(node).to_have_attribute('aria-pressed','true')
        expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','false')
        expect(board.locator('#analytics-total')).to_have_attribute('aria-pressed','false')
        expect(board.locator('#analytics-heatmap button[aria-pressed="true"]')).to_have_count(1)
        expect(center).to_have_text(usage.compact_tokens(item['usage']['totalTokens'] if item['usage'] else None),timeout=20000)
        expect(cells).to_have_count(count)
        # The visible date label must remain the selected day, independent of
        # hover/focus. The numeric-only donut accessible name retains the active date.
        expect(board.locator('#analytics-date')).to_have_text(day)
        expect(board.locator('#analytics-composition .chart-center span')).to_have_count(0)
        expect(board.locator('#analytics-composition .chart-donut')).to_have_attribute('aria-label',re.compile(day))
        p=item['details'];timing=board.locator('#analytics-timing .chart-center strong')
        if p['timing'] is None:expect(timing).to_have_text('—')
        else:
            expect(timing).not_to_have_text('—',timeout=20000)
            title=timing.get_attribute('title') or '';assert day in title and timing.inner_text()!='—',title
        for kind in ('projects','skills','tools','commands'):
            rank=board.locator('#analytics-'+kind)
            expect(rank.locator('.analytics-rank-row')).to_have_count(len(p[kind]))
            for row in p[kind]:expect(rank).to_contain_text(row['name'])
        usage.assert_today_header(board,snapshot['today']['totalTokens'])
        assert not board.locator('#analytics-scan-progress,.analytics-scan-progress').count()
    check(older,'click')
    expect(board.locator('#analytics-skills')).to_contain_text(a.SKILL)
    expect(board.locator('#analytics-tools')).to_contain_text('bash')
    expect(board.locator('#analytics-commands')).to_contain_text('printf')
    # Hover and arrow navigation update focus/hover only, not date selection.
    cell(empty).hover();expect(cell(older)).to_have_attribute('aria-pressed','true')
    cell(older).focus();cell(older).press('ArrowLeft');expect(cell(older)).to_have_attribute('aria-pressed','true')
    expect(center).to_have_text(usage.compact_tokens(dates[older]['usage']['totalTokens']))
    check(missing,'Enter');check(empty,'Space')
    assert cell(empty).get_attribute('data-level')=='0' and cell(missing).get_attribute('data-level')=='unknown'
    board.locator('#analytics-total').click();expect(board.locator('#analytics-total')).to_have_attribute('aria-pressed','true')
    expect(center).to_have_text(usage.compact_tokens(snapshot['total']['totalTokens']),timeout=20000)
    expect(board.locator('#analytics-skills')).to_contain_text(a.SKILL)
    expect(board.locator('#analytics-heatmap button[aria-pressed="true"]')).to_have_count(0)
    board.locator('#analytics-today').click();expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
    expect(center).to_have_text(usage.compact_tokens(snapshot['today']['totalTokens']),timeout=20000)
    expect(board.locator('#analytics-skills .analytics-rank-row')).to_have_count(0)
    check(older,'click');board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
    trigger.click();expect(modal).to_be_visible();expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
    expect(center).to_have_text(usage.compact_tokens(snapshot['today']['totalTokens']),timeout=20000)
    board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
    print('PASS: real native popup click, keyboard Enter and Space, hover/arrow not activating; all six date cards match real selected data, zero vs unknown, active selection and current date label, today/cumulative and reopen default, header current usage invariant; no scanning progress row.',flush=True)


def durable_proof(base,sid,other,older,missing,today):
    candidates={}
    for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',p.name)
        if m and (p.parent not in candidates or int(m.group(1) or 0)>candidates[p.parent][0]):candidates[p.parent]=(int(m.group(1) or 0),p)
    proof={}
    for _,p in candidates.values():
        if p.suffix=='.zstd':
            import zstandard
            with p.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:raw=reader.read()
        else:raw=p.read_bytes()
        records=[json.loads(line) for line in raw.splitlines() if line.strip()]
        session=records[0].get('id')
        if session not in [sid,other]:continue
        bystep={}
        for r in records[1:]:
            if r.get('type') not in ('assistant/message','assistant/attempt'):continue
            data=r['data'];key=(data['turn'],data['step'])
            sample=data.get('usage') if r['type']=='assistant/message' else None
            if sample is None:
                chunks=[x['chunk']['usage'] for x in data.get('stream',[]) if x.get('type')=='chunk' and x.get('chunk',{}).get('type')=='usage']
                sample=chunks[-1] if chunks else bystep.get(key,{}).get('sample')
            dt=datetime.fromtimestamp(r['time']/1000,ZONE)
            bystep[key]={'day':str(dt.date()),'utcDay':str(dt.astimezone(timezone.utc).date()),'sample':sample}
        proof[session]=list(bystep.values())
    assert set(proof)=={sid,other},proof.keys()
    def counts(session,day,keys,missing_calls):
        events=[r for r in proof[session] if r['day']==str(day)]
        reported=[r['sample'] for r in events if r['sample'] is not None]
        expected=[sum(usage.TOKENS[k]) for k in keys]
        assert sorted(r['totalTokens'] for r in reported)==sorted(expected),(day,events,expected)
        assert len(events)-len(reported)==missing_calls,(day,events,missing_calls)
        if day!=today:assert all(r['utcDay']==str(day-timedelta(days=1)) for r in events),(day,events)
    counts(sid,older,['TOOLS','TOOLS'],1);counts(sid,missing,[],1);counts(sid,today,['LIVE','ZERO'],0);counts(other,today,['B'],0)
    a.tool_journal_proof(base,sid)
    print('PASS: independently read real official journal locations: reused SAME session had native settled usage across three Asia/Shanghai days, historical events have previous UTC date, exact token reports/missing counts; real skill/bash fixture dispatch and result IDs verified. No historical log editing.',flush=True)


def run(tgz):
    assert tgz.is_file() and usage.v(tgz)=='1.0.32'
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    today=datetime.now(ZONE).date();older=today-timedelta(days=2);missing=today-timedelta(days=1);empty=today-timedelta(days=3)
    with tempfile.TemporaryDirectory(prefix='dsh-native-analytics-date-132-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);env['TZ']='Asia/Shanghai'
        log=base/'calls.jsonl';patch=a.prepare(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-sandbox','--disable-dev-shm-usage','--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,dated_env(base,env,older),base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        workspace=n.state(page)['workspaces'][0]['id'];sid=d.manual_session(page,workspace)
                        a.shell_fixture(page,sid,log);usage.send(page,sid,'NONE',log);usage.verify_projection(page,sid,'TOOLS','TOOLS')
                        assert usage.summary(page)['day']==str(older)
                    finally:ctx.close()
                with n.boot(cli,ws,dated_env(base,env,missing),base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        assert d.exists(page,sid);usage.send(page,sid,'NONE',log);usage.verify_projection(page,sid,'TOOLS','TOOLS')
                        assert usage.summary(page)['day']==str(missing)
                    finally:ctx.close()
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        assert n.state(page)['cards']==[] and d.exists(page,sid)
                        usage.send(page,sid,'LIVE',log);usage.send(page,sid,'ZERO',log);usage.verify_projection(page,sid,'TOOLS','TOOLS','LIVE','ZERO')
                        other_dir=base/'other-project';other_dir.mkdir();other=d.rpc(page,'workspace/create',{'path':str(other_dir)})['workspace']['workspaceId']
                        other_session=d.manual_session(page,other);usage.send(page,other_session,'B',log);usage.verify_projection(page,other_session,'B')
                        expected=['TOOLS','TOOLS','LIVE','ZERO','B'];current=['LIVE','ZERO','B']
                        result=a.wait_analytics(page,current,expected,2)
                        assert result['day']==str(today) and result['timezone']=='Asia/Shanghai'
                        assert 'selectedDay' not in result['analytics'] or result['analytics']['selectedDay'] is None
                        evidence_by_day(result,older,missing,empty,today)
                        calls=n.read_calls(log);assert [r['key'] for r in calls]==['TOOLS','TOOLS','NONE','NONE','LIVE','ZERO','B'],calls
                        auth(browser,ctx,origin,today,datetime.strptime(result['analytics']['days'][0]['day'],'%Y-%m-%d').date())
                        dates=compare_details(page,result,older,missing,empty,today)
                        checked_ui(board,page,result,dates)
                        assert n.read_calls(log)==calls and n.state(page)['cards']==[]
                    finally:ctx.close()
                durable_proof(base,sid,other_session,older,missing,today)
                print('PASS: selected-date native analytics complete; each host exactly seven deterministic local provider calls for synthetic setup, zero extra reads causing model requests or tasks.',flush=True)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1]).resolve())
