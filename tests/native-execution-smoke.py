"""Actual official DSH runtime + native taskboard + local deterministic LlmAdapter.
No real provider/model calls; the one-off test profile disables built-in network
adapters and enables only a local test adapter. Install real DSH 0.4.0-rc.1 or 0.4.0-rc.2,
playwright/Chromium; set DSH_TEST_CLI and CHROMIUM_PATH, then run:
  python tests/native-execution-smoke.py /path/to/dsh-taskboard-1.0.20.tgz
"""
import os, sys, re, socket, time, json, signal, subprocess, tempfile, uuid, shutil, hashlib
from pathlib import Path
from urllib.parse import urlsplit
from contextlib import contextmanager
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
here=Path(__file__).resolve().parent
spec=spec_from_file_location('boardtest',here/'native-browser-smoke.py')
util=module_from_spec(spec);spec.loader.exec_module(util)
ROOT=here.parent
provider='studio-local-fixture'
fixture=here/'fixtures'/'mock-local-llm.mjs'
API='/studio-taskboard-api'
PACKAGE='dsh-taskboard'

@contextmanager
def boot(cli,ws,env,base,port,patch):
    log=base/'fixture-startup.log'
    with log.open('wb') as out:
        child=subprocess.Popen(cli+['--profile',util.PROFILE,'--patch',str(patch),'--host',util.LOOP,'--port',str(port),'--no-open'],cwd=ws,env=env,stdout=out,stderr=subprocess.STDOUT,start_new_session=True)
    try:
        until=time.monotonic()+50
        login=None
        while time.monotonic()<until and child.poll() is None:
            match=re.search(r'http://127\.0\.0\.2:'+str(port)+r'/\?[^\s\x1b]+',log.read_text(errors='replace'))
            if match:login=match.group();break
            time.sleep(.2)
        assert login,util.scrub(log.read_text(errors='replace')[-2200:])
        yield login
    except Exception:
        print('Official host log:',util.scrub(log.read_text(errors='replace')[-2200:]))
        raise
    finally:
        if child.poll() is None:os.killpg(child.pid,signal.SIGTERM)
        try:child.wait(timeout=8)
        except subprocess.TimeoutExpired:os.killpg(child.pid,signal.SIGKILL);child.wait()

def read_calls(log):
    return [json.loads(l) for l in log.read_text().splitlines() if l] if log.exists() else []

def state(page):
    value=page.evaluate("async()=>await (await fetch('/studio-taskboard-api/state')).json()")
    assert isinstance(value.get('cards'),list),value
    return value

def is_board_state(request):
    # Count automatic iframe requests, never the test's parent-page API
    # queries, as evidence of synchronization.
    try:
        return request.method=='GET' and urlsplit(request.url).path==API+'/state' and urlsplit(request.frame.url).path.startswith('/studio-taskboard')
    except Exception:return False

def auto_sync(board,page,predicate=None,timeout=15000):
    deadline=time.monotonic()+timeout/1000
    while time.monotonic()<deadline:
        with page.expect_response(lambda r:is_board_state(r.request) and r.status==200,timeout=max(1000,int((deadline-time.monotonic())*1000))) as event:
            pass
        snapshot=event.value.json()
        if predicate is None or predicate(snapshot):
            # Allow the browser's parsed-response reconciliation to finish.
            page.wait_for_timeout(90)
            return snapshot
    raise AssertionError('Automatic iframe state sync did not converge')

def auto_version(board,page,card):
    return auto_sync(board,page,lambda s:any(c['id']==card['id'] and c['version']>=card['version'] for c in s.get('cards',[])))

def await_card(page,title,phase,timeout=25000):
    deadline=time.monotonic()+timeout/1000
    latest=None
    while time.monotonic()<deadline:
        latest=next((c for c in state(page)['cards'] if c['title']==title),None)
        if latest and (latest.get('execution') or {}).get('phase')==phase: return latest
        page.wait_for_timeout(200)
    raise AssertionError(f'Expected {title} phase {phase}; latest: {latest}')

LEGACY_DESC='HISTORICAL-DESCRIPTION-NEVER-SENT\nOld storage-only field must stay unchanged.'
CHECK_TEXTS=['CHECKLIST FIRST MUST NOT BE SENT','CHECKLIST SECOND MUST NOT BE SENT']
EDITED_CHECK_TEXTS=[CHECK_TEXTS[0]+' revised',CHECK_TEXTS[1],'CHECKLIST THIRD MUST NOT BE SENT']
def exact_prompt(title,prompt=''):
    return '\n\n'.join(x for x in [title,prompt] if x.strip())

def calls_for(log,title):
    return [x for x in read_calls(log) if x['title']==title and x['purpose'] is None]

def calls_body(log,body):
    return [x for x in read_calls(log) if x['userText']==body and x['purpose'] is None]

def api_write(page,record,operation,body,method='POST'):
    return page.evaluate('''async arg=>{
      const r=await fetch('/studio-taskboard-api/cards/'+arg.id+arg.operation+'?workspace='+encodeURIComponent(arg.ws),
        {method:arg.method,headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify(arg.body)});
      return {status:r.status,body:await r.json()};
    }''', {'id':record['id'],'ws':record['workspaceId'],'method':method,
          'operation':('/'+operation) if operation else '', 'body':body})

def feedback_comments(card):
    return [x for x in card.get('comments',[]) if x.get('kind')=='rework']

def await_new_attempt(page,title,old_id,phase,timeout=25000):
    return await_field(page,title,lambda c:(c.get('execution') or {}).get('phase')==phase and c['execution']['id']!=old_id,timeout)

def send_feedback(board,body):
    expect(board.locator('#detail-feedback')).to_be_visible()
    board.locator('#detail-feedback').fill(body)
    expect(board.locator('#feedback-send')).to_be_enabled()
    board.locator('#feedback-send').click()

def summary_heading(raw):
    return raw.splitlines()[0].removeprefix('## ')

def assert_markdown(msg,raw):
    md=msg.locator('.agent-markdown')
    expect(md).to_be_visible(timeout=15000)
    expect(md.locator('h2')).to_have_text(summary_heading(raw))
    expect(md.locator('strong')).to_have_text('Verified result')
    expect(md.locator('em')).to_have_text('important note')
    expect(md.locator('ul li')).to_have_count(2)
    expect(md.locator('ol li')).to_have_count(2)
    expect(md.locator('blockquote')).to_contain_text('Fixture quote')
    expect(md.locator('pre code')).to_contain_text('fixture code line')
    expect(md.locator('p code')).to_have_text('fixture()')
    expect(md.locator('table th')).to_have_count(2)
    expect(md.locator('table td')).to_have_count(2)
    safe=md.get_by_role('link',name='Safe docs',exact=True)
    expect(safe).to_have_attribute('href','https://example.invalid/studio-docs')
    expect(safe).to_have_attribute('target','_blank')
    assert {'noopener','noreferrer'}.issubset(set(safe.get_attribute('rel').split()))
    assert md.locator('a[href]').count()==1,'An unsafe or local link became clickable'
    expect(md).to_contain_text('C:\\Studio\\Fixture\\handoff.txt')
    expect(md).to_contain_text('Unsafe javascript')
    expect(md).to_contain_text('Relative file')
    expect(md).to_contain_text('Remote fixture image')
    assert not md.locator('img,script,iframe,object,embed,svg,style,[onerror],[onclick]').count()
    assert not md.evaluate('el=>Boolean(el.ownerDocument.defaultView.__studioMarkdownExecuted)')

def assert_feedback_chat(board,title,roles,texts):
    detail(board,title)
    messages=board.locator('#detail-messages .chat-message')
    expect(messages).to_have_count(len(roles),timeout=15000)
    assert [x.get_attribute('data-role') for x in messages.all()]==roles
    for msg,role,text in zip(messages.all(),roles,texts):
        if role=='assistant':assert_markdown(msg,text)
        else:
            bubble=msg.locator('.chat-bubble')
            assert bubble.text_content()==text,(bubble.text_content(),text)
            assert not bubble.locator('strong,em,a,code,pre,img,script,b,.agent-markdown').count(),'Human feedback was interpreted as Markdown/HTML'
        # Recent Chromium serializes flex-start/end as flow-start/end.
        # Verify both actual geometry and the computed alignment semantics.
        aligned=msg.evaluate('''el=>{
          const item=el.getBoundingClientRect(), list=el.parentElement.getBoundingClientRect();
          return {align:getComputedStyle(el).alignSelf,left:item.left-list.left,right:list.right-item.right};
        }''')
        assert aligned['align'].endswith('end' if role=='user' else 'start'),aligned
        assert (aligned['right'] if role=='user' else aligned['left'])<=20,aligned
    assert 'SYNTHETIC TEST REASONING' not in board.locator('#detail-messages').inner_text()
    close_detail(board)

def persisted(card):
    return (card['status'],card.get('sessionId'),(card.get('execution') or {}).get('id'),card.get('handoffs',[]),card.get('comments',[]),
            card.get('description',''),card.get('executionPrompt',''),card.get('history',[]),card.get('checklist',[]),card.get('priority'))

def verify_message(attestations,record,call,expected):
    # Provider receives one exact user text block. The persisted attempt's
    # canonical prompt must be exactly the same string, not labelled/rewritten.
    assert record['execution']['prompt']==expected,(record['execution']['prompt'],expected)
    assert 'HISTORICAL-DESCRIPTION-NEVER-SENT' not in expected
    assert not any(text in expected for text in CHECK_TEXTS+EDITED_CHECK_TEXTS)
    assert call['userText']==expected and call['textBlocks']==[expected] and call['blockCount']==1,(call,expected)
    assert call['sessionId']==record['sessionId']
    if call['rpcId'] is not None: assert call['rpcId']==record['execution']['id']
    attestations[record['execution']['id']]={'sessionId':record['sessionId'],'text':expected,'summary':expected_summary(record['title'],expected) if record['execution']['phase']=='finished' else None}

