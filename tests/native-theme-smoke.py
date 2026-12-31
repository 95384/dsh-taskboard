"""Native DSH theme synchronization and actual computed colors, no model turns.

DSH_TEST_CLI=/absolute/@deepseek-ai/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-theme-smoke.py /absolute/dsh-taskboard-1.0.35.tgz
Use --baseline with the genuine v1.0.34 archive, --screenshots=/absolute/dir
for screenshots from an isolated synthetic taskboard. Native settings controls
and browser OS-color-scheme emulation are used; no user profile or real model.
"""
import argparse,json,os,socket,sys,tempfile
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_initial',HERE/'native-initial-board-smoke.py')
f=module_from_spec(sp);sp.loader.exec_module(f)
u,n,d=f.u,f.n,f.d
TITLE='Local theme fixture'
DRAFT='Unsubmitted local test draft'
FRAME='iframe[title="任务看板内容"]'
ALIASES={
    'base':'--dsw-alias-bg-base','paper':'--dsw-alias-bg-layer-1','panel':'--dsw-alias-bg-module-platform',
    'card':'--dsw-alias-card-fill','line':'--dsw-alias-border-l2','soft':'--dsw-alias-border-l1',
    'ink':'--dsw-alias-label-primary','body':'--dsw-alias-label-primary-dimmed','muted':'--dsw-alias-label-secondary',
    'primary':'--dsw-alias-button-primary-fill','primaryText':'--dsw-alias-label-primary-foreground',
    'accent':'--dsw-alias-state-business-primary','link':'--dsw-alias-link',
}
SELECTORS={
    'body':'body','lane':'.lane','card':'.card','cardTitle':'.card-title','search':'.search',
    'button':'#new','token':'#token-usage','detail':'#detail','readPanel':'.read-panel',
    'editor':'#editor','title':'#title','save':'#save','analytics':'#token-usage-info',
    'analyticsCard':'.analytics-card','statsPeriod':'#analytics-today',
}
COLOR_JS="""(selectors)=>{
 const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
 const c=canvas.getContext('2d',{willReadFrequently:true}),rgb=value=>{
   c.clearRect(0,0,1,1);c.fillStyle='#010203';c.fillStyle=value;c.fillRect(0,0,1,1);
   return [...c.getImageData(0,0,1,1).data];
 };
 const el=q=>{const node=document.querySelector(q);if(!node)return null;const style=getComputedStyle(node);
   return {bg:rgb(style.backgroundColor),ink:rgb(style.color),line:rgb(style.borderTopColor),
    scheme:style.colorScheme,visible:!!node.getClientRects().length};};
 return {colors:Object.fromEntries(Object.entries(selectors).map(([k,v])=>[k,el(v)])),
  attrs:[...document.documentElement.attributes].map(a=>[a.name,a.value]),
  design:{marker:window.__boardThemeSmokeMarker,dialogs:[...document.querySelectorAll('dialog[open]')].map(x=>x.id)},
  state:[...document.querySelectorAll('.state-dot')].map(x=>rgb(getComputedStyle(x).backgroundColor)),
  heat:[...document.querySelectorAll('.heat-swatch')].map(x=>rgb(getComputedStyle(x).backgroundColor))};
}"""
HOST_JS="""aliases=>{
 const host=document.querySelector('[data-taskboard-panel]');
 const probe=document.createElement('span');probe.hidden=true;host.append(probe);
 const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
 const c=canvas.getContext('2d',{willReadFrequently:true}),rgb=value=>{
   c.clearRect(0,0,1,1);c.fillStyle='#010203';c.fillStyle=value;c.fillRect(0,0,1,1);
   return [...c.getImageData(0,0,1,1).data];};
 const values={};for(const [key,name] of Object.entries(aliases)){
   const raw=getComputedStyle(host).getPropertyValue(name).trim();
   if(!raw){values[key]=null;continue;}
   probe.style.color='var('+name+')';values[key]=rgb(getComputedStyle(probe).color);
 }
 probe.remove();
 const b=getComputedStyle(document.body),panel=document.querySelector('[data-taskboard-panel]');
 const frame=document.querySelector('iframe[title="任务看板内容"]');
 return {theme:document.body.hasAttribute('data-ds-dark-theme')?'dark':'light',
  preference:document.documentElement.getAttribute('data-ds-theme-source'),bg:rgb(b.backgroundColor),
  ink:rgb(b.color),colors:values,panel:rgb(getComputedStyle(panel).backgroundColor),frame:rgb(getComputedStyle(frame).backgroundColor)};
}"""

