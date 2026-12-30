"""Real official DSH analytics acceptance, offline deterministic local provider.

DSH_TEST_CLI=/absolute/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
    python tests/native-analytics-smoke.py /absolute/dsh-taskboard-1.0.24.tgz

All operations occur in a fresh disposable profile. The fixture installs a
synthetic runtime skill and asks the actual official skill/bash tools to load
that harmless content and print a public test marker. No external model,
credentials, personal files or external web access.
"""
import json, math, os, re, socket, sys, tempfile, time, uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('usage_fixture',HERE/'native-usage-smoke.py')
usage=module_from_spec(sp);sp.loader.exec_module(usage)
d,n,u=usage.d,usage.n,usage.u
API='/studio-taskboard-api/analytics'
SKILL='synthetic-analytics-skill'
ARG='SYNTHETIC_ANALYTICS_ARGUMENT_NOT_FOR_DISPLAY'
BODY='SYNTHETIC_ANALYTICS_SKILL_BODY_NOT_FOR_DISPLAY'
REASON='SYNTHETIC_ANALYTICS_REASONING_NOT_FOR_DISPLAY'
COMPOSITION={'systemPrompt','toolDefinitions','userMessage','injectedContent','skillInjection','toolCall','modelReasoning','modelReply','unattributed'}
TIMING={'modelWait','modelReasoning','modelReply','toolArguments','toolExecution','other'}
usage.TOKENS['TOOLS']=(1061,17,9,29)

def prepare(base,env,pkgs,log):
    source=usage.FIXTURE.replace("'llm','workspaceRegistry'","'llm','workspaceRegistry','skills'")
    source=source.replace('ZERO|SPAWN|CHILD)', 'ZERO|SPAWN|CHILD|TOOLS)')
    start="""    const firstSpawn=key==='SPAWN'"""
    source=source.replace(start,"""    const firstTools=key==='TOOLS'&&(!existsSync(log)||!readFileSync(log,'utf8').split('\\n').filter(Boolean).map(JSON.parse).some(c=>c.key==='TOOLS'&&c.sessionId===o.sessionId));
    const firstSpawn=key==='SPAWN'""")
    source=source.replace("    if(firstSpawn){","""    await new Promise(r=>setTimeout(r,35));
    if(firstTools){
      const calls=[
        ['analytics-skill-call','skill',JSON.stringify({name:'"""+SKILL+"""'})],
        ['analytics-bash-call','bash',JSON.stringify({description:'Print a harmless public synthetic marker',command:'printf %s """+ARG+"""'})],
      ];
      for(const [name] of calls.map(c=>[c[1]])){
        if(!o.tools?.some(t=>t.name===name))throw Error('Expected real native tool '+name+'; offered '+o.tools?.map(t=>t.name).join(','));
      }
      for(const [index,[id,name,args]] of calls.entries()){
        yield {type:'block-start',index,blockType:'tool-call'};
        await new Promise(r=>setTimeout(r,25));
        yield {type:'tool-call-delta',index,id,name,argumentsDelta:args};
        await new Promise(r=>setTimeout(r,25));
        yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:args}};
      }
      yield {type:'usage',usage:{inputTokens:t[0],cacheReadTokens:t[1],cacheWriteTokens:t[2],outputTokens:t[3],totalTokens:t.reduce((a,b)=>a+b,0),reasoningTokens:0}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    if(firstSpawn){""")
    source=source.replace("    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text};","""    yield {type:'block-start',index:0,blockType:'reasoning'};
    await new Promise(r=>setTimeout(r,25));
    yield {type:'reasoning-delta',index:0,text:'"""+REASON+"""'};
    await new Promise(r=>setTimeout(r,25));
    yield {type:'block-end',index:0,block:{type:'reasoning',text:'"""+REASON+"""'}};
    yield {type:'block-start',index:1,blockType:'text'};yield {type:'text-delta',index:1,text};
    await new Promise(r=>setTimeout(r,35));""")
    source=source.replace("index:0,block:{type:'text',text}", "index:1,block:{type:'text',text}")
    source=source.replace("ctx.llm.registerAdapter([provider],new UsageAdapter());", """ctx.skills.register({name:'"""+SKILL+"""',description:'Isolated public skill for analytics tests',source:'runtime',provider:'synthetic',content:'"""+BODY+"""'});ctx.llm.registerAdapter([provider],new UsageAdapter());""")
    assert 'firstTools' in source and SKILL in source
    usage.FIXTURE=source
    return usage.prepare(base,env,pkgs,log)

