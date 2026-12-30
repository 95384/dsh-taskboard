// Official Desktop Host credential-provider + actual loopback HTTP regression.
// Run with Node 24.22.3+ and a disposable DSH 0.4.0-rc.1 or rc.2 npm installation (match auth package to host version):
//   npm pack --pack-destination /tmp @deepseek-ai/dsh-host-authentication-desktop@0.4.0-rc.1
//   mkdir -p /tmp/dsh-test-desktop && tar -xzf /tmp/deepseek-ai-dsh-host-authentication-desktop-0.4.0-rc.1.tgz -C /tmp/dsh-test-desktop
//   DSH_TEST_CLI=/path/to/dsh/lib/bin.js DSH_TEST_DESKTOP_AUTH=/tmp/dsh-test-desktop/package/lib/index.js node --test tests/desktop-forward.integration.test.mjs
// For optional old-version reproduction, set DSH_TEST_OLD_HOST to an
// extracted v1.0.1 source/host.mjs with its matching adjacent store.mjs.
// The package is the unmodified official published MIT implementation, not bundled
// into this plugin. The shell's private forwarding is simulated independently;
// no real Electron/browser credentials or model calls are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { BoardStore } from '../store.mjs';

const cli = process.env.DSH_TEST_CLI || fileURLToPath(new URL('../../DSH-Board-Studio/node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url));
const runtime = createRequire(resolve(cli));
const runtimeModule = specifier => import(pathToFileURL(runtime.resolve(specifier)).href);
let authEntry = process.env.DSH_TEST_DESKTOP_AUTH;
if (!authEntry) try { authEntry = runtime.resolve('@deepseek-ai/dsh-host-authentication-desktop'); } catch {}
assert.ok(authEntry && existsSync(authEntry), 'Set DSH_TEST_DESKTOP_AUTH to the matching official rc.1/rc.2 package lib/index.js, as explained above.');
const runtimeManifest=JSON.parse(readFileSync(join(dirname(resolve(cli)),'..','package.json'),'utf8'));
assert.equal(runtimeManifest.name,'@deepseek-ai/dsh');
assert.ok(['0.4.0-rc.1','0.4.0-rc.2'].includes(runtimeManifest.version));
const authManifest=JSON.parse(readFileSync(join(dirname(resolve(authEntry)),'..','package.json'),'utf8'));
assert.equal(authManifest.name,'@deepseek-ai/dsh-host-authentication-desktop');
assert.equal(authManifest.version,runtimeManifest.version);
const oldEntry = process.env.DSH_TEST_OLD_HOST || fileURLToPath(new URL('./fixtures/v1.0.1/host.mjs', import.meta.url));
const sourceRoots=[new URL('../',import.meta.url).href,
  pathToFileURL(dirname(resolve(authEntry))+'/').href,
  pathToFileURL(dirname(resolve(oldEntry))+'/').href];

// Use the official runtime's singleton module instances, even when the fixture
// and the tested plugin are not installed into its node_modules directory.
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/') &&
      sourceRoots.some(root=>context.parentURL?.startsWith(root))) {
    return { url: pathToFileURL(runtime.resolve(specifier)).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { Context } = await runtimeModule('@deepseek-ai/cordis');
const connectionPlugin = await runtimeModule('@deepseek-ai/dsh-client-connection');
const { default: WebServer } = await runtimeModule('@deepseek-ai/dsh-host-webserver');
const desktopPlugin = await import(pathToFileURL(resolve(authEntry)).href);
const { boardHandler, createBoardWatch } = await import('../host.mjs');
const oldHandler = existsSync(oldEntry) ? (await import(pathToFileURL(oldEntry).href)).boardHandler : undefined;
hook.deregister();

function http(origin, suffix, method='GET', body, headers={}) {
  return new Promise((done, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const target = new URL(suffix, origin);
    const req = request(target, { method, headers: {
      ...(text === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
      ...headers,
    } }, res => {
      let result = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { result += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        let data;
        try { data = JSON.parse(result); } catch { data = result; }
        done({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
}

const API = '/studio-taskboard-api';
const statePath = API + '/state?workspace=wa';
const cardsPath = API + '/cards?workspace=wa';
function itemPath(id) { return API + '/cards/' + id + '?workspace=wa'; }

// A faithful behavioral simulation of the Electron shell's pinned
// forwardWebRequest: accept only app-origin, discard browser's source and
// credential headers, attach the independently issued Desktop credential.
// Source: deepseek-ai/deepseek-harness@a27af8b2726eccfcbdbffc1c79b5100248bb81bc
// apps/desktop/src/web-document.ts. This test does NOT run Electron itself.
function forward(origin, privateCredential, target, method, body, rendererHeaders={}) {
  const h = new Headers(rendererHeaders);
  const sourceOrigin = h.get('origin');
  if (sourceOrigin !== null && sourceOrigin !== 'dsh-app://app') return Promise.resolve({ status: 403 });
  for (const key of ['host','origin','cookie','sec-fetch-site']) h.delete(key);
  h.set('cookie', privateCredential);
  return http(origin, target, method, body, Object.fromEntries(h));
}

async function setup(t, profileName, handler=boardHandler, webFallbackProvider=false) {
  const temp = mkdtempSync(join(tmpdir(), 'studio-desktop-forward-'));
  const store = new BoardStore(temp);
  const root = new Context();
  t.after(async () => {
    await root.fiber.dispose();
    store.close();
    rmSync(temp,{recursive:true,force:true});
  });
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  await root.plugin(connectionPlugin);
  // An alternate owner represents a Web credential if accepted before Desktop.
  // It is not an official token provider; its sole purpose is to prove that a
  // valid alternate owner plus a forged Desktop-named cookie cannot satisfy
  // the production guard's independent credential check / exact-peer check.
  const otherCredential = 'test-other-owner-' + randomBytes(16).toString('hex');
  if (webFallbackProvider) {
    await root.plugin({ inject:['connection','connection:authentication'], apply(ctx) {
      const owner = ctx.connection.createPeer({ principal:{kind:'owner'} });
      ctx.connection.authentication.register({
        authenticate({headers}) {
          const cookie = headers instanceof Headers ? headers.get('cookie') : headers.cookie;
          return typeof cookie === 'string' && cookie.split(';').some(part => part.trim() === 'test-other=' + otherCredential) ? owner : undefined;
        },
      });
    } });
  }
  const secret = randomBytes(32).toString('base64url');
  const privateCredential = 'dsh-desktop-session=' + secret;
  await root.plugin(desktopPlugin, { readSecret: () => secret });
  assert.equal(root.connection.authentication.authenticate({headers:{cookie:privateCredential}}).peer?.principal.kind, 'owner');
  assert.equal(root.connection.authentication.authenticate({headers:{cookie:'dsh-desktop-session='+randomBytes(32).toString('base64url')}}).rejection,401);
  const project={id:'wa',title:'Test project',getSessionHeaders:()=>[]};
  // Only application domain records are fixtures, not HTTP/credential admission.
  const ctx = {
    profileContext:{name:profileName}, webServer:root.webServer, connection:root.connection,
    logger:{warn(){}}, workspaceRegistry:{list:()=>[project],get:id=>id===project.id?project:undefined,archivedSessionIds:[]},
    sessions:{get:()=>undefined},sessionProjections:{getProjectionsFromCache:()=>({})},
  };
  root.webServer.register({kind:'prefix',path:API,auth:'required',handler:handler(ctx,store)});
  const origin=root.webServer.getOrigin();
  return { origin, store, privateCredential, alternateCookie:'test-other='+otherCredential };
}

const APP_HEADERS={'Origin':'dsh-app://app','X-Board-Request':'local','Sec-Fetch-Site':'same-origin'};
const first = {title:'Desktop forwarded task'};
const statuses = [401,403];

test('real official DSH Desktop authentication: fixed create/patch/delete via forwarded private credential; deny invalid origin/header/cookie', async t => {
  const {origin,store,privateCredential,alternateCookie}=await setup(t,'desktop',boardHandler,true);
  const f=(target,method,body,headers=APP_HEADERS)=>forward(origin,privateCredential,target,method,body,headers);
  assert.equal((await f(statePath,'GET',undefined)).status,200);
  assert.equal(store.list('wa').length,0);
  const created=await f(cardsPath,'POST',{...first,executionPrompt:'Only user text  \nsecond line'},{...APP_HEADERS,'Cookie':'renderer-nonce=ignored'});
  assert.equal(created.status,201,JSON.stringify(created.data));
  const card=created.data;
  assert.equal(card.title,first.title);
  assert.equal(card.executionPrompt,'Only user text  \nsecond line');
  const changed=await f(itemPath(card.id),'PATCH',{version:card.version,title:'Desktop updated',executionPrompt:'Updated instructions',status:'doing'});
  assert.equal(changed.status,200,JSON.stringify(changed.data));
  assert.equal(changed.data.title,'Desktop updated');
  assert.equal(changed.data.executionPrompt,'Updated instructions');
  const saved=store.list('wa');
  const reworkPath=API+'/cards/'+card.id+'/rework?workspace=wa';
  const feedback={version:changed.data.version,feedback:'Exact feedback'};
  // The official desktop authentication admits the new explicit rework
  // route, but a card with no linked session must be refused by the business
  // guard (409, not a write-auth 403); invalid origins still cannot reach it.
  const noSession=await f(reworkPath,'POST',feedback);
  assert.equal(noSession.status,409);
  assert.match(noSession.data.error,/原关联会话不可用/);
  assert.equal((await f(reworkPath,'POST',feedback,{'Origin':'https://foreign.invalid','X-Board-Request':'local'})).status,403);
  assert.deepEqual(store.list('wa'),saved);
  const invalid=[ // direct-to-Host, not privileged Electron IPC
    ['missing marker',{cookie:privateCredential}],
    ['forged credential',{'x-board-request':'local',cookie:'dsh-desktop-session='+randomBytes(32).toString('base64url')}],
    ['absent credential',{'x-board-request':'local'}],
    ['foreign explicit origin',{'x-board-request':'local',cookie:privateCredential,origin:'https://foreign.invalid'}],
    ['opaque explicit origin',{'x-board-request':'local',cookie:privateCredential,origin:'null'}],
    ['cross-site metadata',{'x-board-request':'local',cookie:privateCredential,'sec-fetch-site':'cross-site'}],
    ['same-site other origin',{'x-board-request':'local',cookie:privateCredential,'sec-fetch-site':'same-site'}],
    ['alternate owner plus forged desktop cookie',{'x-board-request':'local',cookie:alternateCookie+'; dsh-desktop-session='+randomBytes(32).toString('base64url')}],
    ['alternate owner plus valid Desktop cookie (different admitted peer)',{'x-board-request':'local',cookie:alternateCookie+'; '+privateCredential}],
    ['duplicate Desktop cookies even with alternate owner',{'x-board-request':'local',cookie:alternateCookie+'; '+privateCredential+'; '+privateCredential}],
    ['alternate owner naming no Desktop cookie',{'x-board-request':'local',cookie:alternateCookie}],
  ];
  for (const [label,headers] of invalid) {
    const result=await http(origin,itemPath(card.id),'PATCH',{version:changed.data.version,title:'Unexpected mutation'},headers);
    assert.ok(statuses.includes(result.status),label+': '+result.status+' '+JSON.stringify(result.data));
    assert.deepEqual(store.list('wa'),saved,label+' changed persisted data');
  }
  assert.equal((await f(itemPath(card.id),'DELETE',{version:changed.data.version},{'Origin':'https://foreign.invalid','X-Board-Request':'local'})).status,403);
  assert.deepEqual(store.list('wa'),saved);
  // The legacy manual doing state is now explicitly unresolved; neither
  // current deletion request may silently remove the execution tracking;
  // legacy checked requests are rejected outright.
  for(const deleteSession of [false,true]){
    const busy=await f(itemPath(card.id),'DELETE',{version:changed.data.version,deleteSession});
    assert.equal(busy.status,deleteSession?400:409,JSON.stringify(busy.data));
    assert.deepEqual(store.list('wa'),saved);
  }
  const settled=await f(itemPath(card.id),'PATCH',{version:changed.data.version,status:'review'});
  assert.equal(settled.status,200,JSON.stringify(settled.data));
  const dropped=await f(itemPath(card.id),'DELETE',{version:settled.data.version,deleteSession:false});
  assert.equal(dropped.status,200,JSON.stringify(dropped.data));
  assert.deepEqual(dropped.data,{deleted:true,sessionDeleted:false});
  assert.equal(store.list('wa').length,0);
});

test('ordinary Web profile retains strict explicit origin, including when Desktop-named credentials happen to verify',async t=>{
  const {origin,store,privateCredential,alternateCookie}=await setup(t,'web',boardHandler,true);
  const missing=await http(origin,cardsPath,'POST',first,{'x-board-request':'local',cookie:privateCredential});
  assert.equal(missing.status,403);
  assert.equal(store.list('wa').length,0);
  const normal=await http(origin,cardsPath,'POST',first,{'x-board-request':'local',cookie:alternateCookie,origin,'sec-fetch-site':'same-origin'});
  assert.equal(normal.status,201);
  assert.equal(store.list('wa').length,1);
});

test('v1.0.1 regression reproduction using authentic Desktop forwarding', {skip:!oldHandler}, async t=>{
  const {origin,store,privateCredential}=await setup(t,'desktop',oldHandler);
  const old=await forward(origin,privateCredential,cardsPath,'POST',first,APP_HEADERS);
  assert.equal(old.status,403);
  assert.equal(old.data?.error,'写入仅允许来自本实例的页面');
  assert.equal(store.list('wa').length,0);
});


test('official Desktop credential admits a streamed invalidation after commit; missing marker or credential denied',async t=>{
  let watch;
  const {origin,privateCredential}=await setup(t,'desktop',(ctx,store)=>{
    watch=createBoardWatch(store);
    return boardHandler(ctx,store,undefined,watch);
  });
  const target=API+'/watch';
  assert.ok(statuses.includes((await http(origin,target,'GET',undefined,{'x-board-watch':'local'})).status));
  assert.equal((await http(origin,target,'GET',undefined,{cookie:privateCredential})).status,403);
  const controller=new AbortController(),deadline=setTimeout(()=>controller.abort(),5000);
  let reader;
  try {
    // The same forwarding behavior as above, including private credential
    // and stripped Origin/Sec-Fetch-Site, with a genuinely streamed body.
    const response=await fetch(origin+target,{headers:{cookie:privateCredential,'X-Board-Watch':'local'},signal:controller.signal});
    assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/event-stream/);
    reader=response.body.getReader();const decoder=new TextDecoder();let buffer='';
    async function frame(){
      while(!buffer.includes('\n\n')){
        const chunk=await reader.read();assert.equal(chunk.done,false);
        buffer+=decoder.decode(chunk.value,{stream:true});
      }
      const i=buffer.indexOf('\n\n'),result=buffer.slice(0,i);buffer=buffer.slice(i+2);return result;
    }
    assert.equal(await frame(),'data: change');
    const created=await forward(origin,privateCredential,cardsPath,'POST',{title:'Private item'},APP_HEADERS);
    assert.equal(created.status,201);
    assert.equal(await frame(),'data: change');
  }finally{
    clearTimeout(deadline);controller.abort();try{await reader?.cancel();}catch{}watch?.close();
  }
});

test('official private Desktop forwarding can read owner usage, rejects guest, forged credentials and cross-origin reads',async t=>{
  let reads=0;
  const value={scope:'retained-profile-sessions',status:'ready',today:{totalTokens:17},total:{totalTokens:17}};
  const {origin,store,privateCredential}=await setup(t,'desktop',(ctx,boardStore)=>
    boardHandler(ctx,boardStore,undefined,null,{read(){reads++;return value;}}));
  const target=API+'/usage';
  assert.ok([401,403].includes((await http(origin,target)).status));
  assert.ok([401,403].includes((await http(origin,target,'GET',undefined,{cookie:'dsh-desktop-session='+randomBytes(32).toString('base64url')})).status));
  assert.equal((await http(origin,target,'GET',undefined,{cookie:privateCredential,origin:'https://foreign.invalid'})).status,403);
  assert.equal((await http(origin,target,'GET',undefined,{cookie:privateCredential,'sec-fetch-site':'cross-site'})).status,403);
  assert.equal(reads,0);
  const allowed=await forward(origin,privateCredential,target,'GET',undefined,{origin:'dsh-app://app','sec-fetch-site':'same-origin'});
  assert.equal(allowed.status,200);assert.deepEqual(allowed.data,value);assert.equal(reads,1);
  assert.deepEqual(store.listAll(),[]);
});

test('official private Desktop forwarding preserves analytics marker and owner-local scope',async t=>{
 let reads=0;
 const value={scope:'retained-profile-sessions',status:'ready',analytics:{status:'ready',days:[]}};
 const {origin,store,privateCredential}=await setup(t,'desktop',(ctx,boardStore)=>
  boardHandler(ctx,boardStore,undefined,null,{readAnalytics(){reads++;return value;}}));
 const target=API+'/analytics', marker={'x-board-analytics':'local'};
 assert.ok([401,403].includes((await http(origin,target,'GET',undefined,marker)).status));
 assert.ok([401,403].includes((await http(origin,target,'GET',undefined,{...marker,cookie:'dsh-desktop-session='+randomBytes(32).toString('base64url')})).status));
 assert.equal((await http(origin,target,'GET',undefined,{cookie:privateCredential})).status,403);
 assert.equal((await http(origin,target,'GET',undefined,{...marker,cookie:privateCredential,origin:'https://foreign.invalid'})).status,403);
 assert.equal((await http(origin,target,'GET',undefined,{...marker,cookie:privateCredential,'sec-fetch-site':'cross-site'})).status,403);
 assert.equal(reads,0);
 const allowed=await forward(origin,privateCredential,target,'GET',undefined,{...marker,origin:'dsh-app://app','sec-fetch-site':'same-origin'});
 assert.equal(allowed.status,200);assert.deepEqual(allowed.data,value);assert.equal(reads,1);
 assert.deepEqual(store.listAll(),[]);
});
