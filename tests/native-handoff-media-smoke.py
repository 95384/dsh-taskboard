"""Real isolated DSH handoff/media acceptance (native host + local fixture).

The official model stream, present tool, attachment store, Session journal,
and taskboard entrypoint are real. Every input, image and file is synthetic;
no actual provider/API key, personal directory or external resource is used.
"""
import hashlib,json,os,re,socket,struct,subprocess,sys,tempfile,time,uuid,zlib
from urllib.parse import urlencode,urlsplit
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_delete',HERE/'native-deletion-smoke.py')
d=module_from_spec(sp);sp.loader.exec_module(d)
n,u=d.native,d.util
API='/studio-taskboard-api'
FIRST='SYNTHETIC VISIBLE FIRST SEGMENT'
LONG_END='SYNTHETIC LONG SEGMENT END AFTER OLD LIMIT'
SECOND='SYNTHETIC VISIBLE AFTER PRESENT'
FINAL='SYNTHETIC FINAL DELIVERY'
HIDDEN='SYNTHETIC PRIVATE REASONING NEVER RENDER'
CHART='fixture chart.png'
MANUAL='fixture manual.txt'
OTHER='unrelated chart.png'
LONG='\n\n'.join([FIRST]+[f'Isolated visible paragraph {i:03d}: these are original user-visible words from our deterministic local fixture.' for i in range(330)]+[LONG_END])
assert len(LONG)>32768
FIXTURE=r"""
import {appendFileSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {LlmAdapter}=await import(pathToFileURL(process.env.STUDIO_TEST_LLM_MODULE).href);
const cfg=JSON.parse(process.env.STUDIO_TEST_MEDIA_FIXTURE);
const provider='studio-local-fixture',model='fixture-success';
const reasoning={efforts:[{id:'fixture-quick',name:'Fixture quick'},{id:'fixture-deep',name:'Fixture deep'}],defaultEffort:'fixture-quick'};
export const inject=['llm','workspaceRegistry','attachments'];
let media,unrelated;
const textBlock=(index,text)=>[{type:'block-start',index,blockType:'text'},{type:'text-delta',index,text},{type:'block-end',index,block:{type:'text',text}}];
function attachmentBlock(index,attachment){
  return [{type:'block-start',index,blockType:'image'},{type:'block-end',index,block:{type:'image',attachment}}];
}
class MediaAdapter extends LlmAdapter {
  providerInfo(id){return {id,name:'Offline handoff/media fixture'};}
  async listModels(p){return [{provider:p,id:model,name:model}];}
  async resolveModel(p,id){return {provider:p,id,name:id,reasoning,inputModalities:['text','image'],context:{contextWindow:131072},defaultMaxTokens:16000};}
  async *stream(o){
    if(o.purpose!=null)throw Error('unexpected non-task test request');
    // Ignore later runtime-injected user-role context. The actual fixture
    // selects one of the original synthetic owner prompts, not tool/body
    // text or environment context assembled after user admission.
    const prompt=o.messages.filter(m=>m.role==='user').flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==='text').map(b=>b.text).filter(t=>/^Synthetic media (?:old accepted|fresh|unrelated)(?: |$)/u.test(t)).at(-1);
    if(!prompt)throw Error('no matching original user fixture input');
    const other=prompt.includes('Synthetic media unrelated');
    const after=o.messages.some(m=>m.role==='tool'&&m.toolCallId==='synthetic-present-media');
    appendFileSync(process.env.STUDIO_TEST_CALL_LOG,JSON.stringify({sessionId:o.sessionId,prompt,other,after,offeredPresent:!!o.tools?.some(t=>t.name==='present')})+'\n');
    let i=0;
    if(other){
      yield* textBlock(i++,'UNRELATED OFFICIAL VISIBLE IMAGE');
      yield* attachmentBlock(i++,unrelated);
      yield {type:'usage',usage:{inputTokens:1,outputTokens:1}};
      yield {type:'finish',reason:{kind:'stop'}};return;
    }
    if(!after){
      yield {type:'block-start',index:i,blockType:'reasoning'};
      yield {type:'reasoning-delta',index:i,text:cfg.hidden};
      yield {type:'block-end',index:i++,block:{type:'reasoning',text:cfg.hidden}};
      yield* textBlock(i++,cfg.long);
      const name='present',id='synthetic-present-media';
      if(!o.tools?.some(t=>t.name===name))throw Error('official native present tool unavailable');
      const args=JSON.stringify({files:[{path:cfg.chart,description:'Synthetic presented raster'},{path:cfg.manual,description:'Synthetic presented text file'}]});
      yield {type:'block-start',index:i,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:i,id,name,argumentsDelta:args};
      yield {type:'block-end',index:i++,block:{type:'tool-call',id,name,arguments:args}};
      yield {type:'usage',usage:{inputTokens:5,outputTokens:7}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    yield* textBlock(i++,cfg.second);
    // This assistant ImageBlock uses the official role-neutral content and
    // raw stream assembly contract. Real production adapters are text-only;
    // the deterministic fixture exercises genuine forward-compatible data.
    yield* attachmentBlock(i++,media);
    yield* textBlock(i++,cfg.final);
    yield {type:'usage',usage:{inputTokens:3,outputTokens:5}};
    yield {type:'finish',reason:{kind:'stop'}};
  }
}
export async function apply(ctx){
  if(!process.env.STUDIO_TEST_CALL_LOG)throw Error('isolated fixture only');
  [media]=await ctx.attachments.saveImages([{mediaType:'image/png',data:readFileSync(cfg.image)}]);
  [unrelated]=await ctx.attachments.saveImages([{mediaType:'image/png',data:readFileSync(cfg.otherImage)}]);
  ctx.llm.registerAdapter([provider],new MediaAdapter());
  await ctx.workspaceRegistry.initializeDefault(async()=>process.cwd());
}
"""