def create(board,page,title,model,effort='fixture-deep',session=None,prompt='',checklist=False,legacy_description=None,legacy_priority=None):
    close_detail(board)
    board.locator('#new').click()
    assert not board.locator('#description').count(),'Removed description editor still exists'
    assert not board.locator('#priority,#priority-filter').count(),'Removed priority controls still exist'
    board.locator('#title').fill(title)
    board.locator('#execution-prompt').fill(prompt)
    if checklist:
        for text in CHECK_TEXTS:
            board.locator('#add-check').click()
            row=board.locator('#checklist .check-row').last
            row.locator('input[type=text]').fill(text)
            expect(row).to_have_attribute('data-done','false')
            expect(row.get_by_role('button',name='移除检查项')).to_be_visible()
        assert not board.locator('#checklist input[type=checkbox]').count()
        expect(board.locator('#check-count')).to_have_text('2 项')
    option=json.dumps([provider,model],separators=(',',':'))
    board.locator('#model').select_option(value=option,timeout=15000)
    board.locator('#reasoning').select_option(value=effort)
    if session:board.locator('#session').select_option(value=session)
    with page.expect_request(lambda req: req.method=='POST' and req.url.split('?')[0].endswith('/studio-taskboard-api/cards')) as saved:
        board.locator('#save').click()
    payload=saved.value.post_data_json
    assert 'description' not in payload and 'priority' not in payload and payload['executionPrompt']==prompt,payload
    if checklist:assert payload['checklist']==[{'text':text,'done':False} for text in CHECK_TEXTS]
    expect(board.get_by_role('button',name=title,exact=True)).to_be_visible()
    tile=task_card(board,title)
    expect(tile).to_have_attribute('data-expanded','false')
    expect(tile.locator('.card-body')).not_to_be_visible()
    expect(tile.locator('.card-detail')).not_to_be_visible()
    record=next(c for c in state(page)['cards'] if c['title']==title)
    assert record['status']=='todo' and record.get('execution') is None
    assert record['modelSelection']=={'provider':provider,'model':model,'reasoningEffort':effort}
    assert record.get('description','')=='' and record.get('executionPrompt','')==prompt
    if checklist:assert record['checklist']==[{'text':text,'done':False} for text in CHECK_TEXTS]
    if legacy_description is not None or legacy_priority is not None:
        # Simulate old retained storage fields via the actual authenticated
        # owner API. The new UI neither renders nor writes these fields.
        history_seed={'version':record['version']}
        if legacy_description is not None:history_seed['description']=legacy_description
        if legacy_priority is not None:history_seed['priority']=legacy_priority
        snapshots=[]
        def seed_sync(response):
            if is_board_state(response.request) and response.status==200:snapshots.append(response)
        page.on('response',seed_sync)
        try:
            seeded=api_write(page,record,'',history_seed,'PATCH')
            assert seeded['status']==200,seeded
            record=card_of(page,title)
            if legacy_description is not None:assert record['description']==legacy_description
            if legacy_priority is not None:assert record['priority']==legacy_priority
            assert record['status']=='todo' and record['execution'] is None
            deadline=time.monotonic()+15
            confirmed=False
            while time.monotonic()<deadline:
                while snapshots:
                    snapshot=snapshots.pop(0).json()
                    if any(c['id']==record['id'] and c['version']>=record['version'] for c in snapshot.get('cards',[])):
                        confirmed=True;break
                if confirmed:break
                page.wait_for_timeout(100)
            assert confirmed,'Hidden legacy metadata did not automatically reconcile to the real owner update'
            page.wait_for_timeout(90)
        finally:page.remove_listener('response',seed_sync)
        expect(board.locator('#new')).to_be_enabled()
    return record

def expected_summary(title,prompt):
    return '\n'.join(['## Local fixture delivered '+hashlib.sha256(prompt.encode()).hexdigest()[:12]+'.',
      *['', '**Verified result** and *important note* with `fixture()` inline code.', '', '- First item', '- Second item', '', '1. Ordered item', '2. Another ordered item', '', '> Fixture quote', '', '```text', 'fixture code line', '```', '', '| Field | Value |', '| --- | --- |', '| Fixture | Passed |', '', '[C:\\Studio\\Fixture\\handoff.txt](file:///C:/Studio/Fixture/handoff.txt)', '', '[Safe docs](https://example.invalid/studio-docs)', '', '[Unsafe javascript](javascript:window.__studioMarkdownExecuted=true)', '', '[Relative file](./handoff.txt)', '', '![Remote fixture image](https://example.invalid/remote-fixture.png)', '', '<img src="https://example.invalid/unsafe-fixture.png" onerror="window.__studioMarkdownExecuted=true">', '', '<script>window.__studioMarkdownExecuted=true</script>']])


def close_detail(board):
    if board.locator('#detail').is_visible():
        expect(board.locator('#detail-close')).to_be_enabled()
        board.locator('#detail-close').click()
        expect(board.locator('#detail')).not_to_be_visible()

def task_card(board,title):
    return board.locator('article.card').filter(has=board.get_by_role('button',name=title,exact=True))

def empty_geometry(board):
    return board.locator('.lane-empty:not([hidden])').evaluate_all('''els=>els.map(el=>{
      const rect=el.getBoundingClientRect(),cta=el.querySelector('button'),button=cta?.getBoundingClientRect();
      return {lane:el.closest('.lane').dataset.status,height:rect.height,dashed:getComputedStyle(el).borderTopStyle,
        cta:button?{height:button.height,inside:button.top>=rect.top&&button.bottom<=rect.bottom}:null};
    })''')

def lane_fill(board):
    metrics=board.locator('.lanes').evaluate('''el=>{
      const doc=el.ownerDocument,win=doc.defaultView,r=e=>e.getBoundingClientRect().toJSON();
      return {viewport:{width:win.innerWidth,height:win.innerHeight},board:r(el),
        documentHeight:doc.documentElement.scrollHeight,docScrollY:win.scrollY,
        lanes:[...el.querySelectorAll('.lane')].map(lane=>({box:r(lane),head:r(lane.querySelector('.lane-head'))}))};
    }''')
    h=metrics['viewport']['height']
    assert len(metrics['lanes'])==4,metrics
    assert metrics['board']['bottom']>=h-24 and metrics['board']['bottom']<=h+2,metrics
    assert metrics['board']['height']>=h*0.72,metrics
    for lane in metrics['lanes']:
        assert lane['box']['bottom']>=metrics['board']['bottom']-24 and lane['box']['height']>=metrics['board']['height']-24,metrics
    assert metrics['documentHeight']<=h+2 and metrics['docScrollY']==0,metrics
    return metrics

def empty_baselines(board,page):
    original=page.viewport_size
    result={}
    try:
        for width,height in [(original['width'],original['height']),(760,700),(620,640)]:
            page.set_viewport_size({'width':width,'height':height})
            expect(board.locator('.lane-empty:not([hidden])')).to_have_count(4)
            fill=lane_fill(board)
            panel=fill['viewport']
            print(f'PASS: actual {panel["width"]}x{panel["height"]} DSH viewport, all four lanes fill remaining height without page scroll.',flush=True)
            rows=empty_geometry(board)
            assert {r['lane'] for r in rows}=={'todo','doing','review','done'},rows
            assert all(abs(r['height']-42)<=1 and r['dashed']=='dashed' for r in rows),rows
            todo=next(r for r in rows if r['lane']=='todo')
            assert todo['cta'] and todo['cta']['inside'] and todo['cta']['height']>0,todo
            result[width]={'todo':todo,'rows':rows,'panelWidth':board.locator('body').evaluate('el=>el.ownerDocument.defaultView.innerWidth')}
        assert result[760]['panelWidth']<result[original['width']]['panelWidth'],result
    finally:
        page.set_viewport_size(original)
    return result

def is_watch_request(req):
    try:return req.method=='GET' and urlsplit(req.url).path==API+'/watch' and urlsplit(req.frame.url).path.startswith('/studio-taskboard')
    except Exception:return False

def create_external_cards(page,workspace,titles):
    rows=page.evaluate('''async ({workspace,titles})=>await Promise.all(titles.map(async title=>{
      const r=await fetch('/studio-taskboard-api/cards?workspace='+encodeURIComponent(workspace),{
        method:'POST',headers:{'Content-Type':'application/json','X-Board-Request':'local'},
        body:JSON.stringify({title,executionPrompt:'External fixture only; never execute.'})});
      return {status:r.status,body:await r.json()};
    }))''',{'workspace':workspace,'titles':titles})
    assert all(r['status']==201 for r in rows),rows
    return [r['body'] for r in rows]

def change_external_cards(page,cards,method='PATCH',changes=None):
    rows=page.evaluate('''async ({cards,method,changes})=>await Promise.all(cards.map(async c=>{
      const r=await fetch('/studio-taskboard-api/cards/'+c.id+'?workspace='+encodeURIComponent(c.workspaceId),{
        method,headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify({version:c.version,...changes})});
      return {status:r.status,body:await r.json()};
    }))''',{'cards':cards,'method':method,'changes':changes or {}})
    assert all(r['status']==200 for r in rows),rows
    return [r['body'] for r in rows]

def watch_read(page):
    return page.evaluate(r'''async()=>{
      const w=window.__nativeBoardWatchProbe;
      for(;;){
        const ix=w.buffer.indexOf('\n\n');
        if(ix>=0){
          const raw=w.buffer.slice(0,ix);w.buffer=w.buffer.slice(ix+2);
          const line=raw.split('\n').find(x=>x.startsWith('data:'));
          if(line){let data=line.slice(5).trim();try{data=JSON.parse(data);}catch{}return {raw,data};}
          continue;
        }
        const value=await w.reader.read();if(value.done)throw Error('Watch ended before notification');
        w.buffer+=w.decoder.decode(value.value,{stream:true}).replace(/\r\n/g,'\n');
      }
    }''')

def scroll_geometry(board,positions=None):
    return board.locator('.lanes').evaluate('''(el,positions)=>{
      const get=id=>el.querySelector('.lane[data-status="'+id+'"]');
      const rows=()=>['todo','doing'].map(id=>{
        const lane=get(id),cards=lane.querySelector('.cards'),head=lane.querySelector('.lane-head');
        return {id,scrollTop:cards.scrollTop,scrollHeight:cards.scrollHeight,clientHeight:cards.clientHeight,headTop:head.getBoundingClientRect().top,overflow:getComputedStyle(cards).overflowY};
      });
      const before=rows();
      if(positions)positions.forEach((top,i)=>get(['todo','doing'][i]).querySelector('.cards').scrollTop=top);
      return {before,after:rows(),docScroll:el.ownerDocument.defaultView.scrollY};
    }''',positions)

