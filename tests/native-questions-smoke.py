"""Actual official DSH 0.4.0-rc.1 or rc.2 + taskboard question-wait acceptance.

    CHROMIUM_PATH=/path/to/chromium python tests/native-questions-smoke.py /path/to/dsh-taskboard-1.0.20.tgz

Only an isolated disposable Host/profile, official native question/approval RPCs,
and deterministic test provider. No external model call or personal profile.
A separate test-only preset enables the official timed ask tool, not the shipped
preset. The approval fixture asks native approval for a no-op and does no work.
"""
import json,os,sys,tempfile,socket,uuid,re,time
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_deletion',HERE/'native-deletion-smoke.py');d=module_from_spec(sp);sp.loader.exec_module(d)
n=d.native;u=d.util
FIXTURE=r'''
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {LlmAdapter}=await import(pathToFileURL(process.env.STUDIO_TEST_LLM_MODULE).href);
const {defineTool}=await import(pathToFileURL(process.env.STUDIO_TEST_TOOLS_MODULE).href);
export const inject=['llm','workspaceRegistry','tools','approval'];
const provider='studio-local-fixture',model='fixture-success';
const reasoning={efforts:[{id:'fixture-quick',name:'Fixture quick'},{id:'fixture-deep',name:'Fixture deep'}],defaultEffort:'fixture-quick'};
const askName='ask_user_question';
function jsonOf(s){try{return JSON.parse(s)}catch{return null}}
function ask(id,kind,timeout){return {id:'probe-'+id+'-call',name:askName,argumentsText:JSON.stringify({questions:[{id:id+'-q',question:'Synthetic '+kind+' question '+id.toUpperCase()+': select yes',options:[{label:'Probe '+id.toUpperCase()+' yes'},{label:'Probe '+id.toUpperCase()+' no'}]}],...(timeout===undefined?{}:{timeout})})}}
async function* calls(blocks){
 for(const [index,{id,name,argumentsText}] of blocks.entries()){
  yield {type:'block-start',index,blockType:'tool-call'};
  yield {type:'tool-call-delta',index,id,name,argumentsDelta:argumentsText};
  yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:argumentsText}};
 }
 yield {type:'finish',reason:{kind:'tool-calls'}};
}
class ProbeAdapter extends LlmAdapter {
  providerInfo(id){return {id,name:'Synthetic questions/approval fixture'};}
  async listModels(p){return [{provider:p,id:model,name:model}];}
  async resolveModel(p,id){if(id!==model)throw Error('fixture only');return {provider:p,id,name:id,reasoning,context:{contextWindow:131072},defaultMaxTokens:4096,inputModalities:['text']};}
  async *stream(o){
    const messages=o.messages.map(m=>({role:m.role,source:m.source,body:(Array.isArray(m.content)?m.content:[]).filter(x=>x.type==='text').map(x=>x.text).join('')}));
    const usr=messages.filter(m=>m.role==='user'&&['user','user-question-reply'].includes(m.source?.kind));
    const origin=usr.find(m=>/^(Synthetic questions (timed|blocking|approval|plain)) [a-f0-9]{5}$/u.test(m.body));
    if(!origin)throw Error('unknown synthetic fixture input');
    const mode=origin.body.split(' ')[2], last=usr.at(-1), askTool=o.tools?.find(t=>t.name===askName);
    const timedSchema=!!askTool&&Object.hasOwn(askTool.parameters?.properties??{},'timeout');
    const pendingIds=new Set(messages.map(m=>jsonOf(m.body)).filter(x=>x?.pending===true).map(x=>x.callId));
    const answeredIds=new Set(usr.map(m=>jsonOf(m.body)).filter(x=>x?.kind==='answer_to_pending_question').map(x=>x.callId));
    const inTime=messages.some(m=>m.role!=='user'&&m.body.includes('"answers"')&&m.body.includes('Probe BLOCKING yes'));
    const approved=messages.some(m=>m.role!=='user'&&m.body.includes('"outcome":"allowed-once"'));
    const unrelated=last?.source?.kind==='user'&&last.body==='Synthetic unrelated manual exchange';
    const plainReply=last?.source?.kind==='user'&&last.body==='Synthetic plain human answer: yes';
    appendFileSync(process.env.STUDIO_TEST_CALL_LOG,JSON.stringify({sessionId:o.sessionId,mode,timedSchema,tools:(o.tools??[]).map(t=>({name:t.name,keys:Object.keys(t.parameters?.properties??{})})),inTime,approved,unrelated,plainReply,pendingIds:[...pendingIds],answeredIds:[...answeredIds],purpose:o.purpose??null,last: {source:last?.source,body:last?.body}})+'\n');
    let text='';
    if(mode==='timed'){
      if(!askTool||!timedSchema)throw Error('wrong official timed ask schema');
      if(unrelated)text='UNRELATED MANUAL DELIVERY';
      else if(answeredIds.has('probe-c-call'))text='TIMED FINAL DELIVERY';
      else if(answeredIds.has('probe-b-call')){
        if(!pendingIds.has('probe-c-call')){yield* calls([ask('c','timed follow-up',1)]);return;}
        text='TIMED WAITING FOR FOLLOW-UP C';
      }else if(answeredIds.has('probe-a-call'))text='TIMED WAITING FOR REMAINING B';
      else if(!pendingIds.has('probe-a-call')&&!pendingIds.has('probe-b-call')){
        yield* calls([ask('a','timed',1),ask('b','timed',1)]);return;
      }else text='TIMED WAITING FOR A AND B';
    }else if(mode==='blocking'){
      if(!askTool||timedSchema)throw Error('shipped standard is expected to use native legacy blocking tool');
      if(!inTime){yield* calls([ask('blocking','blocking',undefined)]);return;}
      text='BLOCKING FINAL DELIVERY';
    }else if(mode==='approval'){
      if(!o.tools?.some(t=>t.name==='synthetic_approval_probe'))throw Error('test-only native approval fixture tool not visible');
      if(!approved){yield* calls([{id:'probe-approval-call',name:'synthetic_approval_probe',argumentsText:'{}'}]);return;}
      text='APPROVAL FINAL DELIVERY';
    }else text=plainReply?'PLAIN FINAL DELIVERY':'I must ask you first. Please answer yes or no before I can continue.';
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};yield {type:'finish',reason:{kind:'stop'}};
  }
}
export async function apply(ctx){
  if(!process.env.STUDIO_TEST_CALL_LOG)throw Error('isolated fixture only');
  ctx.llm.registerAdapter([provider],new ProbeAdapter());await ctx.workspaceRegistry.initializeDefault(async()=>process.cwd());
  ctx.tools.register(defineTool({name:'synthetic_approval_probe',host:'independent',description:'Synthetic native approval test only; never performs an operation.',parameters:{},output:{schema:{type:'string'},render:(_args,v)=>[{type:'text',text:JSON.stringify({outcome:v})}]},isConcurrencySafe:()=>true,
    execute:async(_args,exec)=>await ctx.approval.request({agent:exec.agent,toolName:'synthetic_approval_probe',callId:exec.callId,reason:'Synthetic approval request for no operation',signal:exec.signal})}));
}
'''


