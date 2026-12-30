"""Exact host-generated PTC image context: shipped preset + official Node runtime.

  DSH_TEST_CLI=/path/to/dsh/lib/bin.js CHROMIUM_PATH=/path/to/chromium \
    python tests/native-ptc-context-smoke.py /path/to/candidate.tgz [--upgrade-from /path/to/1.0.21.tgz]

All data, including the harmless one-pixel PNG, are synthetic and temporary.
Only the model provider and the nested image-producing tool are fixtures.
The official PTC registry generates the context; the test never supplies a
ptc-mode source or injects log rows. No external models or networks needed.
"""
from pathlib import Path
import argparse,json,os,sys,tempfile,socket,uuid
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
here=Path(__file__).resolve().parent;s=spec_from_file_location('q',here/'native-questions-smoke.py');q=module_from_spec(s);s.loader.exec_module(q);n=q.n;d=q.d;u=q.u
cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai';parser=argparse.ArgumentParser();parser.add_argument('tgz',type=Path);parser.add_argument('--upgrade-from',type=Path);args=parser.parse_args();tgz=args.tgz.resolve();old=args.upgrade_from.resolve() if args.upgrade_from else None
q.FIXTURE=q.FIXTURE.replace("inputModalities:['text']","inputModalities:['text','image']").replace("'tools','approval'","'tools','approval','attachments'").replace("if(mode==='timed'){","""if(mode==='plain'){
      const accepted=o.messages.some(x=>x.source?.kind==='ptc-mode'&&x.content.some(b=>b.type==='image'));
      const attempted=o.messages.some(m=>m.role==='tool'&&m.toolCallId==='synthetic-ptc-root');
      if(last?.body==='PTC image rework'&&!attempted&&!accepted){
        if(!o.tools?.some(t=>t.name==='run_code'))throw Error('official run_code not offered');
        yield* calls([{id:'synthetic-ptc-root',name:'run_code',argumentsText:JSON.stringify({description:'Inspect a synthetic one-pixel test image',code:"await tools.synthetic_image_result({}); inspect('PTC image sample ready');"})}]);return;
      }
      if(accepted)await new Promise(resolve=>setTimeout(resolve,1800));
      text=accepted?'PTC FINAL VERIFIED':attempted?'PTC NESTED FAILED':'AWAITING REVIEW';
    }else if(mode==='timed'){""")
q.FIXTURE=q.FIXTURE.replace("ctx.tools.register(defineTool({name:'synthetic_approval_probe'", """const [sample]=await ctx.attachments.saveImages([{mediaType:'image/png',data:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64')}]);
  ctx.tools.register(defineTool({name:'synthetic_image_result',host:'independent',description:'Emit just a synthetic one-pixel image; no external input.',parameters:{},output:{schema:{type:'string'},render:()=>[{type:'image',attachment:sample}]},isConcurrencySafe:()=>true,execute:async()=>'one synthetic pixel'}));
  ctx.tools.register(defineTool({name:'synthetic_approval_probe'""")
def open_board(browser,origin,login):
  ctx=u.context_for(browser,origin)
  page=ctx.new_page();page.set_default_timeout(20000)
  page.goto(login,wait_until='domcontentloaded')
  launcher=page.get_by_role('button',name='任务看板',exact=True)
  expect(launcher).to_be_visible(timeout=40000)
  # CPU contention during dual-host tests may delay the second upstream
  # onboarding dialog; dismiss the known notices after they actually mount.
  for _ in range(3):
    try:
      u.dismiss_notices(page)
      launcher.click(timeout=5000)
      break
    except Exception:
      page.wait_for_timeout(500)
  else:
    print('Known onboarding dialogs:',page.get_by_role('dialog').all_text_contents(),flush=True)
    launcher.click(timeout=10000)
  expect(page.locator(d.PANEL)).to_be_visible(timeout=25000)
  board=page.frame_locator('iframe[title="任务看板内容"]')
  expect(board.locator('#new')).to_be_enabled(timeout=25000)
  return ctx,page,board

def durable(base,sid):
 import zstandard
 sets=[]
 for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
  if p.suffix=='.zstd':
   with p.open('rb') as f,zstandard.ZstdDecompressor().stream_reader(f,read_across_frames=True) as z:buf=z.read()
  else:buf=p.read_bytes()
  rows=[json.loads(line) for line in buf.splitlines() if line.strip()]
  if rows and rows[0]['id']==sid:sets.append(rows[1:])
 return max(sets,key=len)