def png_bytes(width,height,seed=0):
    # Deterministic RGB PNG, large enough to verify an actual full-resolution
    # image instead of accidentally accepting a placeholder/thumbnail.
    def chunk(tag,body):
        return struct.pack('>I',len(body))+tag+body+struct.pack('>I',zlib.crc32(tag+body)&0xffffffff)
    rows=b''.join(b'\x00'+bytes((x*3+y+seed*(c+1))%256 for x in range(width) for c in range(3)) for y in range(height))
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>2I5B',width,height,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(rows))+chunk(b'IEND',b'')

def prepare_fixture(base,workspace,env,pkgs,log):
    chart=workspace/CHART;chart.write_bytes(png_bytes(320,180,4))
    manual=workspace/MANUAL;manual.write_text('Synthetic native presented file. No personal documents.\n',encoding='utf-8')
    image=base/'immutable-inline-fixture.png';image.write_bytes(png_bytes(240,160,15))
    other=base/'immutable-unrelated-fixture.png';other.write_bytes(png_bytes(128,96,32))
    forbidden=base/'outside-workspace.png';forbidden.write_bytes(png_bytes(12,12,99))
    (workspace/'outside-alias.png').symlink_to(forbidden)
    final='\n\n'.join([FINAL,
      f'![Presented local raster](<{CHART}>)',
      f'[Presented local manual](<{MANUAL}>)',
      '![Remote forbidden raster](https://example.invalid/never-fetch.png)',
      f'![Unrelated path forbidden]({forbidden.as_uri()})',
      '![Inline data forbidden](data:image/png;base64,AAAB)',
      '![Traversal forbidden](../outside-workspace.png)',
      '![Symlink forbidden](outside-alias.png)',
      f'![Absolute outside forbidden](<{forbidden}>)',
      '<img src="https://example.invalid/raw-html.png" onerror="window.__fixtureUnsafe=true">',
      '[Unsafe link](javascript:window.__fixtureUnsafe=true)',
      '*** END OF ORIGINAL VISIBLE DELIVERY ***'])
    cfg={'chart':CHART,'manual':MANUAL,'image':str(image),'otherImage':str(other),'hidden':HIDDEN,'long':LONG,'second':SECOND,'final':final}
    env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js'),'STUDIO_TEST_MEDIA_FIXTURE':json.dumps(cfg,ensure_ascii=False)})
    fixture=base/'offline-media-provider.mjs';fixture.write_text(FIXTURE)
    patch=base/'test-only.patch.yml'
    patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: offline-handoff-media-fixture\n      name: '+json.dumps(str(fixture))+'\n')
    evidence={k:{'path':str(v),'sha256':hashlib.sha256(v.read_bytes()).hexdigest(),'bytes':v.read_bytes()} for k,v in {'chart':chart,'manual':manual,'image':image,'other':other,'outside':forbidden}.items()}
    return patch,evidence

