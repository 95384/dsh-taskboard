"""Real official DSH 0.4.0-rc.1 or rc.2 task-only deletion acceptance.

    CHROMIUM_PATH=/path/to/chromium python tests/native-deletion-smoke.py /path/to/dsh-taskboard-1.0.20.tgz

No personal profile, external models, paid requests or remote browser traffic.
Checks actual native iframe owner action and independent official Session RPCs.
"""
import os
import sys
import json
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('native_execution',HERE/'native-execution-smoke.py')
native=module_from_spec(spec);spec.loader.exec_module(native)
util=native.util
API=native.API
PANEL='[data-taskboard-panel="dsh-taskboard-studio"]'


def unique(prefix):return prefix+' '+uuid.uuid4().hex[:5]

def rpc(page,method,request,parameter='request',require_ok=True):
    answer=page.evaluate('''async arg=>{
      const r=await fetch('/api/'+arg.method,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({type:'client-request',rpcId:arg.rpcId,method:arg.method,payload:{args:{[arg.parameter]:arg.request}}})});
      let body;try{body=await r.json()}catch{body={}}return {status:r.status,body};
    }''',{'method':method,'rpcId':str(uuid.uuid4()),'parameter':parameter,'request':request})
    result=answer['body'].get('result') or {}
    if require_ok:
        assert answer['status']==200 and result.get('ok') is True,(method,answer)
        return result['value']
    return result

def official_sessions(page):
    # Not the board API, and not a mocked fixture list. Official all-session
    # summaries include ordinary and cold Sessions, without resuming them.
    return {r['sessionId']:r for r in rpc(page,'session/list',{},parameter='_request')['items']}

def official_state(page,session):
    return rpc(page,'session/state',{'sessionId':session})

def wait_for(page,predicate,description,timeout=20):
    deadline=time.monotonic()+timeout
    latest=None
    while time.monotonic()<deadline:
        latest=predicate()
        if latest:return latest
        page.wait_for_timeout(150)
    raise AssertionError(f'Expected {description}; latest: {latest}')

def exists(page,session):return session in official_sessions(page)

def absent(page,session):
    wait_for(page,lambda:not exists(page,session),'session absent from official session/list')
    # A separate official passive state RPC must also fail, rather than merely
    # hide the row from a taskboard filter or mark it archived.
    result=rpc(page,'session/state',{'sessionId':session},require_ok=False)
    assert result.get('ok') is False,(session,result)
    assert 'not-found' in json.dumps(result),(session,result)

def manual_session(page,workspace,prompt=None,model='fixture-success',log=None):
    session=rpc(page,'session/create',{'workspaceId':workspace,'sessionId':str(uuid.uuid4())})['sessionId']
    wait_for(page,lambda:exists(page,session),'manual DSH session listed')
    if prompt is not None:
        rpc(page,'session/selectModel',{'sessionId':session,'provider':native.provider,'model':model,'reasoningEffort':'fixture-quick'})
        send_prompt(page,session,prompt)
        if log is not None:
            wait_for(page,lambda:any(c['sessionId']==session and c['userText']==prompt and c['purpose'] is None for c in native.read_calls(log)),'actual local deterministic provider received manual prompt')
        if model=='fixture-waiting':
            wait_for(page,lambda:official_state(page,session)['running'] and official_state(page,session)['pendingInput'],'actual manual wait')
        else:
            wait_for(page,lambda:(lambda s:not s['running'] and not s['queue'])(official_state(page,session)),'manual session idle after deterministic reply')
    return session

def send_prompt(page,session,text):
    request=str(uuid.uuid4())
    out=rpc(page,'session/prompt',{'sessionId':session,'requestId':request,'mode':'queue','content':[{'type':'text','text':text}]})
    assert out.get('accepted') is True,out
    return request

def record(page,card):return next((x for x in native.state(page)['cards'] if x['id']==card['id']),None)

def fixture_card(board,page,workspace,title,session=None,model='fixture-success'):
    # For synthetic test setup only: create owner-controlled card in exact
    # requested workspace. The actual irreversible action below is native UI.
    data={'title':title,'executionPrompt':'','modelSelection':{'provider':native.provider,'model':model,'reasoningEffort':'fixture-quick'}}
    if session is not None:data['sessionId']=session
    answer=create_owner_card(page,workspace,data)
    assert answer['status']==201,answer
    card=answer['body']
    assert card['status']=='todo' and card.get('sessionId')==session and card.get('execution') is None,card
    expect(board.get_by_role('button',name=title,exact=True)).to_be_visible(timeout=15000)
    return card