def external_live_acceptance(browser,board,page,origin,log,watch_responses):
    initial_calls=read_calls(log)
    assert not board.locator('#refresh,#sync-indicator').count()
    assert watch_responses,'Official iframe never connected to the watch stream'
    first_watch=watch_responses[0]
    assert first_watch.status==200 and 'text/event-stream' in first_watch.headers.get('content-type',''),first_watch.status
    assert first_watch.request.headers.get('x-board-watch')=='local'
    # Missing watch marker and unauthenticated requests must not get a stream.
    denied=page.request.get(origin+API+'/watch',timeout=3500)
    assert denied.status in (400,401,403),denied.status
    guest=browser.new_context()
    try:
        denied=guest.request.get(origin+API+'/watch',headers={'X-Board-Watch':'local'},timeout=3500)
        assert denied.status in (400,401,403),denied.status
    finally:guest.close()
    ws=state(page)['workspaces'][0]['id']
    nonce=uuid.uuid4().hex[:5]
    first_title='Live external '+nonce
    all_created=[]
    # Read an actual authenticated same-origin stream directly as well as
    # observing the iframe's real watch connection. A notification follows a
    # real commit; a GET fallback alone cannot pass this proof.
    probe=page.evaluate('''async()=>{
      const ctl=new AbortController(), timer=setTimeout(()=>ctl.abort(),15000);
      const response=await fetch('/studio-taskboard-api/watch',{headers:{'X-Board-Watch':'local'},signal:ctl.signal});
      window.__nativeBoardWatchProbe={ctl,timer,reader:response.body.getReader(),buffer:'',decoder:new TextDecoder()};
      return {status:response.status,type:response.headers.get('content-type')};
    }''')
    assert probe['status']==200 and 'text/event-stream' in probe['type'],probe
    try:
        initial_event=watch_read(page)
        new=create_external_cards(page,ws,[first_title])[0];all_created.append(new)
        changed_event=watch_read(page)
        assert initial_event['data']=='change' and changed_event['data']=='change',(initial_event,changed_event)
        expect(task_card(board,first_title)).to_be_visible(timeout=15000)
        new=change_external_cards(page,[new],changes={'status':'doing'})[0]
        expect(board.locator('.lane[data-status="doing"] article[data-id="'+new['id']+'"]')).to_be_visible(timeout=15000)
    finally:
        page.evaluate('()=>{const w=window.__nativeBoardWatchProbe;if(w){clearTimeout(w.timer);w.ctl.abort();delete window.__nativeBoardWatchProbe;}}')
    print('PASS: actual authenticated iframe watch and independent SSE read deliver changed notification after real owner commit; unauthenticated/missing-marker watch rejected, external create + status move visible automatically.',flush=True)
    # Simulate failure only of iframe state GETs, not the actual owner write.
    # Leave stale cards visible and block new writes until automatic recovery.
    def offline(route):
        if is_board_state(route.request):route.abort('failed')
        else:route.fallback()
    page.route('**/studio-taskboard-api/state**',offline)
    recovered_title=first_title+' recovered'
    try:
        with page.expect_request(is_board_state,timeout=12000) as failed:
            new=change_external_cards(page,[new],changes={'title':recovered_title})[0]
        expect(board.locator('#page-error')).to_be_visible(timeout=15000)
        expect(task_card(board,first_title)).to_be_visible()
        expect(board.locator('#new')).to_be_disabled()
    finally:page.unroute('**/studio-taskboard-api/state**',offline)
    expect(task_card(board,recovered_title)).to_be_visible(timeout=20000)
    expect(board.locator('#new')).to_be_enabled(timeout=20000)
    expect(board.locator('#page-error')).not_to_be_visible()
    print('PASS: real state GET transport failure leaves last confirmed card, freezes writes, and automatically reconnects to actual changed server state.',flush=True)
    # Actual server-backed overflow cards, no sessions/models: independent
    # vertical column scrolling, fixed lane headers, and preserved positions
    # and expansion under external automatic reconciliation.
    original=page.viewport_size
    try:
        page.set_viewport_size({'width':original['width'],'height':640})
        todo=create_external_cards(page,ws,[f'Auto scroll todo {nonce} {i}' for i in range(16)])
        doing=create_external_cards(page,ws,[f'Auto scroll doing {nonce} {i}' for i in range(16)])
        all_created.extend(todo+doing)
        doing=change_external_cards(page,doing,changes={'status':'doing'})
        expect(board.locator('.lane[data-status="todo"] article.card')).to_have_count(16,timeout=20000)
        expect(board.locator('.lane[data-status="doing"] article.card')).to_have_count(17,timeout=20000)
        lane_fill(board)
        sample=doing[-1]
        tile=expand(board,sample['title'])
        metrics=scroll_geometry(board,[100,60])
        for i,row in enumerate(metrics['after']):
            assert row['scrollHeight']>row['clientHeight']+60 and row['overflow'] in ('auto','scroll'),metrics
            assert abs(row['scrollTop']-[100,60][i])<=2,metrics
            assert abs(row['headTop']-metrics['before'][i]['headTop'])<=1,metrics
        assert metrics['docScroll']==0,metrics
        sample=change_external_cards(page,[sample],changes={'executionPrompt':'Observed remote scroll edit.'})[0]
        expect(tile.locator('.card-prompt')).to_contain_text('Observed remote scroll edit.',timeout=15000)
        assert_expanded(board,tile)
        updated=scroll_geometry(board)
        for i,row in enumerate(updated['after']):
            assert abs(row['scrollTop']-metrics['after'][i]['scrollTop'])<=2,updated
            assert abs(row['headTop']-metrics['after'][i]['headTop'])<=1,updated
        # Edit an existing card during an unrelated real owner mutation;
        # automated updates must not lose the unsaved form value or its focus.
        edit(board,sample['title'])
        draft='Local unsaved editor text across live updates.'
        board.locator('#execution-prompt').fill(draft)
        remote=change_external_cards(page,[todo[-1]],changes={'title':todo[-1]['title']+' remote'})[0]
        # Modal makes underlying board controls inert to accessibility queries;
        # inspect the real underlying card node directly by its stable ID.
        expect(board.locator('article[data-id="'+remote['id']+'"] .card-title-text')).to_have_text(remote['title'],timeout=15000)
        expect(board.locator('#editor')).to_be_visible()
        expect(board.locator('#execution-prompt')).to_have_value(draft)
        save_edit(board,page)
        saved=card_of(page,sample['title'])
        assert saved['executionPrompt']==draft and saved['execution'] is None
        close_detail(board)
        print('PASS: real overflowing lanes scroll independently, fixed headers, auto remote reconciliation preserves scroll/expansion; unsaved editor survives unrelated push and saves exact draft.',flush=True)
    finally:
        page.set_viewport_size(original)
        ids={c['id'] for c in all_created}
        existing=[c for c in state(page)['cards'] if c['id'] in ids]
        # These are intentionally synthetic manual status fixtures, not
        # executions. v1.0.17 refuses deletion while legacy doing is unresolved.
        # Explicitly return them to todo before fixture-only cleanup.
        unsettled=[c for c in existing if c['status']=='doing' and not c.get('execution')]
        if unsettled:change_external_cards(page,unsettled,changes={'status':'todo'})
        existing=[c for c in state(page)['cards'] if c['id'] in ids]
        if existing:change_external_cards(page,existing,method='DELETE',changes={'deleteSession':False})
        expect(board.locator('article.card')).to_have_count(0,timeout=20000)
    # Separate real same-owner browser tab blocks only the watch transport.
    # Ordinary authenticated GETs still reach the official host and must
    # display external changes without a user refresh.
    fallback=page.context.new_page()
    try:
        autos=[]
        fallback.on('response',lambda r:autos.append(r.status) if is_board_state(r.request) else None)
        fallback.route('**/studio-taskboard-api/watch**',lambda route:route.abort('failed'))
        fallback.goto(origin,wait_until='domcontentloaded')
        launcher=fallback.get_by_role('button',name='任务看板',exact=True)
        expect(launcher).to_be_visible(timeout=25000)
        util.dismiss_notices(fallback);launcher.click()
        fallback_board=fallback.frame_locator('iframe[title="任务看板内容"]')
        expect(fallback_board.locator('#new')).to_be_enabled(timeout=20000)
        fallback_title='Polling fallback '+nonce
        c=create_external_cards(page,ws,[fallback_title])[0]
        try:
            expect(task_card(fallback_board,fallback_title)).to_be_visible(timeout=20000)
            assert 200 in autos,autos
            assert not fallback_board.locator('#refresh,#sync-indicator').count()
        finally:change_external_cards(page,[c],method='DELETE')
        expect(task_card(fallback_board,fallback_title)).to_have_count(0,timeout=20000)
    finally:fallback.close()
    expect(board.locator('article.card')).to_have_count(0,timeout=20000)
    assert read_calls(log)==initial_calls,'Automatic reads or external test card changes invoked a provider'
    print('PASS: actual official second tab with watch transport blocked automatically falls back to authenticated GET and reflects external create/delete; no model requests.',flush=True)

def compact_card_geometry(board,page,record,baselines):
    original=page.viewport_size
    tile=task_card(board,record['title'])
    # Test actual page geometry, not screenshots or inferred CSS values.
    # Temporarily stress text layout in the disposable DOM and restore it
    # synchronously; no card/DB edit and no additional provider requests.
    probe='''card=>{
      const t=card.querySelector('.card-title-text'), p=card.querySelector('.card-project > span'),
        project=card.querySelector('.card-project'), arrow=card.querySelector('.card-chevron'),
        header=card.querySelector('.card-header');
      const r=e=>{const b=e.getBoundingClientRect(); return {left:b.left,right:b.right,height:b.height,top:b.top,bottom:b.bottom,midY:(b.top+b.bottom)/2};};
      const clipping=e=>{const css=getComputedStyle(e);return {width:e.clientWidth,scroll:e.scrollWidth,whiteSpace:css.whiteSpace,overflow:css.textOverflow};};
      const geometry=()=>({card:r(card),header:r(header),title:r(t),project:r(project),projectText:r(p),arrow:r(arrow),
        titleClip:clipping(t),projectClip:clipping(p)});
      const standard=geometry(), savedTitle=t.textContent,savedProject=p.textContent;
      let stressed;
      try {
        t.textContent='Very long synthetic task title '.repeat(40);
        p.textContent='Very long synthetic project name '.repeat(40);
        stressed=geometry();
      } finally {t.textContent=savedTitle;p.textContent=savedProject;}
      return {standard,stressed};
    }'''
    def verify_box(g):
        assert abs(g['card']['height']-42)<=1,g
        assert abs(g['title']['midY']-g['projectText']['midY'])<=2,g
        assert g['title']['left']>=g['card']['left'] and g['title']['right']<=g['project']['left']+1,g
        assert g['project']['right']<=g['arrow']['left']+1 and g['arrow']['right']<=g['card']['right']+1,g
        assert g['arrow']['right']>=g['card']['right']-18,g
        assert g['titleClip']['width']>0 and g['projectClip']['width']>0,g
    try:
        for width in [original['width'],760]:
            page.set_viewport_size({'width':width,'height':original['height']})
            assert_collapsed(board,tile)
            expect(board.locator('.lane-empty:not([hidden])')).to_have_count(3)
            metrics=tile.evaluate(probe)
            verify_box(metrics['standard']);verify_box(metrics['stressed'])
            for label in ['titleClip','projectClip']:
                clip=metrics['stressed'][label]
                assert clip['whiteSpace']=='nowrap' and clip['overflow']=='ellipsis' and clip['scroll']>clip['width'],metrics
            rows=empty_geometry(board)
            assert all(abs(row['height']-metrics['standard']['card']['height'])<=1 and row['dashed']=='dashed' for row in rows),rows
            assert abs(baselines[width]['todo']['height']-metrics['standard']['card']['height'])<=1
            panel=board.locator('body').evaluate('el=>el.ownerDocument.defaultView.innerWidth')
            print(f'PASS: actual {panel}px DSH panel, collapsed card / all dashed empty lanes incl. todo CTA = {metrics["standard"]["card"]["height"]:.0f}px; title left, project right, chevron far right; both long labels ellipsize.',flush=True)
    finally:
        page.set_viewport_size(original)

def assert_no_card_execute(tile):
    assert not tile.locator('[data-priority],.card-meta .pill').count(),'Legacy priority label rendered on card'
    assert not tile.locator('.execute-action').count(),'Board card still contains an execution shortcut'
    for label in ['开始执行','重试执行','恢复核验','填写修改意见']:
        assert not tile.get_by_role('button',name=re.compile('^'+label+'(?:：|$)')).count(),f'Unexpected card action: {label}'

def assert_collapsed(board,tile):
    assert_no_card_execute(tile)
    expect(tile).to_have_attribute('data-expanded','false')
    expect(tile.locator('.card-title')).to_have_attribute('aria-expanded','false')
    assert tile.locator('.card-title').get_attribute('aria-controls')==tile.locator('.card-body').get_attribute('id')
    expect(tile.locator('.card-title')).to_be_visible()
    expect(tile.locator('.card-project')).to_be_visible()
    expect(tile.locator('.card-body')).not_to_be_visible()
    expect(tile.locator('.card-detail')).not_to_be_visible()
    expect(tile.locator('.card-meta')).not_to_be_visible()
    expect(tile.locator('.model-label')).not_to_be_visible()
    assert not tile.locator('.card-desc').count(),'Removed legacy description DOM still exists'
    expect(tile.locator('.card-actions')).not_to_be_visible()
    expect(board.locator('#detail')).not_to_be_visible()
    expect(board.locator('#editor')).not_to_be_visible()

