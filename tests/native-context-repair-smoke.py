"""Official DSH rc.1/rc.2 taskboard context-attribution upgrade acceptance.

    DSH_TEST_CLI=/path/to/official/dsh/lib/bin.js CHROMIUM_PATH=/path/to/chromium \
        python tests/native-context-repair-smoke.py /path/to/1.0.21.tgz /path/to/1.0.22.tgz

Only disposable DSH homes and deterministic, credential-free providers are
used. The actual default DSH repeat-tool-reminder observes a no-op synthetic
tool, not a fake journal entry. Use the native panel to dispatch and rework. Ordinary native input ownership now
has its own end-to-end coverage in native-session-follow-smoke.py.
"""
import json
import os
import re
import socket
import sys
import tarfile
import tempfile
import time
import uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec

from playwright.sync_api import sync_playwright
sys.dont_write_bytecode=True

HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('questions',HERE/'native-questions-smoke.py')
q=module_from_spec(spec);spec.loader.exec_module(q)
d=q.d;n=q.n;u=q.u
FEEDBACK='Synthetic verification request'
MANUAL='Synthetic unrelated ordinary input'
BASE_RESULT='INITIAL DELIVERY'
REWORK_RESULT='REWORK VERIFIED'
MANUAL_RESULT='ONLY MANUAL RESPONSE'
TOOL='synthetic_context_noop'
NOTICE='repeat-tool-reminder'
ERR='无法核实此任务的原生问题、答复或后续执行归属'

FIXTURE=r"""
import {appendFileSync,existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {LlmAdapter}=await import(pathToFileURL(process.env.STUDIO_TEST_LLM_MODULE).href);
const {defineTool}=await import(pathToFileURL(process.env.STUDIO_TEST_TOOLS_MODULE).href);
export const inject=['llm','workspaceRegistry','tools'];
const provider='studio-local-fixture',model='fixture-success';
const reasoning={efforts:[{id:'fixture-quick',name:'Fixture quick'},{id:'fixture-deep',name:'Fixture deep'}],defaultEffort:'fixture-quick'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
class ProbeAdapter extends LlmAdapter {
  providerInfo(id){return {id,name:'Synthetic context fixture'};}
  async listModels(p){return [{provider:p,id:model,name:model}];}
  async resolveModel(p,id){
    if(id!==model)throw Error('fixture only');
    return {provider:p,id,name:id,reasoning,context:{contextWindow:131072},defaultMaxTokens:4096,inputModalities:['text']};
  }
  async *stream(o){
    const messages=o.messages.map(m=>({role:m.role,source:m.source,body:(Array.isArray(m.content)?m.content:[]).filter(x=>x.type==='text').map(x=>x.text).join('')}));
    const usr=messages.filter(m=>m.role==='user'&&m.source?.kind==='user');
    const origin=usr.find(m=>/^Synthetic context (repeat|manual-steer|manual-queue|manual-after) [a-f0-9]{5}$/u.test(m.body));
    if(!origin)throw Error('unknown synthetic fixture input');
    const mode=origin.body.split(' ')[2],last=usr.at(-1);
    const task=last?.body==='Synthetic verification request';
    const manual=last?.body==='Synthetic unrelated ordinary input';
    const noops=messages.filter(m=>m.role!=='user'&&m.body.includes('SYNTHETIC_NO_OPERATION')).length;
    appendFileSync(process.env.STUDIO_TEST_CALL_LOG,JSON.stringify({sessionId:o.sessionId,mode,last:{source:last?.source,body:last?.body},noops,task,manual,purpose:o.purpose??null})+'\n');
    // The gate is only a synchronization aid of this credential-free provider.
    // It makes the real same-turn steered input deterministic, even on a slow
    // CI host: the official session receives the ordinary RPC before output.
    if(mode==='manual-steer'||mode==='manual-queue'){
      if(!manual&&noops===0){
        const until=Date.now()+25_000;
        while(!existsSync(process.env.STUDIO_TEST_GATE+'.'+mode)){
          o.signal?.throwIfAborted();
          if(Date.now()>until)throw Error('synthetic fixture gate timeout');
          await sleep(50);
        }
      }
    }
    if((task&&noops<4)||(!task&&!manual&&mode!=='repeat'&&noops<1)){
      await sleep(noops>=3?1700:300);
      const id='synthetic-call-'+noops,name='synthetic_context_noop',args='{}';
      yield {type:'block-start',index:0,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
      yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    if(task){
      const until=Date.now()+30_000;
      while(!existsSync(process.env.STUDIO_TEST_GATE+'.repeat.'+o.sessionId)){
        o.signal?.throwIfAborted();
        if(Date.now()>until)throw Error('synthetic repeat observation gate timeout');
        await sleep(30);
      }
    }
    const text=manual?'ONLY MANUAL RESPONSE':task?'REWORK VERIFIED':'INITIAL DELIVERY';
    yield {type:'block-start',index:0,blockType:'text'};
    yield {type:'text-delta',index:0,text};
    yield {type:'block-end',index:0,block:{type:'text',text}};
    yield {type:'finish',reason:{kind:'stop'}};
  }
}
export async function apply(ctx){
  if(!process.env.STUDIO_TEST_CALL_LOG||!process.env.STUDIO_TEST_GATE)throw Error('isolated fixture only');
  ctx.llm.registerAdapter([provider],new ProbeAdapter());
  await ctx.workspaceRegistry.initializeDefault(async()=>process.cwd());
  ctx.tools.register(defineTool({name:'synthetic_context_noop',host:'independent',description:'Test-only no-op; performs no external operation.',parameters:{},output:{schema:{type:'string'},render:(_args,v)=>[{type:'text',text:v}]},isConcurrencySafe:()=>true,execute:async()=> 'SYNTHETIC_NO_OPERATION'}));
}
"""