def analytics(page):
    value=page.evaluate("""async()=>{const r=await fetch('/studio-taskboard-api/analytics',{headers:{'x-board-analytics':'local'}});return {code:r.status,body:await r.json()}}""")
    assert value['code']==200,value
    return value['body']

def verify_period(p,exact):
    if exact is not None:
        c=p['composition'];assert isinstance(c,dict) and set(c)==COMPOSITION,c
        assert all(type(v) is int and v>=0 for v in c.values()) and sum(c.values())==exact['totalTokens'],(c,exact)
        assert p['compositionEstimated'] is True and isinstance(p['compositionPartial'],bool)
    t=p['timing']
    if t is not None:
        assert all(type(t[k]) is int and t[k]>=0 for k in TIMING|{'activeMs','outputTokens','outputMs'}),t
        assert sum(t[k] for k in TIMING)==t['activeMs'] and t['outputMs']<=t['activeMs'],t
        assert exact is None or t['outputTokens']<=exact['outputTokens'],(t,exact)
        assert isinstance(t['partial'],bool) and all(type(v) is int and v>=0 for v in t['counts'].values()),t
    assert isinstance(p['projects'],list)
    if exact is not None:
        assert sum(row['tokens'] or 0 for row in p['projects'])==exact['totalTokens'],(p,exact)
    for category in ('skills','tools','commands'):
        assert isinstance(p[category],list) and all(isinstance(x['name'],str) and type(x['count']) is int and x['count']>0 for x in p[category]),p[category]
    return p

def rank_count(rows,name):
    return sum(row['count'] for row in rows if row['name']==name)

def wait_analytics(page,today,total,missing,expect_tools=False):
    deadline=time.monotonic()+35;latest=None
    while time.monotonic()<deadline:
        latest=analytics(page)
        a=latest.get('analytics') or {}
        periods=a.get('periods') or {};p=periods.get('total') or {};pt=periods.get('today') or {}
        comp=p.get('composition') or {};timing=p.get('timing') or {}
        if latest.get('total') and all(latest['total'].get(k)==v for k,v in usage.expected(total).items()) and latest['total'].get('missingCalls')==missing and sum(comp.values())==latest['total']['totalTokens'] and timing.get('activeMs',0)>0 and a.get('status') in ('partial','ready'):
            if expect_tools and not (rank_count(p.get('skills',[]),SKILL)>0 and rank_count(p.get('commands',[]),'printf')>0):
                page.wait_for_timeout(450);continue
            usage.verify_bucket(latest['total'],total,missing)
            usage.verify_bucket(latest['today'],today,0)
            assert latest['scope']=='retained-profile-sessions'
            assert latest['sessions']['scanned']==latest['sessions']['total'] and not latest['sessions']['unavailable'],latest
            verify_period(pt,latest['today']);verify_period(p,latest['total'])
            assert p['timing']['activeMs']>0 and p['timing']['counts']['modelCalls']>=len(total),p['timing']
            if expect_tools:
                for label,period in (('today',pt),('total',p)):
                    composition=period['composition']
                    assert sum(v for k,v in composition.items() if k!='unattributed')>0,composition
                    # The deterministic native text provider supplies clear
                    # observable output and actual user/context inputs. Do
                    # not pass a decorative pie consisting solely of unknown.
                    assert any(composition[k]>0 for k in ('systemPrompt','toolDefinitions','userMessage','modelReply')),composition
                    print('Numeric estimated Token composition '+label+': '+json.dumps(composition,sort_keys=True),flush=True)
                assert rank_count(p['skills'],SKILL)==1 and rank_count(pt['skills'],SKILL)==1,(p,pt)
                assert rank_count(p['tools'],'skill')==1 and rank_count(p['tools'],'bash')==1,(p,pt)
                assert rank_count(p['commands'],'printf')==1 and rank_count(pt['commands'],'printf')==1,(p,pt)
                assert rank_count(p['tools'],'subagent')>=1,p
                assert p['timing']['toolExecution']>0 and p['timing']['counts']['toolCalls']>=3,p['timing']
                assert p['timing']['modelWait']>0 and p['timing']['modelReasoning']>0 and p['timing']['modelReply']>0,p['timing']
            days=a['days'];assert 365<=len(days)<=366 and days[-1]['day']==latest['day'] and len({r['day'] for r in days})==len(days),days[-8:]
            assert days[-1]['tokens']==latest['today']['totalTokens'],(days[-1],latest['today'])
            assert sum(row['tokens'] or 0 for row in days)==latest['total']['totalTokens']
            assert [row for row in days[:-1] if row['tokens'] is not None and row['tokens']>0],days[-4:]
            assert any(row['status']=='partial' for row in days[:-1] if row['tokens'] is not None and row['tokens']>0),days[-4:]
            serialized=json.dumps(latest,ensure_ascii=False)
            assert all(marker not in serialized for marker in (ARG,BODY,REASON,'Synthetic usage fixture complete:')),serialized[:1000]
            return latest
        page.wait_for_timeout(450)
    raise AssertionError(('Analytics did not converge',latest))