def assert_expanded(board,tile):
    assert_no_card_execute(tile)
    expect(tile).to_have_attribute('data-expanded','true')
    expect(tile.locator('.card-title')).to_have_attribute('aria-expanded','true')
    expect(tile.locator('.card-body')).to_be_visible()
    expect(tile.locator('.card-detail')).to_be_visible()
    expect(board.locator('#detail')).not_to_be_visible()
    expect(board.locator('#editor')).not_to_be_visible()

def expand(board,title):
    tile=task_card(board,title)
    if tile.get_attribute('data-expanded')!='true':tile.locator('.card-title').click()
    assert_expanded(board,tile)
    return tile

def detail(board,title):
    # A title/body click is only an expand/collapse gesture; to enter the
    # ordinary detail use the explicit expanded-card action, never title.
    close_detail(board)
    tile=expand(board,title)
    tile.get_by_role('button',name='查看详情：'+title,exact=True).click()
    expect(board.locator('#detail')).to_be_visible()
    expect(board.locator('#detail-title')).to_have_text(title)
    assert not board.locator('#detail-description').count(),'Removed detail description still exists'
    assert 'HISTORICAL-DESCRIPTION-NEVER-SENT' not in board.locator('#detail').inner_text()
    expect(board.locator('#editor')).not_to_be_visible()
    expect(board.locator('#detail .detail-status')).to_be_visible()
    expect(board.locator('#detail-meta .pill')).to_have_count(1)
    assert board.locator('#detail-meta .pill').get_attribute('class').find('detail-status')>=0
    assert not board.locator('#detail').get_by_role('heading',name='任务流转',exact=True).count()
    for selector in ['#detail-stages','#detail-transition-actions','#detail-phase','#detail-cancel-execution']:
        assert not board.locator(selector).count(),f'Removed detail task-flow control still exists: {selector}'
    return board.locator('#detail')

def open_detail_execute(board,title,label='开始执行'):
    detail(board,title)
    action=board.locator('#detail-execute')
    expect(action).to_be_visible()
    expect(action).to_have_text(label)
    action.click()
    expect(board.locator('#detail')).to_be_visible()

def expansion_acceptance(board,page,record,log):
    title=record['title'];tile=task_card(board,title)
    calls=read_calls(log)
    writes=[]
    def capture(request):
        if '/studio-taskboard-api/' in request.url and request.method!='GET':
            writes.append((request.method,request.url.split('/studio-taskboard-api/')[1].split('?')[0]))
    page.on('request',capture)
    try:
        assert_collapsed(board,tile)
        # Click a non-button part of the collapsed card: reveal body and
        # actions, not a modal. Click the read-only model label to collapse.
        tile.locator('.card-project').click()
        assert_expanded(board,tile)
        assert not tile.locator('.card-desc').count()
        assert 'HISTORICAL-DESCRIPTION-NEVER-SENT' not in tile.inner_text()
        expect(tile.locator('.card-meta')).to_be_visible()
        expect(tile.locator('.model-label')).to_be_visible()
        tile.locator('.model-label').click()
        assert_collapsed(board,tile)
        # Native button keyboard semantics are preserved through each rerender.
        tile.locator('.card-title').focus()
        tile.locator('.card-title').press('Enter')
        assert_expanded(board,tile)
        expect(tile.locator('.card-title')).to_be_focused()
        tile.locator('.card-title').press('Space')
        assert_collapsed(board,tile)
        expect(tile.locator('.card-title')).to_be_focused()
        tile.locator('.card-title').click()
        assert_expanded(board,tile)
        expect(board.locator('#new')).to_be_enabled()
        assert_expanded(board,tile)
        # Filtering out the card and back must not lose its retained expansion.
        # Search must not match the retained legacy description.
        placeholder=board.locator('#search').get_attribute('placeholder')
        assert '标题' in placeholder and 'Prompt' in placeholder and '描述' not in placeholder and '说明' not in placeholder,placeholder
        board.locator('#search').fill('HISTORICAL-DESCRIPTION-NEVER-SENT')
        expect(tile).to_have_count(0)
        board.locator('#search').fill('')
        assert_expanded(board,tile)
        # Only the explicit button now opens task detail.
        detail(board,title)
        expect(board.locator('#detail .detail-status')).to_have_text('待办')
        check_items(board,[False,False],editable=False)
        expect(board.locator('#detail-execute')).to_have_text('开始执行')
        expect(board.locator('#detail-execute')).to_be_visible()
        expect(board.locator('#feedback-approve')).not_to_be_visible()
        expect(board.locator('#detail-prompt')).to_be_visible()
        assert not board.locator('#detail-description').count()
        assert not board.locator('#intervention-required').count()
        close_detail(board)
        assert_expanded(board,tile)
        current=card_of(page,title)
        assert current['version']==record['version'] and current['execution'] is None and current['status']=='todo'
        assert current['description']==record['description']
        assert not writes,writes
        assert read_calls(log)==calls,'Expansion/collapse produced a model request'
    finally:page.remove_listener('request',capture)

def edit(board,title):
    detail(board,title)
    board.locator('#detail-edit').click()
    expect(board.locator('#editor')).to_be_visible()
    assert not board.locator('#description,#priority,#priority-filter').count()
    assert not board.locator('#checklist input[type=checkbox]').count(),'Removed editor checkbox still exists'
    assert 'HISTORICAL-DESCRIPTION-NEVER-SENT' not in board.locator('#editor').inner_text()
    expect(board.locator('#status')).to_be_disabled()
    assert not board.locator('#compose').count(),'Editor still offers an execution action'

def save_edit(board,page):
    with page.expect_request(lambda req:req.method=='PATCH' and '/studio-taskboard-api/cards/' in req.url) as request:
        board.locator('#save').click()
    payload=request.value.post_data_json
    assert 'description' not in payload and 'status' not in payload and 'priority' not in payload,payload
    expect(board.locator('#editor')).not_to_be_visible()
    return payload

def board_action(board,title,selector=None,label=None):
    close_detail(board)
    tile=expand(board,title)
    action=tile.locator(selector) if selector else tile.get_by_role('button',name=label+'：'+title,exact=True)
    expect(action).to_be_visible()
    action.click()

def start(board,title,label='开始执行'):
    open_detail_execute(board,title,label)
    close_detail(board)

def no_review_shortcuts(board,title):
    tile=expand(board,title)
    assert not tile.locator('.rework-action,.execute-action').count()
    assert not tile.get_by_role('button',name='人工验收：'+title,exact=True).count()
    assert not tile.get_by_role('button',name='退回返工：'+title,exact=True).count()
    return tile

def check_items(board,selected,editable=True,texts=CHECK_TEXTS):
    items=board.locator('#detail-checklist input[type=checkbox]')
    assert len(selected)==len(texts)
    expect(items).to_have_count(len(texts))
    expect(board.locator('#detail-check-wrap')).to_be_visible()
    for i,text in enumerate(texts):
        expect(board.locator('#detail-checklist').get_by_role('checkbox',name=text,exact=True)).to_be_visible()
        check=items.nth(i)
        if selected[i]:expect(check).to_be_checked()
        else:expect(check).not_to_be_checked()
        if editable:expect(check).to_be_enabled()
        else:expect(check).to_be_disabled()
    expect(board.locator('#detail-check-count')).to_have_text(f'已核对 {sum(selected)}/{len(selected)} 项')
    # Checklist belongs after the actual responses and before feedback and
    # approval, not to the hidden editor or the former task-content section.
    assert board.locator('#detail').evaluate('''el=>{
      const m=el.querySelector('#detail-messages'),c=el.querySelector('#detail-check-wrap'),f=el.querySelector('#feedback-form'),a=el.querySelector('#feedback-approve');
      return Boolean(m.compareDocumentPosition(c)&Node.DOCUMENT_POSITION_FOLLOWING) &&
        Boolean(c.compareDocumentPosition(f)&Node.DOCUMENT_POSITION_FOLLOWING) &&
        Boolean(c.compareDocumentPosition(a)&Node.DOCUMENT_POSITION_FOLLOWING);
    }''')
    return items

def assert_review_api_order(board,page,distinct=False):
    ordered=[c for c in state(page)['cards'] if c['status']=='review']
    if distinct:
        assert {c['priority'] for c in ordered}=={'low','normal','high'},ordered
    ids=[c['id'] for c in ordered]
    actual=board.locator('.lane[data-status="review"] article.card').evaluate_all('nodes=>nodes.map(el=>el.dataset.id)')
    assert actual==ids,(actual,ids)
    assert not board.locator('#priority,#priority-filter,[data-priority]').count()
    return ids

def checklist_patch(board,page,card,index,expected_status):
    # Use the real visible checkbox and inspect the actual owner HTTP
    # response/request. These are not editor form changes or mock responses.
    item=board.locator('#detail-checklist input[type=checkbox]').nth(index)
    with page.expect_response(lambda r:r.request.method=='PATCH' and ('/studio-taskboard-api/cards/'+card['id']) in r.url) as result:
        item.click()
    response=result.value
    assert response.status==expected_status,(response.status,response.text())
    payload=response.request.post_data_json
    expected=[dict(row) for row in card['checklist']]
    expected[index]['done']=not expected[index]['done']
    assert payload=={'version':card['version'],'checklist':expected},payload
    return expected