def projection(page,sid):
    x=d.rpc(page,'session/projections',{'sessionId':sid})
    if not x:return {'active':[],'settled':[]}
    if isinstance(x.get('values'),dict):return x['values'].get('userQuestions',{'active':[],'settled':[]})
    raise AssertionError('Unexpected projection shape '+str(list(x)))


def active_ids(page,sid):return {q['callId']:q['state'] for q in projection(page,sid)['active']}


def related_calls(log,sid):return [r for r in n.read_calls(log) if r['sessionId']==sid and r['purpose'] is None]


def show_card_session(page,board,title):
    n.detail(board,title);board.locator('#detail-open-session').click();expect(page.locator(d.PANEL)).not_to_be_visible(timeout=15000)


def show_board(page):
    page.get_by_role('button',name='任务看板',exact=True).click();expect(page.locator(d.PANEL)).to_be_visible(timeout=15000)
    f=page.frame_locator('iframe[title="任务看板内容"]');expect(f.locator('#new')).to_be_enabled(timeout=15000);return f


def browser_answer(page):
    radio=page.get_by_role('radio',name='Probe BLOCKING yes',exact=True)
    expect(radio).to_be_visible(timeout=15000);radio.click();expect(radio).to_have_attribute('aria-checked','true');radio.press('Enter')