def auth(browser,ctx,origin):
    url=origin+API
    guest=u.context_for(browser,origin)
    try: assert guest.request.get(url,headers={'x-board-analytics':'local'},max_redirects=0).status!=200
    finally:guest.close()
    assert ctx.request.get(url,max_redirects=0).status!=200
    assert ctx.request.get(url,headers={'x-board-analytics':'local','Origin':'https://untrusted.example.invalid'},max_redirects=0).status!=200
    assert ctx.request.get(url,headers={'x-board-analytics':'local'},max_redirects=0).status==200
    print('PASS: actual analytics rejects unauthenticated, missing marker and foreign Origin; authentic owner local header succeeds.',flush=True)


def loading_indicator(board,page,log):
    # Observe the actual lazy cold-history analytics scan before any
    # authenticated read of this endpoint. Holding only subsequent requests
    # gives us time to inspect the true first/loading response. No fabricated
    # response, fake loading state or artificial browser clock.
    before=n.read_calls(log);held=[];requests=[]
    pattern='**/studio-taskboard-api/analytics'
    def gate(route):
        if route.request.method!='GET':route.continue_();return
        requests.append(route.request)
        if len(requests)==1:route.continue_()
        else:held.append(route)
    page.route(pattern,gate)
    modal=board.locator('dialog#token-usage-info[open]')
    progress=board.locator('#analytics-scan-progress')
    try:
        with page.expect_response(lambda r:r.url.split('?')[0].endswith(API) and r.request.method=='GET' and r.status==200,timeout=20000) as first:
            board.locator('#token-usage').click()
        initial=first.value.json()
        scanning=initial.get('status')=='loading' or (initial.get('analytics') or {}).get('status')=='loading'
        assert scanning,('Expected official initial cold analytics scan loading',initial.get('status'),(initial.get('analytics') or {}).get('status'),initial.get('sessions'))
        expect(modal).to_be_visible()
        assert not progress.count() and not board.locator('.analytics-scan-progress').count()
        expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
        print('PASS: first actual lazy cold-scan API response reports loading; scan runs silently, no top progress row, and native analytics opens on today.',flush=True)
    finally:
        page.unroute(pattern,gate)
        for route in held:
            try:route.continue_()
            except Exception:pass
    def completed():
        value=analytics(page)
        return value if value.get('status')!='loading' and value.get('analytics',{}).get('status')!='loading' else None
    settled=d.wait_for(page,completed,'actual silent background scan completion',timeout=30)
    assert not progress.count() and not board.locator('.analytics-scan-progress').count()

    assert n.read_calls(log)==before
    board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
    print('PASS: real scan completion leaves the removed progress row absent, no additional model calls.',flush=True)