def review_checklist_acceptance(board,page,record,log):
    title=record['title'];before=read_calls(log)
    check_items(board,[False,False])
    expect(board.locator('#feedback-approve')).to_be_disabled()
    expect(board.locator('#editor')).not_to_be_visible()
    rejected=api_write(page,record,'',{'version':record['version'],'status':'done'},'PATCH')
    assert rejected['status']==409,rejected
    partial_expected=checklist_patch(board,page,record,0,200)
    partial=await_field(page,title,lambda c:c['checklist']==partial_expected)
    assert partial['status']=='review' and partial['execution']==record['execution'] and partial['sessionId']==record['sessionId']
    check_items(board,[True,False])
    expect(board.locator('#feedback-approve')).to_be_disabled()
    # Refresh/reopen from the actual board, not just local checkbox state.
    close_detail(board)
    expect(board.locator('#new')).to_be_enabled()
    detail(board,title)
    check_items(board,[True,False])
    # A different authorized owner client advances the card version, while
    # this detail still holds its old snapshot. The next genuine checkbox
    # action must get an actual 409, roll back and display current persisted
    # state. It may not report success or overwrite the remote edit.
    stale=card_of(page,title)
    stable_order=assert_review_api_order(board,page)
    assert stale['priority']=='low'
    draft='Unsent test feedback survives stale checkbox conflict.'
    board.locator('#detail-feedback').fill(draft)
    expect(board.locator('#new')).to_be_enabled()
    expect(board.locator('#detail-feedback')).to_have_value(draft)
    # A 1.5s automatic GET must not race this test's concurrency setup.
    # Intercept the actual outbound checkbox PATCH, execute a second real
    # authenticated owner PATCH at the same URL, then continue the original
    # unchanged request to the real host (which now must return real 409).
    concurrent=[]
    pattern='**/studio-taskboard-api/cards/'+stale['id']+'?workspace=**'
    def concurrent_owner(route):
        if route.request.method!='PATCH':
            route.fallback();return
        version=route.request.post_data_json['version']
        changed=route.fetch(post_data={'version':version,'priority':'high'})
        concurrent.append((changed.status,version))
        route.continue_()
    page.route(pattern,concurrent_owner,times=1)
    try:
        checklist_patch(board,page,stale,1,409)
    finally:page.unroute(pattern,concurrent_owner)
    assert concurrent==[(200,stale['version'])],concurrent
    current=card_of(page,title)
    assert current['version']==stale['version']+1 and current['checklist']==partial_expected
    assert current['priority']=='high'
    check_items(board,[True,False])
    expect(board.locator('#feedback-approve')).to_be_disabled()
    expect(board.locator('#detail-error')).to_be_visible()
    expect(board.locator('#detail-feedback')).to_have_value(draft)
    board.locator('#detail-feedback').fill('')
    conflicted=card_of(page,title)
    assert conflicted['version']==current['version'] and conflicted['checklist']==partial_expected and conflicted['priority']=='high'
    assert assert_review_api_order(board,page)==stable_order,'Hidden priority affected board order'
    expect(board.locator('#detail-meta .pill')).to_have_count(1)
    fulfilled_expected=checklist_patch(board,page,current,1,200)
    fulfilled=await_field(page,title,lambda c:c['checklist']==fulfilled_expected)
    check_items(board,[True,True])
    expect(board.locator('#feedback-approve')).to_be_enabled()
    # Reversible true checkbox: uncheck a persisted item immediately gates
    # approval again, then recheck before explicit final approval.
    unchecked_expected=checklist_patch(board,page,fulfilled,1,200)
    unchecked=await_field(page,title,lambda c:c['checklist']==unchecked_expected)
    check_items(board,[True,False])
    expect(board.locator('#feedback-approve')).to_be_disabled()
    rechecked_expected=checklist_patch(board,page,unchecked,1,200)
    fulfilled=await_field(page,title,lambda c:c['checklist']==rechecked_expected)
    check_items(board,[True,True])
    expect(board.locator('#feedback-approve')).to_be_enabled()
    assert fulfilled['status']=='review' and fulfilled['execution']==record['execution'] and fulfilled['handoffs']==record['handoffs']
    assert read_calls(log)==before,'Checklist interaction dispatched a provider request'
    print('PASS: actual review detail inline checkbox PATCHes partial/full; incomplete approval blocked, refresh persists partial, real stale-version 409 rolls back and retains concurrent owner edit, all checked enables approval; zero provider calls.',flush=True)
    return fulfilled

def edit_verified_checklist(board,page,card,log):
    # Existing checked rows have no editable checkbox; their confirmed done
    # bit must follow the text row even when edited. A new text row starts
    # unchecked, which immediately blocks approval until reviewed.
    before=read_calls(log)
    title=card['title']
    edit(board,title)
    rows=board.locator('#checklist .check-row')
    expect(rows).to_have_count(2)
    for index,text in enumerate(CHECK_TEXTS):
        row=rows.nth(index)
        expect(row).to_have_attribute('data-done','true')
        expect(row.locator('input[type=text]')).to_have_value(text)
        expect(row.get_by_role('button',name='移除检查项')).to_be_visible()
    assert not board.locator('#checklist input[type=checkbox]').count()
    rows.first.locator('input[type=text]').fill(EDITED_CHECK_TEXTS[0])
    expect(rows.first).to_have_attribute('data-done','true')
    board.locator('#add-check').click()
    rows.last.locator('input[type=text]').fill(EDITED_CHECK_TEXTS[2])
    expect(rows.last).to_have_attribute('data-done','false')
    expect(board.locator('#check-count')).to_have_text('3 项')
    # Test editor Delete with one temporary unchecked row; nothing is written.
    board.locator('#add-check').click()
    rows.last.locator('input[type=text]').fill('Temporary item to remove')
    rows.last.get_by_role('button',name='移除检查项').click()
    expect(rows).to_have_count(3)
    expected=[{'text':text,'done':flag} for text,flag in zip(EDITED_CHECK_TEXTS,[True,True,False])]
    payload=save_edit(board,page)
    assert payload['checklist']==expected,payload
    edited=await_field(page,title,lambda c:c['checklist']==expected)
    assert edited['priority']==card['priority'] and edited['execution']==card['execution'] and edited['status']=='review'
    check_items(board,[True,True,False],texts=EDITED_CHECK_TEXTS)
    expect(board.locator('#feedback-approve')).to_be_disabled()
    complete_expected=checklist_patch(board,page,edited,2,200)
    result=await_field(page,title,lambda c:c['checklist']==complete_expected)
    check_items(board,[True,True,True],texts=EDITED_CHECK_TEXTS)
    expect(board.locator('#feedback-approve')).to_be_enabled()
    assert read_calls(log)==before
    print('PASS: editor checklist has only text/delete, existing verified rows retain done on text edit, new row defaults false, only review checkbox can complete it; legacy priority stays unchanged and no model calls.',flush=True)
    return result

def approve(board,title,already_open=False):
    if not already_open:
        no_review_shortcuts(board,title)
        detail(board,title)
    action=board.locator('#feedback-approve')
    expect(action).to_be_visible()
    action.click()
    expect(board.locator('#confirm-yes')).to_be_visible()
    board.locator('#confirm-yes').click()
    close_detail(board)

def card_of(page,title):
    return next(c for c in state(page)['cards'] if c['title']==title)

def await_field(page,title,predicate,timeout=15000):
    until=time.monotonic()+timeout/1000
    while time.monotonic()<until:
        c=card_of(page,title)
        if predicate(c):return c
        page.wait_for_timeout(150)
    raise AssertionError(f'Expected field update for {title}: {card_of(page,title)}')

def assert_handoff(board,page,record,expected):
    title=record['title'];attempt=record['execution']['id']
    detail(board,title)
    want=expected_summary(title,expected)
    c=await_field(page,title,lambda c:any(x.get('attemptId')==attempt for x in c.get('handoffs',[])))
    actual=next(x for x in c['handoffs'] if x['attemptId']==attempt)
    expect(board.locator('#detail .detail-status')).to_have_text({'todo':'待办','doing':'进行中','review':'待验收','done':'已完成'}[c['status']],timeout=15000)
    if c['status'] in ('review','done'):expect(board.locator('#detail-execute')).not_to_be_visible()
    assert actual['text']==want,(actual,want)
    assert actual['sessionId']==record['sessionId'] and actual['turn']==record['execution']['turn']
    message=board.locator('#detail-messages .chat-message[data-role="assistant"]').filter(has_text=summary_heading(want))
    assert_markdown(message,want)
    assert 'SYNTHETIC TEST REASONING' not in board.locator('#detail-messages').inner_text()
    close_detail(board)
    return c