def durable_journal(base,sid):
    candidates={}
    for p in (base/'dsh/sessions').rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',p.name)
        if m and (p.parent not in candidates or int(m.group(1) or 0)>candidates[p.parent][0]):
            candidates[p.parent]=(int(m.group(1) or 0),p)
    for _,path in candidates.values():
        if path.suffix=='.zstd':
            import zstandard
            with path.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:raw=reader.read()
        else:raw=path.read_bytes()
        records=[json.loads(line) for line in raw.splitlines() if line.strip()]
        if records[0].get('id')==sid:return records[1:]
    raise AssertionError(('No genuine official journal',sid))

def verify_durable(base,sid):
    rows=durable_journal(base,sid)
    assistants=[r for r in rows if r.get('type')=='assistant/message' and r.get('surfaceOp')=='append' and not r.get('data',{}).get('interrupted')]
    assert len(assistants)==2,[(r['seq'],r['data'].get('turn')) for r in assistants]
    assert assistants[0]['data']['turn']==assistants[1]['data']['turn']
    blocks=[b for r in assistants for b in r['data']['message']['content']]
    texts=[b['text'] for b in blocks if b['type']=='text']
    assert texts[0]==LONG and texts[1]==SECOND and texts[2].startswith(FINAL),[len(t) for t in texts]
    assert any(b['type']=='reasoning' and b['text']==HIDDEN for b in blocks)
    images=[b['attachment'] for b in blocks if b['type']=='image']
    assert len(images)==1 and images[0]['width']==240 and images[0]['height']==160,images
    presented=[r for r in rows if r.get('type')=='deliverables/presented']
    assert len(presented)==1 and len(presented[0]['data']['files'])==2,presented
    assert [Path(f['path']).name for f in presented[0]['data']['files']]==[CHART,MANUAL]
    assert assistants[0]['seq']<presented[0]['seq']<assistants[1]['seq']
    assert rows and any(r.get('type')=='turn/end' and r['data']['reason']['kind']=='completed' for r in rows)
    return dict(turn=assistants[-1]['data']['turn'],assistantSeqs=[r['seq'] for r in assistants],presentedSeq=presented[0]['seq'],image=images[0],texts=texts)

def card_url(origin,c,action,**params):
    return origin+API+'/cards/'+c['id']+'/'+action+'?'+urlencode({'workspace':c['workspaceId'],**params})

def page_projection(ctx,origin,card):
    cursor=0;snapshot=None;through=None;pages=0;assembled={};covered=set()
    while True:
        query={'cursor':cursor}
        if snapshot is not None:query.update(snapshot=snapshot,throughSeq=through)
        response=ctx.request.get(card_url(origin,card,'handoffs',**query),headers={'X-Board-Handoff':'local'},timeout=20000,max_redirects=0)
        assert response.status==200,(response.status,response.text()[:1000])
        data=response.json();pages+=1
        assert isinstance(data['snapshot'],str) and data['snapshot'] and isinstance(data['throughSeq'],int)
        if snapshot is not None:assert snapshot==data['snapshot'] and through==data['throughSeq']
        snapshot,through=data['snapshot'],data['throughSeq'];covered.update(data['coveredTurns'])
        for row in data['rows']:
            key=(row['seq'],row['blockIndex'])
            if row['kind']=='text':
                prev=assembled.setdefault(key,{**row,'text':'','resources':[],'done':False})
                assert prev['kind']=='text' and not prev['done'] and row['offset']==len(prev['text']), (key,row['offset'],len(prev['text']))
                prev['text']+=row['text'];prev['done']=row['done']
                prev['resources']+=row.get('resources',[])
            else:
                assert key not in assembled;assembled[key]=row
        next_cursor=data['nextCursor']
        if next_cursor is None:break
        assert type(next_cursor) is int and next_cursor>cursor and pages<20,next_cursor
        cursor=next_cursor
    rows=[assembled[k] for k in sorted(assembled)]
    assert all(row['kind']!='text' or row['done'] for row in rows)
    return {'rows':rows,'covered':covered,'pages':pages,'snapshot':snapshot,'through':through}