def heat_palette(board,snapshot):
    # The actual fixture has a partial known historical date (one missing
    # report on a date with known usage), and a ready current date. Both
    # contribute to the same numeric quartile palette.
    rows=snapshot['analytics']['days']
    values=sorted(r['tokens'] for r in rows if r['status'] in ('ready','partial') and isinstance(r['tokens'],int) and r['tokens']>0)
    assert values and any(r['status']=='partial' and r['tokens'] and r['tokens']>0 for r in rows),rows[-5:]
    assert any(r['status']=='ready' and r['tokens'] and r['tokens']>0 for r in rows),rows[-5:]
    thresholds=[values[max(0,math.ceil(p*len(values))-1)] for p in (.25,.5,.75)]
    palette={}
    for row in rows:
        if row['tokens'] is None:
            cell=board.locator(f'#analytics-heatmap button[data-day="{row["day"]}"]')
            expect(cell).to_have_attribute('data-level','unknown')
            continue
        if row['tokens']==0:continue
        assert row['status'] in ('ready','partial'),row
        level=str(1+sum(row['tokens']>q for q in thresholds))
        cell=board.locator(f'#analytics-heatmap button[data-day="{row["day"]}"]')
        expect(cell).to_have_attribute('data-status',row['status'])
        expect(cell).to_have_attribute('data-level',level)
        style=cell.evaluate('''el=>{
          const expected=el.ownerDocument.querySelector('.analytics-heat-legend .heat-swatch.heat-'+el.dataset.level);
          return {level:el.dataset.level,cell:getComputedStyle(el).backgroundColor,pattern:getComputedStyle(el).backgroundImage,
            swatch:expected?getComputedStyle(expected).backgroundColor:null,swatchPattern:expected?getComputedStyle(expected).backgroundImage:null,
            paletteClass:el.classList.contains('heat-'+el.dataset.level)};
        }''')
        assert style['paletteClass'] and style['pattern']=='none' and style['swatchPattern']=='none' and style['cell']==style['swatch'],style
        palette[row['status']]={'tokens':row['tokens'],'level':level,'color':style['cell']}
        if row['status']=='partial':
            assert '部分' in (cell.get_attribute('title') or ''),cell.get_attribute('title')
            cell.click()
            expect(board.locator('#analytics-heat-detail')).to_contain_text(row['day'])
            expect(board.locator('#analytics-heat-detail')).to_contain_text('部分')
    assert set(palette)>={'ready','partial'},palette
    return palette

def ranking_geometry(modal):
    return modal.evaluate('''el=>{
      const r=e=>e.getBoundingClientRect();
      return [...el.querySelectorAll('.analytics-rank-grid>.analytics-card')].map(card=>{
        const list=card.querySelector('ul.analytics-ranking'),heading=card.querySelector('h3'),summary=card.querySelector('p');
        const h0=r(heading).top,s0=summary?r(summary).top:null;
        const max=list.scrollHeight-list.clientHeight;
        list.scrollTop=Math.min(36,max);
        const info={id:list.id,height:r(card).height,head:h0,summary:s0,listTop:r(list).top,listHeight:r(list).height,
          contentHeight:list.scrollHeight,max,headFixed:h0===r(heading).top,summaryFixed:!summary||s0===r(summary).top,
          order:r(heading).bottom<=r(list).top+1&&(!summary||r(summary).bottom<=r(list).top+1),
          overflow:getComputedStyle(list).overflowY,contain:getComputedStyle(list).overscrollBehaviorY,
          focusable:list.tabIndex===0,scrollTop:list.scrollTop};
        list.scrollTop=0;return info;
      });
    }''')