def get_frame(page):
    return page.locator(FRAME).element_handle().content_frame()

def colors(page):
    return page.evaluate(HOST_JS,ALIASES),get_frame(page).evaluate(COLOR_JS,SELECTORS)

def setting(page,choice):
    page.get_by_role('button',name='账号菜单',exact=True).click()
    page.get_by_text('设置',exact=True).click()
    modal=page.locator('[data-shortcut-modal="settings"]')
    expect(modal).to_be_visible()
    modal.get_by_role('button',name='通用设置',exact=True).click()
    b=modal.get_by_role('button',name={'light':'浅色','dark':'深色','system':'跟随系统'}[choice],exact=True)
    expect(b).to_be_visible();b.click();expect(b).to_have_attribute('aria-pressed','true')
    modal.get_by_role('button',name='关闭',exact=True).click();expect(modal).not_to_be_visible()

def contrast(fg,bg):
    def lum(x):
        t=[v/255 for v in x[:3]];return sum(k*(v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4) for k,v in zip([.2126,.7152,.0722],t))
    a,b=sorted([lum(fg),lum(bg)])
    return (b+.05)/(a+.05)

def verify(page,mode,marker,screen,shots,baseline=False):
    d.wait_for(page,lambda:page.evaluate("""mode=>(document.body.hasAttribute('data-ds-dark-theme')?'dark':'light')===mode""",mode),'official effective '+mode)
    if not baseline:
        d.wait_for(page,lambda:(lambda h,v:v['colors']['body']['bg']==h['bg'] and v['colors']['body']['ink']==h['ink'])(*colors(page)),'iframe follows native effective body and text',timeout=10)
    page.wait_for_timeout(280) # settle native palette and lane background transition
    h,v=colors(page);c=v['colors'];print(screen,json.dumps({'native':h,'board':v},ensure_ascii=False),flush=True)
    if shots:
        page.screenshot(path=str(shots/(screen+'.png')),animations='disabled')
    assert v['design']['marker']==marker,'Theme change unexpectedly reloaded or replaced actual iframe'
    if baseline:return h,v
    assert c['body']['bg']==h['bg'] and c['body']['ink']==h['ink'],(h,v)
    assert c['card']['ink']==h['ink'] and c['lane']['ink']==h['ink'],(h,v)
    # Compare resolved official alias palette roles, not just luminance or
    # a hardcoded copy of today’s palette. A page-level platform role may
    # differ on another OS. Exact equality includes transparent border alpha.
    expected=[
      ('lane','bg','panel'),('card','bg','card'),('lane','line','line'),('card','line','line'),
      ('button','bg','primary'),('button','ink','primaryText'),('token','bg','paper'),
      ('search','bg','paper'),('search','ink','muted'),('detail','bg','paper'),
      ('editor','bg','paper'),('title','bg','paper'),('save','bg','primary'),
      ('save','ink','primaryText'),('analytics','bg','paper'),('analyticsCard','bg','card'),
      ('readPanel','bg','panel'),('readPanel','line','soft'),
    ]
    for sel,role,alias in expected:
        assert h['colors'][alias] is not None and c[sel][role]==h['colors'][alias],(sel,role,alias,c[sel],h['colors'])
    assert c['body']['scheme']==mode,(c['body'],mode)
    for key in ('body','card','lane','button','token','search','editor','title','save','detail','analytics','analyticsCard'):
        val=c.get(key)
        if not val or not val['visible'] or val['bg'][3]!=255 or val['ink'][3]!=255:continue
        assert contrast(val['ink'],val['bg'])>=4.0,(key,val,contrast(val['ink'],val['bg']))
    assert len(set(tuple(x) for x in v['state']))==4,v['state']
    if c['analytics']['visible']:
        assert len(v['heat'])>=4 and len(set(tuple(x) for x in v['heat']))>=4,v['heat']
    assert h['panel']==h['bg'] and h['frame']==h['bg'],h
    return h,v