def direct_answer(page,sid,letter,want=True):
    method='userQuestions/answer';call_id='probe-'+letter+'-call'
    args={'agentId':sid,'callId':call_id,'answer':{'answers':[{'id':letter+'-q','selected':['Probe '+letter.upper()+' yes']}]}}
    result=page.evaluate('''async arg=>{
      const r=await fetch('/api/'+arg.method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:arg.rpcId,method:arg.method,payload:{args:arg.args}})});
      return {status:r.status,body:await r.json()};
    }''',{'method':method,'rpcId':str(uuid.uuid4()),'args':args})
    assert result['status']==200 and result['body']['result']['ok'] and result['body']['result']['value'] is want,result


def wait_idle(page,sid):
    return d.wait_for(page,lambda:(lambda s:s if s['active'] and not s['running'] and not s['queue'] and not s['pendingInput'] else None)(d.official_state(page,sid)),'official idle')


def assert_waiting(page,board,card,expected_ids=None,expected_pending=None):
    current=n.await_card(page,card['title'],'waiting',timeout=18000);assert current['status']=='doing' and current['execution']['id']==card['execution']['id'],current
    s=d.official_state(page,current['sessionId']);actual=active_ids(page,current['sessionId'])
    if expected_ids is not None:assert actual==expected_ids,actual
    native=current['execution'].get('sessionProgress');assert native and native['scope']=='session',current
    if expected_ids:
        assert native and native['kind']=='continued' and native['currentTurn'] is None,native
        assert {q['callId']:q['state'] for q in native['questions'] if q['state'] in ('open','continued')}==expected_ids,native
        assert native['startTurn']==card['execution']['turn'],native
    if expected_pending is not None:
        assert native and native['kind']=='live' and native['currentTurn']==card['execution']['turn'],native
    if expected_pending is not None:assert expected_pending in s['pendingInput'] and s['running'],s
    n.detail(board,current['title'])
    expect(board.locator('#detail .detail-status')).to_have_text('进行中')
    expect(board.locator('#detail .detail-phase')).to_contain_text('等待用户回复')
    expect(board.locator('#detail-open-session')).to_be_visible()
    expect(board.locator('#detail-open-session')).to_contain_text('打开会话处理')
    expect(board.locator('#detail-execute')).not_to_be_visible()
    expect(board.locator('#detail-edit')).to_be_disabled()
    expect(board.locator('#detail-delete')).to_be_disabled()
    expect(board.locator('#feedback-approve')).not_to_be_visible()
    if expected_ids:
        expect(board.locator('#detail-native-wait')).to_be_visible()
        for key in expected_ids:
            letter=key.split('-')[1].upper()
            expect(board.locator('#detail-native-questions')).to_contain_text('question '+letter+':')
    n.close_detail(board)
    print('WAITING',current['title'],json.dumps({'status':current['status'],'phase':current['execution']['phase'],'attemptId':current['execution']['id'],'nativeWait':current['execution'].get('sessionProgress'),'active':s['active'],'running':s['running'],'pendingInput':s['pendingInput'],'questionProjection':actual},ensure_ascii=False),flush=True)
    return current


def assert_final(page,board,card,text):
    final=n.await_card(page,card['title'],'finished',timeout=20000)
    assert final['status']=='review' and final['execution']['id']==card['execution']['id']
    final=n.await_field(page,card['title'],lambda c:c.get('handoffs') and c['handoffs'][-1]['text']==text,timeout=20000)
    assert final['handoffs'][-1]['sessionId']==card['sessionId']
    n.detail(board,card['title']);expect(board.locator('#detail-messages')).to_contain_text(text);expect(board.locator('#detail .detail-status')).to_have_text('待验收');n.close_detail(board)
    return final


