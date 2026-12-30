"""Unique Session ownership and passive follow acceptance on real DSH rc.1/rc.2.

    DSH_TEST_CLI=/path/to/dsh/lib/bin.js CHROMIUM_PATH=/path/to/chromium \
      python tests/native-session-follow-smoke.py OLD_1.0.21_TGZ NEW_TGZ

Actual official native panel, Session RPC and append-only journal. Only a
disposable profile, synthetic text, and a deterministic local adapter; no
external model service or real user/account data. The adapter's file gates
control time solely for deterministic observation of running/queued states.
"""
import json,os,socket,sys,tempfile,time,uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect

sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('context_repair',HERE/'native-context-repair-smoke.py')
c=module_from_spec(spec);spec.loader.exec_module(c)
d=c.d;n=c.n;u=c.u;q=c.q
MANUAL_ROOT='Synthetic session-follow '


# Keep the actual default repeat-reminder exercised by the old/new recovery
# scenario. For session-follow use uniquely identifiable deterministic text.
def prepare_fixture(base,env,pkgs,log):
    fixture=c.FIXTURE.replace("if(!origin)throw Error('unknown synthetic fixture input');","""
    const current=usr.at(-1);
    if(current?.body?.startsWith('Synthetic session-follow ')){
      const body=current.body;
      const match=/^Synthetic session-follow (block|short) ([a-f0-9]{5})$/u.exec(body);
      if(!match)throw Error('unknown follow fixture input');
      const kind=match[1],token=match[2];
      const done=messages.some(m=>m.role!=='user'&&m.body==='SYNTHETIC_FOLLOW_NO_OPERATION_'+token);
      appendFileSync(process.env.STUDIO_TEST_CALL_LOG,JSON.stringify({sessionId:o.sessionId,mode:'follow',last:{source:current.source,body},purpose:o.purpose??null,done})+'\\n');
      if(kind==='block'&&!done){
        const until=Date.now()+35_000;
        while(!existsSync(process.env.STUDIO_TEST_GATE+'.'+token)){
          o.signal?.throwIfAborted();
          if(Date.now()>until)throw Error('synthetic fixture gate timeout');
          await sleep(30);
        }
        const id='follow-noop-'+token,name='synthetic_context_noop',args=JSON.stringify({token});
        yield {type:'block-start',index:0,blockType:'tool-call'};
        yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
        yield {type:'finish',reason:{kind:'tool-calls'}};return;
      }
      const text='DELIVERY '+body;
      yield {type:'block-start',index:0,blockType:'text'};
      yield {type:'text-delta',index:0,text};
      yield {type:'block-end',index:0,block:{type:'text',text}};
      yield {type:'finish',reason:{kind:'stop'}};return;
    }
    if(!origin)throw Error('unknown synthetic fixture input');
""").replace("parameters:{},output", "parameters:{token:{type:'string'}},output").replace("execute:async()=> 'SYNTHETIC_NO_OPERATION'", "execute:async(args)=>args.token?'SYNTHETIC_FOLLOW_NO_OPERATION_'+args.token:'SYNTHETIC_NO_OPERATION'")
    # Reuse the already-vetted isolated provider patch/disabled upstream LLMs.
    previous=c.FIXTURE;c.FIXTURE=fixture
    try:return c.prepare_fixture(base,env,pkgs,log)
    finally:c.FIXTURE=previous


def token(kind):
    return MANUAL_ROOT+kind+' '+uuid.uuid4().hex[:5]

def rendered(body):
    return 'DELIVERY '+body

def title_card(board,page,kind='short',session=None,checklist=False):
    title=token(kind)
    return n.create(board,page,title,'fixture-success',session=session,checklist=checklist)

def record(page,card):
    return d.record(page,card)

def texts(card):
    return [h['text'] for h in card['handoffs']]

def source_calls(log,sid,body):
    return [r for r in c.calls(log,sid) if r['last']['body']==body]

def received(page,log,sid,body):
    calls=d.wait_for(page,lambda:source_calls(log,sid,body),'actual mock model received '+body)
    ids={r['last']['source']['rpcId'] for r in calls}
    assert len(ids)==1,ids
    return next(iter(ids))

def release(base,body):
    (base/('gate.'+body.split()[-1])).touch()

def native_send(page,sid,body,mode='queue'):
    request=str(uuid.uuid4())
    value=d.rpc(page,'session/prompt',{'sessionId':sid,'requestId':request,'mode':mode,'content':[{'type':'text','text':body}]})
    assert value.get('accepted') is True,value
    return request