def response_bytes(ctx,origin,card,resource_id,want_sha,want_size=None):
    url=card_url(origin,card,'handoff-image',resource=resource_id)
    assert re.fullmatch(r'[a-f0-9]{32}',resource_id)
    response=ctx.request.get(url,headers={'X-Board-Handoff':'local'},timeout=20000,max_redirects=0)
    assert response.status==200,(response.status,response.text()[:700] if response.status!=200 else '')
    assert response.headers['content-type'].split(';')[0]=='image/png',response.headers
    data=response.body()
    assert data.startswith(b'\x89PNG\r\n\x1a\n') and hashlib.sha256(data).hexdigest()==want_sha,(len(data),want_sha)
    if want_size is not None:assert len(data)==want_size,(len(data),want_size)
    return url

def assert_projection(ctx,origin,card,journal,evidence):
    p=page_projection(ctx,origin,card)
    assert p['pages']>=2,'Full visible text should cross the new real pagination boundary'
    assert journal['turn'] in p['covered'],p['covered']
    rows=p['rows'];assert all(r['role']=='assistant' for r in rows)
    assert [r['text'] for r in rows if r['kind']=='text']==journal['texts'],[(r['kind'],len(r.get('text',''))) for r in rows]
    assert HIDDEN not in json.dumps(rows,ensure_ascii=False)
    assert [r['kind'] for r in rows]==['text','file','file','text','image','text'],[r['kind'] for r in rows]
    assert [r['seq'] for r in rows[:3]]==[journal['assistantSeqs'][0],journal['presentedSeq'],journal['presentedSeq']]
    files={r['name']:r for r in rows if r['kind']=='file'}
    assert set(files)=={CHART,MANUAL},files
    for name,key in ((CHART,'chart'),(MANUAL,'manual')):
        if 'path' in files[name]:assert files[name]['path']==evidence[key]['path']
    assert files[CHART]['preview'] is True and files[MANUAL]['preview'] is False
    assert files[CHART]['openable'] is True and files[MANUAL]['openable'] is True
    images=[r for r in rows if r['kind']=='image']
    assert len(images)==1 and images[0]['preview'] is True,images
    inline=images[0]['id'];ref=journal['image']
    inline_url=response_bytes(ctx,origin,card,inline,ref['attachmentId'].split(':',1)[1],ref['bytes'])
    chart_url=response_bytes(ctx,origin,card,files[CHART]['id'],evidence['chart']['sha256'],len(evidence['chart']['bytes']))
    refs=[r for block in rows if block['kind']=='text' for r in block.get('resources',[])]
    assert {r['name'] for r in refs}=={CHART,MANUAL},refs
    assert len(refs)==2 and any(r['kind']=='image' and r['name']==CHART for r in refs),refs
    md_image=next(r for r in refs if r['name']==CHART)
    response_bytes(ctx,origin,card,md_image['id'],evidence['chart']['sha256'])
    # Open authorization returns only genuine event coordinates. Do not
    # actually launch a desktop application in this cloud/headless fixture.
    open_url=card_url(origin,card,'handoff-open')
    missing_origin=ctx.request.post(open_url,headers={'Content-Type':'application/json','X-Board-Request':'local'},data={'resourceId':files[MANUAL]['id']},max_redirects=0)
    assert missing_origin.status==403,missing_origin.status
    opened=ctx.request.post(open_url,headers={'Content-Type':'application/json','X-Board-Request':'local','Origin':origin},data={'resourceId':files[MANUAL]['id']},max_redirects=0)
    assert opened.status==200,(opened.status,opened.text())
    assert opened.json()=={'kind':'presented','sessionId':card['sessionId'],'seq':journal['presentedSeq'],'index':1},opened.json()
    print('PASS: complete official visible projection across',p['pages'],'pages, exact text blocks/order, legitimate presented file coords, byte-identical original workspace raster and official immutable image hash; no malicious reference grants.',flush=True)
    return {'inline':inline,'inlineUrl':inline_url,'chartUrl':chart_url,'manual':files[MANUAL]['id'],'chart':files[CHART]['id'],'snapshot':p['snapshot'],'through':p['through']}

def pixel_digest(width,height,seed):
    return hashlib.sha256(bytes(v for y in range(height) for x in range(width)
        for v in (((x*3+y+seed)%256),((x*3+y+seed*2)%256),((x*3+y+seed*3)%256),255))).hexdigest()

