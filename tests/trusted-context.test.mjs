import assert from 'node:assert/strict';
import test from 'node:test';
import {TurnToolContexts} from '../trusted-context.mjs';

const turn = 7;
const step = 2;
const call = (name, callId = 'call', args = {}, t = turn, s = step, seq = 50) => ({
  type:'tool/call', seq, data:{turn:t, step:s, callId, name, arguments:JSON.stringify(args)}
});
const finish = (callId='call', isError=false, t=turn, s=step, callSeq=50) => ({
  type:'tool/result', seq:callSeq+1, sourceEventSeqs:[callSeq],
  data:{turn:t, step:s, message:{id:'tool-result', role:'tool',
    source:{kind:'tool', callId}, toolCallId:callId, isError, content:[]}}
});
const nested = (type, name, subCallId='call:ptc:1', parentCallId='call', args={}, overrides={}) => ({
  type, data:{rootCallId:'call', parentCallId, subCallId, name, arguments:args, 
    ...(type==='tool/ptc-dispatch'?{isError:false,content:[]}:{}), ...overrides}
});
const msg = (kind, summary, id='notice') => ({role:'user', id,
  source:summary===undefined?{kind}:{kind,form:'notice',summary},
  content:[{type:'text',text:'This arbitrarily chosen fixture text is not used for provenance.'}]});
const repeat = (n=3,id='notice') => msg('repeat-tool-reminder','bash × '+n,id);
const ptc = (id='ptc') => msg('ptc-mode',undefined,id);
const goal = (summary='complete: objective',id='goal') => msg('tool-goal',summary,id);
const cua = () => msg('cua-held-inputs','CUA inputs remain held','cua');
const ctx = (...events) => { const c=new TurnToolContexts(turn); for (const e of events) c.observe(e); return c; };
function claim(c,m) {
  assert.equal(c.insert('next-step',m),true);
  assert.equal(c.isTracked(m.id),true);
  assert.equal(c.complete(),true);
  assert.equal(c.remove('next-step',structuredClone(m)),true);
  assert.equal(c.complete(),false);
  assert.equal(c.append(structuredClone(m)),true);
  assert.equal(c.complete(),true);
}