def check_history(before,after):
    assert after['history'][:len(before['history'])]==before['history']
    assert after['comments'][:len(before['comments'])]==before['comments']
    assert after['handoffs'][:len(before['handoffs'])]==before['handoffs']
    assert after['sessionId']==before['sessionId']

def assert_running(page,board,card,previous=None,checks=None):
    row=n.await_card(page,card['title'],'running')
    assert row['status']=='doing',c.summarize(row)
    assert d.official_state(page,row['sessionId'])['running']
    if previous:check_history(previous,row)
    if checks is not None:assert [x['done'] for x in row['checklist']]==checks,row['checklist']
    c.no_native_questions(page,row['sessionId'])
    # Owner state GET is separate from the actual automatic iframe repaint.
    tile=n.task_card(board,row['title'])
    expect(board.locator('.lane[data-status=doing]')).to_contain_text(row['title'],timeout=15000)
    assert tile.count()==1
    return row

def assert_review(page,board,card,expected,checks=None):
    title=card['title']
    row=n.await_field(page,title,lambda r:r['status']=='review' and texts(r)==expected and r['execution']['phase']=='finished',timeout=20000)
    c.no_native_questions(page,row['sessionId'])
    assert row['execution'].get('error') is None,c.summarize(row)
    if checks is not None:assert [x['done'] for x in row['checklist']]==checks
    expect(board.locator('.lane[data-status=review]')).to_contain_text(title,timeout=15000)
    return row

def assert_manual_mirror(board,card,bodies):
    inputs=[x for x in card['comments'] if x.get('kind')=='session-user']
    assert [x['text'] for x in inputs]==bodies,inputs
    assert len({x['messageId'] for x in inputs})==len(inputs) and all(x['sessionId']==card['sessionId'] for x in inputs)
    n.detail(board,card['title'])
    rendered=board.locator('#detail-messages .chat-message[data-role=user] .chat-bubble')
    expect(rendered).to_have_text(bodies,timeout=15000)
    n.close_detail(board)

def open_then_board(page,board,title):
    q.show_card_session(page,board,title)
    # Opening native chat is not execution, even when linked to accepted card.
    page.wait_for_timeout(700)
    return q.show_board(page)

def complete_accept(page,board,card):
    title=card['title']
    n.detail(board,title)
    assert not any(x['done'] for x in card['checklist'])
    for index in range(len(card['checklist'])):
        check=board.locator('#detail-checklist input[type=checkbox]').nth(index)
        expect(check).to_be_enabled()
        with page.expect_response(lambda r:r.request.method=='PATCH' and ('/studio-taskboard-api/cards/'+card['id']) in r.url) as saved:check.click()
        assert saved.value.status==200,saved.value.text()
        card=n.await_field(page,title,lambda c:c['checklist'][index]['done'])
    assert all(x['done'] for x in card['checklist'])
    expect(board.locator('#feedback-approve')).to_be_enabled(timeout=15000)
    n.approve(board,title,already_open=True)
    accepted=n.await_field(page,title,lambda c:c['status']=='done')
    assert all(x['done'] for x in accepted['checklist'])
    return accepted

def model_changes(page,sid,request,body,log):
    assert received(page,log,sid,body)==request
    c.wait_native_idle(page,sid)
    assert {r['last']['source']['rpcId'] for r in source_calls(log,sid,body)}=={request}

def create_native_session(page,workspace):
    sid=d.manual_session(page,workspace)
    d.rpc(page,'session/selectModel',{'sessionId':sid,'provider':n.provider,'model':'fixture-success','reasoningEffort':'fixture-deep'})
    return sid

def card_seed(workspace,title,session=None):
    return {'title':title,'executionPrompt':'','modelSelection':{'provider':n.provider,'model':'fixture-success','reasoningEffort':'fixture-deep'},'sessionId':session} if session else {'title':title,'executionPrompt':'','modelSelection':{'provider':n.provider,'model':'fixture-success','reasoningEffort':'fixture-deep'}}

def verify_unique_rejection(page,primary,workspace):
    sid=primary['sessionId']
    duplicate=d.create_owner_card(page,workspace,card_seed(workspace,token('short'),sid))
    assert duplicate['status']==409,duplicate
    other=d.create_owner_card(page,workspace,card_seed(workspace,token('short')))
    assert other['status']==201,other
    row={**other['body'],'workspaceId':workspace}
    patch=n.api_write(page,row,'',{'version':row['version'],'sessionId':sid},'PATCH')
    assert patch['status']==409,patch
    unchanged=record(page,row)
    assert unchanged['sessionId'] is None and unchanged['version']==row['version']
    assert record(page,primary)['sessionId']==sid
    print('PASS: duplicate bound session rejected atomically by actual owner POST/PATCH; unaffected unlinked task and original association.',flush=True)