def timed_initial(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        workspace=n.state(page)['workspaces'][0]['id']
        sid=d.rpc(page,'session/create',{'workspaceId':workspace,'sessionId':str(uuid.uuid4()),'agentPreset':'fixture-timed'})['sessionId']
        title=d.unique('Synthetic questions timed');card=n.create(board,page,title,'fixture-success',session=sid);n.start(board,title)
        d.wait_for(page,lambda:active_ids(page,sid)=={'probe-a-call':'continued','probe-b-call':'continued'},'two native timed calls continued')
        wait_idle(page,sid)
        # Original official turn is complete/idle, yet task-level waiting must
        # remain until every exact structured question is answered.
        card=d.record(page,card);card=assert_waiting(page,board,card,{'probe-a-call':'continued','probe-b-call':'continued'})
        assert not d.official_state(page,sid)['running'] and not d.official_state(page,sid)['pendingInput']
        assert card['execution']['sessionProgress']['lastTurn']==card['execution']['turn']
        assert len(related_calls(log,sid))==2
        before=n.read_calls(log)
        for _ in range(5):n.state(page);projection(page,sid)
        assert n.read_calls(log)==before
        print('PASS: two separate official timed call IDs remain continued after original turn completion, task doing/waiting; passive board reads do not run a model.',flush=True)
        return card,before
    finally:ctx.close()


def timed_continue(browser,origin,login,card,before,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        sid=card['sessionId'];original=card['execution']['id']
        assert not d.official_state(page,sid)['active'], 'Full restart should leave exact timed Session cold until native late answer'
        assert n.read_calls(log)==before
        card=assert_waiting(page,board,card,{'probe-a-call':'continued','probe-b-call':'continued'})
        print('PASS: real whole Host restart: cold official projection preserves both unanswered call IDs, no model resubmission.',flush=True)
        direct_answer(page,sid,'a')
        d.wait_for(page,lambda:any('probe-a-call' in x['answeredIds'] for x in related_calls(log,sid)),'actual first late answer claimed')
        wait_idle(page,sid)
        card=assert_waiting(page,board,card,{'probe-b-call':'continued'})
        followed=card['execution']['sessionProgress']['lastTurn'];assert followed>card['execution']['turn'],followed
        calls=n.read_calls(log);direct_answer(page,sid,'a',False);assert n.read_calls(log)==calls
        unrelated_id=d.send_prompt(page,sid,'Synthetic unrelated manual exchange')
        d.wait_for(page,lambda:any(x.get('unrelated') for x in related_calls(log,sid)),'independent manual prompt')
        wait_idle(page,sid)
        card=assert_waiting(page,board,card,{'probe-b-call':'continued'})
        assert card['execution']['id']==original and card['execution']['sessionProgress']['lastTurn']>followed
        manual_handoff=[h for h in card.get('handoffs',[]) if h['text']=='UNRELATED MANUAL DELIVERY']
        assert len(manual_handoff)==1,card
        manual_comment=[m for m in card.get('comments',[]) if m.get('kind')=='session-user' and m['text']=='Synthetic unrelated manual exchange']
        assert len(manual_comment)==1 and manual_comment[0]['turn']==manual_handoff[0]['turn'],card
        print('PASS: exact late answer resolves only call A; ordinary work in the unique bound Session is reflected once in task chat, but pending call B still blocks review.',flush=True)
        direct_answer(page,sid,'b')
        d.wait_for(page,lambda:active_ids(page,sid)=={'probe-c-call':'continued'},'new official follow-up timed call C pending')
        wait_idle(page,sid)
        card=assert_waiting(page,board,card,{'probe-c-call':'continued'})
        assert card['execution']['id']==original and card['execution']['sessionProgress']['lastTurn']>manual_handoff[0]['turn']
        print('PASS: last initial question B triggers exact related turn, which asks new timed C; still doing/waiting rather than premature review.',flush=True)
        direct_answer(page,sid,'c')
        d.wait_for(page,lambda:any('probe-c-call' in x['answeredIds'] for x in related_calls(log,sid)),'actual final late reply claimed')
        wait_idle(page,sid)
        assert not active_ids(page,sid)
        final=assert_final(page,board,card,'TIMED FINAL DELIVERY')
        assert final['execution']['id']==original
        wait=final['execution']['sessionProgress'];assert wait['kind']=='settled' and wait['currentTurn'] is None and not wait['questions'],wait
        assert final['handoffs'].count(manual_handoff[0])==1
        assert final['handoffs'][-1]['turn']==wait['lastTurn']
        calls=n.read_calls(log)
        direct_answer(page,sid,'a',False);direct_answer(page,sid,'b',False);direct_answer(page,sid,'c',False)
        for _ in range(5):n.state(page);projection(page,sid)
        assert n.read_calls(log)==calls
        print('PASS: all exact related questions resolved and latest official follow-up completed; only actual final delivery becomes review; duplicate native answers and board refresh are no-ops.',flush=True)
        return final,unrelated_id
    finally:ctx.close()


def blocking_and_plain(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login);out={}
    try:
        title=d.unique('Synthetic questions blocking');card=n.create(board,page,title,'fixture-success');n.start(board,title)
        card=n.await_card(page,title,'waiting');card=assert_waiting(page,board,card,{},'question')
        show_card_session(page,board,title);browser_answer(page)
        d.wait_for(page,lambda:any(x['inTime'] for x in related_calls(log,card['sessionId'])),'actual native blocking answer provider step');wait_idle(page,card['sessionId']);board=show_board(page)
        final=assert_final(page,board,card,'BLOCKING FINAL DELIVERY');assert final['execution']['turn']==card['execution']['turn'];out['blocking']=final
        print('PASS: shipped legacy blocking ask uses native UI, stays original task turn and resumes after real tool answer.',flush=True)
        title=d.unique('Synthetic questions approval');card=n.create(board,page,title,'fixture-success');n.start(board,title)
        card=n.await_card(page,title,'waiting');card=assert_waiting(page,board,card,{},'approval')
        show_card_session(page,board,title)
        approval=page.get_by_role('button',name=re.compile('^允许(?:一次)?$')).first
        expect(approval).to_be_visible(timeout=15000);approval.click()
        d.wait_for(page,lambda:any(x['approved'] for x in related_calls(log,card['sessionId'])),'actual native approval result provider step');wait_idle(page,card['sessionId']);board=show_board(page)
        final=assert_final(page,board,card,'APPROVAL FINAL DELIVERY');assert final['execution']['turn']==card['execution']['turn'];out['approval']=final
        print('PASS: real official approval service + native user click on synthetic no-op tool remain original task turn and complete only after approval.',flush=True)
        title=d.unique('Synthetic questions plain');card=n.create(board,page,title,'fixture-success');n.start(board,title)
        card=n.await_card(page,title,'finished');plain=assert_final(page,board,card,'I must ask you first. Please answer yes or no before I can continue.');wait_idle(page,plain['sessionId'])
        assert not active_ids(page,plain['sessionId']) and not d.official_state(page,plain['sessionId'])['pendingInput']
        ordinary=d.send_prompt(page,plain['sessionId'],'Synthetic plain human answer: yes')
        d.wait_for(page,lambda:any(x['plainReply'] for x in related_calls(log,plain['sessionId'])),'ordinary manual prompt reply');wait_idle(page,plain['sessionId'])
        same=assert_final(page,board,plain,'PLAIN FINAL DELIVERY')
        assert same['execution']['id']==plain['execution']['id'] and same['version']>plain['version']
        assert same['handoffs'][:-1]==plain['handoffs']
        comments=[c for c in same['comments'] if c.get('kind')=='session-user']
        assert len(comments)==1 and comments[0]['text']=='Synthetic plain human answer: yes',same
        # Viewing details alone must not revoke acceptance. An actual second
        # native composer input after approval legitimately reopens the task.
        n.approve(board,title);accepted=n.await_field(page,title,lambda c:c['status']=='done')
        calls=n.read_calls(log);n.detail(board,title);n.close_detail(board)
        page.wait_for_timeout(300)
        assert d.record(page,accepted)==accepted and n.read_calls(log)==calls
        extra=d.send_prompt(page,plain['sessionId'],'Synthetic plain human answer: yes')
        d.wait_for(page,lambda:len(n.read_calls(log))==len(calls)+1,'new actual work after acceptance')
        wait_idle(page,plain['sessionId'])
        final=n.await_field(page,title,lambda c:c['status']=='review' and len(c['handoffs'])==len(accepted['handoffs'])+1)
        assert final['execution']['id']==plain['execution']['id'] and final['sessionId']==accepted['sessionId']
        assert final['handoffs'][:-1]==accepted['handoffs'] and final['handoffs'][-1]['text']=='PLAIN FINAL DELIVERY'
        assert len([c for c in final['comments'] if c.get('kind')=='session-user'])==2
        assert len(n.read_calls(log))==len(calls)+1
        out['plain']=final;out['plainReplyId']=ordinary;out['plainDoneReplyId']=extra
        print('PASS: ordinary final text question remains genuine review; a real subsequent native human reply is reflected in the same task; merely viewing accepted task preserves done, actual further native work reopens and returns to review without plugin dispatch.',flush=True)
        return out
    finally:ctx.close()


def durable(base,done):
    groups={}
    for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',p.name)
        if m and (p.parent not in groups or int(m.group(1) or 0)>groups[p.parent][0]):groups[p.parent]=(int(m.group(1) or 0),p)
    logs={}
    for _,p in groups.values():
        if p.suffix=='.zstd':
            import zstandard
            with p.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:raw=reader.read()
        else:raw=p.read_bytes()
        rows=[json.loads(line) for line in raw.splitlines() if line.strip()];logs[rows[0]['id']]=rows[1:]
    for mode in ('timed','blocking','approval','plain'):
        c=done[mode];rows=logs[c['sessionId']];turn=None;inputs=[];ends=[];tools=[];assist=[];approval=[]
        for row in rows:
            a=row.get('data',{});event=row['type']
            if event=='turn/start':turn=a['turn']
            elif event=='turn/end':ends.append((a['turn'],a['reason']['kind']));turn=None
            elif event=='user/message' and a.get('source',{}).get('kind') in ('user','user-question-reply'):
                inputs.append({'turn':turn,'id':a.get('id'),'source':a['source'],'text':[x['text'] for x in a.get('content',[]) if x.get('type')=='text']})
            elif event=='tool/result':tools.append({'turn':turn,'callId':a['message']['toolCallId'],'content':[x.get('text') for x in a['message']['content'] if x.get('type')=='text']})
            elif event=='assistant/message':assist.append({'turn':a['turn'],'text':[x['text'] for x in a['message']['content'] if x.get('type')=='text']})
            elif event in ('approval/asked','approval/decided'):approval.append({'kind':event,'turn':turn,'value':a})
        print('DURABLE',mode,json.dumps({'inputs':inputs,'ends':ends,'tools':tools,'assistant':assist,'approval':approval},ensure_ascii=False),flush=True)
        originals=[m for m in inputs if m['source'].get('rpcId')==c['execution']['id']];assert len(originals)==1
        assert all(x[1]=='completed' for x in ends),ends
        root=originals[0]['turn']
        if mode=='timed':
            answers=[m for m in inputs if m['source']['kind']=='user-question-reply']
            assert [x['source']['callId'] for x in answers]==['probe-a-call','probe-b-call','probe-c-call']
            assert len({x['id'] for x in answers})==3 and len({x['turn'] for x in answers})==3
            unrelated=[x for x in inputs if x['source'].get('rpcId')==done['unrelatedId']];assert len(unrelated)==1
            assert root<answers[0]['turn']<unrelated[0]['turn']<answers[1]['turn']<answers[2]['turn']
            proof=c['execution']['sessionProgress'];assert proof['scope']=='session' and proof['startTurn']==root and proof['lastTurn']==answers[-1]['turn'] and proof['kind']=='settled' and not proof['questions'],proof
            comment=[m for m in c['comments'] if m.get('kind')=='session-user' and m['messageId']==unrelated[0]['id']]
            assert len(comment)==1 and comment[0]['turn']==unrelated[0]['turn'],comment
            assert any(h['turn']==unrelated[0]['turn'] and h['text']=='UNRELATED MANUAL DELIVERY' for h in c['handoffs'])
            assert len(ends)==5 and {x['callId'] for x in tools}=={'probe-a-call','probe-b-call','probe-c-call'}
            assert [x['turn'] for x in tools if x['callId']=='probe-c-call']==[answers[1]['turn']]
            assert any(a['turn']==answers[2]['turn'] and a['text']==['TIMED FINAL DELIVERY'] for a in assist)
        elif mode=='blocking':assert len(ends)==1 and tools[0]['turn']==root and 'Probe BLOCKING yes' in ''.join(tools[0]['content'])
        elif mode=='approval':
            assert len(ends)==1 and len(approval)==2 and all(a['turn']==root for a in approval)
            assert approval[0]['value']['id']==approval[1]['value']['id'] and approval[1]['value']['outcome']=='allowed-once'
        else:
            replies=[x for x in inputs if x['source'].get('rpcId') in (done['plainReplyId'],done['plainDoneReplyId'])]
            assert len(replies)==2 and root<replies[0]['turn']<replies[1]['turn'] and len(ends)==3 and not tools
            assert {m['messageId'] for m in c['comments'] if m.get('kind')=='session-user'}=={m['id'] for m in replies}
            assert c['execution']['sessionProgress']['lastTurn']==replies[-1]['turn']


def prepare_fixture(base,env,pkgs,log):
    env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js'),'STUDIO_TEST_TOOLS_MODULE':str(pkgs/'dsh-tools/lib/index.js')})
    fixture=base/'probe-provider.mjs';fixture.write_text(FIXTURE)
    patch=base/'test-only.patch.yml';patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-probe-provider\n      name: '+json.dumps(str(fixture))+'\n    - id: preset-fixture-timed\n      name: "@deepseek-ai/dsh-agent-preset"\n      config:\n        id: fixture-timed\n        name: Synthetic timed question test\n        order: 99\n        plugins:\n          - id: tool-ask-user\n            name: "@deepseek-ai/dsh-tool-ask-user"\n            config:\n              mode: timed\n              timeout: 1\n')
    return patch


def run(tgz):
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='studio-native-questions-119-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=prepare_fixture(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}';done={}
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:card,before=timed_initial(browser,origin,login,log)
                with n.boot(cli,ws,env,base,port,patch) as login:
                    done['timed'],done['unrelatedId']=timed_continue(browser,origin,login,card,before,log)
                    done.update(blocking_and_plain(browser,origin,login,log))
                observed=n.read_calls(log)
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        for mode in ('timed','blocking','approval','plain'):
                            old=done[mode];row=d.record(page,old);assert row==old,(mode,row,old)
                            assert row['status']=='review' and not active_ids(page,row['sessionId'])
                        page.wait_for_timeout(800);assert n.read_calls(log)==observed
                        print('PASS: final full Host restart preserves every reviewed task/exact handoff and no duplicate model dispatch or reopened questions.',flush=True)
                    finally:ctx.close()
            except Exception:
                print('SYNTHETIC PROVIDER CALLS',json.dumps(n.read_calls(log),ensure_ascii=False),flush=True);raise
            finally:browser.close()
        durable(base,done)
        print('PASS: actual official durable logs confirm exact original board request IDs, distinct ordinary manual UUIDs reflected in the bound card, native answer call/message IDs, related continuation turns and approval audit. No external model calls.',flush=True)


def legacy_upgrade(old,new):
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='studio-native-question-upgrade-119-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl';patch=prepare_fixture(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(old))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                originals=[]
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        workspace=n.state(page)['workspaces'][0]['id']
                        for mark_done in (False,True):
                            sid=d.rpc(page,'session/create',{'workspaceId':workspace,'sessionId':str(uuid.uuid4()),'agentPreset':'fixture-timed'})['sessionId']
                            title=d.unique('Synthetic questions timed');card=n.create(board,page,title,'fixture-success',session=sid);n.start(board,title)
                            d.wait_for(page,lambda:active_ids(page,sid)=={'probe-a-call':'continued','probe-b-call':'continued'},'old-version actual continued questions')
                            wait_idle(page,sid);card=n.await_card(page,title,'finished');assert card['status']=='review'
                            if mark_done:
                                n.approve(board,title);card=n.await_field(page,title,lambda c:c['status']=='done')
                            originals.append(card)
                        before=n.read_calls(log);assert len(before)==4,before
                        print('PASS: actual v118 has one unapproved review and one explicitly accepted done task, each with genuine unresolved native timed A+B call IDs, four synthetic provider steps.',flush=True)
                    finally:ctx.close()
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        old_review,old_done=originals
                        corrected=assert_waiting(page,board,old_review,{'probe-a-call':'continued','probe-b-call':'continued'})
                        assert corrected['execution']['id']==old_review['execution']['id'] and not d.official_state(page,old_review['sessionId'])['active']
                        final_done=d.record(page,old_done)
                        assert final_done['status']=='done' and final_done['execution']==old_done['execution'] and final_done['version']==old_done['version'] and final_done['history']==old_done['history'] and final_done['handoffs']==old_done['handoffs']
                        assert active_ids(page,old_done['sessionId'])=={'probe-a-call':'continued','probe-b-call':'continued'}
                        assert n.read_calls(log)==before
                        print('PASS: real same-profile upgrade passively repairs only old unapproved review with genuine cold continued questions; already accepted done task/version/history unchanged. No automatic model calls.',flush=True)
                    finally:ctx.close()
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)==4 and sys.argv[1]=='--upgrade':legacy_upgrade(Path(sys.argv[2]).resolve(),Path(sys.argv[3]).resolve())
    else:run(Path(sys.argv[1]).resolve())
