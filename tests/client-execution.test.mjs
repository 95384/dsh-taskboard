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
async function moduleFixture(statusResponse=async()=>({ok:true,json:async()=>({ready:true})}),themeFixture=null){
  let registration;
  const sent=[],listeners=new Map(),fetches=[],cleanups=[],checks=[],slotOptions=[];
  const child={postMessage:(data,target)=>sent.push({data:clone(data),target})};
  const frameEvents=new Map();
  const frame={contentWindow:child, parentElement:themeFixture?.host, addEventListener(key,fn){frameEvents.set(key,fn);}, removeEventListener(key){frameEvents.delete(key);}};
  let apiResponse=async()=>({ok:true,json:async()=>({id:'card'})});
  const window={location:{href:origin+'/',origin},__ModuleLoader__:{load(x){registration=x;}},
    addEventListener(key,fn){listeners.set(key,fn);}, removeEventListener(key){listeners.delete(key);},...(themeFixture?.env || {})};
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
  const entries=new Map(),opened=[],resets=[];
  let panel='dsh-taskboard-studio';
  const bindings=new Map();
  const official={module:'@deepseek-ai/dsh-client-ui-chat',options:{id:'chat'},inject:id=>({chatScroll:{read:()=>({turn:1}),save:x=>resets.push([id,x])}})};
  const ctx={
    effect(fn){const dispose=fn();if(dispose)cleanups.push(dispose);},
    ...(themeFixture ? {theme:themeFixture.theme,on:themeFixture.on} : {}),
    slots:{inject(key,fn){fn();},register(opts,component){slotOptions.push(clone(opts));entries.set(opts.name,component);},entriesOfSlot:()=>[official]},
    layout:{panelInfo:{getSnapshot:()=>({activePanelId:panel}),subscribe:()=>()=>{}},selectPanel(id){panel=id;}},
    uiWorkspace:{openSession(id){opened.push(id);panel=null;bindings.set(id,{session:{sessionId:id}});}},
    sessions:{binding:id=>bindings.get(id),retainInfo:id=>({getSnapshot:()=>({retainedBy:{mainView:opened.at(-1)===id?1:0}})})},
    remote:{models:{catalog:async()=>({ok:true,value:catalog})}},
  };
  client.apply(ctx);
  const wrapper=entries.get('main');const initial=render(wrapper);
  assert.equal(listeners.size,0,'Mounting status wrapper must not authorize a bridge');
  await new Promise(resolve=>setImmediate(resolve));
  const resolved=render(wrapper),view=typeof resolved.type==='function'?render(resolved.type):resolved;
  const invoke=(data,src=child,from=origin)=>listeners.get('message')?.({data,origin:from,source:src});
  return {client,invoke,sent,fetches,opened,resets,checks,slotOptions,moduleId:registration.id,initial,view,
    loadFrame(){frameEvents.get('load')?.();},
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


test('only the validated explicit board-open-session path resets the same official Chat reading memory',async()=>{
  const f=await moduleFixture();
  const m={type:'board-open-session',workspaceId:'ws',id:'session-1'};
  f.response(async()=>({ok:true,json:async()=>({workspace:'other',sessions:[{id:m.id}]})}));
  await f.invoke(m,undefined,'https://foreign.test');
  await f.invoke(m,{postMessage(){}});
  await f.invoke({...m,id:'bad\u0000id'});
  assert.equal(f.fetches.length,0);assert.deepEqual(f.opened,[]);assert.deepEqual(f.resets,[]);
  await f.invoke(m);assert.equal(f.fetches.length,1);assert.deepEqual(f.opened,[]);
  f.response(async()=>({ok:true,json:async()=>({workspace:'ws',sessions:[{id:'other'}]})}));
  await f.invoke(m);assert.deepEqual(f.opened,[]);assert.deepEqual(f.resets,[]);
  f.response(async()=>({ok:true,json:async()=>({workspace:'ws',sessions:[{id:m.id}]})}));
  await f.invoke(m);assert.deepEqual(f.opened,[m.id]);assert.deepEqual(f.resets,[[m.id,null]]);
  await f.invoke(m); // board no longer active after native open
  assert.equal(f.fetches.length,3);assert.deepEqual(f.resets,[[m.id,null]]);
  f.dispose();
});

test('late session validation after the board unmounts cannot open or reset native reading memory',async()=>{
  const f=await moduleFixture();let release;
  f.response(()=>new Promise(resolve=>{release=()=>resolve({ok:true,json:async()=>({workspace:'ws',sessions:[{id:'s'}]})});}));
  const pending=f.invoke({type:'board-open-session',workspaceId:'ws',id:'s'});await Promise.resolve();
  f.dispose();release();await pending;
  assert.deepEqual(f.opened,[]);assert.deepEqual(f.resets,[]);
});

// A controlled native-render harness exercises the optional bounded path
// independently of the browser; two real official hosts test the actual DOM.
function tailFixture({module='@deepseek-ai/dsh-client-ui-chat',id='s',initial='loading',saved={turn:1},following=false,ambiguous=false}={}){
  let snapshot={openState:initial,blank:false,running:false},owned=true,panel=null,position=saved,entry,observer,clicks=0;
  let frameSeq=0,reset=[];const frames=new Map(),sessionObservers=new Set(),layoutObservers=new Set(),retainObservers=new Set();
  const nav=new AbortController(),doc=new EventTarget(),env=new EventTarget();
  Object.assign(doc,{visibilityState:'visible'});
  const root={isConnected:true,querySelectorAll:()=>[region]};
  const region={getAttribute:()=>id,querySelectorAll:()=>[view]};
  const view={closest:()=>region,querySelector:()=>following?{}:null,querySelectorAll:sel=>sel==='[data-chat-flow]'?[flow]:ambiguous?[button,button]:[button]};
  const flow={closest:sel=>sel==='[data-conversation-content]'?region:root,getClientRects:()=>[{}],contains:()=>false};
  const button={disabled:false,getAttribute:key=>key==='aria-label'?'Back to bottom':null,
    closest:sel=>sel==='[data-conversation-content]'?region:null,getClientRects:()=>[{}],click(){clicks++;following=true;}};
  doc.querySelectorAll=()=>[root];
  class Obs {constructor(cb){observer=this;this.cb=cb;this.disconnected=false;}observe(){}disconnect(){this.disconnected=true;}}
  Object.assign(env,{document:doc,MutationObserver:Obs,requestAnimationFrame:fn=>{const i=++frameSeq;frames.set(i,fn);return i;},cancelAnimationFrame:i=>frames.delete(i)});
  function source(getSnapshot,set){return {getSnapshot,subscribe:fn=>{set.add(fn);return()=>set.delete(fn);}}}
  const session={sessionId:id,...source(()=>snapshot,sessionObservers)};
  const binding={session}, info=source(()=>({retainedBy:{mainView:owned?1:0}}),retainObservers);
  entry={module,options:{id:'chat'},inject:s=>{assert.equal(s,id);return {chatScroll:{read:()=>position,save:x=>{position=x;reset.push([s,x]);}}};}};
  const ctx={slots:{entriesOfSlot:()=>[entry]},sessions:{retainInfo:()=>info,binding:()=>binding},locale:{bind:()=>()=> 'Back to bottom'},
    layout:{panelInfo:source(()=>({activePanelId:panel}),layoutObservers),beginNavigation:()=>nav.signal}};
  return {ctx,env,doc,nav,get clicks(){return clicks},get reset(){return reset},get frames(){return frames.size},
    get disconnected(){return observer?.disconnected},get observers(){return sessionObservers.size+layoutObservers.size+retainObservers.size},
    setOpen(){snapshot={...snapshot,openState:'open'};for(const f of sessionObservers)f();},
    setFollowing(){following=true;observer?.cb();},setOwned(v){owned=v;for(const f of retainObservers)f();},
    mutate(){observer?.cb();},flush(){const batch=[...frames.entries()];for(const [i,fn] of batch)if(frames.delete(i))fn();}};
}

test('native tail reset is scoped and bounded fallback waits for official open then clicks native control once and disposes',async()=>{
  const f=await moduleFixture();const h=tailFixture();const landing=f.client.createTailLanding(h.ctx,h.env);
  landing.afterOpen('s');assert.deepEqual(h.reset,[['s',null]]);h.flush();assert.equal(h.clicks,0);
  h.setOpen();h.flush();assert.equal(h.clicks,1);assert.equal(h.disconnected,true);assert.equal(h.observers,0);assert.equal(h.frames,0);
  h.mutate();h.flush();assert.equal(h.clicks,1);landing.cancel();f.dispose();
});

test('native tail fallback is not needed when host already follows latest, ignores unknown Chat winners, and fails closed on ambiguous controls',async()=>{
  const f=await moduleFixture();
  const following=tailFixture({initial:'open',saved:null,following:true});let landing=f.client.createTailLanding(following.ctx,following.env);
  landing.afterOpen('s');following.flush();assert.deepEqual(following.reset,[]);assert.equal(following.clicks,0);assert.equal(following.disconnected,true);
  const custom=tailFixture({module:'third-party-chat'});landing=f.client.createTailLanding(custom.ctx,custom.env);
  landing.afterOpen('s');assert.deepEqual(custom.reset,[]);assert.equal(custom.frames,0);assert.equal(custom.clicks,0);
  const ambiguous=tailFixture({initial:'open',ambiguous:true});landing=f.client.createTailLanding(ambiguous.ctx,ambiguous.env);
  landing.afterOpen('s');ambiguous.flush();assert.equal(ambiguous.clicks,0);landing.cancel();assert.equal(ambiguous.disconnected,true);
  f.dispose();
});

test('reader gesture, new navigation, loss of target main and plugin disposal each cancel pending tail fallback',async()=>{
  const f=await moduleFixture();
  for(const reason of ['wheel','pointerdown','keydown','nav','other','dispose']){
    const h=tailFixture();const landing=f.client.createTailLanding(h.ctx,h.env);
    landing.afterOpen('s');h.flush();assert.equal(h.clicks,0);
    if(reason==='nav')h.nav.abort();else if(reason==='other'){h.setOwned(false);h.flush();}else if(reason==='dispose')landing.cancel();else h.doc.dispatchEvent(new Event(reason));
    h.setOpen();h.mutate();h.flush();assert.equal(h.clicks,0,reason);assert.equal(h.disconnected,true,reason);assert.equal(h.observers,0,reason);landing.cancel();
  }
  f.dispose();
});

function nativeThemeFixture() {
  let scheme='light',activeListener=null,seq=0,removes=0,cancelCount=0;
  const frames=new Map(),probes=new Set();
  const tokens={
    '--dsw-alias-bg-base':'rgb(255, 255, 255)',
    '--dsw-alias-bg-layer-1':'rgb(255, 255, 255)',
    '--dsw-alias-label-primary':'rgb(15, 17, 21)',
    '--dsw-alias-button-primary-fill':'rgb(15, 17, 21)',
    '--dsw-alias-border-l2':'rgba(0, 0, 0, 0.1)',
    '--dsw-alias-link':'color(display-p3 0.2 0.3 0.4)',
    '--dsw-alias-label-secondary':'not-a-color',
    '--dsw-alias-label-tertiary':'url(https://not-allowed.invalid/secret)',
    '--irrelevant-secret':'MUST NOT FORWARD',
  };
  const host={isConnected:true};
  host.ownerDocument={createElement(tag){
    assert.equal(tag,'span');
    const el={style:{},children:[],append(child){el.children.push(child);},
      remove(){if(probes.delete(el))removes++;}};
    return el;
  }};
  host.append=p=>{assert.equal(p.hidden,true);probes.add(p);};
  const valid=c=>typeof c==='string'&&/^(?:rgb|rgba|color)\(/.test(c)&&!c.includes('url(');
  const env={CSS:{supports:(property,raw)=>property==='color'&&valid(raw)},
    getComputedStyle(el){return el===host?{getPropertyValue:k=>tokens[k]||''}:{color:el.style.color};},
    requestAnimationFrame(fn){const id=++seq;frames.set(id,fn);return id;},
    cancelAnimationFrame(id){frames.delete(id);cancelCount++;}};
  const theme={getTheme:()=>({preference:'system',active:{colorScheme:scheme,tokens:{secret:'MUST NOT FORWARD'}}})};
  return {env,host,theme,tokens,
    on(name,fn){assert.equal(name,'theme/change');activeListener=fn;return()=>{activeListener=null;};},
    change(next,values={}){scheme=next;Object.assign(tokens,values);activeListener?.({active:{colorScheme:scheme}});},
    flush(){for(const [id,fn] of [...frames]){frames.delete(id);fn();}},
    get pending(){return frames.size;},get listening(){return !!activeListener;},get liveProbes(){return probes.size;},get removed(){return removes;},get cancellations(){return cancelCount;}};
}

test('theme palette reads only resolved allowlisted DSH color roles and actual active color scheme, never settings',async()=>{
  const n=nativeThemeFixture();const f=await moduleFixture(undefined,n);
  const messages=()=>f.sent.filter(x=>x.data.type==='board-theme');
  assert.deepEqual(messages().at(-1),{target:origin,data:{type:'board-theme',scheme:'light',colors:{
    bg:'rgb(255, 255, 255)',paper:'rgb(255, 255, 255)',control:'rgb(255, 255, 255)',
    line:'rgba(0, 0, 0, 0.1)',ink:'rgb(15, 17, 21)',link:'color(display-p3 0.2 0.3 0.4)',primary:'rgb(15, 17, 21)'}}});
  assert.equal(n.liveProbes,0);assert.ok(n.removed>0);
  assert.equal(JSON.stringify(messages()).includes('secret'),false);
  const count=messages().length;
  await f.invoke({type:'board-theme-request'},undefined,'https://foreign.test');
  await f.invoke({type:'board-theme-request'},{});assert.equal(messages().length,count);
  await f.invoke({type:'board-theme-request'});assert.equal(messages().length,count+1);
  f.loadFrame();assert.equal(messages().length,count+2);
  assert.equal(f.fetches.length,0);
  f.dispose();
});

test('native theme change applies after official presentation, coalesces events, preserves actions and unsubscribes on unmount',async()=>{
  const n=nativeThemeFixture();const f=await moduleFixture(undefined,n);
  const messages=()=>f.sent.filter(x=>x.data.type==='board-theme');
  const count=messages().length;
  n.change('dark',{'--dsw-alias-bg-base':'rgb(21, 21, 23)'});
  n.change('dark',{'--dsw-alias-label-primary':'rgb(249, 250, 251)'});
  assert.equal(n.pending,1);assert.equal(messages().length,count);
  n.flush();assert.equal(messages().length,count+1);
  assert.equal(messages().at(-1).data.scheme,'dark');
  assert.equal(messages().at(-1).data.colors.bg,'rgb(21, 21, 23)');
  assert.equal(messages().at(-1).data.colors.ink,'rgb(249, 250, 251)');
  n.change('dark');n.flush();assert.equal(messages().length,count+1);
  // A missing native role must leave that key absent so the child resets it
  // to its scheme-specific fallback, rather than keeping a stale color.
  n.change('dark',{'--dsw-alias-button-primary-fill':''});n.flush();
  assert.equal('primary' in messages().at(-1).data.colors,false);
  let last=messages().length;
  n.change('light');assert.equal(n.pending,1);f.dispose();
  assert.equal(n.pending,0);assert.equal(n.listening,false);assert.equal(n.cancellations,1);
  n.flush();n.change('light');assert.equal(messages().length,last);
  assert.equal(f.fetches.length,0);assert.deepEqual(f.opened,[]);
});