def create_owner_card(page,workspace,data):
    return page.evaluate('''async arg=>{
      const r=await fetch('/studio-taskboard-api/cards?workspace='+encodeURIComponent(arg.w),
        {method:'POST',headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify(arg.body)});
      return {status:r.status,body:await r.json()};
    }''',{'w':workspace,'body':data})

def official_history(page,session):
    return rpc(page,'session/events',{'address':{'kind':'session','sessionId':session},'maxMessages':100})['records']


def session_snapshot(page,session):
    rows=official_sessions(page);assert session in rows
    return {'row':rows[session],'state':official_state(page,session),'history':official_history(page,session)}


def request_delete(page,card,choice=None,version=None,workspace=None,extra=None):
    source=dict(card)
    if workspace is not None:source['workspaceId']=workspace
    body={'version':card['version'] if version is None else version}
    if choice is not None:body['deleteSession']=choice
    body.update(extra or {})
    return native.api_write(page,source,'',body,'DELETE')


def open_delete(board,title,editor=False):
    native.close_detail(board)
    if editor:
        native.edit(board,title);action=board.locator('#delete')
    else:
        native.detail(board,title);action=board.locator('#detail-delete')
    expect(action).to_be_visible();expect(action).to_be_enabled()
    expect(action).to_have_text('删除任务')
    action.click();expect(board.locator('#confirm')).to_be_visible()
    assert not board.locator('#confirm-delete-session,#confirm-delete-option,#confirm-session-identity').count(), 'Removed session-deletion controls still exist'
    expect(board.locator('#confirm-text')).to_contain_text('会话')
    assert '勾选' not in board.locator('#confirm').inner_text()


def delete_ui(board,page,card,cancel=False,editor=False,expected=200):
    open_delete(board,card['title'],editor)
    matched=lambda request:request.method=='DELETE' and request.url.split('?')[0].endswith('/cards/'+card['id'])
    if cancel:
        seen=[]
        def observe(req):
            if matched(req):seen.append(req)
        page.on('request',observe)
        try:
            board.locator('#confirm-no').click();expect(board.locator('#confirm')).not_to_be_visible()
            page.wait_for_timeout(150)
            assert not seen,'Canceling confirmation initiated a deletion request'
            assert record(page,card)==card
        finally:page.remove_listener('request',observe)
        if editor:
            board.locator('#cancel').click();expect(board.locator('#editor')).not_to_be_visible()
        native.close_detail(board);return
    with page.expect_response(lambda r:matched(r.request)) as result:
        board.locator('#confirm-yes').click()
    response=result.value;payload=response.json()
    assert response.request.post_data_json=={'version':card['version']},response.request.post_data_json
    assert response.status==expected,payload
    if expected==200:
        assert payload=={'deleted':True,'sessionDeleted':False},payload
        expect(native.task_card(board,card['title'])).to_have_count(0,timeout=20000)
        assert record(page,card) is None
        expect(board.locator('#detail')).not_to_be_visible()
        expect(board.locator('#editor')).not_to_be_visible()
    else:
        assert payload.get('error'),payload
        expect(native.task_card(board,card['title'])).to_be_visible()
        assert record(page,card) is not None
        if editor:
            board.locator('#cancel').click();expect(board.locator('#editor')).not_to_be_visible()
        native.close_detail(board)
    return payload


def confirm_active_block(board,page,card):
    native.detail(board,card['title'])
    button=board.locator('#detail-delete')
    if button.is_visible():expect(button).to_be_disabled()
    native.close_detail(board)
    before=record(page,card)
    for choice in [None,False]:
        refused=request_delete(page,before,choice)
        assert refused['status']==409,refused
        assert record(page,card)==before
    refusal=request_delete(page,before,True)
    assert refusal['status']==400,refusal
    assert record(page,card)==before and exists(page,before['sessionId'])