test('official repeat guard requires same-turn direct settled tool: failed results still count',()=>{
  claim(ctx(call('bash'),finish()),repeat());
  claim(ctx(call('bash'),finish('call',true)),repeat());
  for (const c of [ctx(),ctx(call('bash')),ctx(call('other'),finish()),
      ctx(call('bash','call',{},6),finish('call',false,6)),
      ctx(call('bash'),finish('call',false,turn,step+1)),
      ctx(call('bash'),finish('call',false,turn,step,999)),
      ctx(call('bash'),finish('foreign'))]) {
    assert.equal(c.insert('next-step',repeat()),false);
    assert.equal(c.isTracked('notice'),false);
  }
});
test('only exact producer source metadata and next-step trusted, never raw text or user RPC',()=>{
  const c=ctx(call('bash'),finish());
  for (const m of [
    repeat(1), repeat('3abc'), repeat('03'), repeat(9007199254740992),
    {...repeat(), source:{...repeat().source,rpcId:'spoof'}},
    {...repeat(), source:{...repeat().source,senderSessionId:'foreign'}},
    {...repeat(), source:{...repeat().source,form:'relay'}},
    {...repeat(), role:'tool'},
    {...repeat(), id:''},
    {role:'user',id:'x',source:{kind:'user',rpcId:'native-rpc'},content:repeat().content},
    msg('unknown-system-kind','bash × 3'),
  ]) assert.equal(c.insert('next-step',m),false);
  assert.equal(c.insert('next-turn',repeat()),false);
  assert.equal(c.remove('next-step',repeat()),false);
  assert.equal(c.append(repeat()),false);
  assert.equal(c.isTracked('notice'),false);
  claim(c,repeat());
});
test('PTC context and successful CUA reminder require a completed actual root program',()=>{
  for (const name of ['run_code','cua_run_code']) {
    const start=nested('tool/ptc-dispatch-start','read_image');
    const settle=nested('tool/ptc-dispatch','read_image');
    claim(ctx(call(name),start,settle,finish()),ptc());
    assert.equal(ctx(call(name),finish()).insert('next-step',ptc()),false);
    assert.equal(ctx(call(name),start,finish()).insert('next-step',ptc()),false);
    claim(ctx(call(name),finish()),cua());
    assert.equal(ctx(call(name),finish('call',true)).insert('next-step',cua()),false);
    assert.equal(ctx(call(name)).insert('next-step',ptc()),false);
  }
  const c=ctx(call('bash'),finish());
  assert.equal(c.insert('next-step',ptc()),false);
  assert.equal(c.insert('next-step',cua()),false);
  assert.equal(ctx(call('run_code'),finish()).insert('next-step',msg('cua-held-inputs','wrong')),false);
  assert.equal(ctx(call('run_code'),finish()).insert('next-step',msg('ptc-mode','notice')),false);
});
test('goal contexts require matching action and successful direct call',()=>{
  for (const action of ['complete','blocked']) {
    claim(ctx(call('update_goal','call',{action}),finish()),goal(action+': objective'));
  }
  const c=ctx(call('update_goal','call',{action:'complete'}),finish());
  assert.equal(c.insert('next-step',goal('blocked: objective')),false);
  assert.equal(c.insert('next-step',goal('complete: '+'x'.repeat(121))),false);
  assert.equal(ctx(call('update_goal','call',{action:'complete'}),finish('call',true)).insert('next-step',goal()),false);
  assert.equal(ctx(call('update_goal','call',{action:'get'}),finish()).insert('next-step',goal()),false);
});
test('nested producer requires matched original same-turn open root, subcall and parent identity',()=>{
  const start=nested('tool/ptc-dispatch-start','update_goal','call:ptc:1','call',{action:'complete'});
  const settle=nested('tool/ptc-dispatch','update_goal','call:ptc:1','call',{action:'complete'});
  const root=call('run_code');
  claim(ctx(root,start,settle,finish()),goal());
  for (const c of [ctx(root,settle,finish()),ctx(root,start,finish()),
      ctx(root,start,settle),ctx(root,start,finish(),settle),
      ctx(call('bash'),start,settle,finish()),
      ctx(root,start,{...settle,data:{...settle.data,rootCallId:'foreign'}},finish()),
      ctx(root,start,{...settle,data:{...settle.data,parentCallId:'foreign'}},finish()),
      ctx(root,start,{...settle,data:{...settle.data,arguments:{action:'blocked'}}},finish()),
      ctx(root,start,{...settle,data:{...settle.data,isError:true}},finish())]) {
    assert.equal(c.insert('next-step',goal()),false);
  }
  const nestedStart=nested('tool/ptc-dispatch-start','run_code','call:ptc:1','call');
  const deeperStart=nested('tool/ptc-dispatch-start','update_goal','call:ptc:1:ptc:1','call:ptc:1',{action:'complete'});
  const deeperEnd=nested('tool/ptc-dispatch','update_goal','call:ptc:1:ptc:1','call:ptc:1',{action:'complete'});
  const nestedEnd=nested('tool/ptc-dispatch','run_code','call:ptc:1','call');
  claim(ctx(root,nestedStart,deeperStart,deeperEnd,nestedEnd,finish()),goal());
  const repeatNestedStart=nested('tool/ptc-dispatch-start','bash');
  const repeatNestedEnd=nested('tool/ptc-dispatch','bash');
  assert.equal(ctx(root,repeatNestedStart,repeatNestedEnd,finish()).insert('next-step',repeat()),false);
});
test('only verified exact insert/claim/append lifecycle is invisible to the mixed proof',()=>{
  const m=repeat(), c=ctx(call('bash'),finish());
  assert.equal(c.insert('next-step',m),true);
  assert.equal(c.remove('next-step',m,{canceled:true}),false);
  assert.equal(c.isTracked(m.id),true);
  assert.equal(c.complete(),true);
  assert.equal(c.append(m),false);
  assert.equal(c.complete(),false);
  const dup=ctx(call('bash'),finish()); claim(dup,m);
  assert.equal(dup.append(m),false);
  assert.equal(dup.complete(),false);
  const dupInsert=ctx(call('bash'),finish());
  assert.equal(dupInsert.insert('next-step',m),true);
  assert.equal(dupInsert.insert('next-step',m),false);
  assert.equal(dupInsert.complete(),false);
  const unclaimed=ctx(call('bash'),finish());
  assert.equal(unclaimed.insert('next-step',m),true);
  assert.equal(unclaimed.append(m),false);
  assert.equal(unclaimed.complete(),false);
  const mismatch=ctx(call('bash'),finish());
  assert.equal(mismatch.insert('next-step',m),true);
  assert.equal(mismatch.remove('next-step',repeat(5)),false);
  assert.equal(mismatch.complete(),false);
  const abandoned=ctx(call('bash'),finish());
  assert.equal(abandoned.insert('next-step',m),true);
  assert.equal(abandoned.remove('next-step',m),true);
  assert.equal(abandoned.complete(),false);
  assert.equal(new TurnToolContexts(turn+1).remove('next-step',m),false);
});
test('duplicate ambiguous tool IDs cannot establish a new producer',()=>{
  const c=ctx(call('bash'),finish(),call('bash'));
  assert.equal(c.insert('next-step',repeat()),false);
  assert.equal(c.complete(),true); // ordinary task without a context unaffected
  claim(ctx(call('bash'),finish(),call('other','call',{},turn,step+1)),repeat());
  claim(ctx(call('bash'),finish(),call('bad','bad'),call('bad','bad')),repeat());
});