def compact_card_notes(board,check_methods=True,partial=False):
    # User requested less visible copy, not removal of the explanation
    # semantics. No hidden-but-still-layout rows or old speed element.
    assert not board.locator('#analytics-heat-help,#analytics-composition-note,#analytics-timing-note,#analytics-speed,.analytics-speed').count()
    if not check_methods:return
    components=[('#analytics-heat-range','#analytics-heatmap'),('#analytics-composition-heading','#analytics-composition'),('#analytics-timing-heading','#analytics-timing')]
    infos=[]
    for head,chart in components:
        title=board.locator(head).get_attribute('title') or ''
        accessible=board.locator(chart).get_attribute('aria-label') or ''
        assert title.strip() and accessible.strip(),(head,title,accessible)
        infos.append(title+' '+accessible)
    assert all(x in infos[0] for x in ('部分','未知','方向键')),infos[0]
    assert '估算' in infos[1],infos[1]
    assert any(x in infos[2] for x in ('日志','可核实','实测')),infos[2]
    if partial:
        assert '部分' in infos[1] and ('部分' in infos[2] or '不完整' in infos[2]),infos

def timing_center_single_line(board,expected=None,period=None):
    center=board.locator('#analytics-timing .chart-center')
    expect(center.locator('strong')).to_have_count(1)
    assert center.locator('span').count()==0,center.inner_text()
    value=center.locator('strong')
    if expected is not None:expect(value).to_have_text(expected)
    actual=value.inner_text()
    assert actual and not any(x in actual for x in ('今日','累计','活跃','耗时')),actual
    if period:
        title=value.get_attribute('title') or ''
        assert period in title and ('小时' in title if 'h' in actual else True),title
    geometry=value.evaluate('''e=>{
      const center=e.closest('.chart-center'),donut=e.closest('.chart-donut');
      const r=document.createRange();r.selectNodeContents(e);
      const lines=[...r.getClientRects()].filter(x=>x.width>0&&x.height>0).map(x=>({l:x.left,r:x.right,t:x.top,b:x.bottom,w:x.width,h:x.height}));
      const bounds=x=>{const z=x.getBoundingClientRect();return {l:z.left,r:z.right,t:z.top,b:z.bottom,w:z.width,h:z.height}};
      const s=getComputedStyle(e);
      return {lines,center:bounds(center),donut:bounds(donut),strong:bounds(e),
        scrollWidth:e.scrollWidth,clientWidth:e.clientWidth,whiteSpace:s.whiteSpace,font:s.fontSize};
    }''')
    assert len(geometry['lines'])==1 and geometry['whiteSpace']=='nowrap',geometry
    line=geometry['lines'][0];c=geometry['center'];donut=geometry['donut']
    assert line['w']>0 and line['l']>=c['l']-1.5 and line['r']<=c['r']+1.5,(actual,geometry)
    assert line['t']>=c['t']-1.5 and line['b']<=c['b']+1.5,(actual,geometry)
    assert line['l']>=donut['l']-1 and line['r']<=donut['r']+1,(actual,geometry)
    assert geometry['scrollWidth']<=geometry['clientWidth']+1,(actual,geometry)
    return {'text':actual,'font':geometry['font'],'textWidth':line['w'],'centerWidth':c['w']}