def blob_proof(page,board,locator,width,height,seed):
    expect(locator).to_be_visible(timeout=15000)
    # Browser CSP intentionally permits blob only as img, not network
    # fetch(). Verify the exact rendered pixels of the authorized src
    # using a detached canvas; the HTTP original-byte digest is separately
    # checked from the actual owner image endpoint.
    result=locator.evaluate("""async img=>{
      if(!img.complete)await img.decode();
      const url=img.src,c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;
      const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
      const bytes=ctx.getImageData(0,0,c.width,c.height).data;
      const digest=await crypto.subtle.digest('SHA-256',bytes);
      return {url,w:img.naturalWidth,h:img.naturalHeight,pixels:[...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('')};
    }""")
    assert result['url'].startswith('blob:') and result['w']==width and result['h']==height and result['pixels']==pixel_digest(width,height,seed),result
    return result['url']

def assert_ui(ctx,page,board,card,journal,evidence):
    external=[];reads=[]
    def observe(req):
        if 'example.invalid' in req.url or req.url.startswith(('file:','data:')):external.append(req.url)
        if '/handoff-image' in req.url:reads.append(req.url)
    page.on('request',observe)
    try:
        n.detail(board,card['title'])
        messages=board.locator('#detail-messages')
        expect(messages).to_contain_text(LONG_END,timeout=35000)
        expect(messages).to_contain_text('END OF ORIGINAL VISIBLE DELIVERY',timeout=20000)
        expect(messages).to_contain_text(FIRST)
        expect(messages).to_contain_text(SECOND)
        expect(messages).to_contain_text(FINAL)
        content=messages.inner_text()
        assert content.index(FIRST)<content.index(LONG_END)<content.index(SECOND)<content.index(FINAL)
        assert HIDDEN not in content and 'synthetic-present-media' not in content
        expect(messages.locator('.handoff-file')).to_have_count(2)
        expect(messages.locator('.handoff-text-block')).to_have_count(3)
        # An independent direct structured image and validated Markdown PNG
        # are both lazy-loaded only when near the actual detail viewport.
        image_button=messages.get_by_role('button',name=re.compile('^放大图片：图片$'))
        image_button.scroll_into_view_if_needed()
        expect(image_button).to_be_enabled(timeout=20000)
        ref=journal['image'];image_sha=ref['attachmentId'].split(':',1)[1]
        inline_blob=blob_proof(page,board,image_button.locator('img'),240,160,15)
        image_button.click();preview=board.locator('#handoff-preview')
        expect(preview).to_be_visible()
        blob_proof(page,board,board.locator('#handoff-preview-image'),240,160,15)
        board.locator('#handoff-preview-close').click();expect(preview).not_to_be_visible()
        md_button=messages.get_by_role('button',name='放大图片：Presented local raster',exact=True)
        md_button.scroll_into_view_if_needed();expect(md_button).to_be_enabled(timeout=20000)
        chart_blob=blob_proof(page,board,md_button.locator('img'),320,180,4)
        # The official delivered file also has a proper preview/open action.
        chart_card=messages.locator('.handoff-file').filter(has_text=CHART)
        manual=messages.locator('.handoff-file').filter(has_text=MANUAL)
        expect(manual.get_by_role('button',name='打开',exact=True)).to_be_visible()
        chart_card.get_by_role('button',name='预览',exact=True).click()
        expect(preview).to_be_visible()
        blob_proof(page,board,board.locator('#handoff-preview-image'),320,180,4)
        board.locator('#handoff-preview-close').click();expect(preview).not_to_be_visible()
        assert messages.locator('.handoff-resource-fallback').count()>=4
        imgs=messages.locator('img')
        expect(imgs).to_have_count(2)
        assert imgs.evaluate_all("els=>els.every(e=>e.src.startsWith('blob:'))")
        assert messages.evaluate('el=>!el.ownerDocument.defaultView.__fixtureUnsafe')
        assert reads and not external,(reads,external)
        n.close_detail(board)
        gone=board.locator('body').evaluate('''async (element,urls)=>Promise.all(urls.map(url=>new Promise(resolve=>{const img=new Image(),timer=setTimeout(()=>resolve(false),1500);img.onload=()=>{clearTimeout(timer);resolve(false)};img.onerror=()=>{clearTimeout(timer);resolve(true)};img.src=url})))''',[inline_blob,chart_blob])
        assert all(gone),gone
        print('PASS: native detail displays long first and later exact text; two authorized original PNGs loaded as local blobs at full dimensions/hash, actual click-to-zoom, presented files, malicious images inert, blob URLs revoked on close; no external requests.',flush=True)
    finally:page.remove_listener('request',observe)