def acceptance(browser,origin,login,log):
    context=util.context_for(browser,origin)
    page=context.new_page();page.set_default_timeout(12000);faults=[]
    page.on('pageerror',lambda x:faults.append(util.scrub(x)))
    fixture_network=[]
    page.on('request',lambda req:fixture_network.append(req.url) if 'example.invalid' in req.url else None)
    watch_responses=[]
    page.on('response',lambda r:watch_responses.append(r) if is_watch_request(r.request) else None)
    attestations={}
    try:
        page.goto(login,wait_until='domcontentloaded')
        launcher=page.get_by_role('button',name='任务看板',exact=True)
        expect(launcher).to_be_visible(timeout=25000)
        util.dismiss_notices(page)
        # Package identity changed, the panel key and owner API deliberately
        # remain stable for compatibility with the old installed data.
        assert page.evaluate("(name)=>window.__DSH_BOOT__.entries.some(e=>e.id===name)",PACKAGE)
        ready=page.evaluate("async()=>await (await fetch('/dsh-taskboard-package-status')).json()")
        assert ready['ready'] is True,ready
        launcher.click()
        panel=page.locator('[data-taskboard-panel="dsh-taskboard-studio"]')
        expect(panel).to_be_visible()
        board=page.frame_locator('iframe[title="任务看板内容"]')
        expect(board.locator('#new')).to_be_enabled()
        empty_sizes=empty_baselines(board,page)
        # The board can finish initial state before streaming headers arrive.
        deadline=time.monotonic()+12
        while not watch_responses and time.monotonic()<deadline:page.wait_for_timeout(100)
        external_live_acceptance(browser,board,page,origin,log,watch_responses)
        first='Fixture success '+uuid.uuid4().hex[:5]
        before=read_calls(log)
        assert not board.locator('#priority,#priority-filter').count()
        card=create(board,page,first,'fixture-success',checklist=True,legacy_description=LEGACY_DESC,legacy_priority='low')
        assert read_calls(log)==before,'Creating a task issued a model request'
        compact_card_geometry(board,page,card,empty_sizes)
        expansion_acceptance(board,page,card,log)
        print('PASS: card defaults to title/project only; non-button and keyboard toggles never open detail or dispatch; refresh/filter retains expansion, explicit 查看详情 opens read-only detail; no write requests.',flush=True)
        # Artificial same-origin parent source is not the iframe and is ignored.
        page.evaluate("(msg)=>window.postMessage(msg,location.origin)",{'type':'board-execute','workspaceId':card['workspaceId'],'cardId':card['id'],'version':card['version']})
        page.wait_for_timeout(250)
        assert read_calls(log)==before,'Untrusted bridge event issued a request'
        # Card expansion never renders model execution shortcuts. The
        # explicit detail Start button alone issues the intended run, while
        # preserving the detail and its read-only official completion state.
        first_tile=expand(board,first)
        assert_no_card_execute(first_tile)
        open_detail_execute(board,first)
        done=await_card(page,first,'finished')
        expect(board.locator('#detail .detail-status')).to_have_text('待验收',timeout=15000)
        expect(board.locator('#detail-execute')).not_to_be_visible()
        close_detail(board)
        expect(first_tile.locator('.execution-badge')).to_have_text('待验收',timeout=15000)
        assert_expanded(board,first_tile)
        assert done['status']=='review' and done['sessionId']
        calls=calls_for(log,first)
        assert len(calls)==1,calls
        assert calls[0]['provider']==provider and calls[0]['model']=='fixture-success' and calls[0]['effort']=='fixture-deep'
        verify_message(attestations,done,calls[0],first)
        done=assert_handoff(board,page,done,first)
        terminal_cancel=page.evaluate('async arg=>await fetch("/studio-taskboard-api/cards/"+arg.id+"/cancel?workspace="+encodeURIComponent(arg.ws),{method:"POST",headers:{"Content-Type":"application/json","X-Board-Request":"local"},body:JSON.stringify({version:arg.version})}).then(r=>r.status)',{'id':done['id'],'ws':done['workspaceId'],'version':done['version']})
        assert terminal_cancel==409,terminal_cancel
        expect(panel).to_be_visible() # explicit execute does not change native panel
        assert done['description']==LEGACY_DESC
        print('PASS: real migrated description-only card sends title only; old stored description retained, native model and reasoning selected, no call on create, one ordinary request and finished→review.',flush=True)
        # Repeating the stale start cannot enqueue another request.
        retry=page.evaluate("""async arg=>await fetch('/studio-taskboard-api/cards/'+arg.id+'/start?workspace='+encodeURIComponent(arg.ws),
          {method:'POST',headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify({version:arg.version})}).then(r=>r.status)""",
          {'id':card['id'],'ws':card['workspaceId'],'version':card['version']})
        assert retry==409
        assert len(calls_for(log,first))==1
        # Each new task may use an existing unbound official session, but a
        # session already linked to another card is not a second task target.
        before_unique=read_calls(log)
        rejected=page.evaluate("""async arg=>{
          const r=await fetch('/studio-taskboard-api/cards?workspace='+encodeURIComponent(arg.w),
            {method:'POST',headers:{'Content-Type':'application/json','X-Board-Request':'local'},
             body:JSON.stringify({title:'Duplicate session must not be created',sessionId:arg.sid})});
          return {status:r.status,body:await r.json()};
        }""",{'w':done['workspaceId'],'sid':done['sessionId']})
        assert rejected['status']==409,rejected
        assert not any(c['title']=='Duplicate session must not be created' for c in state(page)['cards'])
        assert read_calls(log)==before_unique
        fresh_session=page.evaluate("""async arg=>{
          const r=await fetch('/api/session/create',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method:'session/create',
            payload:{args:{request:{workspaceId:arg.w,sessionId:arg.sid}}}})});
          const value=await r.json();return value.result;
        }""",{'w':done['workspaceId'],'sid':str(uuid.uuid4())})
        assert fresh_session.get('ok') is True and fresh_session['value'].get('sessionId'),fresh_session
        drag_session=fresh_session['value']['sessionId']
        assert drag_session!=done['sessionId']
        print('PASS: actual owner duplicate binding to a card is rejected; no additional card, model call or session dispatch.',flush=True)
        # Start by drag from todo to doing, explicitly choosing a real
        # existing unbound official session and applying its different effort.
        dragtitle='Fixture drag '+uuid.uuid4().hex[:5]
        expect(board.locator('#new')).to_be_enabled()
        dragprompt='  Use the supplied task facts only.\nPreserve line breaks.  '
        dragged=create(board,page,dragtitle,'fixture-success',effort='fixture-quick',session=drag_session,prompt=dragprompt,legacy_description=LEGACY_DESC+' drag',legacy_priority='high')
        assert not calls_for(log,dragtitle)
        # Searching the actual user Prompt still locates the card, unlike the
        # old description, and neither search gesture dispatches.
        board.locator('#search').fill('Preserve line breaks.')
        expect(task_card(board,dragtitle)).to_be_visible()
        expect(task_card(board,first)).to_have_count(0)
        board.locator('#search').fill('')
        dragged_tile=task_card(board,dragtitle)
        # Expansion is individual and survives a refresh/create of a different
        # card, which itself still defaults to collapsed.
        assert_expanded(board,first_tile)
        assert_collapsed(board,dragged_tile)
        # The expanded preview shows only the new Prompt, never old description.
        expand(board,dragtitle)
        expect(dragged_tile.locator('.card-prompt')).to_contain_text('Preserve line breaks.')
        assert 'HISTORICAL-DESCRIPTION-NEVER-SENT' not in dragged_tile.inner_text()
        dragged_tile.locator('.card-title').click()
        assert_collapsed(board,dragged_tile)
        dragged_tile.drag_to(board.locator('.lane[data-status="doing"]'))
        dragged_done=await_card(page,dragtitle,'finished')
        expect(board.locator('.lane[data-status="review"]').locator('article[data-id="'+dragged['id']+'"]')).to_be_visible(timeout=15000)
        assert_collapsed(board,dragged_tile)
        assert dragged_done['sessionId']==drag_session and dragged_done['status']=='review'
        dragcalls=calls_for(log,dragtitle)
        assert len(dragcalls)==1 and dragcalls[0]['effort']=='fixture-quick'
        verify_message(attestations,dragged_done,dragcalls[0],exact_prompt(dragtitle,dragprompt))
        dragged_done=assert_handoff(board,page,dragged_done,exact_prompt(dragtitle,dragprompt))
        assert dragged_done['description']==LEGACY_DESC+' drag'
        print('PASS: collapsed-card drag sends exact title + optional raw Prompt, not retained historical description; existing session and model effort preserved.',flush=True)
        # Editing metadata in detail cannot change state or dispatch. The
        # explicit board action still runs the title-only ordinary prompt.
        detailtitle='Fixture detail '+uuid.uuid4().hex[:5]
        expect(board.locator('#new')).to_be_enabled()
        detailed=create(board,page,detailtitle,'fixture-success',prompt=' \n ',checklist=True,legacy_description=LEGACY_DESC+' detail',legacy_priority='normal')
        edit(board,detailtitle)
        board.locator('#execution-prompt').fill('  ')
        payload=save_edit(board,page)
        assert 'priority' not in payload
        close_detail(board)
        unchanged=await_field(page,detailtitle,lambda c:c['executionPrompt']=='  ')
        assert unchanged['priority']==detailed['priority']
        assert unchanged['status']=='todo' and unchanged['execution'] is None and not calls_for(log,detailtitle)
        assert unchanged['description']==LEGACY_DESC+' detail'
        start(board,detailtitle)
        detaildone=await_card(page,detailtitle,'finished')
        detailcalls=calls_for(log,detailtitle)
        assert detaildone['status']=='review' and len(detailcalls)==1
        verify_message(attestations,detaildone,detailcalls[0],detailtitle)
        detaildone=assert_handoff(board,page,detaildone,detailtitle)
        print('PASS: detail-only Start plus read-only status; no old task-flow controls, editor only changes metadata, explicit detail Start dispatches once.',flush=True)
        # Review cards expose no approval/rework shortcuts. Dragging to done
        # only opens the detail approval; it cannot mutate the status itself.
        expect(board.locator('#new')).to_be_enabled()
        initial_order=assert_review_api_order(board,page,distinct=True)
        assert initial_order==[detaildone['id'],dragged_done['id'],done['id']],initial_order
        review_tile=no_review_shortcuts(board,first)
        pre_approval=card_of(page,first)
        approval_calls=read_calls(log)
        review_tile.drag_to(board.locator('.lane[data-status="done"]'))
        expect(board.locator('#detail')).to_be_visible()
        expect(board.locator('#detail-title')).to_have_text(first)
        expect(board.locator('#detail-checklist input[type=checkbox]').first).to_be_focused()
        expect(board.locator('#feedback-approve')).to_be_disabled()
        expect(board.locator('#detail .detail-status')).to_have_text('待验收')
        untouched=card_of(page,first)
        assert untouched['status']=='review' and untouched['version']==pre_approval['version']
        assert read_calls(log)==approval_calls
        checked=review_checklist_acceptance(board,page,untouched,log)
        checked=edit_verified_checklist(board,page,checked,log)
        approve(board,first,already_open=True)
        accepted=await_field(page,first,lambda c:c['status']=='done')
        assert accepted['status']=='done' and accepted['execution']['id']==done['execution']['id']
        assert len(calls_for(log,first))==1
        assert accepted['checklist']==checked['checklist']
        detail(board,first)
        check_items(board,[True,True,True],editable=False,texts=EDITED_CHECK_TEXTS)
        close_detail(board)
        print('PASS: review card hides shortcuts; drag→done opens unchecked review checklist; only all checked plus explicit approval completes, completed checkbox state read-only.',flush=True)
        # Review can never be silently changed to doing. A stale rework, a
        # blank feedback body and a direct PATCH must fail without model calls.
        initial_rework_calls=read_calls(log)
        wrong=api_write(page,detaildone,'',{'version':detaildone['version'],'status':'doing'},'PATCH')
        assert wrong['status']==409,wrong
        blank=api_write(page,detaildone,'rework',{'version':detaildone['version'],'feedback':'  \n '})
        assert blank['status'] in (400,409,422),blank
        stale=api_write(page,detaildone,'rework',{'version':detaildone['version']-1,'feedback':'Please revise the wording.'})
        assert stale['status']==409,stale
        assert read_calls(log)==initial_rework_calls
        assert card_of(page,detailtitle)['status']=='review'
        # Review rejection/approval actions live only in the detail chat.
        no_review_shortcuts(board,detailtitle)
        detail(board,detailtitle)
        expect(board.locator('#detail-feedback')).to_be_visible()
        assert card_of(page,detailtitle)['status']=='review' and read_calls(log)==initial_rework_calls
        close_detail(board)
        # Dragging review→doing opens feedback; the underlying card, original
        # session, old attempt and status do not change before a send.
        expect(board.locator('#new')).to_be_enabled()
        before_drag=card_of(page,detailtitle)
        drag_writes=[]
        def record_drag_write(request):
            if request.method in ('POST','PUT','PATCH','DELETE') and '/studio-taskboard-api/' in request.url:
                drag_writes.append((request.method,urlsplit(request.url).path))
        page.on('request',record_drag_write)
        try:
            def drag_review_to_doing():
                expand(board,detailtitle).drag_to(board.locator('.lane[data-status="doing"]'))
                expect(board.locator('#detail')).to_be_visible()
                expect(board.locator('#detail-feedback')).to_be_focused()
                expect(board.locator('#feedback-send')).to_be_disabled()
            drag_review_to_doing()
            board.locator('#detail-feedback').fill('   ')
            expect(board.locator('#feedback-send')).to_be_disabled()
            board.locator('#detail-feedback').fill('Unsaved feedback must never reach this session.')
            board.locator('#detail-close').click()
            expect(board.locator('#confirm')).to_be_visible()
            board.locator('#confirm-no').click()
            expect(board.locator('#detail-feedback')).to_have_value('Unsaved feedback must never reach this session.')
            board.locator('#detail-close').click()
            board.locator('#confirm-yes').click()
            expect(board.locator('#detail')).not_to_be_visible()
            after_discard=card_of(page,detailtitle)
            assert all(after_discard[k]==before_drag[k] for k in ('version','status','execution','sessionId','comments','history'))
            assert after_discard['status']=='review' and read_calls(log)==initial_rework_calls
            drag_review_to_doing()
            expect(board.locator('#detail-feedback')).to_have_value('')
            assert not drag_writes,drag_writes
            print('PASS: review→doing drag, whitespace, cancel, discard and re-open focus create zero mutation requests/model calls and preserve review/version/session/attempt/history.',flush=True)
        finally:
            page.remove_listener('request',record_drag_write)
        # No title, original description, or prompt metadata is included.
        # Leading/trailing whitespace and a blank line must remain exact.
        feedback='  Please revise the wording; remove needless repetition.\n\n**Preserve the original facts.** [Plain link](https://example.invalid/human-link) <b>literal</b>  '
        assert detailtitle not in feedback
        old=card_of(page,detailtitle)
        send_feedback(board,feedback)
        reworked=await_new_attempt(page,detailtitle,old['execution']['id'],'finished')
        assert reworked['status']=='review' and reworked['sessionId']==detaildone['sessionId']
        assert reworked['execution']['kind']=='rework'
        sent=calls_body(log,feedback)
        assert len(sent)==1 and len(calls_for(log,detailtitle))==1,sent
        verify_message(attestations,reworked,sent[0],feedback)
        feedbacks=feedback_comments(reworked)
        assert len(feedbacks)==1 and feedbacks[0]['text']==feedback
        assert reworked['execution']['feedbackId']==feedbacks[0]['id']
        assert feedbacks[0]['attemptId']==reworked['execution']['id']
        duplicate=api_write(page,old,'rework',{'version':old['version'],'feedback':feedback})
        assert duplicate['status']==409 and len(calls_body(log,feedback))==1,duplicate
        reworked=assert_handoff(board,page,reworked,feedback)
        assert [h['attemptId'] for h in reworked['handoffs']]==[detaildone['execution']['id'],reworked['execution']['id']]
        assert_feedback_chat(board,detailtitle,['assistant','user','assistant'],
             [expected_summary(detailtitle,detailtitle),feedback,expected_summary(detailtitle,feedback)])
        print('PASS: review drag requires feedback; blank, stale, status-only and duplicate requests dispatch nothing; explicit feedback is exact same-session official user message, ordered assistant/user/assistant bubbles.',flush=True)
        # Another review feedback intentionally fails only on its first model
        # call. Explicit retry is a new durable request in the same session,
        # with exactly the same saved feedback and no duplicate user bubble.
        detail(board,detailtitle)
        feedback2='  Please tighten the conclusion.\nKeep the same findings.  '
        send_feedback(board,feedback2)
        reworkfailed=await_new_attempt(page,detailtitle,reworked['execution']['id'],'failed')
        # API may report the terminal event before the open iframe's next
        # read-only refresh. Wait for actual UI phase before an edit.
        expect(board.locator('#detail .detail-phase')).to_contain_text('执行失败',timeout=15000)
        assert reworkfailed['status']=='doing' and reworkfailed['sessionId']==detaildone['sessionId']
        assert reworkfailed['execution']['kind']=='rework'
        failed_feedback_calls=calls_body(log,feedback2)
        assert len(failed_feedback_calls)==1,failed_feedback_calls
        verify_message(attestations,reworkfailed,failed_feedback_calls[0],feedback2)
        failed_feedbacks=feedback_comments(reworkfailed)
        assert len(failed_feedbacks)==2 and failed_feedbacks[-1]['text']==feedback2
        assert_feedback_chat(board,detailtitle,['assistant','user','assistant','user'],
             [expected_summary(detailtitle,detailtitle),feedback,expected_summary(detailtitle,feedback),feedback2])
        # Editing original instruction fields must not replace failed rework's
        # saved human feedback when the explicit retry action is invoked.
        edit(board,detailtitle)
        board.locator('#execution-prompt').fill('Edited original Prompt, must not replace feedback.')
        save_edit(board,page)
        close_detail(board)
        assert len(calls_body(log,feedback2))==1
        assert card_of(page,detailtitle)['description']==LEGACY_DESC+' detail'
        assert card_of(page,detailtitle)['priority']==detailed['priority']
        start(board,detailtitle,label='重试执行')
        recovered=await_new_attempt(page,detailtitle,reworkfailed['execution']['id'],'finished')
        assert recovered['sessionId']==reworkfailed['sessionId'] and recovered['status']=='review'
        assert recovered['execution']['kind']=='rework' and recovered['execution']['feedbackId']==reworkfailed['execution']['feedbackId']
        retry_feedback_calls=calls_body(log,feedback2)
        assert len(retry_feedback_calls)==2,retry_feedback_calls
        verify_message(attestations,recovered,retry_feedback_calls[-1],feedback2)
        assert feedback_comments(recovered)==failed_feedbacks
        recovered=assert_handoff(board,page,recovered,feedback2)
        assert_feedback_chat(board,detailtitle,['assistant','user','assistant','user','assistant'],
             [expected_summary(detailtitle,detailtitle),feedback,expected_summary(detailtitle,feedback),feedback2,expected_summary(detailtitle,feedback2)])
        print('PASS: actual failed feedback retry is a fresh request ID but identical saved feedback in same session, with only one human bubble per sent revision.',flush=True)
        detail(board,detailtitle)
        check_items(board,[False,False])
        partial_calls=read_calls(log)
        current_partial=card_of(page,detailtitle)
        partial_checklist=checklist_patch(board,page,current_partial,0,200)
        partial_reworked=await_field(page,detailtitle,lambda c:c['checklist']==partial_checklist)
        assert partial_reworked['status']=='review' and partial_reworked['execution']==current_partial['execution']
        check_items(board,[True,False])
        expect(board.locator('#feedback-approve')).to_be_disabled()
        assert read_calls(log)==partial_calls
        close_detail(board)
        # This card stays partially checked across official host restart.
        # Reopening an accepted card returns it to TODO, with the exact
        # previous conversation, attempt, handoff and audit history preserved.
        # The legacy done→doing shortcut must no longer modify the card.
        reopen_baseline=card_of(page,first);reopen_calls=read_calls(log)
        wrong_reopen=api_write(page,reopen_baseline,'',{'version':reopen_baseline['version'],'status':'doing'},'PATCH')
        assert wrong_reopen['status']==409,wrong_reopen
        board_action(board,first,label='重新打开')
        if board.locator('#confirm').is_visible():board.locator('#confirm-yes').click()
        expect(board.locator('#detail')).not_to_be_visible()
        reopened=await_field(page,first,lambda c:c['status']=='todo')
        assert reopened['sessionId']==reopen_baseline['sessionId'] and reopened['execution']==reopen_baseline['execution']
        assert reopened['handoffs']==reopen_baseline['handoffs'] and reopened['comments']==reopen_baseline['comments']
        assert reopened['history'][:len(reopen_baseline['history'])]==reopen_baseline['history']
        assert reopened['version']==reopen_baseline['version']+1
        assert read_calls(log)==reopen_calls
        raw_start=api_write(page,reopened,'start',{'version':reopened['version']})
        assert raw_start['status']==409,raw_start
        raw_doing=api_write(page,reopened,'',{'version':reopened['version'],'status':'doing'},'PATCH')
        assert raw_doing['status']==409,raw_doing
        expect(board.locator('.lane[data-status="todo"]').locator('article[data-id="'+reopened['id']+'"]')).to_be_visible(timeout=15000)
        # Both the reopened TODO detail Start and a TODO→doing drag only open
        # feedback. They must cause no board write (not merely no model call)
        # and leave the same prior attempt, version, and TODO status.
        reopen_writes=[]
        def captured_write(req):
            if '/studio-taskboard-api/' in req.url and req.method!='GET':
                reopen_writes.append((req.method,req.url.split('/studio-taskboard-api/')[1].split('?')[0]))
        page.on('request',captured_write)
        try:
            open_detail_execute(board,first)
            expect(board.locator('#detail')).to_be_visible()
            expect(board.locator('#detail-feedback')).to_be_focused()
            expect(board.locator('#detail .detail-status')).to_have_text('待办')
            check_items(board,[True,True,True],editable=False,texts=EDITED_CHECK_TEXTS)
            expect(board.locator('#feedback-approve')).not_to_be_visible()
            expect(board.locator('#feedback-send')).to_be_disabled()
            assert_markdown(board.locator('#detail-messages .chat-message[data-role="assistant"]'),reopened['handoffs'][0]['text'])
            assert card_of(page,first)['version']==reopened['version']
            close_detail(board)
            tile=expand(board,first)
            tile.drag_to(board.locator('.lane[data-status="doing"]'))
            expect(board.locator('#detail')).to_be_visible()
            expect(board.locator('#detail-feedback')).to_be_focused()
            expect(board.locator('#detail .detail-status')).to_have_text('待办')
            expect(board.locator('#feedback-send')).to_be_disabled()
            board.locator('#detail-feedback').fill('  \n ')
            expect(board.locator('#feedback-send')).to_be_disabled()
            same=card_of(page,first)
            assert same['status']=='todo' and same['version']==reopened['version'] and same['execution']==reopened['execution']
            assert same['sessionId']==reopened['sessionId'] and same['handoffs']==reopened['handoffs'] and same['history']==reopened['history']
            assert not reopen_writes,reopen_writes
            assert read_calls(log)==reopen_calls
        finally:
            page.remove_listener('request',captured_write)
        print('PASS: reopen button done→todo preserves original conversation/attempt/logs; detail Start and drag→doing only open feedback; blank input disabled, no board write or model dispatch.',flush=True)
        feedback3='Please adjust the tone for a concise handoff.'
        send_feedback(board,feedback3)
        revived=await_new_attempt(page,first,reopened['execution']['id'],'finished')
        assert revived['sessionId']==accepted['sessionId'] and revived['status']=='review'
        assert revived['execution']['kind']=='rework'
        revived_calls=calls_body(log,feedback3)
        assert len(revived_calls)==1
        verify_message(attestations,revived,revived_calls[0],feedback3)
        revived=assert_handoff(board,page,revived,feedback3)
        # Real new work invalidates previous acceptance checks. They
        # remain preserved on the passive reopen above, but must be checked
        # afresh after explicit rework before approval is possible.
        detail(board,first)
        check_items(board,[False,False,False],texts=EDITED_CHECK_TEXTS)
        expect(board.locator('#feedback-approve')).to_be_disabled()
        before_recheck=read_calls(log)
        for i in range(3):
            current=card_of(page,first)
            saved=checklist_patch(board,page,current,i,200)
            await_field(page,first,lambda c:c['checklist']==saved)
            check_items(board,[j<=i for j in range(3)],texts=EDITED_CHECK_TEXTS)
        expect(board.locator('#feedback-approve')).to_be_enabled()
        assert read_calls(log)==before_recheck
        print('PASS: explicit new rework resets previously approved checklist; actual UI blocks approval until every item is checked again, no additional model calls.',flush=True)
        # A human accepted card still ends done, never by feedback completion.
        approve(board,first,already_open=True)
        final_accepted=await_field(page,first,lambda c:c['status']=='done')
        assert final_accepted['execution']['id']==revived['execution']['id']
        assert len(calls_body(log,feedback3))==1
        # Independently exercise legal done→todo DRAG rather than the button.
        # Keep this reopened task pending across a full official host restart
        # to prove reopening alone never creates or replays model work.
        approve(board,dragtitle)
        drag_accepted=await_field(page,dragtitle,lambda c:c['status']=='done')
        before_drag=read_calls(log)
        drag_card=expand(board,dragtitle)
        drag_card.drag_to(board.locator('.lane[data-status="todo"]'))
        dragged_reopened=await_field(page,dragtitle,lambda c:c['status']=='todo')
        expect(board.locator('.lane[data-status="todo"]').locator('article[data-id="'+dragged_reopened['id']+'"]')).to_be_visible(timeout=15000)
        expect(board.locator('#detail')).not_to_be_visible()
        assert dragged_reopened['sessionId']==drag_accepted['sessionId'] and dragged_reopened['execution']==drag_accepted['execution']
        assert dragged_reopened['handoffs']==drag_accepted['handoffs'] and dragged_reopened['comments']==drag_accepted['comments']
        assert dragged_reopened['history'][:len(drag_accepted['history'])]==drag_accepted['history']
        assert read_calls(log)==before_drag
        print('PASS: explicit feedback alone sends exact same-session new user request and returns to review; independent done→todo drag preserves logs and old attempt without a model call; remains pending for restart.',flush=True)
        failed='Fixture failure '+uuid.uuid4().hex[:5]
        expect(board.locator('#new')).to_be_enabled()
        initial_failure_prompt='Initial custom execution prompt.'
        create(board,page,failed,'fixture-failure',prompt=initial_failure_prompt,legacy_description=LEGACY_DESC+' retry')
        start(board,failed)
        unsuccessful=await_card(page,failed,'failed')
        assert unsuccessful['status']=='doing'
        failed_calls=calls_for(log,failed)
        assert len(failed_calls)==1 and failed_calls[0]['effort']=='fixture-deep'
        verify_message(attestations,unsuccessful,failed_calls[0],exact_prompt(failed,initial_failure_prompt))
        print('PASS: actual official failed turn, not false review; one model request.',flush=True)
        # Explicit retry may select another model. It must create a new
        # durable attempt, retain the same linked session, and never replay
        # merely because the old card appeared in a refresh.
        expect(board.locator('#new')).to_be_enabled()
        edit(board,failed)
        board.locator('#model').select_option(json.dumps([provider,'fixture-success'],separators=(',',':')))
        board.locator('#reasoning').select_option('fixture-quick')
        retryprompt='  New custom retry prompt.\nDo not invent instructions.  '
        board.locator('#execution-prompt').fill(retryprompt)
        save_edit(board,page)
        close_detail(board)
        expect(board.get_by_role('button',name=failed,exact=True)).to_be_visible()
        assert len(calls_for(log,failed))==1
        assert card_of(page,failed)['description']==LEGACY_DESC+' retry'
        start(board,failed,label='重试执行')
        retried=await_card(page,failed,'finished')
        retrycalls=calls_for(log,failed)
        assert retried['sessionId']==unsuccessful['sessionId'] and retried['execution']['id']!=unsuccessful['execution']['id']
        assert len(retrycalls)==2 and retrycalls[-1]['model']=='fixture-success' and retrycalls[-1]['effort']=='fixture-quick'
        verify_message(attestations,retried,retrycalls[-1],exact_prompt(failed,retryprompt))
        retried=assert_handoff(board,page,retried,exact_prompt(failed,retryprompt))
        assert retried['description']==LEGACY_DESC+' retry'
        print('PASS: actual ordinary retry sends current title + raw Prompt but never old description, retains old storage and linked session, fresh UUID and selected model.',flush=True)
        waiting='Fixture waits '+uuid.uuid4().hex[:5]
        expect(board.locator('#new')).to_be_enabled()
        create(board,page,waiting,'fixture-waiting')
        start(board,waiting)
        pending=await_card(page,waiting,'waiting')
        assert pending['status']=='doing' and pending['sessionId']
        waitcalls=calls_for(log,waiting)
        assert len(waitcalls)==1 and waitcalls[0]['effort']=='fixture-deep'
        verify_message(attestations,pending,waitcalls[0],waiting)
        detail(board,waiting)
        expect(board.locator('#detail .detail-status')).to_have_text('进行中')
        expect(board.locator('#detail .detail-phase')).to_contain_text('等待',timeout=15000)
        expect(board.locator('#detail-execute')).not_to_be_visible()
        assert not board.locator('#intervention-note').count()
        assert pending['execution']['phase']=='waiting' and pending['status']=='doing'
        expect(board.locator('#detail .detail-phase')).to_contain_text('等待')
        close_detail(board)
        board_action(board,waiting,selector='.cancel-action')
        if board.locator('#confirm').is_visible():board.locator('#confirm-yes').click()
        expect(board.locator('#detail')).not_to_be_visible()
        canceled=await_card(page,waiting,'canceled')
        assert canceled['status']=='doing' and canceled['execution']['id']==pending['execution']['id']
        assert not canceled.get('handoffs') and len(calls_for(log,waiting))==1
        print('PASS: authentic ask-user waiting remains visible without manual intervention UI; actual own-turn cancellation ends canceled/doing, not review.',flush=True)
        close_detail(board)
        assert not fixture_network,fixture_network
        print('PASS: rendered true assistant Markdown with safe semantic DOM, no executable tags, local/unsafe links inert, zero remote image/link requests; human feedback remains exact plain text.',flush=True)
        return {c['id']:persisted(c) for c in state(page)['cards']},attestations
    except Exception:
        print('Frames:', [(f.name,util.scrub(f.url),f.locator('body').inner_text(timeout=1500)[:500]) for f in page.frames])
        print('Native execution diagnostics:',page.locator('body').inner_text()[:1200],faults[-8:])
        print('Synthetic provider call records:',read_calls(log))
        raise
    finally:context.close()