def evidence(rows,request):
 # Only task request ID, matching IDs and source metadata; a nearby tool
 # event in a separate turn is not valid corroboration for a PTC context.
 request_rows=[e for e in rows if e['type']=='user/message' and e.get('surfaceOp')=='append' and e['data']['source'].get('rpcId')==request]
 assert len(request_rows)==1
 seq=request_rows[0]['seq']; turn=next(e['data']['turn'] for e in reversed(rows) if e['type']=='turn/start' and e['seq']<seq)
 begin=next(i for i,e in enumerate(rows) if e['type']=='turn/start' and e['data']['turn']==turn)
 end=next(i for i,e in enumerate(rows[begin:],begin) if e['type']=='turn/end' and e['data']['turn']==turn)
 rr=rows[begin:end+1];assert rr[-1]['data']['reason']['kind']=='completed'
 def one(t,pred):
  matches=[e for e in rr if e['type']==t and pred(e)]
  assert len(matches)==1,(t,len(matches))
  return matches[0]
 rc=one('tool/call',lambda e:e['data']['name']=='run_code');root_id=rc['data']['callId']
 nested=lambda e:e['data']['parentCallId']==root_id and e['data']['rootCallId']==root_id and e['data']['name']=='synthetic_image_result'
 ns=one('tool/ptc-dispatch-start',nested);ne=one('tool/ptc-dispatch',nested)
 assert ns['data']['subCallId']==ne['data']['subCallId'] and not ne['data']['isError']
 ref=ne['data']['content'][0]['attachment'];assert ref['width']==ref['height']==1 and ref['mediaType']=='image/png'
 outer=one('tool/result',lambda e:e['data']['message']['toolCallId']==root_id and not e['data']['message']['isError'])
 assert outer['sourceEventSeqs']==[rc['seq']]
 ui=one('agent/inbox/spliced',lambda e:e['data'].get('target')=='next-step' and any(m.get('source')=={'kind':'ptc-mode'} for m in e['data'].get('inserted',[])))
 mid=ui['data']['inserted'][0]['id']
 # The official event carries an authoritative indexed splice, not a
 # synthetic removed-ID list. Reconstruct its next-step queue by index.
 queue=[];claims=[]
 for event in rows:
  if event['type']!='agent/inbox/spliced' or event['data']['target']!='next-step':continue
  a=event['data'];start=a['start'];stop=start+a.get('removedCount',0)
  assert 0<=start<=stop<=len(queue)
  taken=queue[start:stop];queue[start:stop]=[m['id'] for m in a['inserted']]
  if mid in taken:
   assert a.get('outcome')!='canceled'
   claims.append(event)
 assert len(claims)==1
 ux=claims[0]
 ua=one('user/message',lambda e:e.get('surfaceOp')=='append' and e['data']['id']==mid and e['data']['source']=={'kind':'ptc-mode'})
 assert ua['data']['content']==ne['data']['content']
 seqs=[e['seq'] for e in (rc,ns,ne,outer,ui,ux,ua,rr[-1])]
 assert seqs==sorted(seqs)
 assert len([e for e in rr if e['type']=='user/message' and e['data']['source'].get('kind') in ('user','user-question-reply')])==1
 return seqs
with tempfile.TemporaryDirectory(prefix='dsh-ptc-e2e-') as tmp:
 base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl';patch=q.prepare_fixture(base,env,pkgs,log)
 u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help');u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(old or tgz))
 with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
 with sync_playwright() as pw:
  browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
  with n.boot(cli,ws,env,base,port,patch) as login:
   ctx,page,board=open_board(browser,f'http://{u.LOOP}:{port}',login);workspace=n.state(page)['workspaces'][0]['id'];sid=d.rpc(page,'session/create',{'workspaceId':workspace,'sessionId':str(uuid.uuid4()),'agentPreset':'ptc'})['sessionId']
   title=d.unique('Synthetic questions plain');card=n.create(board,page,title,'fixture-success',session=sid);n.start(board,title);initial=n.await_card(page,title,'finished');assert initial['status']=='review'
   n.detail(board,title);n.send_feedback(board,'PTC image rework');d.wait_for(page,lambda:(d.record(page,card).get('execution')or{}).get('kind')=='rework','original PTC session rework')
   d.wait_for(page,lambda: len([r for r in n.read_calls(log) if r['last'].get('body')=='PTC image rework'])>=1,'provider rework stream')
   if not old:
    d.wait_for(page,lambda:len([r for r in n.read_calls(log) if r['last'].get('body')=='PTC image rework'])>=2,'PTC context reached the second model step')
    live=d.record(page,card)
    assert d.official_state(page,sid)['running'] and live['status']=='doing' and live['execution']['phase']=='running',live['execution']['phase']
   q.wait_idle(page,sid);before=n.read_calls(log);rework=d.record(page,card);request=rework['execution']['id']
   assert request!=initial['execution']['id'] and rework['sessionId']==sid
   assert [r['last']['source'].get('rpcId') for r in before]==[initial['execution']['id'],request,request]
   if old:
    row=n.await_card(page,title,'uncertain',timeout=18000);assert row['status']=='doing' and row['execution']['id']==request
    assert [h['text'] for h in row['handoffs']]==['AWAITING REVIEW']
   else:
    row=n.await_field(page,title,lambda c:c.get('handoffs') and c['handoffs'][-1]['text']=='PTC FINAL VERIFIED',timeout=18000)
    assert (row['status'],row['execution']['phase'])==('review','finished')
   ctx.close()
  if old:
   u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
   u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
   with n.boot(cli,ws,env,base,port,patch) as login:
    ctx,page,board=open_board(browser,f'http://{u.LOOP}:{port}',login)
    row=n.await_field(page,title,lambda c:c.get('handoffs') and c['handoffs'][-1]['text']=='PTC FINAL VERIFIED',timeout=20000)
    assert (row['status'],row['execution']['phase'],row['sessionId'],row['execution']['id'])==('review','finished',sid,request)
    assert [h['text'] for h in row['handoffs']]==['AWAITING REVIEW','PTC FINAL VERIFIED']
    assert n.read_calls(log)==before,'cold upgrade incorrectly submitted another request'
    ctx.close()
  rows=durable(base,sid);print('PASS official PTC durable sequence (root call / sub-start / sub-settle / root result / enqueue / claim / append / completed):',evidence(rows,request),flush=True)
  print('PASS real PTC image rework in original task session; 3 fixture provider steps, no paid model, no extra dispatch'+('; v1.0.21 cold uncertainty recovered' if old else ''),flush=True)
  browser.close()
