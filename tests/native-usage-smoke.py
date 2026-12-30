"""Real, isolated DSH token usage compatibility smoke with a deterministic local provider.
Set DSH_TEST_CLI to exact @deepseek-ai/dsh/lib/bin.js and CHROMIUM_PATH to Chromium.
python tests/native-usage-smoke.py /path/to/dsh-taskboard-1.0.20.tgz /path/to/dsh-taskboard-1.0.21.tgz
The optional --prove-old form needs only the v1.0.20 package and checks provider fixtures.
"""
import json,os,re,socket,sqlite3,sys,tarfile,tempfile,time,uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
sp=spec_from_file_location('native_delete',Path(__file__).with_name('native-deletion-smoke.py'))
d=module_from_spec(sp);sp.loader.exec_module(d)
n,u=d.native,d.util
# uncached input, cache read, cache write, output. Each row denotes one
# actual successful local call, not the length of a prompt or context window.
TOKENS={'A':(31,11,5,7),'B':(19,13,2,3),'B2':(17,23,1,5),'F':(3,5,7,11),'LIVE':(13,17,19,23),'ZERO':(0,0,0,0),'SPAWN':(0,0,0,0),'CHILD':(6,8,2,3)}
BUCKETS=('uncachedInputTokens','cacheReadTokens','cacheWriteTokens','outputTokens')
FIXTURE=r"""
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {LlmAdapter}=await import(pathToFileURL(process.env.STUDIO_TEST_LLM_MODULE).href);
const provider='studio-local-fixture',model='fixture-success';
const table=JSON.parse(process.env.STUDIO_USAGE_TABLE);
export const inject=['llm','workspaceRegistry'];
const reasoning={efforts:[{id:'fixture-quick',name:'Fixture quick'},{id:'fixture-deep',name:'Fixture deep'}],defaultEffort:'fixture-quick'};
class UsageAdapter extends LlmAdapter{
  providerInfo(id){return {id,name:'Isolated token fixture'};}
  async listModels(p){return [{provider:p,id:model,name:model}];}
  async resolveModel(p,id){if(id!==model)throw Error('unknown test model');return {provider:p,id,name:id,reasoning,context:{contextWindow:131072},defaultMaxTokens:4096,inputModalities:['text']};}
  async *stream(o){
    if(o.purpose!=null)throw Error('unexpected non-task test request');
    const key=o.messages.filter(m=>m.role==='user').flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='text').map(p=>p.text.match(/^Usage (A|B2|B|F|LIVE|NONE|ZERO|SPAWN|CHILD)(?: |$)/)?.[1]).filter(Boolean).at(-1);
    if(!key)throw Error('unknown synthetic test message');
    const t=table[key];
    const text='Synthetic usage fixture complete: '+key;
    const log=process.env.STUDIO_TEST_CALL_LOG;
    const firstSpawn=key==='SPAWN'&&(!existsSync(log)||!readFileSync(log,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(c=>c.key==='SPAWN'&&c.sessionId===o.sessionId));
    appendFileSync(log,JSON.stringify({sessionId:o.sessionId,key})+'\n');
    if(firstSpawn){
      const id='isolated-spawn-one',name='subagent';
      if(!o.tools?.some(t=>t.name===name))throw Error('Official delegation tool unavailable for isolated fixture');
      const args=JSON.stringify({description:'Isolated token sample',prompt:'Usage CHILD child-sample'});
      yield {type:'block-start',index:0,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
      yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
      yield {type:'usage',usage:{inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0,totalTokens:0}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text};
    if(t){
      // Intermediate and final snapshots for one provider call must not add.
      yield {type:'usage',usage:{inputTokens:1,cacheReadTokens:1,cacheWriteTokens:1,outputTokens:1,totalTokens:4}};
      if(key==='LIVE')await new Promise(r=>setTimeout(r,1200));
      yield {type:'usage',usage:{inputTokens:t[0],cacheReadTokens:t[1],cacheWriteTokens:t[2],outputTokens:t[3],totalTokens:t.reduce((a,b)=>a+b,0),reasoningTokens:Math.min(1,t[3])}};
    }
    yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'}};
  }
}
export async function apply(ctx){if(!process.env.STUDIO_TEST_CALL_LOG)throw Error('test only');ctx.llm.registerAdapter([provider],new UsageAdapter());await ctx.workspaceRegistry.initializeDefault(async()=>process.cwd());}
"""

def prepare(base,env,pkgs,log):
    fixture=base/'usage-fixture.mjs';fixture.write_text(FIXTURE)
    env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js'),'STUDIO_USAGE_TABLE':json.dumps(TOKENS)})
    patch=base/'usage.patch.yml'
    patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: synthetic-token-fixture\n      name: '+json.dumps(str(fixture))+'\n')
    return patch