def open_board(browser,origin,login):
    ctx=util.context_for(browser,origin)
    page=ctx.new_page();page.set_default_timeout(12000)
    page.goto(login,wait_until='domcontentloaded')
    launcher=page.get_by_role('button',name='任务看板',exact=True)
    expect(launcher).to_be_visible(timeout=25000)
    util.dismiss_notices(page)
    gate=page.evaluate("async()=>await (await fetch('/dsh-taskboard-package-status')).json()")
    assert gate['ready'] is True,gate
    launcher.click();expect(page.locator(PANEL)).to_be_visible(timeout=15000)
    board=page.frame_locator('iframe[title="任务看板内容"]')
    expect(board.locator('#new')).to_be_enabled(timeout=15000)
    return ctx,page,board



def acceptance(browser,origin,login,base,log):
    ctx,page,board=open_board(browser,origin,login)
    deleted_cards=set();preserved=set()
    try:
        workspace=native.state(page)['workspaces'][0]['id']
        plain=native.create(board,page,unique('Standalone deletion fixture'),'fixture-success')
        before=official_sessions(page);calls=native.read_calls(log)
        delete_ui(board,page,plain,cancel=True);delete_ui(board,page,plain)
        deleted_cards.add(plain['id'])
        assert official_sessions(page)==before and native.read_calls(log)==calls
        print('PASS: actual detail Delete confirmation has no checkbox, Cancel zero writes, standalone task-only DELETE body exactly {version}.',flush=True)
        keep=manual_session(page,workspace,unique('Fixture success'),log=log)
        kept=fixture_card(board,page,workspace,unique('Keep manual DSH session fixture'),keep)
        evidence=session_snapshot(page,keep);calls=native.read_calls(log)
        assert evidence['state']['active'] and not evidence['state']['running'] and evidence['history']
        delete_ui(board,page,kept,cancel=True,editor=True)
        delete_ui(board,page,kept,editor=True)
        deleted_cards.add(kept['id']);preserved.add(keep)
        assert session_snapshot(page,keep)==evidence and native.read_calls(log)==calls
        print('PASS: actual editor Delete removes linked card immediately while hot manual Session, exact independent official history/state, remain unchanged, no Host restart.',flush=True)
        pending=native.create(board,page,unique('Fixture waits'),'fixture-waiting')
        native.start(board,pending['title']);pending=native.await_card(page,pending['title'],'waiting')
        confirm_active_block(board,page,pending)
        assert official_state(page,pending['sessionId'])['running']
        native.detail(board,pending['title']);expect(board.locator('#detail .detail-phase')).to_contain_text('等待');native.close_detail(board)
        native.board_action(board,pending['title'],selector='.cancel-action')
        expect(board.locator('#confirm')).to_be_visible();board.locator('#confirm-yes').click()
        canceled=native.await_card(page,pending['title'],'canceled')
        wait_for(page,lambda:not official_state(page,canceled['sessionId'])['running'],'canceled official Session idle')
        evidence=session_snapshot(page,canceled['sessionId']);calls=native.read_calls(log)
        delete_ui(board,page,canceled)
        deleted_cards.add(canceled['id']);preserved.add(canceled['sessionId'])
        assert session_snapshot(page,canceled['sessionId'])==evidence and native.read_calls(log)==calls
        print('PASS: active own task rejects default/legacy false, forged true=400; after actual native cancel task-only delete preserves original hot Session and canceled history.',flush=True)
        run=native.create(board,page,unique('Fixture success'),'fixture-success')
        native.start(board,run['title']);run=native.await_card(page,run['title'],'finished')
        run=native.assert_handoff(board,page,run,run['title'])
        sid=run['sessionId'];evidence=session_snapshot(page,sid);calls=native.read_calls(log)
        # Explicit old deletion intent MUST be refused, not downgraded.
        rejected=request_delete(page,run,True);assert rejected['status']==400,rejected
        assert record(page,run)==run and session_snapshot(page,sid)==evidence
        delete_ui(board,page,run)
        assert session_snapshot(page,sid)==evidence and native.read_calls(log)==calls
        deleted_cards.add(run['id']);preserved.add(sid)
        print('PASS: completed automatic task-linked live Session and all actual official messages preserved; legacy deleteSession:true=400, only explicit current task confirm succeeds.',flush=True)
        shared=manual_session(page,workspace,unique('Fixture success'),log=log)
        a=fixture_card(board,page,workspace,unique('Shared fixture A'),shared)
        b=fixture_card(board,page,workspace,unique('Shared fixture B'),shared)
        evidence=session_snapshot(page,shared);calls=native.read_calls(log)
        delete_ui(board,page,a)
        assert record(page,b)==b and session_snapshot(page,shared)==evidence
        deleted_cards.add(a['id'])
        # Backwards compatible false is intentionally safe. First update a
        # real visible title, then probe old version and invalid target body.
        older=b;changed=native.api_write(page,b,'',{'version':b['version'],'title':b['title']+' changed'},'PATCH')
        assert changed['status']==200,changed;b=changed['body']
        assert request_delete(page,older)['status']==409
        assert request_delete(page,b,extra={'sessionId':keep})['status']==400
        assert record(page,b)==b and session_snapshot(page,shared)==evidence
        outcomes=page.evaluate('''async c=>await Promise.all([1,2].map(async()=>{
          const r=await fetch('/studio-taskboard-api/cards/'+c.id+'?workspace='+encodeURIComponent(c.workspaceId),
            {method:'DELETE',headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify({version:c.version,deleteSession:false})});
          return {status:r.status,body:await r.json()};
        }))''',b)
        assert sorted(x['status'] for x in outcomes) in ([200,404],[200,409]),outcomes
        assert [x['body'] for x in outcomes if x['status']==200]==[{'deleted':True,'sessionDeleted':False}],outcomes
        assert record(page,b) is None and session_snapshot(page,shared)==evidence and native.read_calls(log)==calls
        deleted_cards.add(b['id']);preserved.add(shared)
        print('PASS: shared linked Session never affected by either card deletion; real version conflict + forged target rejected, concurrent legacy false at most one success.',flush=True)
        # Card-only action must never stop unrelated manual work or toss its
        # Inbox, even while the manually linked Session is waiting for input.
        manual=manual_session(page,workspace,unique('Fixture waits'),'fixture-waiting',log=log)
        queue_card=fixture_card(board,page,workspace,unique('External manual running and queued work'),manual)
        queued_id=send_prompt(page,manual,unique('Fixture success'))
        queue=wait_for(page,lambda:next((i for i in (official_state(page,manual)['queue'] or []) if i.get('rpcId')==queued_id),None),'official manual queued item')
        evidence=session_snapshot(page,manual);calls=native.read_calls(log)
        delete_ui(board,page,queue_card)
        assert session_snapshot(page,manual)==evidence and native.read_calls(log)==calls
        deleted_cards.add(queue_card['id']);preserved.add(manual)
        # Only the synthetic test owner now separately cancels and removes
        # its exact native pending message, never through task deletion.
        rpc(page,'session/cancel',{'sessionId':manual})
        idle=wait_for(page,lambda:(lambda s:s if not s['running'] else None)(official_state(page,manual)),'manual turn stopped')
        assert any(i['id']==queue['id'] for i in idle['queue'])
        rpc(page,'session/updateQueue',{'sessionId':manual,'itemId':queue['id'],'action':{'kind':'remove'}})
        wait_for(page,lambda:not (official_state(page,manual)['queue'] or []),'explicit native queue removal')
        assert native.read_calls(log)==calls
        print('PASS: card-only deletion leaves actual unrelated manual waiting turn, queued request, history and Session unchanged; no cancel/queue modification by board.',flush=True)
        other_dir=base/'other-project';other_dir.mkdir()
        other=rpc(page,'workspace/create',{'path':str(other_dir)})['workspace']['workspaceId']
        assert other!=workspace
        other_session=manual_session(page,other,unique('Fixture success'),log=log)
        other_card=fixture_card(board,page,other,unique('Other project unaffected fixture'),other_session)
        keep_card=fixture_card(board,page,workspace,unique('Retained unsettled execution fixture'),keep)
        # Same native iframe, same board view: both project cards are visible
        # simultaneously without changing a workspace or tab.
        for visible in (other_card,keep_card):
            expect(board.get_by_role('button',name=visible['title'],exact=True)).to_be_visible()
        assert other_card['workspaceId']!=keep_card['workspaceId'] and other_card['sessionId']!=keep_card['sessionId']
        print('PASS: default all-project native panel simultaneously shows both distinct workspace cards, each with its original bound Session.',flush=True)
        wrong=request_delete(page,keep_card,workspace=other)
        assert wrong['status'] in (400,404,409),wrong
        invalid=create_owner_card(page,workspace,{'title':'Foreign session binding rejected','sessionId':other_session})
        assert invalid['status'] in (400,409),invalid
        assert record(page,other_card)==other_card and record(page,keep_card)==keep_card
        preserved.add(other_session)
        assert len([c for c in native.read_calls(log) if c['purpose'] is None])==6
        assert preserved.issubset(set(official_sessions(page)))
        print('PASS: cross-workspace target mismatch refused, unrelated other project card/session retained. Exactly six synthetic requests, none from deletion.',flush=True)
        return {'deletedCards':deleted_cards,'preservedSessions':preserved,'histories':{s:official_history(page,s) for s in preserved},
            'retained':{c['id']:c for c in native.state(page)['cards']},'calls':native.read_calls(log),'unresolved':keep_card}
    finally:ctx.close()


