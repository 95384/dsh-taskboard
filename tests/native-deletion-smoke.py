"""Real pinned DSH 0.4.0-rc.1 + installed taskboard deletion acceptance.

    CHROMIUM_PATH=/path/to/chromium python tests/native-deletion-smoke.py /path/to/dsh-taskboard-1.0.17.tgz

No personal profile, external models, paid requests or remote browser traffic.
Uses official owner RPC for independent session verification and synthetic old
session/workspace fixtures. Actual card deletion always goes through the real
native iframe except deliberate malformed/stale/duplicate/active API probes.
"""
import os
import sys
import json
import socket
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

def request_delete(page,card,session=False,version=None,workspace=None,extra=None):
    source=dict(card)
    if workspace is not None:source['workspaceId']=workspace
    return native.api_write(page,source,'',{'version':card['version'] if version is None else version,'deleteSession':session,**(extra or {})},'DELETE')

def open_delete(board,title,editor=False):
    native.close_detail(board)
    if editor:
        native.edit(board,title);action=board.locator('#delete')
    else:
        native.detail(board,title);action=board.locator('#detail-delete')
    expect(action).to_be_visible();expect(action).to_be_enabled()
    action.click();expect(board.locator('#confirm')).to_be_visible()
    return board.locator('#confirm-delete-session')