def legacy_seed(page,board,log):
    workspace=n.state(page)['workspaces'][0]['id'];sid=create_native_session(page,workspace)
    oldbody=token('short');request=native_send(page,sid,oldbody)
    model_changes(page,sid,request,oldbody,log)
    cards=[d.fixture_card(board,page,workspace,token('short'),session=sid) for _ in range(2)]
    assert all(x['status']=='todo' and x['execution'] is None for x in cards)
    print('PASS: real old package has two unexecuted cards sharing one existing native Session.',flush=True)
    return cards,sid,oldbody

def assert_legacy_quarantined(page,board,legacy,log):
    cards,sid,oldbody=legacy
    def core(row):return {k:row[k] for k in ('id','sessionId','status','execution','version','checklist','comments','handoffs','history')}
    previous=[record(page,card) for card in cards]
    assert [core(x) for x in previous]==[core(x) for x in cards]
    extra=token('short');request=native_send(page,sid,extra);model_changes(page,sid,request,extra,log)
    page.wait_for_timeout(700)
    assert [core(record(page,card)) for card in cards]==[core(x) for x in previous]
    # The old ambiguity must not induce deletion of the native session or
    # make permanently quarantined inactive cards impossible to remove.
    d.delete_ui(board,page,record(page,cards[0]))
    assert d.exists(page,sid) and record(page,cards[0]) is None
    remaining=record(page,cards[1])
    assert remaining['status']=='todo' and remaining['sessionId']==sid and not remaining['handoffs'] and remaining['execution'] is None
    page.wait_for_timeout(2500) # exceed ordinary sync throttle after unlink
    assert not record(page,cards[1])['handoffs'] and record(page,cards[1])['status']=='todo'
    fresh=token('short');new_request=native_send(page,sid,fresh)
    model_changes(page,sid,new_request,fresh,log)
    remaining=assert_review(page,board,remaining,[rendered(fresh)])
    assert_manual_mirror(board,remaining,[fresh])
    print('PASS: legacy shared association does not attach new native output to either old task; inactive task-only deletion retains native Session, and newly unique owner follows only later new input.',flush=True)
    return remaining

def verify_chat_follow(page,board,base,log):
    card=title_card(board,page,checklist=True);title=card['title'];n.start(board,title)
    initial=n.await_card(page,title,'finished');sid=initial['sessionId'];assert texts(initial)==[rendered(title)]
    before=n.read_calls(log)
    board=open_then_board(page,board,title)
    unchanged=record(page,card)
    assert unchanged['status']=='review' and unchanged['version']==initial['version'] and n.read_calls(log)==before
    first=token('block');req=native_send(page,sid,first)
    assert received(page,log,sid,first)==req
    running=assert_running(page,board,card,initial,[False,False])
    release(base,first);c.wait_native_idle(page,sid)
    reviewed=assert_review(page,board,card,[rendered(title),rendered(first)],[False,False])
    check_history(initial,reviewed)
    approved=complete_accept(page,board,reviewed)
    before=n.read_calls(log);board=open_then_board(page,board,title)
    unchanged=record(page,card);assert unchanged['status']=='done' and unchanged['version']==approved['version'] and n.read_calls(log)==before
    second=token('block');req2=native_send(page,sid,second)
    assert received(page,log,sid,second)==req2
    running2=assert_running(page,board,card,approved,[False,False])
    release(base,second);c.wait_native_idle(page,sid)
    reviewed2=assert_review(page,board,card,[rendered(title),rendered(first),rendered(second)],[False,False])
    check_history(approved,reviewed2)
    # Keep actual session page open while a tiny model turn runs to completion;
    # don't poll the taskboard in the interval. Its automatic passive journal
    # reconciliation must still report the delivery after reopening the board.
    q.show_card_session(page,board,title)
    third=token('short');req3=native_send(page,sid,third)
    assert received(page,log,sid,third)==req3;c.wait_native_idle(page,sid)
    page.wait_for_timeout(900)
    board=q.show_board(page)
    final=assert_review(page,board,card,[rendered(title),rendered(first),rendered(second),rendered(third)],[False,False])
    check_history(reviewed2,final)
    assert len({h['turn'] for h in final['handoffs']})==4
    assert_manual_mirror(board,final,[first,second,third])
    print('PASS: manual native messages follow review→doing→review and done→doing→review, checklist clears, earlier acceptance/audit remains, instant turn captured with board closed; opening chat sends nothing.',flush=True)
    # Explicit owner rework must also invalidate an already checked review
    # checklist rather than allow approval using stale checks from last work.
    n.detail(board,title)
    mark=n.checklist_patch(board,page,final,0,200)
    checked=n.await_field(page,title,lambda r:r['checklist']==mark)
    assert [i['done'] for i in checked['checklist']]==[True,False]
    expect(board.locator('#detail-checklist input[type=checkbox]').first).to_be_checked()
    feedback=token('block')
    n.send_feedback(board,feedback)
    req4=received(page,log,sid,feedback)
    active=assert_running(page,board,card,checked,[False,False])
    assert active['execution']['kind']=='rework' and active['execution']['id']==req4
    release(base,feedback);c.wait_native_idle(page,sid)
    reviewed4=assert_review(page,board,card,[*texts(final),rendered(feedback)],[False,False])
    assert [x['text'] for x in reviewed4['comments'] if x.get('kind')=='session-user']==[first,second,third]
    assert [x['text'] for x in reviewed4['comments'] if x.get('kind')=='rework']==[feedback]
    check_history(checked,reviewed4)
    n.close_detail(board)
    print('PASS: explicit detail rework sends only actual opinion, resets partial review checklist and records one user opinion without mirroring it twice.',flush=True)
    return reviewed4,board