def auth_rejection(browser,ctx,page,origin,card,other,valid,other_resource):
    marker={'X-Board-Handoff':'local'}
    content=card_url(origin,card,'handoffs',cursor=0)
    guest=u.context_for(browser,origin)
    try:
        for url in (content,valid['inlineUrl']):
            assert guest.request.get(url,headers=marker,max_redirects=0).status!=200
    finally:guest.close()
    for url in (content,valid['inlineUrl']):
        assert ctx.request.get(url,max_redirects=0).status!=200
        assert ctx.request.get(url,headers={**marker,'Origin':'https://untrusted.example.invalid'},max_redirects=0).status!=200
    for url in (card_url(origin,other,'handoff-image',resource=valid['inline']),
                card_url(origin,card,'handoff-image',resource=other_resource),
                card_url(origin,card,'handoff-image',resource='0'*32),
                card_url(origin,card,'handoff-image',resource='../outside-workspace.png'),
                card_url(origin,card,'handoff-image',path='../outside-workspace.png'),
                origin+API+'/cards/'+card['id']+'/handoffs?'+urlencode({'workspace':other['workspaceId'],'cursor':0})):
        r=ctx.request.get(url,headers=marker,max_redirects=0)
        assert r.status in (400,403,404,409,415),(url,r.status)
    invalid=ctx.request.get(card_url(origin,card,'handoffs',cursor=1,snapshot='forged',throughSeq=valid['through']),headers=marker,max_redirects=0)
    assert invalid.status in (400,403,404,409),invalid.status
    # A resource identifier is not an authorization to access another card,
    # and owner cannot bind a second card to this unique native conversation.
    duplicate=d.create_owner_card(page,card['workspaceId'],{'title':'Forbidden duplicate binding in test','sessionId':card['sessionId']})
    assert duplicate['status']==409,duplicate
    print('PASS: guest, missing local marker, foreign Origin, wrong workspace, cross-card/cross-session resource, forged cursor/id/path and duplicate binding all rejected in real official host.',flush=True)