def delete_ui(board,page,card,delete_session=False,cancel=False,editor=False,expected=200):
    checkbox=open_delete(board,card['title'],editor)
    if card.get('sessionId'):
        expect(checkbox).to_be_visible()
        expect(checkbox).not_to_be_checked()
        if delete_session:checkbox.check()
    else:
        expect(checkbox).not_to_be_visible()
        assert not delete_session
    matched=lambda request:request.method=='DELETE' and request.url.split('?')[0].endswith('/cards/'+card['id'])
    if cancel:
        seen=[]
        def observe(req):
            if matched(req):seen.append(req)
        page.on('request',observe)
        try:
            board.locator('#confirm-no').click()
            expect(board.locator('#confirm')).not_to_be_visible()
            page.wait_for_timeout(220)
            assert not seen,'Canceling confirmation initiated a deletion request'
            assert record(page,card)==card
        finally:page.remove_listener('request',observe)
        if editor:
            board.locator('#cancel').click();expect(board.locator('#editor')).not_to_be_visible()
        native.close_detail(board)
        return
    with page.expect_response(lambda r:matched(r.request),timeout=22000) as result:
        board.locator('#confirm-yes').click()
    response=result.value
    assert response.request.post_data_json=={'version':card['version'],'deleteSession':delete_session},response.request.post_data_json
    payload=response.json()
    if response.status!=expected:
        print('Unexpected checked deletion status:',response.status,payload,'latest card:',record(page,card),flush=True)
        if card.get('sessionId'):
            print('Official list/state after result:',exists(page,card['sessionId']),rpc(page,'session/state',{'sessionId':card['sessionId']},require_ok=False),flush=True)
    assert response.status==expected,payload
    if expected==200:
        assert payload.get('deleted') is True or payload.get('ok') is True,payload
        assert payload.get('sessionDeleted') is delete_session,payload
        expect(native.task_card(board,card['title'])).to_have_count(0,timeout=20000)
        assert record(page,card) is None
        expect(board.locator('#detail')).not_to_be_visible()
        expect(board.locator('#editor')).not_to_be_visible()
    else:
        assert payload.get('error'),payload
        expect(native.task_card(board,card['title'])).to_be_visible()
        wait_for(page,lambda:record(page,card),'failed deletion retains original card')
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
    for choice in [False,True]:
        refused=request_delete(page,before,session=choice)
        assert refused['status']==409,refused
        assert record(page,card)==before
        assert exists(page,before['sessionId'])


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
    deleted=set();preserved=set();deleted_cards=set();cold_targets=[]
    try:
        workspace=native.state(page)['workspaces'][0]['id']
        # Standalone task, detail Delete + Cancel, then confirm. No linked
        # Session can be created/deleted by this branch.
        plain=native.create(board,page,unique('Standalone deletion fixture'),'fixture-success')
        before=official_sessions(page);calls=native.read_calls(log)
        delete_ui(board,page,plain,cancel=True)
        assert official_sessions(page)==before and native.read_calls(log)==calls
        delete_ui(board,page,plain);deleted_cards.add(plain['id'])
        assert official_sessions(page)==before and native.read_calls(log)==calls
        print('PASS: actual detail Delete, cancel zero writes, standalone deletion has no checkbox/no session effect.',flush=True)
        # An independently created ordinary DSH session with durable content.
        keep_prompt=unique('Fixture success');keep=manual_session(page,workspace,keep_prompt,log=log)
        kept=fixture_card(board,page,workspace,unique('Keep manual DSH session fixture'),keep)
        calls=native.read_calls(log)
        delete_ui(board,page,kept,delete_session=False,editor=True)
        deleted_cards.add(kept['id']);preserved.add(keep)
        assert exists(page,keep) and native.read_calls(log)==calls
        print('PASS: editor Delete optional checkbox defaults unchecked; associated actual manual DSH session retained.',flush=True)
        # Actual card-created active execution cannot be erased from the board
        # before its known official result exists. After exact own cancel, the
        # explicitly selected checkbox may remove its Session.
        pending=native.create(board,page,unique('Fixture waits'),'fixture-waiting')
        native.start(board,pending['title']);pending=native.await_card(page,pending['title'],'waiting')
        confirm_active_block(board,page,pending)
        assert official_state(page,pending['sessionId'])['running']
        native.detail(board,pending['title']);expect(board.locator('#detail .detail-phase')).to_contain_text('等待');native.close_detail(board)
        native.board_action(board,pending['title'],selector='.cancel-action')
        expect(board.locator('#confirm')).to_be_visible();board.locator('#confirm-yes').click()
        canceled=native.await_card(page,pending['title'],'canceled')
        wait_for(page,lambda:not official_state(page,canceled['sessionId'])['running'],'canceled session idle')
        calls=native.read_calls(log)
        hot=delete_ui(board,page,canceled,delete_session=True,expected=409)
        assert ('重新启动' in hot['error'] or '重启' in hot['error']) and '不要打开' in hot['error'],hot
        assert record(page,canceled)==canceled and exists(page,canceled['sessionId'])
        assert native.read_calls(log)==calls
        cold_targets.append(canceled)
        print('PASS: both API branches reject active task; after actual own cancellation the live DSH holder is safely refused with restart instructions, task/session remain unchanged.',flush=True)
        # Actual successful task; retain an ordinary official fork which must
        # not be included in official cascaded side/subagent deletion set.
        run=native.create(board,page,unique('Fixture success'),'fixture-success')
        native.start(board,run['title']);run=native.await_card(page,run['title'],'finished')
        run=native.assert_handoff(board,page,run,run['title'])
        fork=rpc(page,'session/fork',{'sessionId':run['sessionId']})['sessionId']
        wait_for(page,lambda:exists(page,fork),'ordinary official fork listed');preserved.add(fork)
        calls=native.read_calls(log)
        delete_ui(board,page,run,delete_session=True,cancel=True)
        assert exists(page,run['sessionId']) and record(page,run)==run
        # Both original and fork are genuine independently retained Sessions.
        # RC1 cannot close an API-created live holder individually; only a full
        # Host restart yields a cold, safely deletable original.
        cold_targets.append(run)
        assert exists(page,fork) and exists(page,keep) and native.read_calls(log)==calls
        print('PASS: completed execution, checked confirmation cancel preserves all; ordinary fork exists independently for later cold deletion test.',flush=True)
        # Shared manually created session: no checkbox selected can detach
        # one card, but true must never remove the other card\'s conversation.
        shared_prompt=unique('Fixture success');shared=manual_session(page,workspace,shared_prompt,log=log)
        a=fixture_card(board,page,workspace,unique('Shared fixture A'),shared)
        b=fixture_card(board,page,workspace,unique('Shared fixture B'),shared)
        print('PASS: two tasks linked to the same genuine manual DSH conversation, ready for cold shared/exclusive checks.',flush=True)
        # A non-task live conversation with a pending manual queue must not be
        # canceled or have queued work discarded by a task deletion.
        wait_prompt=unique('Fixture waits');manual=manual_session(page,workspace,wait_prompt,'fixture-waiting',log=log)
        queue_card=fixture_card(board,page,workspace,unique('External manual running and queued work'),manual)
        queue_prompt=unique('Fixture success');queued_id=send_prompt(page,manual,queue_prompt)
        queue=wait_for(page,lambda:next((i for i in (official_state(page,manual)['queue'] or []) if i.get('rpcId')==queued_id),None),'official manual queued item')
        calls=native.read_calls(log)
        delete_ui(board,page,queue_card,delete_session=True,expected=409)
        after=official_state(page,manual)
        assert after['running'] and any(i['id']==queue['id'] for i in after['queue']),after
        assert record(page,queue_card)==queue_card and native.read_calls(log)==calls
        # Native official stop keeps Inbox. If this release leaves a paused
        # queue, prove the independent cold/idle queue guard after stopping.
        rpc(page,'session/cancel',{'sessionId':manual})
        idle=wait_for(page,lambda:(lambda s:s if not s['running'] else None)(official_state(page,manual)),'manual turn stopped')
        queued=[i for i in idle['queue'] or [] if i['id']==queue['id']]
        assert queued,'Official manual cancel unexpectedly consumed the queued work'
        refused=request_delete(page,queue_card,True)
        assert refused['status']==409,refused
        assert any(i['id']==queue['id'] for i in official_state(page,manual)['queue'])
        rpc(page,'session/updateQueue',{'sessionId':manual,'itemId':queue['id'],'action':{'kind':'remove'}})
        wait_for(page,lambda:not (official_state(page,manual)['queue'] or []),'explicit native owner queue removal')
        assert native.read_calls(log)==calls
        # Once manual work is stopped and queue cleared, a cold restart is
        # still necessary for an API-created live Session in pinned RC1.
        cold_targets.append(queue_card)
        print('PASS: checked deletion refuses independent manual running/queued work including idle queue, preserves exact native queue until owner removes it; no extra prompt.',flush=True)
        # A second official Workspace and Session cannot be targeted through a
        # first-workspace card or wrong workspace URL. Preserve them at restart.
        other_dir=base/'other-project';other_dir.mkdir()
        other=rpc(page,'workspace/create',{'path':str(other_dir)})['workspace']['workspaceId']
        assert other!=workspace
        other_session=manual_session(page,other,unique('Fixture success'),log=log)
        other_card=fixture_card(board,page,other,unique('Other project unaffected fixture'),other_session)
        keep_card=fixture_card(board,page,workspace,unique('Retained task fixture'),keep)
        wrong=request_delete(page,keep_card,True,workspace=other)
        assert wrong['status'] in (400,404,409),wrong
        invalid=create_owner_card(page,workspace,{'title':'Foreign session binding rejected','sessionId':other_session})
        assert invalid['status'] in (400,409),invalid
        assert record(page,other_card)==other_card and record(page,keep_card)==keep_card
        preserved.add(other_session)
        assert len([c for c in native.read_calls(log) if c['purpose'] is None])==6,'Deletion unexpectedly dispatched/duplicated an actual local model request'
        assert not (set(official_sessions(page)) & deleted)
        assert preserved.issubset(set(official_sessions(page)))
        print('PASS: authoritative project and identity boundary rejects cross-workspace targeting; other task/session preserved.',flush=True)
        return {'deletedSessions':deleted,'preservedSessions':preserved,'deletedCards':deleted_cards,
            'retained':{c['id']:c for c in native.state(page)['cards']},'calls':native.read_calls(log),
            'coldTargets':cold_targets,'sharedA':a,'sharedB':b,'keep':keep}
    finally:ctx.close()