def ui(board,page,snapshot,log):
    calls=n.read_calls(log)
    # Real compact header remains visually bounded; the full detail is a
    # modal on top of the existing board, not a new browser page or route.
    for width,height in ((1920,1032),(1622,466),(1282,820),(620,640)):
        page.set_viewport_size({'width':width,'height':height})
        trigger=board.locator('#token-usage');expect(trigger).to_be_visible(timeout=20000)
        # Known fixture totals deliberately exceed 1,000 so real native UI
        # also verifies the user's decimal compact k display.
        def compact(v):return f'{v/1000:.1f}'.rstrip('0').rstrip('.')+'k' if v>=1000 else str(v)
        expect(board.locator('#usage-total')).to_have_text(compact(snapshot['total']['totalTokens']),timeout=20000)
        expect(board.locator('#usage-today')).to_have_text(compact(snapshot['today']['totalTokens']))
        header=trigger.evaluate('''node=>{const sel=q=>document.querySelector(q).getBoundingClientRect(),a=sel('.identity'),b=node.getBoundingClientRect(),c=sel('.project');return {W:innerWidth,A:a.right,B:b.left,C:b.right,D:c.left,E:c.right,doc:document.documentElement.scrollWidth}}''')
        assert header['A']<=header['B']+1 and header['C']<=header['D']+1 and header['E']<=header['W']+1 and header['doc']<=header['W']+1,header
        board.locator('#token-usage').click()
        modal=board.locator('dialog#token-usage-info[open]');expect(modal).to_be_visible(timeout=15000)
        # The exact usage endpoint and nine estimated category invariants
        # are still tested independently; remove only the redundant UI table.
        assert not board.locator('#usage-metrics,#usage-breakdown,#usage-exact-heading,#usage-scope,#usage-note,#analytics-status,.analytics-account').count()
        assert not modal.get_by_role('heading',name='实际报告用量',exact=True).count()
        assert not board.locator('#analytics-scan-progress,.analytics-scan-progress').count()
        expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
        expect(board.locator('#analytics-total')).to_have_attribute('aria-pressed','false')
        legend=board.locator('.analytics-heat-legend')
        assert re.sub(r'\s+','',legend.inner_text())=='少多'
        assert not legend.locator('.heat-unknown,.heat-0').count()
        expect(legend.locator('.heat-swatch')).to_have_count(4)
        heat=board.locator('.analytics-body>.analytics-activity:first-child')
        expect(heat).to_have_count(1)
        assert modal.evaluate('''el=>{
          const body=el.querySelector('.analytics-body'),heat=body.firstElementChild;
          const ids=['analytics-composition','analytics-timing','analytics-projects','analytics-skills','analytics-tools','analytics-commands'];
          return body.scrollTop<=2&&heat.classList.contains('analytics-activity')&&ids.every(id=>{
            const card=el.querySelector('#'+id);
            return card&&!!(heat.compareDocumentPosition(card)&Node.DOCUMENT_POSITION_FOLLOWING)&&heat.getBoundingClientRect().bottom<=card.getBoundingClientRect().top+1;
          });
        }'''), 'Heatmap must precede every six-card statistics panel visually and in DOM, at top of the outer scroll'
        for selector in ('#analytics-composition','#analytics-timing','#analytics-projects','#analytics-skills','#analytics-tools','#analytics-commands'):
            expect(board.locator(selector)).to_be_visible(timeout=15000)
        expect(board.locator('#analytics-skills')).to_contain_text(SKILL,timeout=15000)
        expect(board.locator('#analytics-tools')).to_contain_text('skill')
        expect(board.locator('#analytics-commands')).to_contain_text('printf')
        expect(board.locator('#analytics-heatmap button.heat-day')).to_have_count(len(snapshot['analytics']['days']))
        cell=board.locator(f'#analytics-heatmap button[data-day="{snapshot["day"]}"]')
        expect(cell).to_have_attribute('data-status',snapshot['analytics']['days'][-1]['status'])
        cell.click();expect(board.locator('#analytics-heat-detail')).to_contain_text(snapshot['day'])
        expect(board.locator('#analytics-heat-detail')).to_contain_text(compact(snapshot['today']['totalTokens'])+' Token')
        assert f"{snapshot['today']['totalTokens']:,}" in (cell.get_attribute('title') or ''),cell.get_attribute('title')
        # Toggle period via real buttons; ranking doesn't fabricate missing
        # metrics and uses the exact safe names in the actual backend data.
        for selected in ('today','total'):
            board.locator('#analytics-'+selected).click()
            expect(board.locator('#analytics-'+selected)).to_have_attribute('aria-pressed','true')
            expect(board.locator('#analytics-commands')).to_contain_text('printf')
            compact_card_notes(board)
            timing_center_single_line(board,period=('今日' if selected=='today' else '累计'))
        palette=heat_palette(board,snapshot)
        ranks=ranking_geometry(modal)
        geometry=modal.evaluate('''el=>{
          const r=el.getBoundingClientRect(),scroll=el.querySelector('.analytics-body');
          const vertical=[el,...el.querySelectorAll('*')].filter(x=>x.getBoundingClientRect().height>0&&x.scrollHeight>x.clientHeight+2&&/auto|scroll/.test(getComputedStyle(x).overflowY)).map(x=>x.id||x.className||x.tagName);
          return {x:r.x,y:r.y,w:r.width,h:r.height,W:innerWidth,H:innerHeight,vertical,overflow:scroll.scrollHeight-scroll.clientHeight,documentWidth:document.documentElement.scrollWidth};
        }''')
        assert geometry['x']>=-1 and geometry['y']>=-1 and geometry['x']+geometry['w']<=geometry['W']+1 and geometry['y']+geometry['h']<=geometry['H']+1,geometry
        allowed_ranks={'analytics-projects','analytics-skills','analytics-tools','analytics-commands'}
        assert len(ranks)==4 and {row['id'] for row in ranks}==allowed_ranks,ranks
        assert max(row['height'] for row in ranks)-min(row['height'] for row in ranks)<=1,ranks
        if geometry['W']>620 and geometry['H']>620:
            assert all(abs(row['height']-460)<=1 for row in ranks),ranks
        else:
            assert all(240-1<=row['height']<=360+1 for row in ranks),ranks
        assert all(row['listHeight']>0 and row['order'] and row['headFixed'] and row['summaryFixed'] and row['overflow']=='auto' and row['contain']=='contain' and row['focusable'] for row in ranks),ranks
        assert set(geometry['vertical'])<=allowed_ranks|{'analytics-body'},geometry
        assert (geometry['overflow']>2)==('analytics-body' in geometry['vertical']),geometry
        # The real small fixture may not overflow every list. Only genuinely
        # overflowing ranking lists may acquire their own vertical scrollbar.
        assert set(geometry['vertical'])&allowed_ranks=={row['id'] for row in ranks if row['max']>2},(ranks,geometry)
        assert geometry['documentWidth']<=geometry['W']+1,geometry
        assert ARG not in modal.inner_text() and BODY not in modal.inner_text() and REASON not in modal.inner_text()
        board.locator('#analytics-close').click();expect(modal).not_to_be_visible()
        rank_height=ranks[0]['height']
        print(f'PASS: actual native analytics heatmap-first, partial/ready shared solid numeric palette {palette}, old table/status removed, six cards, period/detail, four equal ranking cards {rank_height}px, fixed headings and independent focusable list scrolls; no other nested vertical scrolling at {width}x{height}: {geometry}.',flush=True)
    assert n.read_calls(log)==calls