def v(package):
    with tarfile.open(package) as t:return json.load(t.extractfile('package/package.json'))['version']

def totals(*keys):
    return {field:sum(TOKENS[k][idx] for k in keys) for idx,field in enumerate(BUCKETS)}

def projection(page,sid):
    value=d.rpc(page,'session/projections',{'sessionId':sid})
    return value['values']['tokenUsage']

def verify_projection(page,sid,*keys):
    return d.wait_for(page,lambda:projection(page,sid)==totals(*keys),'official exact tokenUsage four buckets '+str(keys))

def send(page,sid,key,log,while_running=None):
    m='Usage '+key+' '+uuid.uuid4().hex[:5]
    d.send_prompt(page,sid,m)
    d.wait_for(page,lambda:any(c.get('key')==key and c['sessionId']==sid for c in n.read_calls(log)),'fixture consumed '+key)
    if while_running is not None:while_running()
    d.wait_for(page,lambda:(lambda s:s['active'] and not s['running'] and not s['queue'])(d.official_state(page,sid)),'settled '+key)
    return m

def seed(browser,origin,login,base,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        ws=n.state(page)['workspaces'][0]['id']
        title=d.unique('Usage A');a=n.create(board,page,title,'fixture-success')
        n.start(board,title);a=n.await_card(page,title,'finished')
        assert a['status']=='review';sa=a['sessionId'];verify_projection(page,sa,'A')
        other_dir=base/'other-project'; other_dir.mkdir()
        other=d.rpc(page,'workspace/create',{'path':str(other_dir)})['workspace']['workspaceId']
        b=d.manual_session(page,other);send(page,b,'B',log);send(page,b,'B2',log);verify_projection(page,b,'B','B2')
        missing=d.manual_session(page,ws);send(page,missing,'NONE',log);verify_projection(page,missing)
        # Standard fork explicitly carries the original's entire metered prefix.
        # A naive sum of the four session projection counters would duplicate A.
        forked=d.rpc(page,'session/fork',{'sessionId':sa})['sessionId']
        verify_projection(page,forked,'A');send(page,forked,'F',log);verify_projection(page,forked,'A','F')
        archive=d.rpc(page,'workspace/archiveSession',{'sessionId':forked});assert forked in archive['archivedSessionIds'],archive
        calls=n.read_calls(log)
        assert [c['key'] for c in calls]==['A','B','B2','NONE','F'],calls
        print('PASS: real old-profile board task + other project ordinary session + two turns, missing usage and native fork. Final cumulative provider samples replace intermediate samples; actual fork projection includes duplicated inherited A.',flush=True)
        return {'workspace':ws,'A':sa,'B':b,'NONE':missing,'F':forked,'card':a,'calls':calls}
    finally:ctx.close()

def past_env(base,env):
    # A genuine prior-day host (only wall-clock in this isolated subprocess is
    # shifted); never edit the sessions/logs or the plugin's resulting cache.
    shim=base/'test-yesterday.mjs'
    shim.write_text("""const D=globalThis.Date,shift=36*60*60*1000;
        globalThis.Date=new Proxy(D,{
          construct(target,args,nt){return Reflect.construct(target,args.length?args:[D.now()-shift],nt)},
          apply(){return new D(D.now()-shift).toString()},
          get(target,prop,rec){if(prop==='now')return ()=>D.now()-shift;return Reflect.get(target,prop,rec)}
        });""")
    return {**env,'NODE_OPTIONS':(env.get('NODE_OPTIONS','')+' --import '+shim.as_uri()).strip()}

def run(old,new=None):
    assert v(old)=='1.0.20'
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='taskboard-actual-usage-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl';patch=prepare(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(old))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,past_env(base,env),base,port,patch) as login:evidence=seed(browser,origin,login,base,log)
                if new is None:
                    with n.boot(cli,ws,env,base,port,patch) as login:
                        c,q,_=d.open_board(browser,origin,login)
                        try:verify_subagent(q,base,log,evidence,None)
                        finally:c.close()
                    return
                assert v(new) in ('1.0.21','1.0.22','1.0.29')
                # Actual new version is installed into the same isolated profile.
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                verify_new(cli,ws,env,base,port,patch,browser,origin,log,evidence)
            finally:browser.close()

def summary(page):
    value=page.evaluate("""async()=>{const r=await fetch('/studio-taskboard-api/usage');return {code:r.status,body:await r.json()}}""")
    assert value['code']==200,value
    return value['body']