def cold_deletion(browser,origin,login,observed,log):
    ctx,page,board=open_board(browser,origin,login)
    deleted=observed['deletedSessions'];deleted_cards=observed['deletedCards'];preserved=observed['preservedSessions']
    keep=observed['keep'];a=observed['sharedA'];b=observed['sharedB'];shared=a['sessionId']
    try:
        assert {c['id']:c for c in native.state(page)['cards']}==observed['retained']
        for card in observed['coldTargets']+[a,b]:
            # Passive official state proves we are no longer holding an Agent,
            # rather than bypassing the RC1 ownership lock. Never open any
            # target Session in between shutdown and checked deletion.
            assert not official_state(page,card['sessionId'])['active'],card['title']
            assert record(page,card)==card
        calls=native.read_calls(log);assert calls==observed['calls']
        print('PASS: full actual Host stop/restart leaves target Sessions cold, same task versions, no resumed models.',flush=True)
        for card in observed['coldTargets']:
            delete_ui(board,page,card,delete_session=True)
            absent(page,card['sessionId']);deleted.add(card['sessionId']);deleted_cards.add(card['id'])
            assert preserved.issubset(set(official_sessions(page))) and native.read_calls(log)==calls
        print('PASS: after restart confirmed checked deletion removes cold canceled/completed task sessions and cold existing manual session; ordinary fork and other Sessions remain.',flush=True)
        calls=native.read_calls(log)
        delete_ui(board,page,a,delete_session=True,expected=409)
        assert record(page,a)==a and record(page,b)==b and exists(page,shared)
        delete_ui(board,page,a,delete_session=False)
        assert record(page,b)==b and exists(page,shared)
        deleted_cards.add(a['id'])
        # Stale and forged deletion requests must not remove a card/call the
        # official registry. Mutate its title for a real stale owner version.
        older=b;new_title=b['title']+' changed'
        changed=native.api_write(page,b,'',{'version':b['version'],'title':new_title},'PATCH')
        assert changed['status']==200,changed
        b=changed['body'];assert b['version']>older['version']
        stale=request_delete(page,older,True)
        assert stale['status']==409,stale
        forged=request_delete(page,b,True,extra={'sessionId':keep})
        assert forged['status'] in (400,409),forged
        assert record(page,b)==b and exists(page,shared) and exists(page,keep)
        # Two concurrent authentic requests for the same exact card version.
        outcomes=page.evaluate('''async c=>await Promise.all([1,2].map(async()=>{
          const r=await fetch('/studio-taskboard-api/cards/'+c.id+'?workspace='+encodeURIComponent(c.workspaceId),
            {method:'DELETE',headers:{'Content-Type':'application/json','X-Board-Request':'local'},body:JSON.stringify({version:c.version,deleteSession:true})});
          return {status:r.status,body:await r.json()};
        }))''',b)
        assert sorted(x['status'] for x in outcomes) in ([200,404],[200,409]),outcomes
        assert [x['body'].get('sessionDeleted') for x in outcomes if x['status']==200]==[True],outcomes
        absent(page,shared);deleted.add(shared);deleted_cards.add(b['id'])
        assert exists(page,keep) and record(page,b) is None and native.read_calls(log)==calls
        print('PASS: shared checked 409 protects both cards/session; unchecked detaches only one. Checked exclusive manual Session deleted once under concurrent duplicate, stale/forged requests refused.',flush=True)
        assert native.read_calls(log)==observed['calls']
        observed['retained']={c['id']:c for c in native.state(page)['cards']}
        return observed
    finally:ctx.close()