def prepare_fixture(base,env,pkgs,log):
    env.update({'STUDIO_TEST_GATE':str(base/'gate'),'STUDIO_TEST_CALL_LOG':str(log),
        'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js'),
        'STUDIO_TEST_TOOLS_MODULE':str(pkgs/'dsh-tools/lib/index.js')})
    fixture=base/'context-fixture.mjs';fixture.write_text(FIXTURE)
    patch=base/'test-only.patch.yml'
    patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: synthetic-context-fixture\n      name: '+json.dumps(str(fixture))+'\n')
    return patch

def version(tgz):
    with tarfile.open(tgz) as t:return json.load(t.extractfile('package/package.json'))['version']

def summarize(card):
    ex=card.get('execution') or {};nw=ex.get('nativeWait') or {}
    return {'status':card['status'],'phase':ex.get('phase'),'error':ex.get('error'),'nativeWaitKind':nw.get('kind'),
        'questions':len(nw.get('questions') or []),'handoffs':[h['text'] for h in card.get('handoffs',[])]}

def wait_native_idle(page,sid):
    return q.wait_idle(page,sid)

def no_native_questions(page,sid):
    assert q.projection(page,sid)=={'active':[],'settled':[]}

def direct_prompt(page,sid,mode):
    request=str(uuid.uuid4())
    out=d.rpc(page,'session/prompt',{'sessionId':sid,'requestId':request,'mode':mode,'content':[{'type':'text','text':MANUAL}]})
    assert out.get('accepted') is True,out
    return request

def calls(log,sid):
    return [r for r in n.read_calls(log) if r['sessionId']==sid and r['purpose'] is None]

def repeat_scenario(page,board,log,expect_old):
    title=d.unique('Synthetic context repeat');card=n.create(board,page,title,'fixture-success');n.start(board,title)
    initial=n.await_card(page,title,'finished');sid=initial['sessionId']
    assert initial['status']=='review' and [h['text'] for h in initial['handoffs']]==[BASE_RESULT],summarize(initial)
    n.detail(board,title);n.send_feedback(board,FEEDBACK)
    d.wait_for(page,lambda:(d.record(page,card).get('execution') or {}).get('kind')=='rework','same-session actual rework')
    sent=d.record(page,card);request=sent['execution']['id'];assert request!=initial['execution']['id'] and sent['sessionId']==sid
    d.wait_for(page,lambda:len([r for r in calls(log,sid) if r['task']])==5,'actual request after fourth no-op')
    assert d.official_state(page,sid)['running']
    # The official repeat reminder has already been claimed and used in the
    # current turn. Old plugin must show the exact screenshot error; new one
    # must continue to show active execution, never false user wait.
    mid=n.await_card(page,title,'uncertain' if expect_old else 'running',timeout=14000)
    if expect_old:
        assert ERR in mid['execution']['error'],summarize(mid)
    assert mid['status']=='doing' and not (mid['execution'].get('nativeWait') or {}).get('questions')
    no_native_questions(page,sid)
    (log.parent/('gate.repeat.'+sid)).touch()
    wait_native_idle(page,sid)
    final=n.await_card(page,title,'uncertain' if expect_old else 'finished')
    summary=summarize(final)
    assert final['execution']['id']==request and final['sessionId']==sid
    assert summary['status']==('doing' if expect_old else 'review')
    assert summary['handoffs']==([BASE_RESULT] if expect_old else [BASE_RESULT,REWORK_RESULT]),summary
    actual=calls(log,sid)
    assert len(actual)==6 and actual[0]['last']['body']==title,actual
    assert {r['last']['body'] for r in actual[1:]}=={FEEDBACK}
    assert {r['last']['source']['rpcId'] for r in actual[1:]}=={request}
    n.close_detail(board)
    print('PASS: '+('old false-uncertain reproduced' if expect_old else 'new rework remains running then reviews'),summary,flush=True)
    return {'card':final,'original':initial['execution']['id'],'request':request}