def expected(keys):
    b=totals(*keys)
    b['inputTokens']=b['uncachedInputTokens']+b['cacheReadTokens']+b['cacheWriteTokens']
    b['totalTokens']=b['inputTokens']+b['outputTokens']
    b['reportedCalls']=len(keys)
    return b

def verify_bucket(got,keys,missing):
    wanted=expected(keys)
    assert isinstance(got,dict),got
    assert all(got.get(k)==v for k,v in wanted.items()),(got,wanted)
    assert got['missingCalls']==missing,(got,missing)

def wait_summary(page,keys,missing):
    latest={}
    end=time.monotonic()+24
    while time.monotonic()<end:
        latest=summary(page)
        if latest.get('total') and all(latest['total'].get(k)==v for k,v in expected(keys).items()) and latest['total'].get('missingCalls')==missing:
            assert latest['scope']=='retained-profile-sessions' and latest['sessions']['scanned']==latest['sessions']['total'] and latest['sessions']['unavailable']==0,latest
            assert latest['status']==('partial' if missing else 'ready'),latest
            return latest
        page.wait_for_timeout(550)
    raise AssertionError(('Actual /usage summary did not converge',expected(keys),missing,latest))


def compact_tokens(n):
    if n is None:return '—'
    if n<1000:return str(n)
    for divisor,unit in ((10**9,'B'),(10**6,'M'),(1000,'k')):
        if n>=divisor:return f'{n/divisor:.1f}'.rstrip('0').rstrip('.')+unit
    return str(n)

def assert_today_header(board,today,expected_status=None,exact_display=None):
    trigger=board.locator('#token-usage');expect(trigger).to_be_visible(timeout=25000)
    value=board.locator('#usage-today')
    expect(value).to_have_text(exact_display or compact_tokens(today),timeout=25000)
    assert not board.locator('#usage-total,#usage-input,#usage-output,#usage-health,#usage-extra,.usage-caret').count()
    text=trigger.inner_text().strip()
    assert all(word not in text for word in ('累计','输入','输出','部分','统计中','暂不可用','未报告')),text
    title=trigger.get_attribute('title') or ''
    aria=trigger.get_attribute('aria-label') or ''
    assert '今日' in title and '今日' in aria,(title,aria)
    if today is not None:
        for hint in (title,aria):
            assert str(today) in hint.replace(',',''),(today,title,aria)
    if expected_status=='partial':
        assert '部分' in title and '部分' in aria,(title,aria)
    elif expected_status=='unavailable':
        assert any(k in title for k in ('不可用','未报告','无法')) and any(k in aria for k in ('不可用','未报告','无法')),(title,aria)
    geometry=trigger.evaluate('''button=>{
      const rect=x=>{const r=x.getBoundingClientRect();return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height}};
      const identity=document.querySelector('.identity'),project=document.querySelector('.project'),num=document.querySelector('#usage-today'),range=document.createRange();
      range.selectNodeContents(num);const fragments=[...range.getClientRects()].filter(r=>r.width>0&&r.height>0);
      return {W:innerWidth,button:rect(button),identity:rect(identity),project:rect(project),num:rect(num),
        text:fragments.map(r=>({l:r.left,r:r.right,t:r.top,b:r.bottom,w:r.width,h:r.height})),
        doc:document.documentElement.scrollWidth,scrollWidth:num.scrollWidth,clientWidth:num.clientWidth,
        title:button.title,aria:button.getAttribute('aria-label')};
    }''')
    b=geometry['button'];a=geometry['identity'];p=geometry['project'];t=geometry['text']
    assert b['l']>=-1 and b['r']<=geometry['W']+1 and geometry['doc']<=geometry['W']+1,geometry
    # Always on the right, immediately before the project group on the
    # native top bar. Very narrow viewports may compress or wrap other labels.
    assert b['r']<=p['l']+1 and p['r']<=geometry['W']+1,geometry
    assert b['l']>=a['r']-1 or b['t']>=a['b']-1,geometry
    assert p['l']-b['r']<=20 and abs((p['t']+p['b'])/2-(b['t']+b['b'])/2)<=2,geometry
    assert len(t)==1 and t[0]['w']>0 and t[0]['l']>=b['l']-1 and t[0]['r']<=b['r']+1 and t[0]['t']>=b['t']-1 and t[0]['b']<=b['b']+1,geometry
    if geometry['W']>=760:
        assert 106<=b['w']<=126 and 28<=b['h']<=36,geometry
    else:assert b['w']>0 and b['w']<=126 and 28<=b['h']<=36,geometry
    return geometry

