// Exercises the real native browser module via its published factory, without
// executing React's DOM, opening a provider connection, or starting any model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const js=readFileSync(new URL('../client/client.js',import.meta.url),'utf8');
const origin='https://isolated.test';
const clone=v=>JSON.parse(JSON.stringify(v));
const catalog={default:{provider:'local-fixture',model:'a-model',reasoningEffort:'high'},
  routableProviders:['local-fixture'], groups:[
    {id:'local-fixture',name:'Fixture provider',apiKey:'MUST-NOT-FORWARD',models:[
      {id:'a-model',name:'Fixture model',reasoning:{efforts:[{id:'low',name:'Low'},
        {id:'high',name:'High',description:'private'}, {id:'high',name:'Duplicate'}],defaultEffort:'low'}},
      {id:'non-reasoning',name:'Another route'},
    ]},
    {id:'unavailable',name:'Unavailable',models:[{id:'x',name:'x'}]},
  ], failures:[{id:'x',message:'MUST-NOT-FORWARD'}]};
async function moduleFixture(statusResponse=async()=>({ok:true,json:async()=>({ready:true})})){
  let registration;
  const sent=[],listeners=new Map(),fetches=[],cleanups=[],checks=[],slotOptions=[];
  const child={postMessage:(data,target)=>sent.push({data:clone(data),target})};
  const frame={contentWindow:child, addEventListener(){}, removeEventListener(){}};
  let apiResponse=async()=>({ok:true,json:async()=>({id:'card'})});
  const window={location:{href:origin+'/',origin},__ModuleLoader__:{load(x){registration=x;}},
    addEventListener(key,fn){listeners.set(key,fn);}, removeEventListener(key){listeners.delete(key);}};
  const globals={window,URL,AbortController,setTimeout,clearTimeout,fetch:async(url,opt)=>{
    if(url.pathname==='/dsh-taskboard-package-status'){
      checks.push({url:url.href,credentials:opt.credentials,cache:opt.cache,signal:opt.signal});
      return statusResponse(url,opt);
    }
    fetches.push({url:url.href,method:opt.method,body:opt.body&&JSON.parse(opt.body),headers:opt.headers&&clone(opt.headers)});
    return apiResponse(url,opt);
  }};
  vm.runInNewContext(js,globals,{filename:'client.js'});
  // Mount the readiness wrapper first, then its ready-only panel in a
  // separate simulated component lifecycle. No React DOM or provider calls.
  const state=new Map(),effects=new Set();let component;
  const fakeReact={createElement(type,props,...children){return {type,props,children};},
    useRef(){return {current:frame};},useState(v){const k=component;if(!state.has(k))state.set(k,v);return [state.get(k),next=>state.set(k,next)];},
    useEffect(fn){if(!effects.has(component)){effects.add(component);const dispose=fn();if(dispose)cleanups.push(dispose);}}};
  const render=fn=>{component=fn;return fn();};
  const client=registration.factory(name=>{assert.equal(name,'react');return fakeReact;});
  const entries=new Map(),opened=[];
  let panel='dsh-taskboard-studio';
  const ctx={
    slots:{inject(key,fn){fn();},register(opts,component){slotOptions.push(clone(opts));entries.set(opts.name,component);}},
    layout:{panelInfo:{getSnapshot:()=>({activePanelId:panel}),subscribe:()=>()=>{}},selectPanel(id){panel=id;}},
    uiWorkspace:{openSession(id){opened.push(id);}},
    remote:{models:{catalog:async()=>({ok:true,value:catalog})}},
  };
  client.apply(ctx);
  const wrapper=entries.get('main');const initial=render(wrapper);
  assert.equal(listeners.size,0,'Mounting status wrapper must not authorize a bridge');
  await new Promise(resolve=>setImmediate(resolve));
  const resolved=render(wrapper),view=typeof resolved.type==='function'?render(resolved.type):resolved;
  const invoke=(data,src=child,from=origin)=>listeners.get('message')?.({data,origin:from,source:src});
  return {client,invoke,sent,fetches,opened,checks,slotOptions,moduleId:registration.id,initial,view,
    dispose(){for(const fn of cleanups)fn();},response(fn){apiResponse=fn;}};
}

test('official catalog normalization selects only routable exact models and reasoning levels, not credentials or provider diagnostics',async()=>{
  const f=await moduleFixture();
  const out=clone(f.client.normalizeModelCatalog(catalog));
  assert.deepEqual(out.groups,[{id:'local-fixture',title:'Fixture provider',models:[
    {id:'a-model',title:'Fixture model',reasoning:{levels:[{effort:'low',label:'Low'},{effort:'high',label:'High'}],defaultEffort:'low'}},
    {id:'non-reasoning',title:'Another route'},
  ]}]);
  assert.deepEqual(out.defaultSelection,{provider:'local-fixture',model:'a-model',reasoningEffort:'high'});
  assert.equal(out.unavailableReason,null);
  assert.ok(!JSON.stringify(out).includes('MUST-NOT-FORWARD'));
  const empty=clone(f.client.normalizeModelCatalog({...catalog,routableProviders:[]}));
  assert.deepEqual(empty.groups,[]);assert.equal(empty.defaultSelection,null);assert.ok(empty.unavailableReason);
  const badDefault=clone(f.client.normalizeModelCatalog({...catalog,default:{provider:'local-fixture',model:'a-model',reasoningEffort:'imaginary'}}));
  assert.equal(badDefault.defaultSelection,null);
  f.dispose();
});