def durable(base,record,expect_same_turn=False,repeat=False):
    # Verify the native host's persisted own journal, never a generated test
    # transcript. Read only synthetic data in this disposable DSH directory.
    import zstandard
    groups={}
    for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',p.name)
        if m and (p.parent not in groups or int(m.group(1) or 0)>groups[p.parent][0]):groups[p.parent]=(int(m.group(1) or 0),p)
    rows=None
    for _,p in groups.values():
        if p.suffix=='.zstd':
            with p.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:raw=reader.read()
        else:raw=p.read_bytes()
        data=[json.loads(line) for line in raw.splitlines() if line.strip()]
        if data[0]['id']==record['card']['sessionId']:
            rows=data[1:];break
    assert rows,'durable journal missing'
    turn=None;user=[];ends=[];notices=[];queued=[];proof=[];results=[]
    for row in rows:
        a=row.get('data',{});event=row['type']
        if event=='turn/start':turn=a['turn']
        elif event=='turn/end':ends.append((turn,a['reason']['kind']));turn=None
        elif event=='user/message' and row.get('surfaceOp')=='append':
            s=a.get('source',{})
            if s.get('kind')=='user':
                rp=s.get('rpcId')
                user.append((turn,rp,[b['text'] for b in a.get('content',[]) if b['type']=='text']))
            elif s.get('kind')==NOTICE:notices.append((turn,a['id'],s))
            else:assert s.get('kind')!='user-question-reply',s
        elif event=='agent/inbox/spliced':
            for msg in a.get('inserted',[]):
                if msg.get('source',{}).get('kind')==NOTICE:queued.append((turn,msg['id'],msg['source'],a['target']))
        elif event=='tool/call':
            assert a.get('name')!='ask_user_question'
            if a.get('name')==TOOL:proof.append((turn,a.get('callId')))
        elif event=='assistant/message' and row.get('surfaceOp')=='append':
            texts=[b['text'] for b in a.get('message',{}).get('content',[]) if b['type']=='text']
            if texts:results.append((turn,texts))
    assert len(user)==2 and [x[1] for x in user]==[record['original'],record['request']],user
    assert user[0][0]==1 and user[1][0]==(1 if expect_same_turn else 2),user
    assert ends==([(1,'completed')] if expect_same_turn else [(1,'completed'),(2,'completed')]),ends
    if repeat:
        assert user[1][2]==[FEEDBACK] and len(proof)==4 and {x[0] for x in proof}=={2},(user,proof)
        assert len(notices)==len(queued)==1 and queued[0]==(*notices[0],'next-step'),(notices,queued)
        assert notices[0][0]==2 and notices[0][2]=={'kind':NOTICE,'form':'notice','summary':TOOL+' × 3'},notices
        assert results==[(1,[BASE_RESULT]),(2,[REWORK_RESULT])],results
    else:
        assert not notices and user[1][2]==[MANUAL],(notices,user)
        assert results==([(1,[MANUAL_RESULT])] if expect_same_turn else [(1,[BASE_RESULT]),(2,[MANUAL_RESULT])]),results
    # Output non-sensitive synthetic proof only, not session auth or data paths.
    print('DURABLE',{'turns':ends,'userRequestTurns':[x[0] for x in user],'noticeProducer':[x[2] for x in notices],'assistantResults':results},flush=True)

def run(old,new):
    assert version(old)=='1.0.21',(version(old),version(new))
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-context-repair-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=prepare_fixture(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(old))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}';out={}
        with sync_playwright() as pw:
            chromium=os.getenv('CHROMIUM_PATH') or str(HERE.parents[1]/'.test-browsers/bin/chromium')
            if not Path(chromium).exists():chromium=None
            browser=pw.chromium.launch(executable_path=chromium,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:out['old']=repeat_scenario(page,board,log,True)
                    finally:ctx.close()
                prev=out['old']['card'];before=n.read_calls(log)
                durable(base,out['old'],repeat=True)
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        restored=n.await_card(page,prev['title'],'finished',timeout=15000)
                        assert restored['status']=='review' and restored['execution']['id']==prev['execution']['id'] and restored['sessionId']==prev['sessionId']
                        assert restored['comments']==prev['comments'] and restored['handoffs'][:-1]==prev['handoffs'] and restored['handoffs'][-1]['text']==REWORK_RESULT
                        assert not d.official_state(page,prev['sessionId'])['active']
                        assert n.read_calls(log)==before
                        print('PASS: actual v1.0.21→v1.0.22 same-profile cold repair, same UUID and session, restored handoff, no duplicate model calls',summarize(restored),flush=True)
                        out['new']=repeat_scenario(page,board,log,False)
                        after=n.read_calls(log)
                    finally:ctx.close()
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        for key in ('new',):
                            card=out[key]['card'];current=d.record(page,card)
                            assert current['status']==card['status'] and current['execution']['id']==card['execution']['id'] and current['handoffs']==card['handoffs']
                        assert n.read_calls(log)==after
                        print('PASS: post-fix full Host restart preserves repeat-context results and zero resubmission',flush=True)
                    finally:ctx.close()
                for mode in ('old','new'):
                    durable(base,out[mode],repeat=True)
            finally:browser.close()
        print('PASS: official context attribution acceptance, offline model only.',flush=True)

if __name__=='__main__':
    if len(sys.argv)!=3:raise SystemExit('Usage: native-context-repair-smoke.py OLD_1.0.21_TGZ NEW_1.0.22_TGZ')
    run(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