def assert_usage_value(board,total,today):
    if board.locator('#usage-total').count():
        expect(board.locator('#usage-total')).to_have_text(str(total),timeout=25000)
        if today is not None:expect(board.locator('#usage-today')).to_have_text(str(today),timeout=25000)
    else:assert_today_header(board,today)


def native_header(board,page,width,height,amount,open_popover=True,today=None):
    page.set_viewport_size({'width':width,'height':height})
    trigger=board.locator('#token-usage');expect(trigger).to_be_visible(timeout=20000)
    if not board.locator('#usage-total').count():
        geom=assert_today_header(board,today)
        if open_popover:
            trigger.click();pop=board.locator('dialog#token-usage-info[open]');expect(pop).to_be_visible()
            expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
            pop.get_by_role('button',name='关闭用量明细').click()
        print('PASS: native compact today-only header, actual viewport',width,height,geom,flush=True)
        return
    expect(board.locator('#usage-total')).to_have_text(str(amount),timeout=20000)
    geom=trigger.evaluate("""node=>{const sel=q=>document.querySelector(q).getBoundingClientRect();
        const a=sel('.identity'),b=node.getBoundingClientRect(),c=sel('.project');
        return {viewport:innerWidth,identityRight:a.right,tokenLeft:b.left,tokenRight:b.right,projectLeft:c.left,projectRight:c.right,documentWidth:document.documentElement.scrollWidth}}""")
    assert geom['identityRight']<=geom['tokenLeft']+.6 and geom['tokenRight']<=geom['projectLeft']+.6,geom
    assert geom['projectRight']<=geom['viewport']+1 and geom['documentWidth']<=geom['viewport']+1,geom
    if open_popover:
        trigger.click();pop=board.locator('#token-usage-info');expect(pop).to_be_visible()
        if pop.locator('#usage-breakdown').count():
            # Original v1.0.21-1.0.24 historical usage modal.
            expect(board.locator('#usage-breakdown')).to_be_visible()
            assert board.locator('#usage-scope').inner_text().strip() and board.locator('#usage-note').inner_text().strip()
        else:
            # v1.0.25+ intentionally removes the old table/long instructions,
            # while keeping the exact API assertions earlier in this test.
            expect(board.locator('.analytics-body > .analytics-activity:first-child')).to_be_visible()
            expect(board.locator('#usage-scope,#usage-note,#usage-breakdown')).to_have_count(0)
        panel=pop.evaluate("""node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,W:innerWidth,H:innerHeight}}""")
        assert panel['x']>=-1 and panel['y']>=-1 and panel['x']+panel['w']<=panel['W']+1 and panel['y']+panel['h']<=panel['H']+1,panel
        pop.get_by_role('button',name='关闭用量明细').click()
    print('PASS: native header viewport',width,height,'=> iframe',geom['viewport'],'usage',amount,'no overlaps or page overflow.',flush=True)

def verify_subagent(page,base,log,evidence,previous_keys):
    owner=d.manual_session(page,evidence['workspace'])
    send(page,owner,'SPAWN',log)
    def child():
        rows=[c for c in n.read_calls(log) if c.get('key')=='CHILD']
        return rows[0]['sessionId'] if rows and rows[0]['sessionId']!=owner else None
    cid=d.wait_for(page,child,'actual DSH spawned child session',timeout=20)
    def settled():
        rows=n.read_calls(log)
        now=[c['key'] for c in rows if c['sessionId']==owner]
        return now if len(now)>=2 and not d.official_state(page,owner)['running'] and not d.official_state(page,owner)['queue'] else None
    d.wait_for(page,settled,'genuine parent/subagent settlement')
    verify_projection(page,cid,'CHILD')
    if previous_keys is not None:
        end=time.monotonic()+24
        while time.monotonic()<end:
            rows=[c for c in n.read_calls(log) if c['key'] in ('CHILD','SPAWN')]
            keys=previous_keys+[c['key'] for c in rows]
            value=summary(page)
            if value.get('total') and all(value['total'].get(k)==v for k,v in expected(keys).items()):break
            page.wait_for_timeout(400)
        else:raise AssertionError(('Subagent own reported call was not counted accurately',value,keys))
        verify_bucket(value['total'],keys,1)
        verify_bucket(value['today'],['LIVE','ZERO']+[c['key'] for c in rows],0)
    print('PASS: genuine DSH subagent tool delegation in an ordinary unbound session invoked independent child and parent; child reported 19 tokens, zero-cost parent reports stayed distinct.',flush=True)

