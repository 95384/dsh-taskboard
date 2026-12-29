"""Actual official DSH runtime + native taskboard + local deterministic LlmAdapter.
No real provider/model calls; the one-off test profile disables built-in network
adapters and enables only a local test adapter. Install real DSH 0.4.0-rc.1,
playwright/Chromium; set DSH_TEST_CLI and CHROMIUM_PATH, then run:
  python tests/native-execution-smoke.py /path/to/dsh-taskboard-studio-1.0.5.tgz
"""
import os, sys, re, socket, time, json, signal, subprocess, tempfile, uuid, shutil, hashlib
from pathlib import Path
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

def await_card(page,title,phase,timeout=25000):
    deadline=time.monotonic()+timeout/1000
    latest=None
    while time.monotonic()<deadline:
        latest=next((c for c in state(page)['cards'] if c['title']==title),None)
        if latest and (latest.get('execution') or {}).get('phase')==phase: return latest
        page.wait_for_timeout(200)
    raise AssertionError(f'Expected {title} phase {phase}; latest: {latest}')

DEFAULT_DESC='Synthetic acceptance test, no external provider calls.\nSecond line of task description.'
def exact_prompt(title,description='',prompt=''):
    return '\n\n'.join(x for x in [title,description,prompt] if x.strip())

def calls_for(log,title):
    return [x for x in read_calls(log) if x['title']==title and x['purpose'] is None]

def verify_message(attestations,record,call,expected):
    # Provider receives one exact user text block. The persisted attempt's
    # canonical prompt must be exactly the same string, not labelled/rewritten.
    assert record['execution']['prompt']==expected,(record['execution']['prompt'],expected)
    assert call['userText']==expected and call['textBlocks']==[expected] and call['blockCount']==1,(call,expected)
    assert call['sessionId']==record['sessionId']
    if call['rpcId'] is not None: assert call['rpcId']==record['execution']['id']
    attestations[record['execution']['id']]={'sessionId':record['sessionId'],'text':expected,'summary':expected_summary(record['title'],expected) if record['execution']['phase']=='finished' else None}

def create(board,page,title,model,effort='fixture-deep',session=None,description=DEFAULT_DESC,prompt='',checklist=False):
    close_detail(board)
    board.locator('#new').click()
    board.locator('#title').fill(title)
    board.locator('#description').fill(description)
    board.locator('#execution-prompt').fill(prompt)
    if checklist:
        board.locator('#add-check').click()
        board.locator('#checklist input[type=text]').fill('CHECKLIST MUST NOT BE SENT')
        board.locator('#checklist input[type=checkbox]').check()
    option=json.dumps([provider,model],separators=(',',':'))
    board.locator('#model').select_option(value=option,timeout=15000)
    board.locator('#reasoning').select_option(value=effort)
    if session:board.locator('#session').select_option(value=session)
    board.locator('#save').click()
    expect(board.get_by_role('button',name=title,exact=True)).to_be_visible()
    record=next(c for c in state(page)['cards'] if c['title']==title)
    assert record['status']=='todo' and record.get('execution') is None
    assert record['modelSelection']=={'provider':provider,'model':model,'reasoningEffort':effort}
    assert record['description']==description and record.get('executionPrompt','')==prompt
    return record

def expected_summary(title,prompt):
    return 'Local fixture delivered '+title+' / '+hashlib.sha256(prompt.encode()).hexdigest()[:12]+'.'

def close_detail(board):
    if board.locator('#detail').is_visible():board.locator('#detail-close').click()

def detail(board,title,body_click=False):
    close_detail(board)
    if body_click:
        tile=board.locator('article.card').filter(has=board.get_by_role('button',name=title,exact=True))
        tile.locator('.card-desc').click()
    else:board.get_by_role('button',name=title,exact=True).click()
    expect(board.locator('#detail')).to_be_visible()
    expect(board.locator('#detail-title')).to_have_text(title)
    expect(board.locator('#editor')).not_to_be_visible()
    return board.locator('#detail')