def seed_old(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        title=d.unique('Synthetic media old accepted')
        c=n.create(board,page,title,'fixture-success');n.start(board,title)
        c=n.await_card(page,title,'finished');c=n.await_field(page,title,lambda x:x.get('handoffs') and FINAL in x['handoffs'][-1]['text'])
        assert FIRST not in c['handoffs'][-1]['text'] and LONG_END not in c['handoffs'][-1]['text']
        n.detail(board,title)
        assert not board.locator('#detail-messages img').count()
        assert board.locator('#detail-messages .markdown-image-placeholder').count()>=2
        n.approve(board,title,already_open=True)
        c=n.await_field(page,title,lambda x:x['status']=='done')
        assert len(n.read_calls(log))==2
        print('PASS: genuine v129 old card reproduces only last visible segment and placeholders; actual human acceptance preserved as baseline.',flush=True)
        return c
    finally:ctx.close()

def acceptance(browser,origin,login,base,log,evidence,old,journal):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        c=d.record(page,old);assert c['status']=='done' and c['sessionId']==old['sessionId']
        before=n.read_calls(log)
        valid=assert_projection(ctx,origin,c,journal,evidence)
        assert_ui(ctx,page,board,c,journal,evidence)
        repaired=d.record(page,c)
        # Read-on-demand backfill never rewrites a previous accepted card
        # or creates a new execution. Durable audit mirrors are untouched.
        assert repaired['status']=='done' and repaired['execution']==old['execution'] and repaired['handoffs']==old['handoffs'] and repaired['history']==old['history']
        assert n.read_calls(log)==before
        print('PASS: actual v129→v130 same profile upgrade recovers accepted old card full original visible journal without editing audit mirror, status, session, history or provider replay.',flush=True)
        title=d.unique('Synthetic media fresh')
        fresh=n.create(board,page,title,'fixture-success');n.start(board,title)
        fresh=n.await_card(page,title,'finished')
        fresh=n.await_field(page,title,lambda x:x.get('handoffs') and FINAL in x['handoffs'][-1]['text'])
        assert fresh['sessionId']!=old['sessionId'] and fresh['status']=='review'
        # While hot, exact visible content can be derived from official raw
        # event pages rather than waiting for the journal file to be closed.
        # The fixture's actual final durable proof is checked on shutdown.
        fresh_journal={'turn':fresh['execution']['turn'],'texts':[LONG,SECOND,None]}
        rows=page_projection(ctx,origin,fresh)['rows']
        image=next(r for r in rows if r['kind']=='image')
        texts=[r['text'] for r in rows if r['kind']=='text']
        assert texts[0]==LONG and texts[1]==SECOND and texts[2].startswith(FINAL) and texts[2].endswith('*** END OF ORIGINAL VISIBLE DELIVERY ***')
        # The immutable attachment is exactly the same provider-owned blob
        # as the earlier approved turn, but its card capability must differ.
        fresh_journal.update(texts=texts,image=journal['image'],
            assistantSeqs=[rows[0]['seq'],next(r['seq'] for r in rows if r['kind']=='image')],
            presentedSeq=next(r['seq'] for r in rows if r['kind']=='file'))
        fresh_cap=assert_projection(ctx,origin,fresh,fresh_journal,evidence)
        assert fresh_cap['inline']!=valid['inline']
        assert_ui(ctx,page,board,fresh,fresh_journal,evidence)
        other_dir=base/'other-project';other_dir.mkdir()
        other_w=d.rpc(page,'workspace/create',{'path':str(other_dir)})['workspace']['workspaceId']
        other_sid=d.manual_session(page,other_w)
        other=d.fixture_card(board,page,other_w,d.unique('Synthetic media unrelated'),session=other_sid)
        d.send_prompt(page,other_sid,'Synthetic media unrelated')
        other=n.await_card(page,other['title'],'finished')
        other=n.await_field(page,other['title'],lambda x:x.get('handoffs') and 'UNRELATED OFFICIAL VISIBLE IMAGE' in x['handoffs'][-1]['text'])
        unrelated=page_projection(ctx,origin,other)
        other_id=next(r['id'] for r in unrelated['rows'] if r['kind']=='image')
        assert other_id!=valid['inline'] and other_id!=fresh_cap['inline']
        other_calls=[r for r in n.read_calls(log) if r['sessionId']==other_sid]
        assert len(other_calls)==1 and other_calls[0]['other'] is True and other_calls[0]['prompt']=='Synthetic media unrelated',other_calls
        # Before denying cross-task use, verify both genuinely issued
        # resources work under their own current owners and are not expired.
        response_bytes(ctx,origin,other,other_id,evidence['other']['sha256'])
        response_bytes(ctx,origin,c,valid['inline'],journal['image']['attachmentId'].split(':',1)[1])
        auth_rejection(browser,ctx,page,origin,c,other,valid,other_id)
        # The same image bytes independently recorded on a different card
        # are still distinct event-bound resources, not globally transferable.
        wrong=ctx.request.get(card_url(origin,fresh,'handoff-image',resource=valid['inline']),headers={'X-Board-Handoff':'local'},max_redirects=0)
        assert wrong.status in (403,404,409),wrong.status
        assert len(n.read_calls(log))==5
        return {'old':d.record(page,c),'fresh':d.record(page,fresh),'other':d.record(page,other)}
    finally:ctx.close()

def run(old,new):
    assert old.is_file() and new.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-handoff-130-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl';patch,evidence=prepare_fixture(base,ws,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(old))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:prior=seed_old(browser,origin,login,log)
                journal=verify_durable(base,prior['sessionId'])
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                with n.boot(cli,ws,env,base,port,patch) as login:cards=acceptance(browser,origin,login,base,log,evidence,prior,journal)
                fresh_journal=verify_durable(base,cards['fresh']['sessionId'])
                before=n.read_calls(log)
                with n.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        for key,proof,status in (('old',journal,'done'),('fresh',fresh_journal,'review')):
                            c=d.record(page,cards[key]);assert c==cards[key] and c['status']==status
                            assert_projection(ctx,origin,c,proof,evidence)
                            assert_ui(ctx,page,board,c,proof,evidence)
                        assert n.read_calls(log)==before
                        print('PASS: full actual official Host restart preserves accepted/review cards and all original handoff content/media with no replay/duplicate/dispatched provider.',flush=True)
                    finally:ctx.close()
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)!=3:raise SystemExit('usage: native-handoff-media-smoke.py exact-v129.tgz candidate-v130.tgz')
    run(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