def follow_historical(page,board,log):
    workspace=n.state(page)['workspaces'][0]['id'];sid=create_native_session(page,workspace)
    oldbody=token('short');request=native_send(page,sid,oldbody);model_changes(page,sid,request,oldbody,log)
    card=title_card(board,page,session=sid)
    assert card['status']=='todo' and card['execution'] is None and not card['handoffs']
    before=n.read_calls(log);board=open_then_board(page,board,card['title'])
    untouched=record(page,card);assert untouched['status']=='todo' and not untouched['handoffs'] and untouched['execution'] is None
    assert n.read_calls(log)==before
    body=token('short');new_request=native_send(page,sid,body)
    model_changes(page,sid,new_request,body,log)
    final=assert_review(page,board,card,[rendered(body)])
    assert oldbody not in ''.join(texts(final))
    assert_manual_mirror(board,final,[body])
    print('PASS: binding preexisting Session to new todo uses a baseline; old chat/open is inert, only genuinely new native input becomes card handoff.',flush=True)
    return final,board

def follow_active(page,board,base,log):
    out={}
    for mode in ('steer','queue'):
        card=title_card(board,page,kind='block');title=card['title'];n.start(board,title)
        root=d.wait_for(page,lambda:(lambda x:x if x and x.get('sessionId') else None)(record(page,card)),'native card-session binding')
        sid=root['sessionId'];original=received(page,log,sid,title)
        assert_running(page,board,card)
        body=token('block');req=native_send(page,sid,body,mode)
        release(base,title);assert received(page,log,sid,body)==req
        current=assert_running(page,board,card)
        assert current['execution'].get('error') is None and not (current['execution'].get('nativeWait') or {}).get('questions')
        release(base,body);c.wait_native_idle(page,sid)
        expected=[rendered(body)] if mode=='steer' else [rendered(title),rendered(body)]
        final=assert_review(page,board,card,expected)
        assert_manual_mirror(board,final,[body])
        out[mode]={'card':final,'original':original,'request':req,'title':title,'body':body}
        print('PASS: real native '+mode+' while card executing remains same-task running; reviews only after final actual completion.',flush=True)
    return out

def dual_project(page,board,log,base,primary):
    other_path=base/'second-workspace';other_path.mkdir()
    other=d.rpc(page,'workspace/create',{'path':str(other_path)})['workspace']['workspaceId']
    b=d.fixture_card(board,page,other,token('short'))
    n.start(board,b['title']);b=n.await_card(page,b['title'],'finished')
    assert b['workspaceId']==other and b['sessionId']!=primary['sessionId']
    assert texts(b)==[rendered(b['title'])]
    previous_a=record(page,primary);previous_b=record(page,b)
    body=token('short');req=native_send(page,b['sessionId'],body)
    model_changes(page,b['sessionId'],req,body,log)
    final=assert_review(page,board,b,[*texts(previous_b),rendered(body)])
    assert record(page,primary)['version']==previous_a['version'] and texts(record(page,primary))==texts(previous_a)
    # A mismatch in workspace cannot create a hidden second ownership.
    mismatch=d.create_owner_card(page,other,card_seed(other,token('short'),primary['sessionId']))
    assert mismatch['status'] in (400,403,404,409),mismatch
    print('PASS: all-project board follows only exact unique Session in its actual workspace; unrelated project/card unchanged; cross-workspace session link rejected.',flush=True)
    return final