def edit(board,title):
    detail(board,title)
    board.locator('#detail-edit').click()
    expect(board.locator('#editor')).to_be_visible()

def start(board,title):
    detail(board,title)
    expect(board.locator('#detail-execute')).to_be_visible()
    board.locator('#detail-execute').click()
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
    assert actual['text']==want,(actual,want)
    assert actual['sessionId']==record['sessionId'] and actual['turn']==record['execution']['turn']
    expect(board.locator('#detail-output')).to_contain_text(want,timeout=15000)
    assert 'SYNTHETIC TEST REASONING' not in board.locator('#detail-output').inner_text()
    close_detail(board)
    return c


def acceptance(browser,origin,login,log):
    context=util.context_for(browser,origin)
    page=context.new_page();page.set_default_timeout(12000);faults=[]
    page.on('pageerror',lambda x:faults.append(util.scrub(x)))
    attestations={}
    try:
        page.goto(login,wait_until='domcontentloaded')
        launcher=page.get_by_role('button',name='任务看板',exact=True)
        expect(launcher).to_be_visible(timeout=25000)
        util.dismiss_notices(page)
        launcher.click()
        panel=page.locator('[data-taskboard-panel="dsh-taskboard-studio"]')
        expect(panel).to_be_visible()
        board=page.frame_locator('iframe[title="任务看板内容"]')
        expect(board.locator('#new')).to_be_enabled()
        first='Fixture success '+uuid.uuid4().hex[:5]
        before=read_calls(log)
        card=create(board,page,first,'fixture-success',checklist=True)
        assert read_calls(log)==before,'Creating a task issued a model request'
        # Click the description area (not title/actions) to open card body detail.
        detail(board,first,body_click=True)
        expect(board.locator('#detail-description')).to_contain_text('Second line of task description.')
        comment='Owner fixture comment.\nMust never be injected into model input.'
        board.locator('#detail-comment').fill(comment)
        board.locator('#comment-add').click()
        card=await_field(page,first,lambda c:any(x['text']==comment for x in c['comments']))
        expect(board.locator('#detail-comments')).to_contain_text('Owner fixture comment.')
        board.locator('#intervention-note').fill('Human fixture note, not model input.')
        board.locator('#intervention-required').click()
        card=await_field(page,first,lambda c:c['intervention']['mode']=='required')
        assert card['status']=='todo' and card.get('execution') is None
        board.locator('#intervention-clear').click()
        card=await_field(page,first,lambda c:c['intervention']['mode']=='clear')
        board.locator('#intervention-auto').click()
        card=await_field(page,first,lambda c:c['intervention']['mode']=='auto')
        assert card['status']=='todo' and card.get('execution') is None and read_calls(log)==before
        close_detail(board)
        print('PASS: card body opens read-only detail, comment and manual intervention controls persist independently, no dispatch.',flush=True)
        # Artificial same-origin parent source is not the iframe and is ignored.
        page.evaluate("(msg)=>window.postMessage(msg,location.origin)",{'type':'board-execute','workspaceId':card['workspaceId'],'cardId':card['id'],'version':card['version']})
        page.wait_for_timeout(250)
        assert read_calls(log)==before,'Untrusted bridge event issued a request'
        start(board,first)
        done=await_card(page,first,'finished')
        assert done['status']=='review' and done['sessionId']
        calls=calls_for(log,first)
        assert len(calls)==1,calls
        assert calls[0]['provider']==provider and calls[0]['model']=='fixture-success' and calls[0]['effort']=='fixture-deep'
        verify_message(attestations,done,calls[0],exact_prompt(first,DEFAULT_DESC))
        done=assert_handoff(board,page,done,exact_prompt(first,DEFAULT_DESC))
        terminal_cancel=page.evaluate('async arg=>await fetch("/studio-taskboard-api/cards/"+arg.id+"/cancel?workspace="+encodeURIComponent(arg.ws),{method:"POST",headers:{"Content-Type":"application/json","X-Board-Request":"local"},body:JSON.stringify({version:arg.version})}).then(r=>r.status)',{'id':done['id'],'ws':done['workspaceId'],'version':done['version']})
        assert terminal_cancel==409,terminal_cancel
        expect(panel).to_be_visible() # explicit execute does not change native panel
        print('PASS: native catalog, actual selected reasoning, no call on create, exactly one ordinary local-adapter request and finished→review.',flush=True)
        # Repeating the stale start cannot enqueue another request.
        retry=page.evaluate("""async arg=>await fetch('/studio-taskboard-api/cards/'+arg.id+'/start?workspace='+encodeURIComponent(arg.ws),
          {method:'POST',headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify({version:arg.version})}).then(r=>r.status)""",
          {'id':card['id'],'ws':card['workspaceId'],'version':card['version']})
        assert retry==409
        assert len(calls_for(log,first))==1
        # Start by drag from todo to doing. Reuse the real existing session
        # explicitly selected for a new card, and apply its different effort.
        dragtitle='Fixture drag '+uuid.uuid4().hex[:5]
        board.locator('#refresh').click()
        dragprompt='  Use the supplied task facts only.\nPreserve line breaks.  '
        dragged=create(board,page,dragtitle,'fixture-success',effort='fixture-quick',session=done['sessionId'],description='',prompt=dragprompt)
        assert not calls_for(log,dragtitle)
        board.locator('article[data-id="'+dragged['id']+'"]').drag_to(board.locator('.lane[data-status="doing"]'))
        dragged_done=await_card(page,dragtitle,'finished')
        assert dragged_done['sessionId']==done['sessionId'] and dragged_done['status']=='review'
        dragcalls=calls_for(log,dragtitle)
        assert len(dragcalls)==1 and dragcalls[0]['effort']=='fixture-quick'
        verify_message(attestations,dragged_done,dragcalls[0],exact_prompt(dragtitle,'',dragprompt))
        dragged_done=assert_handoff(board,page,dragged_done,exact_prompt(dragtitle,'',dragprompt))
        print('PASS: actual drag dispatches once, explicitly linked existing session reused, exact changed reasoning used.',flush=True)
        # Detail status change uses the same dispatch pathway.
        detailtitle='Fixture detail '+uuid.uuid4().hex[:5]
        board.locator('#refresh').click()
        detailed=create(board,page,detailtitle,'fixture-success',description=' \n ',prompt='  ')
        edit(board,detailtitle)
        board.locator('#status').select_option('doing')
        board.locator('#save').click()
        expect(board.locator('#editor')).not_to_be_visible()
        close_detail(board)
        detaildone=await_card(page,detailtitle,'finished')
        detailcalls=calls_for(log,detailtitle)
        assert detaildone['status']=='review' and len(detailcalls)==1
        verify_message(attestations,detaildone,detailcalls[0],detailtitle)
        detaildone=assert_handoff(board,page,detaildone,detailtitle)
        print('PASS: detail status change todo→doing dispatches once.',flush=True)
        # Complete one card only through the human review confirmation.
        board.locator('#refresh').click()
        edit(board,first)
        board.locator('#status').select_option('done')
        board.locator('#save').click()
        board.locator('#confirm-yes').click()
        expect(board.locator('#editor')).not_to_be_visible()
        close_detail(board)
        board.get_by_role('button',name=first,exact=True).wait_for()
        page.wait_for_timeout(180)
        accepted=next(c for c in state(page)['cards'] if c['title']==first)
        assert accepted['status']=='done' and accepted['execution']['id']==done['execution']['id']
        assert len(calls_for(log,first))==1
        # Reject a second result back to doing: no model until explicit rework.
        edit(board,detailtitle)
        board.locator('#status').select_option('doing')
        reworkdesc='Updated detail description only.'
        reworkprompt='Use this revised execution prompt.\nSecond instruction.'
        board.locator('#description').fill(reworkdesc)
        board.locator('#execution-prompt').fill(reworkprompt)
        board.locator('#save').click()
        expect(board.locator('#editor')).not_to_be_visible()
        close_detail(board)
        expect(board.get_by_role('button',name=detailtitle,exact=True)).to_be_visible()
        reopened=next(c for c in state(page)['cards'] if c['title']==detailtitle)
        assert reopened['status']=='doing' and reopened['execution']['id']==detaildone['execution']['id']
        assert len(calls_for(log,detailtitle))==1
        start(board,detailtitle)
        deadline=time.monotonic()+25
        while time.monotonic()<deadline:
            reworked=next(c for c in state(page)['cards'] if c['title']==detailtitle)
            if reworked['status']=='review' and reworked['execution']['id']!=detaildone['execution']['id']:break
            page.wait_for_timeout(200)
        else:raise AssertionError('Explicit rework did not finish')
        assert reworked['sessionId']==detaildone['sessionId']
        assert len(calls_for(log,detailtitle))==2
        verify_message(attestations,reworked,calls_for(log,detailtitle)[-1],exact_prompt(detailtitle,reworkdesc,reworkprompt))
        reworked=assert_handoff(board,page,reworked,exact_prompt(detailtitle,reworkdesc,reworkprompt))
        assert [h['attemptId'] for h in reworked['handoffs']]==[detaildone['execution']['id'],reworked['execution']['id']]
        assert [h['text'] for h in reworked['handoffs']]==[expected_summary(detailtitle,detailtitle),expected_summary(detailtitle,exact_prompt(detailtitle,reworkdesc,reworkprompt))]
        print('PASS: handoff text proven from exact official assistant turn; prior handoff retained across rework.',flush=True)
        print('PASS: human confirmation moves only approved card to done; rejection alone does not execute; explicit rework creates new attempt in same session.',flush=True)
        failed='Fixture failure '+uuid.uuid4().hex[:5]
        board.locator('#refresh').click()
        initial_failure_prompt='Initial custom execution prompt.'
        create(board,page,failed,'fixture-failure',prompt=initial_failure_prompt)
        start(board,failed)
        unsuccessful=await_card(page,failed,'failed')
        assert unsuccessful['status']=='doing'
        failed_calls=calls_for(log,failed)
        assert len(failed_calls)==1 and failed_calls[0]['effort']=='fixture-deep'
        verify_message(attestations,unsuccessful,failed_calls[0],exact_prompt(failed,DEFAULT_DESC,initial_failure_prompt))
        print('PASS: actual official failed turn, not false review; one model request.',flush=True)
        # Explicit retry may select another model. It must create a new
        # durable attempt, retain the same linked session, and never replay
        # merely because the old card appeared in a refresh.
        board.locator('#refresh').click()
        edit(board,failed)
        board.locator('#model').select_option(json.dumps([provider,'fixture-success'],separators=(',',':')))
        board.locator('#reasoning').select_option('fixture-quick')
        retrydesc='Edited failure description.'
        retryprompt='New custom retry prompt.\nDo not invent instructions.'
        board.locator('#description').fill(retrydesc)
        board.locator('#execution-prompt').fill(retryprompt)
        board.locator('#save').click()
        expect(board.locator('#editor')).not_to_be_visible()
        close_detail(board)
        expect(board.get_by_role('button',name=failed,exact=True)).to_be_visible()
        assert len(calls_for(log,failed))==1
        start(board,failed)
        retried=await_card(page,failed,'finished')
        retrycalls=calls_for(log,failed)
        assert retried['sessionId']==unsuccessful['sessionId'] and retried['execution']['id']!=unsuccessful['execution']['id']
        assert len(retrycalls)==2 and retrycalls[-1]['model']=='fixture-success' and retrycalls[-1]['effort']=='fixture-quick'
        verify_message(attestations,retried,retrycalls[-1],exact_prompt(failed,retrydesc,retryprompt))
        retried=assert_handoff(board,page,retried,exact_prompt(failed,retrydesc,retryprompt))
        print('PASS: explicit retry is a new attempt in same linked session and uses newly selected exact model.',flush=True)
        waiting='Fixture waits '+uuid.uuid4().hex[:5]
        board.locator('#refresh').click()
        create(board,page,waiting,'fixture-waiting')
        start(board,waiting)
        pending=await_card(page,waiting,'waiting')
        assert pending['status']=='doing' and pending['sessionId']
        waitcalls=calls_for(log,waiting)
        assert len(waitcalls)==1 and waitcalls[0]['effort']=='fixture-deep'
        verify_message(attestations,pending,waitcalls[0],exact_prompt(waiting,DEFAULT_DESC))
        detail(board,waiting)
        expect(board.locator('#detail-phase')).to_contain_text('等待',timeout=15000)
        board.locator('#intervention-note').fill('Manual annotation while authentic user question is pending.')
        board.locator('#intervention-required').click()
        pending=await_field(page,waiting,lambda c:c['intervention']['mode']=='required')
        assert pending['execution']['phase']=='waiting'
        board.locator('#intervention-clear').click()
        pending=await_field(page,waiting,lambda c:c['intervention']['mode']=='clear')
        assert pending['execution']['phase']=='waiting' and pending['status']=='doing'
        expect(board.locator('#detail-phase')).to_contain_text('等待')
        expect(board.locator('#detail-cancel-execution')).to_be_visible(timeout=10000)
        board.locator('#detail-cancel-execution').click()
        if board.locator('#confirm').is_visible():board.locator('#confirm-yes').click()
        canceled=await_card(page,waiting,'canceled')
        assert canceled['status']=='doing' and canceled['execution']['id']==pending['execution']['id']
        assert not canceled.get('handoffs') and len(calls_for(log,waiting))==1
        print('PASS: authentic ask-user waiting survives manual flag removal; actual own-turn cancellation ends as canceled/doing, not review.',flush=True)
        close_detail(board)
        return {c['id']:(c['status'],c.get('sessionId'),(c.get('execution') or {}).get('id'),c.get('handoffs',[]),c.get('intervention'),c.get('comments',[])) for c in state(page)['cards']},attestations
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
    print(f'PASS: {len(received)} official DSH durable user messages match exact title/description/custom Prompt, one per execution UUID, no labels, checklist, card IDs or invented rework instructions.',flush=True)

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
                        page=context.new_page();page.goto(login,wait_until='domcontentloaded')
                        expect(page.get_by_role('button',name='任务看板',exact=True)).to_be_visible(timeout=25000)
                        util.dismiss_notices(page)
                        page.get_by_role('button',name='任务看板',exact=True).click()
                        board=page.frame_locator('iframe[title="任务看板内容"]')
                        expect(board.locator('#new')).to_be_enabled()
                        for c in state(page)['cards']:
                            if c['id'] in expected:assert expected[c['id']]==(c['status'],c.get('sessionId'),(c.get('execution') or {}).get('id'),c.get('handoffs',[]),c.get('intervention'),c.get('comments',[]))
                        assert set(expected).issubset({c['id'] for c in state(page)['cards']})
                        page.wait_for_timeout(1500)
                        assert read_calls(log)==observed_before,'Restart/poll invoked a model again'
                        print('PASS: full official Host restart retains accepted/review states and linked attempt IDs, no duplicate dispatch.',flush=True)
                    finally:context.close()
                verify_official_user_messages(base,attestations)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1] if len(sys.argv)>1 else ROOT/'dsh-taskboard-studio-1.0.5.tgz').resolve())
