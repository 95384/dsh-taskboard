"""Real native official DSH rc.1/rc.2 compact board header acceptance.

DSH_TEST_CLI=/absolute/@deepseek-ai/dsh/lib/bin.js CHROMIUM_PATH=/tmp/chromium \
  python tests/native-header-smoke.py /absolute/dsh-taskboard-1.0.37.tgz

Actual native sidebar and authenticated empty taskboard / analytics entry.
No fabricated response, model calls, task writes or real user profile.
"""
import os,socket,sys,tempfile
from pathlib import Path
from urllib.parse import urlparse
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
sp=spec_from_file_location('native_analytics',HERE/'native-analytics-smoke.py')
a=module_from_spec(sp);sp.loader.exec_module(a)
n,d,u=a.n,a.d,a.u
sp=spec_from_file_location('native_theme',HERE/'native-theme-smoke.py')
theme=module_from_spec(sp);sp.loader.exec_module(theme)
GEOMETRY="""()=> {
  const el=s=>document.querySelector(s);
  const g=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return {
    x:r.x,right:r.right,top:r.top,bottom:r.bottom,w:r.width,h:r.height,display:s.display,
    border:s.borderTopWidth,style:s.borderTopStyle,color:s.borderTopColor,radius:s.borderTopLeftRadius,bg:s.backgroundColor,
    scheme:s.colorScheme,cursor:s.cursor,scroll:e.scrollWidth,client:e.clientWidth};};
  const title=el('.topbar .identity'),project=el('.topbar .project'),icon=project.querySelector('svg');
  const titleText=[...title.childNodes].find(n=>n.nodeType===3&&n.textContent.trim()) || title.querySelector('span:last-child');
  const range=document.createRange();range.selectNodeContents(titleText);
  return {
    W:innerWidth,header:g(el('.topbar')),title:g(title),titleX:range.getBoundingClientRect().x,titleRight:range.getBoundingClientRect().right,
    search:g(el('.search')),lane:g(el('.lane')),token:g(el('#token-usage')),project:g(project),
    titleLabel:title.innerText,projectLabel:el('#project-count').innerText,projectTag:project.tagName,
    brand:document.querySelectorAll('.topbar .brandmark,.topbar .identity svg').length,
    hasInteractive:project.matches('button,a[href],input,select,textarea,[role="button"],[tabindex]')||!!project.querySelector('button,a[href],input,select,textarea,[role="button"],[tabindex]'),
    role:project.getAttribute('role'),tabIndex:project.tabIndex,icon:icon?g(icon):null
  };
}"""

def geometry(board,page,width,mode,project_count):
    g=theme.get_frame(page).evaluate(GEOMETRY)
    assert g['brand']==0 and g['titleLabel']=='DSH 任务看板',g
    assert abs(g['titleX']-g['search']['x'])<=1 and abs(g['titleX']-g['lane']['x'])<=1,g
    assert abs(g['header']['h']-(48 if g['W']<=480 else 52))<=1,g
    assert g['projectLabel']==f'全部项目 · {project_count} 个可用',g
    p,t,header,title=g['project'],g['token'],g['header'],g['title']
    assert p['h']==32 and t['h']==32 and abs(p['top']-t['top'])<=1,g
    for k in ('border','style','color','radius','bg'):
        assert p[k]==t[k],(k,g)
    assert p['border']=='1px' and p['style']=='solid' and p['radius']=='6px',g
    assert g['projectTag'] not in ('BUTTON','A') and g['role'] is None and not g['hasInteractive'] and g['tabIndex']==-1,g
    assert p['scheme']==t['scheme']==mode and p['cursor']!='pointer',g
    assert title['right']<=t['x']+1 and t['right']<=p['x']+1 and p['right']<=header['right']+1 and header['scroll']<=header['client']+1,g
    assert min(title['w'],t['w'],p['w'])>0,g
    if width>=360 and g['W']>=320:assert g['titleRight']<=title['right']+1,g
    if g['W']>420:
        assert g['icon'] and g['icon']['display']!='none' and g['icon']['w']>0,g
        assert p['scroll']<=p['client']+1,g
    print('PASS:',width,mode,'actual header: board frame',g['W'],'px; title/search/lane x',g['titleX'],g['search']['x'],g['lane']['x'],
          'header',header['h'],'project',p['w'],p['h'],'token',t['w'],t['h'],'native border',p['color'],'project icon',g['icon'],
          'noninteractive and no overlap',flush=True)

def run_ui(browser,origin,login,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        before=n.state(page);project_count=len(before['workspaces'])
        assert project_count>0 and not before['cards']
        sidebar=page.get_by_role('button',name='任务看板',exact=True)
        expect(sidebar).to_be_visible();svgs=sidebar.locator('svg')
        assert svgs.count()>=1 and svgs.first.is_visible()
        print('PASS: genuine official sidebar still has original visible board icon.',flush=True)
        theme.setting(page,'system')
        writes=[]
        def record(r):
            if urlparse(r.url).path.startswith('/studio-taskboard-api/') and r.method not in ('GET','HEAD','OPTIONS'):
                writes.append((r.method,urlparse(r.url).path))
        page.on('request',record)
        for width,height in ((1920,1032),(1282,820),(360,700)):
            page.set_viewport_size({'width':width,'height':height})
            for scheme in ('light','dark'):
                page.emulate_media(color_scheme=scheme)
                d.wait_for(page,lambda:theme.get_frame(page).evaluate('()=>getComputedStyle(document.body).colorScheme')==scheme,'official/native '+scheme,timeout=12)
                expect(board.locator('#project-count')).to_have_text(f'全部项目 · {project_count} 个可用')
                # Ensure token not in hover/focus before comparing its default border/fill.
                board.locator('.topbar .identity').hover()
                geometry(board,page,width,scheme,project_count)
                board.locator('.topbar .project').click()
                expect(board.locator('#token-usage-info')).not_to_be_visible()
                expect(board.locator('#new')).to_be_enabled()
                board.locator('#token-usage').click()
                expect(board.locator('dialog#token-usage-info[open]')).to_be_visible()
                expect(board.locator('#analytics-today')).to_have_attribute('aria-pressed','true')
                assert board.locator('.analytics-card h3 svg.icon').count()==7
                for ic in board.locator('.analytics-card h3 svg.icon').all():
                    assert ic.evaluate('e=>!!e.querySelector("use")&&!!e.getClientRects().length')
                board.locator('#analytics-close').click()
                expect(board.locator('#token-usage-info')).not_to_be_visible()
        assert not writes and n.state(page)['cards']==before['cards'] and n.read_calls(log)==[]
        print('PASS: badge click is inert; real Token button opens same modal with all seven chart icons for six viewport/theme combinations, no board writes or provider calls.',flush=True)
    finally:ctx.close()

def run(tgz):
    assert tgz.is_file()
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-header-137-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=a.usage.prepare(base,env,pkgs,log)
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-sandbox','--disable-dev-shm-usage','--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:run_ui(browser,origin,login,log)
            finally:browser.close()

if __name__=='__main__':run(Path(sys.argv[1]).resolve())