def verify_official_user_messages(base,attestations):
    """Read actual official DSH logical user messages from this disposable
    profile's durable JSONL, independently of the model adapter and board."""
    groups={}
    for path in (base/'dsh'/'sessions').rglob('session*.jsonl*'):
        match=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',path.name)
        if not match:continue
        version=int(match.group(1) or 0)
        if path.parent not in groups or version>groups[path.parent][0]:
            groups[path.parent]=(version,path)
    received={}; assistant={}; cancel_proof=set()
    for _,path in groups.values():
        if path.suffix=='.zstd':
            import zstandard
            with path.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:
                raw=reader.read()
        else:raw=path.read_bytes()
        rows=[json.loads(line) for line in raw.splitlines() if line.strip()]
        session=rows[0]['id']
        open_turn=None; task_request=None
        for row in rows[1:]:
            kind=row.get('type');data=row.get('data',{})
            if kind=='turn/start':
                open_turn=data.get('turn');task_request=None
            elif kind=='assistant/message' and task_request and data.get('turn')==open_turn and row.get('surfaceOp')=='append' and not data.get('interrupted'):
                parts=[p.get('text') for p in data.get('message',{}).get('content',[]) if p.get('type')=='text']
                if parts:assistant[task_request]=''.join(parts)
            elif kind=='turn/end' and data.get('turn')==open_turn:
                if task_request and data.get('reason',{}).get('kind')=='aborted' and data.get('reason',{}).get('reason',{}).get('kind')=='user':cancel_proof.add(task_request)
                open_turn=None;task_request=None
            if kind!='user/message':continue
            msg=data
            request_id=msg.get('source',{}).get('rpcId')
            if request_id not in attestations:continue
            task_request=request_id
            expected=attestations[request_id]
            assert session==expected['sessionId']
            assert msg.get('content')==[{'type':'text','text':expected['text']}],(msg.get('content'),expected)
            received[request_id]=received.get(request_id,0)+1
    assert set(received)==set(attestations),(set(attestations)-set(received),received)
    assert all(n==1 for n in received.values()),received
    for request_id,row in attestations.items():
        if row.get('summary') is not None:assert assistant.get(request_id)==row['summary'],(request_id,assistant.get(request_id),row)
    assert any(row['text'].startswith('Fixture waits ') and request_id in cancel_proof for request_id,row in attestations.items()),'Actual official turn/end user cancellation missing'
    print('PASS: official durable assistant text exactly matches each completed handoff; canceled wait has official user-aborted turn evidence.',flush=True)
    print(f'PASS: {len(received)} official DSH durable user messages match exact title + optional raw Prompt or feedback-only body, no legacy description, one per execution UUID, no labels, checklist, card IDs or invented rework instructions.',flush=True)