test('native bridge checks source+origin and does not auto execute or accept arbitrary prompt/model values',async()=>{
  const f=await moduleFixture(),message={type:'board-execute',workspaceId:'ws',cardId:'card',version:4,prompt:'Injected',modelSelection:{provider:'wrong',model:'injected'}};
  assert.equal(f.fetches.length,0);
  await f.invoke(message,undefined,'https://foreign.test');
  await f.invoke(message,{postMessage(){}});
  await f.invoke({...message,type:'board-start-session'});
  assert.equal(f.fetches.length,0);
  await f.invoke({type:'board-models-request'});
  assert.ok(f.sent.some(x=>x.data.type==='board-models' && x.target===origin));
  let release;
  f.response(()=>new Promise(resolve=>{release=()=>resolve({ok:true,json:async()=>({id:'card'})});}));
  const active=f.invoke(message); await Promise.resolve();
  await f.invoke(message);
  assert.equal(f.fetches.length,1);
  assert.equal(f.fetches[0].url,origin+'/studio-taskboard-api/cards/card/start?workspace=ws');
  assert.equal(f.fetches[0].method,'POST');
  assert.deepEqual(f.fetches[0].body,{version:4});
  assert.equal(f.fetches[0].headers['X-Board-Request'],'local');
  release();await active;
  assert.ok(f.sent.some(x=>x.data.type==='board-execution'&&x.data.phase==='done'));
  assert.ok(f.sent.some(x=>x.data.type==='board-refresh'));
  assert.deepEqual(f.opened,[]);
  await f.invoke({...message,retry:true,resume:true});
  assert.equal(f.fetches.length,1);
  assert.ok(f.sent.some(x=>x.data.type==='board-execution'&&x.data.phase==='error'));
  f.dispose();
});

function findTag(tree,tag){
  if(!tree||typeof tree!=='object')return null;
  return tree.type===tag?tree:tree.children?.map(c=>findTag(c,tag)).find(Boolean)||null;
}
function treeText(tree){
  if(typeof tree==='string')return tree;
  return tree?.children?.map(treeText).join('')||'';
}
test('renamed package uses the stable, lower-priority panel cell and mounts the iframe only after explicit Host readiness',async()=>{
  const f=await moduleFixture();
  assert.equal(f.moduleId,'dsh-taskboard');
  assert.deepEqual(f.slotOptions,[
    {name:'main',key:'dsh-taskboard-studio',priority:10},
    {name:'sidebar.panellist',id:'dsh-taskboard-studio',priority:10,order:5,label:'任务看板'},
  ]);
  assert.equal(f.checks.length,1);
  assert.equal(f.checks[0].url,origin+'/dsh-taskboard-package-status');
  assert.equal(f.checks[0].credentials,'same-origin');assert.equal(f.checks[0].cache,'no-store');
  assert.equal(findTag(f.initial,'iframe'),null);
  assert.equal(findTag(f.view,'iframe').props.src,'/studio-taskboard/index.html');
  assert.equal(f.fetches.length,0);assert.deepEqual(f.opened,[]);
  f.dispose();
});

test('blocked, unknown or unavailable renamed Host never mounts the legacy iframe or accepts a bridge action',async()=>{
  const reason='请卸载 dsh-taskboard-studio，保留数据并重启 DSH。';
  const cases=[
    [async()=>({ok:true,json:async()=>({ready:false,reason})}),reason],
    [async()=>({ok:true,json:async()=>({ready:'true'})}),'无法确认'],
    [async()=>({ok:true,json:async()=>({})}),'无法确认'],
    [async()=>({ok:false,json:async()=>({ready:true})}),'无法确认'],
    [async()=>{throw Error('network')},'无法确认'],
  ];
  for(const [status,expected] of cases){
    const f=await moduleFixture(status);
    assert.equal(f.checks.length,1);assert.equal(findTag(f.initial,'iframe'),null);
    assert.equal(findTag(f.view,'iframe'),null);assert.ok(treeText(f.view).includes(expected));
    await f.invoke({type:'board-execute',workspaceId:'ws',cardId:'card',version:1});
    assert.deepEqual(f.fetches,[]);assert.deepEqual(f.sent,[]);assert.deepEqual(f.opened,[]);
    f.dispose();
  }
});