def durable_manual(base,entry,mode):
    # c.durable covers strict baseline/repair evidence. For new follow semantics
    # use the official own journal to attest exact request IDs and turn layout,
    # without asserting synthetic observer attempt ids are native prompt ids.
    import re,zstandard
    sid=entry['card']['sessionId'];rows=None;groups={}
    for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',p.name)
        if m and (p.parent not in groups or int(m.group(1) or 0)>groups[p.parent][0]):groups[p.parent]=(int(m.group(1) or 0),p)
    for _,p in groups.values():
        if p.suffix=='.zstd':
            with p.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as source:raw=source.read()
        else:raw=p.read_bytes()
        data=[json.loads(l) for l in raw.splitlines() if l.strip()]
        if data[0]['id']==sid:rows=data[1:];break
    assert rows
    turn=None;users=[];ends=[]
    for e in rows:
        a=e['data']
        if e['type']=='turn/start':turn=a['turn']
        elif e['type']=='turn/end':ends.append((turn,a['reason']['kind']));turn=None
        elif e['type']=='user/message' and e.get('surfaceOp')=='append' and a.get('source',{}).get('kind')=='user':
            users.append((turn,a['source']['rpcId'],[x['text'] for x in a['content'] if x['type']=='text']))
    same=mode=='steer'
    assert users==[(1,entry['original'],[entry['title']]),(1 if same else 2,entry['request'],[entry['body']])],users
    assert ends==([(1,'completed')] if same else [(1,'completed'),(2,'completed')]),ends
    print('DURABLE '+mode+' exact unique native requests and turn completion verified; no duplicate request.',flush=True)

def run(old,new):
    assert c.version(old)=='1.0.21',(old,c.version(old))
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-session-follow-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=prepare_fixture(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(old))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        out={}
        with sync_playwright() as pw:
            chromium=os.getenv('CHROMIUM_PATH') or str(HERE.parents[1]/'.test-browsers/bin/chromium')
            browser=pw.chromium.launch(executable_path=chromium if Path(chromium).exists() else None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        oldcase=c.repeat_scenario(page,board,log,True)
                        legacy=legacy_seed(page,board,log)
                    finally:ctx.close()
                c.durable(base,oldcase,repeat=True)
                prior=oldcase['card'];before=n.read_calls(log)
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        restored=n.await_card(page,prior['title'],'finished',timeout=15000)
                        assert restored['status']=='review' and restored['sessionId']==prior['sessionId'] and restored['execution']['id']==prior['execution']['id']
                        assert restored['comments']==prior['comments'] and restored['handoffs'][:-1]==prior['handoffs'] and restored['handoffs'][-1]['text']==c.REWORK_RESULT
                        assert not d.official_state(page,prior['sessionId'])['active'] and n.read_calls(log)==before
                        print('PASS: old false-uncertain card passively repaired via same native Session/UUID; no resubmission.',flush=True)
                        out['restored']=restored
                        out['remaining']=assert_legacy_quarantined(page,board,legacy,log)
                        newcase=c.repeat_scenario(page,board,log,False);out['repeat']=newcase['card']
                        primary,board=verify_chat_follow(page,board,base,log);out['primary']=primary
                        verify_unique_rejection(page,primary,primary['workspaceId'])
                        historical,board=follow_historical(page,board,log);out['historical']=historical
                        mixed=follow_active(page,board,base,log);out.update({k:v['card'] for k,v in mixed.items()})
                        out['other']=dual_project(page,board,log,base,primary)
                        before=n.read_calls(log)
                        # Capture current authoritative snapshots after all
                        # interactions, including safe legacy conflict handling.
                        out={key:record(page,v) for key,v in out.items()}
                    finally:ctx.close()
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        for key,card in out.items():
                            current=record(page,card)
                            assert current['status']==card['status'] and texts(current)==texts(card) and current['sessionId']==card['sessionId'],(key,current,card)
                            assert current['execution']==card['execution'] and current['checklist']==card['checklist'],key
                        assert n.read_calls(log)==before
                        print('PASS: full Host cold restart preserves all progress/checklists/legacy cards and does not dispatch or append anything.',flush=True)
                    finally:ctx.close()
                c.durable(base,oldcase,repeat=True);c.durable(base,newcase,repeat=True)
                for mode,entry in mixed.items():durable_manual(base,entry,mode)
            finally:browser.close()
    print('PASS: real unique-session follow acceptance complete, zero external model calls.',flush=True)

if __name__=='__main__':
    if len(sys.argv)!=3:raise SystemExit('Usage: native-session-follow-smoke.py OLD_1.0.21_TGZ NEW_TGZ')
    run(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