def run(tgz):
    cli=util.executable()
    assert tgz.is_file()
    assert cli[0]=='node','Supply DSH_TEST_CLI pointing directly to official lib/bin.js.'
    node_modules=Path(cli[-1]).resolve().parents[3]
    llm=node_modules/'@deepseek-ai'/'dsh-llm'/'lib'/'index.js'
    assert llm.is_file(),llm
    with tempfile.TemporaryDirectory(prefix='dsh-native-execute-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=util.isolated_env(base)
        log=base/'local-model-calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(llm)})
        patch=base/'test-only.patch.yml'
        patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(fixture))+'\n')
        util.cli_cmd(cli,ws,env,'--profile',util.PROFILE,'--from-default-profile','web','--help')
        util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((util.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{util.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with boot(cli,ws,env,base,port,patch) as login:expected,attestations=acceptance(browser,origin,login,log)
                verify_official_user_messages(base,attestations)
                observed_before=read_calls(log)
                with boot(cli,ws,env,base,port,patch) as login:
                    context=util.context_for(browser,origin)
                    try:
                        page=context.new_page()
                        fixture_network=[]
                        page.on('request',lambda req:fixture_network.append(req.url) if 'example.invalid' in req.url else None)
                        page.goto(login,wait_until='domcontentloaded')
                        expect(page.get_by_role('button',name='任务看板',exact=True)).to_be_visible(timeout=25000)
                        util.dismiss_notices(page)
                        assert page.evaluate("(name)=>window.__DSH_BOOT__.entries.some(e=>e.id===name)",PACKAGE)
                        assert page.evaluate("async()=>await (await fetch('/dsh-taskboard-package-status')).json()")['ready'] is True
                        page.get_by_role('button',name='任务看板',exact=True).click()
                        board=page.frame_locator('iframe[title="任务看板内容"]')
                        expect(board.locator('#new')).to_be_enabled()
                        for c in state(page)['cards']:
                            if c['id'] in expected:assert expected[c['id']]==persisted(c)
                        assert set(expected).issubset({c['id'] for c in state(page)['cards']})
                        # A fresh board visit after the full host restart again
                        # defaults every task to only its project and title.
                        expect(board.locator('article.card[data-expanded="true"]')).to_have_count(0)
                        for c in state(page)['cards']:assert_collapsed(board,task_card(board,c['title']))
                        # Re-open a reworked card after a fresh browser context.
                        # Chronological feedback and handoff bubbles must still
                        # derive from the saved data, not transient UI state.
                        reworked=next(c for c in state(page)['cards'] if c['title'].startswith('Fixture detail '))
                        assert_feedback_chat(board,reworked['title'],['assistant','user','assistant','user','assistant'],
                           [reworked['handoffs'][0]['text'],feedback_comments(reworked)[0]['text'],
                            reworked['handoffs'][1]['text'],feedback_comments(reworked)[1]['text'],reworked['handoffs'][2]['text']])
                        detail(board,reworked['title'])
                        check_items(board,[True,False])
                        expect(board.locator('#feedback-approve')).to_be_disabled()
                        close_detail(board)
                        completed=next(c for c in state(page)['cards'] if c['title'].startswith('Fixture success '))
                        assert completed['status']=='done'
                        detail(board,completed['title'])
                        check_items(board,[True,True,True],editable=False,texts=EDITED_CHECK_TEXTS)
                        close_detail(board)
                        print('PASS: actual full Host restart preserves fully checked edited 3-item completed checklist read-only and partial review checklist with approval blocked, preserves historical priority data without controls.',flush=True)
                        still_todo=next(c for c in state(page)['cards'] if c['title'].startswith('Fixture drag '))
                        assert still_todo['status']=='todo' and still_todo['execution']['phase']=='finished'
                        restart_writes=[]
                        page.on('request',lambda req:restart_writes.append(req.method) if '/studio-taskboard-api/' in req.url and req.method!='GET' else None)
                        open_detail_execute(board,still_todo['title'])
                        expect(board.locator('#detail-feedback')).to_be_focused()
                        expect(board.locator('#detail .detail-status')).to_have_text('待办')
                        assert card_of(page,still_todo['title'])['version']==still_todo['version']
                        close_detail(board)
                        page.wait_for_timeout(1500)
                        assert not restart_writes,restart_writes
                        assert read_calls(log)==observed_before,'Restart/poll invoked a model again'
                        assert not fixture_network,fixture_network
                        print('PASS: full official Host restart retains accepted/review states and linked attempt IDs, no duplicate dispatch.',flush=True)
                    finally:context.close()
                verify_official_user_messages(base,attestations)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1] if len(sys.argv)>1 else ROOT/'dsh-taskboard-1.0.16.tgz').resolve())