def shell_fixture(page,sid,log):
    title='Usage TOOLS '+uuid.uuid4().hex[:5]
    d.send_prompt(page,sid,title)
    d.wait_for(page,lambda:any(x.get('key')=='TOOLS' and x['sessionId']==sid for x in n.read_calls(log)),'actual local tool-intent provider call')
    # Only approve the intentionally harmless synthetic printf if the
    # isolated stock native host asks. Never approve an unexpected request.
    end=time.monotonic()+22
    while time.monotonic()<end:
        state=d.official_state(page,sid)
        if not state['running'] and not state['queue']:break
        if 'approval' in state['pendingInput']:
            raise AssertionError('Synthetic printf requested unexpected approval; no shell permission override attempted')
        page.wait_for_timeout(150)
    else:raise AssertionError('Synthetic actual skill/bash turn did not settle')
    rows=[x for x in n.read_calls(log) if x.get('key')=='TOOLS' and x['sessionId']==sid]
    assert len(rows)==2,rows
    usage.verify_projection(page,sid,'TOOLS','TOOLS')
    print('PASS: local deterministic provider emitted genuine official skill and bash tool calls with a harmless synthetic argument, and actual follow-up.',flush=True)


def tool_journal_proof(base,sid):
    # The actual official durable journal is independent of both the
    # analytics cache and provider's reported fixture log.
    candidates={}
    for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',p.name)
        if m and (p.parent not in candidates or int(m.group(1) or 0)>candidates[p.parent][0]):
            candidates[p.parent]=(int(m.group(1) or 0),p)
    for _,path in candidates.values():
        if path.suffix=='.zstd':
            import zstandard
            with path.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:raw=reader.read()
        else:raw=path.read_bytes()
        records=[json.loads(line) for line in raw.splitlines() if line.strip()]
        if records[0].get('id')!=sid:continue
        calls=[r for r in records[1:] if r.get('type')=='tool/call']
        results=[r for r in records[1:] if r.get('type')=='tool/result']
        for cid,name in [('analytics-skill-call','skill'),('analytics-bash-call','bash')]:
            matches=[r for r in calls if cid in json.dumps(r) and name in json.dumps(r)]
            settled=[r for r in results if r.get('data',{}).get('message',{}).get('toolCallId')==cid]
            assert len(matches)==len(settled)==1,(cid,len(matches),len(settled))
            if name=='skill':
                assert BODY in json.dumps(settled) and not settled[0]['data']['message'].get('isError'),settled
            else:
                # Count the actual official dispatch even if the stock host
                # refuses confinement. A refused command is never retried by
                # weakening permissions and is not claimed as executed.
                value=settled[0]['data']['message']
                observed=ARG in json.dumps(value) and not value.get('isError')
                print('Official safe printf execution evidence:', 'marker returned' if observed else 'official tool result without successful marker (counted dispatched command, not claimed success)',flush=True)
        print('PASS: actual official journal contains exact distinct skill/bash tool dispatch and result IDs; loaded synthetic skill confirmed; analytics reveals no args or content.',flush=True)
        return
    raise AssertionError('No durable journal for the actual tool fixture session')