def run_ui(browser,origin,login,base,log,baseline,shots,focus_only=False):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        page.set_viewport_size({'width':1360,'height':860});page.emulate_media(color_scheme='light')
        workspace=n.state(page)['workspaces'][0]['id']
        r=d.create_owner_card(page,workspace,{'title':TITLE,'executionPrompt':'Do not execute.'})
        assert r['status']==201,r
        expect(board.locator('.card')).to_have_count(1);expect(board.locator('#search')).to_be_visible()
        marker='authentic-theme-frame-marker'
        get_frame(page).evaluate('(marker)=>window.__boardThemeSmokeMarker=marker',marker)
        if focus_only:
            setting(page,'system')
            board.locator('#new').click();expect(board.locator('#editor')).to_be_visible()
            prompt=board.locator('#execution-prompt');prompt.fill(DRAFT)
            evidence=prompt.evaluate('''node=>{node.focus();node.setSelectionRange(3,11);window.__boardThemeFocusNode=node;
              return [node.selectionStart,node.selectionEnd,document.activeElement===node];}''')
            assert evidence==[3,11,True],evidence
            page.emulate_media(color_scheme='dark');verify(page,'dark',marker,'focused-editor-dark',shots)
            assert prompt.evaluate('''node=>[node.selectionStart,node.selectionEnd,document.activeElement===node,window.__boardThemeFocusNode===node]''')==[3,11,True,True]
            expect(prompt).to_have_value(DRAFT)
            board.locator('#cancel').click();expect(board.locator('#confirm')).to_be_visible()
            board.locator('#confirm-yes').click();expect(board.locator('#editor')).not_to_be_visible()
            print('PASS: actual focused textarea maintains selection, focus, element identity and unsent value during live system theme change.',flush=True)
            board.locator('#token-usage').click();expect(board.locator('#token-usage-info')).to_be_visible()
            cumulative=board.locator('#analytics-total');cumulative.click()
            expect(cumulative).to_have_attribute('aria-pressed','true')
            page.emulate_media(color_scheme='light');verify(page,'light',marker,'cumulative-light',shots)
            expect(cumulative).to_have_attribute('aria-pressed','true')
            expect(board.locator('#token-usage-info')).to_be_visible()
            assert n.state(page)['cards']==[r['body']] and n.read_calls(log)==[]
            print('PASS: live system theme change preserves selected cumulative statistics period, open analytics and genuine task state, with zero model calls.',flush=True)
            return
        setting(page,'light')
        h,v=verify(page,'light',marker,'light-board',shots,baseline)
        if baseline:
            assert h['bg']==[255,255,255,255] and v['colors']['body']['bg']==[250,250,247,255],(h,v)
            setting(page,'dark')
            h,v=verify(page,'dark',marker,'dark-native-light-board',shots,True)
            assert h['bg']!=v['colors']['body']['bg'],(h,v)
            assert n.read_calls(log)==[]
            print('BASELINE: actual v134 warm cream palette and explicit native dark mismatch reproduced.',flush=True);return
        print('PASS: native light setting: neutral host-aligned board surface, card/lane text, controls, states.',flush=True)
        setting(page,'dark')
        verify(page,'dark',marker,'dark-board',shots)
        print('PASS: explicit native dark in light OS, no iframe reload; all visible board surfaces remain legible.',flush=True)
        n.detail(board,TITLE);expect(board.locator('#detail')).to_be_visible()
        verify(page,'dark',marker,'dark-detail',shots)
        setting(page,'light');page.emulate_media(color_scheme='dark')
        verify(page,'light',marker,'light-detail',shots)
        expect(board.locator('#detail')).to_be_visible()
        print('PASS: explicit native light in dark OS; detail remains open while theme follows host.',flush=True)
        board.locator('#detail-edit').click();expect(board.locator('#editor')).to_be_visible()
        board.locator('#execution-prompt').fill(DRAFT)
        setting(page,'system')
        verify(page,'dark',marker,'system-dark-edit',shots)
        page.emulate_media(color_scheme='light');verify(page,'light',marker,'system-light-edit',shots)
        expect(board.locator('#execution-prompt')).to_have_value(DRAFT)
        board.locator('#cancel').click();expect(board.locator('#confirm')).to_be_visible()
        board.locator('#confirm-yes').click();expect(board.locator('#editor')).not_to_be_visible()
        if board.locator('#detail').is_visible():board.locator('#detail-close').click()
        print('PASS: system mode responds live to OS dark→light while edit dialog and unsaved draft survive.',flush=True)
        board.locator('#new').click();expect(board.locator('#editor')).to_be_visible()
        board.locator('#title').fill(DRAFT)
        page.emulate_media(color_scheme='dark')
        verify(page,'dark',marker,'system-dark-new',shots)
        expect(board.locator('#title')).to_have_value(DRAFT)
        board.locator('#cancel').click();expect(board.locator('#confirm')).to_be_visible()
        board.locator('#confirm-yes').click();expect(board.locator('#editor')).not_to_be_visible()
        print('PASS: actual new task dialog fields and controls follow host palette without losing unsaved draft.',flush=True)
        board.locator('#token-usage').click();expect(board.locator('#token-usage-info')).to_be_visible()
        expect(board.locator('.heat-swatch').first).to_be_visible()
        verify(page,'dark',marker,'dark-analytics',shots)
        page.emulate_media(color_scheme='light')
        verify(page,'light',marker,'light-analytics',shots)
        expect(board.locator('#token-usage-info')).to_be_visible()
        print('PASS: statistics modal, analytics card surfaces and distinct heatmap legend colors survive live mode changes.',flush=True)
        board.locator('#analytics-close').click()
        # Test source/origin gates in the mounted actual child. An isolated
        # same-origin parent may only supply known color roles; CSS rules,
        # remote URLs and arbitrary custom property names are not accepted.
        fr=get_frame(page)
        before=fr.evaluate('()=>document.documentElement.style.cssText')
        fr.evaluate('''()=>{const data={type:'board-theme',scheme:'dark',colors:{bg:'#123456'}};
           window.postMessage(data,location.origin);
           window.dispatchEvent(new MessageEvent('message',{data,source:window.parent,origin:'https://theme-invalid.example'}));}''')
        page.wait_for_timeout(180)
        assert fr.evaluate('()=>document.documentElement.style.cssText')==before
        page.evaluate('''selector=>document.querySelector(selector).contentWindow.postMessage(
          {type:'board-theme',scheme:'light',colors:{bg:'url(https://theme-invalid.example/track)',card:'red;position:fixed',evil:'#123456'}},location.origin)''',FRAME)
        page.wait_for_timeout(180)
        raw=fr.evaluate('()=>document.documentElement.style.cssText')
        assert 'url(' not in raw and 'position:' not in raw and '--evil' not in raw and '#123456' not in raw,raw
        setting(page,'dark');verify(page,'dark',marker,'restored-after-invalid-theme',None)
        print('PASS: actual iframe rejects non-parent and foreign-origin theme events and never applies invalid CSS or arbitrary properties from its parent.',flush=True)
        assert n.state(page)['cards']==[r['body']] and n.read_calls(log)==[]
        print('PASS: all genuine native theme changes preserve persisted task and issue zero model calls.',flush=True)
    finally:ctx.close()

def run(tgz,baseline=False,shots=None,focus_only=False):
    assert tgz.is_file()
    if shots:shots.mkdir(parents=True,exist_ok=True)
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-theme-135-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=f.u1.prepare(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-sandbox','--disable-dev-shm-usage','--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:run_ui(browser,origin,login,base,log,baseline,shots,focus_only)
            finally:browser.close()

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tgz',type=Path);parser.add_argument('--baseline',action='store_true');parser.add_argument('--screenshots',type=Path)
    parser.add_argument('--focus-only',action='store_true',help='Short focus/selection/period persistence smoke')
    args=parser.parse_args();run(args.tgz.resolve(),args.baseline,args.screenshots,args.focus_only)