def verify_new(cli,ws,env,base,port,patch,browser,origin,log,evidence):
    before=evidence['calls'];k=['A','B','B2','F']
    with n.boot(cli,ws,env,base,port,patch) as login:
        ctx,page,board=d.open_board(browser,origin,login)
        try:
            guest=u.context_for(browser,origin)
            try:assert guest.request.get(origin+'/studio-taskboard-api/usage',max_redirects=0).status!=200,'Guest read token statistics'
            finally:guest.close()
            snapshot=wait_summary(page,k,1)
            verify_bucket(snapshot['total'],k,1)
            # The official pre-upgrade events were emitted by a prior-day host.
            assert snapshot['today'] is None or snapshot['today']['totalTokens']==0,snapshot
            print('PASS: real prior-day pre-install historical ordinary/linked/fork/unknown calls across two workspaces →',snapshot,flush=True)
            native_header(board,page,1282,820,163,today=(snapshot.get('today') or {}).get('totalTokens'))
            native_header(board,page,480,740,163,today=(snapshot.get('today') or {}).get('totalTokens'))
            page.set_viewport_size({'width':1282,'height':820})
            stable=n.state(page)['cards'];assert len(stable)==1 and stable[0]['sessionId']==evidence['A'],stable
            assert n.read_calls(log)==before,'Passive loading/UI/aggregation generated a provider call'
            # This is the plugin's own disposable synthetic profile, not a DSH
            # session database. The on-disk acceleration cache may keep only
            # numeric buckets per-day/per-session, never messages or titles.
            cachefile=next(base.glob('dsh/profiles/*/taskboard-studio-data/usage-cache.sqlite'))
            with sqlite3.connect(cachefile.resolve().as_uri()+'?mode=ro',uri=True) as cache:
                summaries=cache.execute('select summary from usage_cache_v1').fetchall()
            assert summaries and all(set(json.loads(row[0]))=={'totals','days'} for row in summaries),summaries
            assert not any(evidence['card']['title'] in row[0] or 'Synthetic usage fixture' in row[0] for row in summaries)
            # Delayed provider emits a provisional chunk. Keep the board open
            # throughout (no manual refresh / no action submitted by the board).
            def unfinished():
                assert d.official_state(page,evidence['B'])['running']
                got=summary(page)
                # Raw LLM traffic and context size are not a durable settlement.
                # If this host flushes a provisional usage record, its 4-token
                # sample may show (never the 72-token final result in advance).
                assert got['total']['totalTokens'] in (163,167),got
                assert got['total']['totalTokens']!=131072,got
            send(page,evidence['B'],'LIVE',log,unfinished)
            assert_usage_value(board,235,72)
            snap2=wait_summary(page,k+['LIVE'],1)
            verify_bucket(snap2['today'],['LIVE'],0)
            # Explicit zero is a report; it must not count as a missing call.
            send(page,evidence['B'],'ZERO',log)
            fin=wait_summary(page,k+['LIVE','ZERO'],1)
            verify_bucket(fin['today'],['LIVE','ZERO'],0)
            assert n.state(page)['cards']==stable,'Meter must not mutate board state'
            assert [(c['sessionId'],c['key']) for c in n.read_calls(log)[len(before):]]==[(evidence['B'],'LIVE'),(evidence['B'],'ZERO')]
            assert all(s in d.official_sessions(page) for s in (evidence['A'],evidence['B'],evidence['NONE'],evidence['F']))
            print('PASS: actual usage endpoint reaches 235 cumulative / 72 today and today header updates automatically; explicit zero distinct from unreported call; guest cannot read stats, no spurious model call or card mutation.',flush=True)
        finally:ctx.close()
    with n.boot(cli,ws,env,base,port,patch) as login:
        ctx,page,board=d.open_board(browser,origin,login)
        try:
            again=wait_summary(page,k+['LIVE','ZERO'],1)
            verify_bucket(again['total'],k+['LIVE','ZERO'],1)
            verify_bucket(again['today'],['LIVE','ZERO'],0)
            assert_usage_value(board,235,72)
            assert len(n.read_calls(log))==len(before)+2
            assert again['total']==fin['total'] and again['today']==fin['today'],(again,fin)
            print('PASS: actual DSH process restart preserved exactly-once counts, current-day scope, old task/session and 7 model calls so far (all local fixture).',flush=True)
            verify_subagent(page,base,log,evidence,k+['LIVE','ZERO'])
        finally:ctx.close()

if __name__=='__main__':
    if len(sys.argv)==3 and sys.argv[1]=='--prove-old':run(Path(sys.argv[2]).resolve())
    elif len(sys.argv)==3:run(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
    else:raise SystemExit(__doc__)