def run(tgz):
    assert tgz.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-analytics-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl';patch=prepare(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,usage.past_env(base,env),base,port,patch) as login:
                    evidence=usage.seed(browser,origin,login,base,log)
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        loading_indicator(board,page,log)
                        auth(browser,ctx,origin)
                        previous=['A','B','B2','F']
                        historical=usage.wait_summary(page,previous,1)
                        assert historical['today'] is None or historical['today']['totalTokens']==0
                        stable=n.state(page)['cards']
                        usage.send(page,evidence['B'],'LIVE',log)
                        usage.send(page,evidence['B'],'ZERO',log)
                        today=['LIVE','ZERO'];expected=previous+today
                        usage.wait_summary(page,expected,1)
                        usage.verify_subagent(page,base,log,evidence,expected)
                        keys=[r['key'] for r in n.read_calls(log) if r['key'] in ('SPAWN','CHILD')]
                        today+=keys;expected+=keys
                        sid=d.manual_session(page,evidence['workspace'])
                        shell_fixture(page,sid,log)
                        today+=['TOOLS','TOOLS'];expected+=['TOOLS','TOOLS']
                        result=wait_analytics(page,today,expected,1,expect_tools=True)
                        assert len([x for x in result['analytics']['periods']['total']['projects'] if x['tokens'] and x['tokens']>0])>=2
                        print('PASS: exact metered totals/cache buckets, fork prefix and child dedup, multi-project ranking, partial missing vs explicit zero, daily heat counts, nine-category exact-sum estimated pie, measured disjoint durations and safe labels; actual calls=',len(n.read_calls(log)),flush=True)
                        ui(board,page,result,log)
                        assert n.state(page)['cards']==stable
                        calls=n.read_calls(log)
                    finally:ctx.close()
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        restarted=wait_analytics(page,today,expected,1,expect_tools=True)
                        assert restarted['total']==result['total'] and restarted['today']==result['today']
                        assert restarted['analytics']['days']==result['analytics']['days']
                        for period in ('total','today'):
                            for field in ('composition','timing','projects','skills','tools','commands'):
                                assert restarted['analytics']['periods'][period][field]==result['analytics']['periods'][period][field],(period,field)
                        assert n.read_calls(log)==calls and n.state(page)['cards']==stable
                        print('PASS: full official DSH restart preserves exact analytics, historical calendar, categories, time and names; no additional provider calls or card mutations.',flush=True)
                    finally:ctx.close()
            finally:browser.close()
        tool_journal_proof(base,sid)

if __name__=='__main__': run(Path(sys.argv[1]).resolve())
