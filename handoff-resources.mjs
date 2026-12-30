/** Read-only, owner-scoped access to durable DSH user-visible handoffs.
 * Only a card's currently unique binding, proven completed turns and exact
 * official event coordinates may issue short-lived image/file capabilities.
 * No session activation, task writes, arbitrary path or network requests.
 */
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { projectHandoffContent } from './handoff-content.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const count=n=>Number.isSafeInteger(n)&&n>=0;
const idPattern=/^[a-f0-9]{32}$/;
const hex64=/^[a-f0-9]{64}$/;
const MAX_IMAGE_BYTES=8*1024*1024,MAX_PIXELS=24_000_000;
const MAX_RESOURCES=2048,RESOURCE_TTL=15*60_000,MAX_PAGE_REFS=128;
const allowedTypes=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const rasterExtensions=new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.webp','image/webp'],['.gif','image/gif']]);
const sha=value=>createHash('sha256').update(value).digest('hex');
function stable(value){
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
  return JSON.stringify(value??null);
}
const hashObject=value=>sha(stable(value));
const within=(root,target)=>{
  const rel=path.relative(root,target);
  return rel!==''&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);
};
function safePath(p){
  if(typeof p!=='string'||!p||p.length>4096||!p.isWellFormed()||/[\x00-\x1f\x7f]/.test(p))return false;
  if(/^[\\/]{2}|^~/.test(p))return false;
  if(process.platform==='win32'){
    // No device/UNC paths or alternate data streams, even with a trusted
    // reference; never interpret a URI scheme as a local drive.
    const rest=/^[A-Za-z]:[\\/]/.test(p)?p.slice(2):p;
    if(rest.includes(':')||/[<>|?*"]/.test(rest))return false;
  }else if(p.includes(':')||p.includes('\\'))return false;
  return !p.split(/[\\/]+/).includes('..');
}
/** Match the native Markdown link pathname interpretation, without
 * executing URI schemes, file URLs, UNC paths or relative traversal. */
export function localHandoffPath(raw,cwd,{presented=false}={}){
  if(typeof raw!=='string'||raw.length>4096||!raw.isWellFormed())return null;
  let p;
  try{p=presented?raw:decodeURIComponent(raw.split(/[?#]/u)[0]);}catch{return null;}
  if(!safePath(p))return null;
  if(path.isAbsolute(p))return path.resolve(p);
  if(!safePath(cwd)||!path.isAbsolute(cwd))return null;
  return path.resolve(cwd,p);
}
let markdown;
function parser(){
  if(markdown)return markdown;
  // Re-use the pinned MIT token parser already shipped with the plugin. Run
  // this static library in an isolated globals object, never a user script.
  const source=readFileSync(fileURLToPath(new URL('./public/vendor/markdown-it.min.js',import.meta.url)),'utf8');
  const module={exports:{}};
  runInNewContext(source,{module,exports:module.exports},{timeout:1500,filename:'vendored-markdown-it'});
  if(typeof module.exports!=='function')throw Error('Markdown tokenizer unavailable');
  markdown=module.exports({html:false,linkify:false,typographer:false,maxNesting:32});
  markdown.validateLink=()=>true;
  markdown.normalizeLink=address=>address;
  return markdown;
}
export function visibleMarkdownReferences(text){
  if(typeof text!=='string'||text.length>100_000)return {references:[],partial:true};
  const refs=[],seen=new Set();
  function visit(tokens){
    for(const t of tokens??[]){
      const kind=t.type==='image'?'image':t.type==='link_open'?'file':null;
      const raw=kind?t.attrGet(kind==='image'?'src':'href'):null;
      if(kind&&typeof raw==='string'&&raw.length<=4096){
        const key=JSON.stringify([kind,raw]);
        if(!seen.has(key)){seen.add(key);refs.push({kind,target:raw});}
      }
      if(t.type!=='image'&&t.children?.length)visit(t.children);
    }
  }
  visit(parser().parse(text,{}));
  return {references:refs,partial:false};
}
function rasterMime(bytes){
  if(!(bytes instanceof Uint8Array)||bytes.length<12)return null;
  const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
  if(b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'image/webp';
  if(['GIF87a','GIF89a'].includes(b.toString('ascii',0,6)))return 'image/gif';
  return null;
}
function cardMatches(a,b){
  return a&&b&&a.id===b.id&&a.workspaceId===b.workspaceId&&a.version===b.version&&a.sessionId===b.sessionId;
}
function eligibleAttachment(ref){
  return ref&&/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId??'')&&allowedTypes.has(ref.mediaType)&&
    count(ref.bytes)&&ref.bytes>0&&ref.bytes<=MAX_IMAGE_BYTES&&count(ref.width)&&count(ref.height)&&
    ref.width>0&&ref.height>0&&ref.width*ref.height<=MAX_PIXELS;
}
function requestNumber(value,{minusOne=false}={}){
  if(typeof value!=='string'||!(minusOne?/^(?:-1|\d+)$/:/^\d+$/).test(value)||!Number.isSafeInteger(Number(value)))
    throw fail(400,'回复分页参数无效。');
  return Number(value);
}
export class HandoffResources{
  constructor(ctx,execution){this.ctx=ctx;this.execution=execution;this.cache=new Map();this.closed=false;this.inflight=0;}
  close(){this.closed=true;this.cache.clear();}
  card(w,id){
    const c={...this.execution.card(w,id),workspaceId:w};
    if(this.closed||!c.sessionId||!this.execution.unique(c)||['pending','uncertain'].includes(c.deletion?.phase))
      throw fail(409,'关联会话不可用或并非唯一对应此任务，请打开原会话查看。');
    return c;
  }
  recheck(c){
    let fresh;
    try{fresh=this.card(c.workspaceId,c.id);}catch{throw fail(409,'任务或关联会话已变更，请重新打开详情。');}
    if(!cardMatches(c,fresh))throw fail(409,'任务或关联会话已变更，请重新打开详情。');
    return fresh;
  }
  async bounded(work){
    if(this.closed||this.inflight>=8)throw fail(503,'原会话资源暂不可用，请稍后重试。');
    this.inflight++;
    try{return await work();}finally{this.inflight--;}
  }
  async snapshot(c){
    const log=await this.ctx.sessionQuery.readSession(c.sessionId);
    if(!log||log.session?.id!==c.sessionId||log.session.origin==='subagent'||!Array.isArray(log.events))
      throw fail(409,'原会话记录无法核实，请打开原会话查看。');
    this.recheck(c);return log;
  }
  issue(c,row,source,extra){
    const now=Date.now();
    for(const [k,v] of this.cache)if(v.expires<now)this.cache.delete(k);
    while(this.cache.size>=MAX_RESOURCES)this.cache.delete(this.cache.keys().next().value);
    const id=randomBytes(16).toString('hex');
    // Store only exact event coordinates and resource metadata (never the
    // reply text or image bytes). All reads verify the current binding again.
    this.cache.set(id,{card:{id:c.id,workspaceId:c.workspaceId,sessionId:c.sessionId,version:c.version},turn:row.turn,
      seq:row.seq,index:row.blockIndex,source,expires:now+RESOURCE_TTL,...extra});
    return id;
  }
  async context(c,log,signal){
    try{
      const scope=await this.ctx.workspaceFiles?.scopeOf(c.sessionId,signal);
      const workspace=this.ctx.workspaceRegistry.get(c.workspaceId);
      const main=this.ctx.workspaceRegistry.environments?.mainDirectory(workspace?.defaultEnvironmentId);
      if(scope?.sessionId!==c.sessionId||!Array.isArray(scope.roots)||!safePath(main)||!path.isAbsolute(main)||
        !this.ctx.fs||!scope.roots.some(root=>root.host?.kind==='local'))return null;
      const canonical=async p=>this.ctx.fs.processPath(await this.ctx.fs.resolve(p,{signal}));
      const mainRoot=await canonical(main),localRoots=[];
      for(const r of scope.roots)if(r.host?.kind==='local'&&safePath(r.rootDir)&&path.isAbsolute(r.rootDir))localRoots.push(await canonical(r.rootDir));
      if(!safePath(mainRoot)||!path.isAbsolute(mainRoot)||!localRoots.length||
         localRoots.some(r=>!safePath(r)||!path.isAbsolute(r)))return null;
      // Initial cwd is used for historical relative Markdown, never the
      // current host cwd / another session. If no verified cwd, only abs.
      const rawCwd=log.session?.cwd;
      const cwd=safePath(rawCwd)&&path.isAbsolute(rawCwd)?rawCwd:null;
      return {mainRoot,localRoots,cwd,canonical};
    }catch{return null;}
  }
  async checkedPath(c,source,location,signal,{image=false}={}){
    if(!source)return null;
    const absolute=localHandoffPath(location.raw,source.cwd,{presented:location.presented===true});
    if(!absolute)return null;
    try{
      // Both the registered project's canonical root and real authorized
      // Session local roots must contain the SAME canonical regular file.
      const fs=this.ctx.fs,target=await fs.resolve(absolute,{signal}),resolved=fs.processPath(target);
      if(!safePath(resolved)||!within(source.mainRoot,resolved)||!source.localRoots.some(root=>within(root,resolved)))
        return null;
      if(image&&!rasterExtensions.has(path.extname(resolved).toLowerCase()))return null;
      const info=await fs.stat(target,signal);
      if(info?.type!=='file'||!count(info.size))return null;
      if(image&&(info.size===0||info.size>MAX_IMAGE_BYTES))return null;
      return {path:resolved,target,info};
    }catch{return null;}
  }
  async page(w,id,query,peerSignal){
    return this.bounded(async()=>{
      const c=this.card(w,id),signal=AbortSignal.any([AbortSignal.timeout(20000),...(peerSignal?[peerSignal]:[])]);
      const cursor=query.has('cursor')?requestNumber(query.get('cursor')):0,
        throughSeq=query.has('throughSeq')?requestNumber(query.get('throughSeq'),{minusOne:true}):undefined,
        snapshot=query.get('snapshot')??undefined;
      if((cursor>0||throughSeq!==undefined||snapshot!==undefined)&&(!hex64.test(snapshot??'')||throughSeq===undefined))
        throw fail(400,'回复分页快照无效。');
      const log=await this.snapshot(c);signal.throwIfAborted();
      const result=projectHandoffContent(log.events,c,{sessionId:c.sessionId,inheritedEventCount:log.inheritedEventCount,throughSeq,snapshot,cursor});
      let scope,scoped=false;
      const scopeOf=async()=>{if(!scoped){scoped=true;scope=await this.context(c,log,signal);}return scope;};
      // Match exact officially presented paths to their actual event
      // coordinates. Never accept a client-supplied path in the open route.
      const presented=result.presented??result.rows.filter(row=>row.kind==='file');
      const presentedMap=new Map();
      const presentedKey=(turn,p)=>JSON.stringify([turn,process.platform==='win32'?p.toLowerCase():p]);
      const presentedPath=(r,cwd)=>localHandoffPath(r.path,cwd,{presented:true});
      const fileResource=(r,preview)=>this.issue(c,r,{kind:'presented',hash:hashObject([r.path,r.description??null])},
        {kind:'file',raw:r.path,presented:true,preview});
      const rows=[];let remainingRefs=MAX_PAGE_REFS;
      for(const row of result.rows){
        signal.throwIfAborted();
        const {originalText,resourceRef,path:rawPath,...pub}=row;
        if(row.kind==='image'){
          if(eligibleAttachment(resourceRef)){
            pub.id=this.issue(c,row,{kind:'attachment',hash:hashObject(resourceRef)},{kind:'image',attachment:resourceRef});
            pub.name=resourceRef.name??'图片';pub.preview=true;
          }else{pub.name='图片';pub.preview=false;pub.unavailable=true;}
        }else if(row.kind==='file'){
          const sc=await scopeOf(),actual=sc?await this.checkedPath(c,sc,{raw:rawPath,presented:true},signal):null;
          pub.name=path.basename(rawPath.replace(/\\/g,'/'))||'已呈现文件';
          pub.path=rawPath;
          pub.preview=!!actual&&actual.info.size>0&&actual.info.size<=MAX_IMAGE_BYTES&&rasterExtensions.has(path.extname(actual.path).toLowerCase());
          // Even a missing file retains its official event identity and can
          // be opened only by a user hand gesture through the native route.
          pub.openable=true;pub.id=fileResource(row,pub.preview);
        }else if(row.kind==='text'&&row.offset===0&&typeof originalText==='string'){
          let parsed;
          try{parsed=visibleMarkdownReferences(originalText);}catch{parsed={references:[],partial:true};}
          const refs=[];
          if(parsed.references.length){
            const sc=await scopeOf();
            if(sc&&presentedMap.size===0)for(const pr of presented){
              const normalized=presentedPath(pr,sc.cwd);if(normalized)presentedMap.set(presentedKey(pr.turn,normalized),pr);
            }
            const considered=parsed.references.slice(0,remainingRefs);
            if(considered.length<parsed.references.length)pub.resourcesUnavailable=true;
            remainingRefs-=considered.length;
            for(const ref of considered){
              const resolved=await this.checkedPath(c,sc,{raw:ref.target},signal,{image:ref.kind==='image'});
              // Only actual parsed, owner/session-bound local references,
              // never arbitrary request URL, image data URI or file://.
              if(!resolved)continue;
              const name=path.basename(resolved.path);
              if(ref.kind==='image'){
                const source={kind:'text',hash:sha(originalText),target:ref.target};
                refs.push({target:ref.target,kind:'image',name,preview:true,
                  id:this.issue(c,row,source,{kind:'image',raw:ref.target})});
              }else{
                const canonicalMatch=presentedMap.get(presentedKey(row.turn,resolved.path));
                if(canonicalMatch)refs.push({target:ref.target,kind:'file',name,
                  id:fileResource(canonicalMatch,false)});
                else refs.push({target:ref.target,kind:'file',name,
                  id:this.issue(c,row,{kind:'text',hash:sha(originalText),target:ref.target},{kind:'file',raw:ref.target,original:true})});
              }
            }
          }
          if(refs.length)pub.resources=refs;
          if(parsed.partial||parsed.references.length>MAX_PAGE_REFS)pub.resourcesUnavailable=true;
        }
        rows.push(pub);
      }
      this.recheck(c);signal.throwIfAborted();
      return {snapshot:result.snapshot,throughSeq:result.throughSeq,rows,coveredTurns:result.coveredTurns,nextCursor:result.nextCursor,partial:result.partial};
    });
  }
  entry(w,id,resource){
    const c=this.card(w,id);
    const record=idPattern.test(resource??'')?this.cache.get(resource):undefined;
    if(!record||record.expires<Date.now()||!cardMatches(c,record.card))throw fail(404,'原会话资源已失效或不属于此任务。');
    return {c,record};
  }
  async verifyEvent(c,r,signal){
    const x=await this.ctx.sessionQuery.readEvent({sessionId:c.sessionId,seq:r.seq,before:0,after:0},signal);
    const ev=x?.target;
    if(x?.session?.id!==c.sessionId||x.session.origin==='subagent'||!ev||ev.seq!==r.seq||ev.data?.turn!==r.turn||
       r.seq<Number(x.inheritedEventCount??0))
      throw fail(404,'原会话资源已不可核实。');
    const d=ev.data,s=r.source;
    if(s.kind==='presented'){
      const f=ev.type==='deliverables/presented'?d.files?.[r.index]:null;
      if(!f||hashObject([f.path,f.description??null])!==s.hash)throw fail(404,'原会话呈现文件已不可核实。');
    }else{
      const b=ev.type==='assistant/message'&&ev.surfaceOp==='append'&&d.interrupted!==true&&
        d.message?.role==='assistant'&&d.message.source?.kind==='model'?d.message.content?.[r.index]:null;
      if(s.kind==='attachment'){
        if(b?.type!=='image'||hashObject(b.attachment)!==s.hash)throw fail(404,'原会话图片已不可核实。');
      }else if(b?.type!=='text'||typeof b.text!=='string'||sha(b.text)!==s.hash){
        throw fail(404,'原会话图片或文件引用已不可核实。');
      }
    }
    this.recheck(c);signal.throwIfAborted();
    return x;
  }
  async image(w,id,resource,peerSignal){
    return this.bounded(async()=>{
      const {c,record:r}=this.entry(w,id,resource);
      const signal=AbortSignal.any([AbortSignal.timeout(12000),...(peerSignal?[peerSignal]:[])]);
      const x=await this.verifyEvent(c,r,signal);
      let bytes,mediaType;
      if(r.attachment){
        if(!eligibleAttachment(r.attachment))throw fail(415,'图片格式或大小不支持。');
        const item=await this.ctx.attachments.readImage(r.attachment,signal);
        if(item.ref?.attachmentId!==r.attachment.attachmentId||item.ref.mediaType!==r.attachment.mediaType||
           item.ref.width!==r.attachment.width||item.ref.height!==r.attachment.height||item.ref.bytes!==r.attachment.bytes)
          throw fail(404,'原会话图片已不可核实。');
        bytes=item.data;mediaType=item.ref.mediaType;
      }else{
        if(r.kind!=='image'&&!r.preview)throw fail(415,'该资源不允许图片预览。');
        const sc=await this.context(c,x,signal);
        const target=await this.checkedPath(c,sc,{raw:r.raw,presented:r.presented===true},signal,{image:true});
        if(!target)throw fail(404,'图片不在此会话工作区内、已不存在或不支持预览。');
        bytes=await this.ctx.fs.readBytes(target.target,signal,MAX_IMAGE_BYTES);
        mediaType=rasterExtensions.get(path.extname(target.path).toLowerCase());
        // Re-resolve canonical path and verify the same file version/size
        // after reading; provider policy remains in force. No path is sent
        // by the browser, and symlinks outside the authorized root fail.
        const verified=await this.checkedPath(c,sc,{raw:r.raw,presented:r.presented===true},signal,{image:true});
        if(!verified||verified.path!==target.path||verified.info.version!==target.info.version||verified.info.size!==target.info.size)
          throw fail(409,'图片文件已变更，请重新打开详情。');
        if(rasterMime(bytes)!==mediaType)throw fail(415,'图片格式不支持。');
        // Official provider validates/decompresses the raster without
        // storing anything. Bound both encoded and decoded sizes.
        await this.ctx.attachments.validateImage({data:bytes,mediaType});
      }
      if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX_IMAGE_BYTES||rasterMime(bytes)!==mediaType)
        throw fail(415,'图片格式或大小不支持。');
      this.recheck(c);signal.throwIfAborted();
      return {bytes,mediaType};
    });
  }
  async open(w,id,resource,peerSignal){
    return this.bounded(async()=>{
      const {c,record:r}=this.entry(w,id,resource),signal=AbortSignal.any([AbortSignal.timeout(5000),...(peerSignal?[peerSignal]:[])]);
      await this.verifyEvent(c,r,signal);
      if(r.kind!=='file')return {kind:'original'};
      if(r.source.kind==='presented')return {kind:'presented',sessionId:c.sessionId,seq:r.seq,index:r.index};
      return {kind:'original'};
    });
  }
}