def run(tgz):
    cli=util.executable();assert cli[0]=='node'
    node_modules=Path(cli[-1]).resolve().parents[3]
    llm=node_modules/'@deepseek-ai'/'dsh-llm'/'lib'/'index.js';assert llm.is_file()
    with tempfile.TemporaryDirectory(prefix='dsh-native-delete-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=util.isolated_env(base)
        log=base/'local-model-calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(llm)})
        patch=base/'test-only.patch.yml'
        patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(native.fixture))+'\n')
        util.cli_cmd(cli,ws,env,'--profile',util.PROFILE,'--from-default-profile','web','--help')
        util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((util.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{util.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with native.boot(cli,ws,env,base,port,patch) as login:observed=acceptance(browser,origin,login,base,log)
                with native.boot(cli,ws,env,base,port,patch) as login:observed=cold_deletion(browser,origin,login,observed,log)
                with native.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=open_board(browser,origin,login)
                    try:
                        for sid in observed['deletedSessions']:absent(page,sid)
                        assert observed['preservedSessions'].issubset(set(official_sessions(page)))
                        assert {c['id']:c for c in native.state(page)['cards']}==observed['retained']
                        assert not ({c['id'] for c in native.state(page)['cards']}&observed['deletedCards'])
                        page.wait_for_timeout(1000)
                        assert native.read_calls(log)==observed['calls'],'Restart caused another model request'
                    finally:ctx.close()
                print('PASS: real official Host restart retains only intended cards/Sessions, deleted session history cannot be opened, no residual/recreated board rows or duplicate model calls.',flush=True)
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)!=2:raise SystemExit(__doc__)
    run(Path(sys.argv[1]).resolve())