def seed_unresolved(profile,card,env,cwd):
    # Actual installed store in stopped disposable profile. Simulate an
    # interrupted preparation, not an official prompt or consumed model turn.
    entry=profile/'node_modules/dsh-taskboard/store.mjs';db=profile/'taskboard-studio-data'
    code="""import {pathToFileURL} from 'node:url';
const [entry,db,w,id,v]=process.argv.slice(1);const {BoardStore}=await import(pathToFileURL(entry).href);const s=new BoardStore(db);
try{const c=s.beginExecution(w,id,{version:Number(v)});const r=s.setExecutionPhase(w,id,c.execution.id,'uncertain','Synthetic interrupted preparation; no official input appended.');console.log(JSON.stringify(r));}finally{s.close();}"""
    proc=subprocess.run(['node','--no-warnings','--input-type=module','-e',code,str(entry),str(db),card['workspaceId'],card['id'],str(card['version'])],cwd=cwd,env=env,capture_output=True,text=True,timeout=25)
    assert proc.returncode==0,proc.stderr
    return json.loads(proc.stdout.strip().splitlines()[-1])


def restart_acceptance(browser,origin,login,observed,seed,log):
    ctx,page,board=open_board(browser,origin,login)
    try:
        assert observed['preservedSessions'].issubset(set(official_sessions(page)))
        for sid,history in observed['histories'].items():
            assert official_history(page,sid)==history,'Previously linked Session history changed after task-only deletion/restart'
        current={c['id']:c for c in native.state(page)['cards']}
        assert set(current)==set(observed['retained']) and not (set(current)&observed['deletedCards'])
        for cid,c in observed['retained'].items():
            if cid!=seed['id']:assert current[cid]==c
        uncertain=current[seed['id']]
        assert uncertain['execution']==seed['execution'] and uncertain['version']==seed['version'] and uncertain['execution']['phase']=='uncertain'
        assert not uncertain['execution'].get('submittedAt')
        confirm_active_block(board,page,uncertain)
        assert record(page,uncertain)==uncertain and exists(page,uncertain['sessionId'])
        page.wait_for_timeout(800)
        assert native.read_calls(log)==observed['calls'],'Host restart/deletion dispatched new model request'
        print('PASS: real full Host restart retains every intended Session with identical official history, no deleted task resurrection, unresolved attempt protected and not dispatched.',flush=True)
    finally:ctx.close()


def run(tgz):
    cli=util.executable();assert cli[0]=='node'
    node_modules=Path(cli[-1]).resolve().parents[3]
    llm=node_modules/'@deepseek-ai/dsh-llm/lib/index.js';assert llm.is_file()
    with tempfile.TemporaryDirectory(prefix='dsh-task-only-delete-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=util.isolated_env(base);log=base/'local-model-calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(llm)})
        patch=base/'test-only.patch.yml'
        patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(native.fixture))+'\n')
        util.cli_cmd(cli,ws,env,'--profile',util.PROFILE,'--from-default-profile','web','--help')
        util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'add',str(tgz))
        profile=base/'dsh/profiles'/util.PROFILE
        with socket.socket() as sock:sock.bind((util.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{util.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with native.boot(cli,ws,env,base,port,patch) as login:observed=acceptance(browser,origin,login,base,log)
                seed=seed_unresolved(profile,observed['unresolved'],env,ws)
                with native.boot(cli,ws,env,base,port,patch) as login:restart_acceptance(browser,origin,login,observed,seed,log)
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)!=2:raise SystemExit(__doc__)
    run(Path(sys.argv[1]).resolve())
