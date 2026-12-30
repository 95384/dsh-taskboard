"""Official CLI installation, native Web UI and uninstall acceptance test (Linux/macOS).
Install playwright, zstandard and Chromium, then set DSH_TEST_CLI and CHROMIUM_PATH if needed.
Run python tests/native-browser-smoke.py /absolute/path/to/v1.0.2.tgz /absolute/path/to/v1.0.0.tgz [expected-version].
Uses a disposable DSH profile, workspace, OS home and browser; never submits a model turn.
"""
import os
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect


import json
import sqlite3
import sys
from contextlib import contextmanager

ROOT=Path(__file__).resolve().parents[1]
LOOP='127.0.0.2'
PACKAGE='dsh-taskboard-studio'
PROFILE='board-acceptance'

def executable():
    local=ROOT.parent/'DSH-Board-Studio/node_modules/@deepseek-ai/dsh/lib/bin.js'
    raw=os.getenv('DSH_TEST_CLI') or (str(local) if local.exists() else shutil.which('dsh'))
    if not raw: raise RuntimeError('Set DSH_TEST_CLI to the tested official DSH 0.4.0-rc.1 or 0.4.0-rc.2.')
    cli=Path(raw).resolve()
    return ['node',str(cli)] if cli.suffix in ('.js','.mjs','.cjs') else [str(cli)]


def isolated_env(base):
    allowed={'PATH','SystemRoot','SystemDrive','WINDIR','COMSPEC','PATHEXT','LANG','LC_ALL','TERM','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','SSL_CERT_FILE','NODE_EXTRA_CA_CERTS','http_proxy','https_proxy','no_proxy'}
    env={k:v for k,v in os.environ.items() if k in allowed}
    for k,folder in {'DSH_HOME':'dsh','DSH_AGENTS_HOME':'agents','HOME':'home','USERPROFILE':'home','APPDATA':'appdata','LOCALAPPDATA':'localappdata','XDG_CONFIG_HOME':'config','XDG_STATE_HOME':'state','XDG_DATA_HOME':'data','XDG_CACHE_HOME':'cache','TMPDIR':'tmp','TEMP':'tmp','TMP':'tmp','npm_config_cache':'npm-cache','PNPM_HOME':'pnpm'}.items():
        path=base/folder;path.mkdir(parents=True,exist_ok=True);env[k]=str(path)
    env.update({'DSH_TELEMETRY_DISABLED':'1','npm_config_userconfig':str(base/'empty.npmrc'),'npm_config_registry':'https://registry.npmjs.org/','npm_config_update_notifier':'false','CI':'true','NO_PROXY':'127.0.0.1,127.0.0.2,localhost','no_proxy':'127.0.0.1,127.0.0.2,localhost'})
    return env


def scrub(s):
    return re.sub(r'https?://[^\s]+','<url>',str(s))[:2200]


def cli_cmd(cli,ws,env,*args):
    p=subprocess.run(cli+list(args),cwd=ws,env=env,capture_output=True,text=True,timeout=180)
    if p.returncode!=0: raise RuntimeError('Official CLI failed: '+scrub((p.stdout+'\n'+p.stderr)[-2200:]))
    return p.stdout


@contextmanager
def boot(cli,ws,env,base,port):
    log=base/('startup-'+uuid.uuid4().hex+'.log')
    with log.open('wb') as out:
        child=subprocess.Popen(cli+['--profile',PROFILE,'--host',LOOP,'--port',str(port),'--no-open'],cwd=ws,env=env,stdout=out,stderr=subprocess.STDOUT,start_new_session=True)
    try:
        login=None;deadline=time.monotonic()+50
        while time.monotonic()<deadline and child.poll() is None:
            match=re.search(r'http://127\.0\.0\.2:'+str(port)+r'/\?[^\s\x1b]+',log.read_text(errors='replace'))
            if match: login=match.group();break
            time.sleep(.2)
        if not login: raise RuntimeError('Official DSH did not start: '+scrub(log.read_text(errors='replace')[-2200:]))
        yield login
    finally:
        if child.poll() is None: os.killpg(child.pid,signal.SIGTERM)
        try: child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid,signal.SIGKILL);child.wait()


def context_for(browser,origin):
    context=browser.new_context(locale='zh-CN',viewport={'width':1360,'height':860})
    context.route('**/*',lambda route:route.continue_() if urlsplit(route.request.url).netloc==urlsplit(origin).netloc else route.abort())
    return context


def accept(board_browser,origin,login,ws):
    context=context_for(board_browser,origin)
    page=context.new_page();page.set_default_timeout(12000);faults=[]
    page.on('pageerror',lambda exc:faults.append(scrub(exc)))
    page.on('console',lambda msg:faults.append(scrub(msg.text)) if msg.type=='error' and ('board' in msg.text.lower() or 'plugin' in msg.text.lower()) else None)
    try:
        page.goto(login, wait_until='domcontentloaded')
        launcher = page.get_by_role('button', name='任务看板', exact=True)
        expect(launcher).to_be_visible(timeout=25000)
        assert page.evaluate("(id)=>window.__DSH_BOOT__.entries.some(e=>e.id===id)", PACKAGE), 'Plugin absent from real DSH module graph'
        notice = page.get_by_role('button', name='继续', exact=True)
        # The first-launch upstream preview notice is informational.
        try: notice.click(timeout=3500)
        except Exception: pass
        close_login = page.get_by_role('dialog', name='开始使用').get_by_role('button', name='关闭', exact=True)
        # Account setup is optional for this offline draft test. Do not attempt sign-in.
        try: close_login.click(timeout=3500)
        except Exception: pass
        # Newly installed plugin must not create a workspace on its own. Bootstrap through official UI.
        state = page.evaluate("async()=>await (await fetch('/studio-taskboard-api/state')).json()")
        if not state['workspace']:
            page.get_by_role('button',name='选择工作区',exact=True).click()
            page.get_by_role('button',name='编辑路径',exact=True).click()
            pathfield=page.get_by_role('textbox',name='编辑路径',exact=True)
            pathfield.fill(str(ws))
            pathfield.press('Enter')
            page.get_by_role('button',name='打开',exact=True).click()
            page.wait_for_function("async()=>!!(await (await fetch('/studio-taskboard-api/state')).json()).workspace",timeout=20000)
        # Owner authentication and CSRF guard.
        result=page.evaluate('async()=>{let r=await fetch("/studio-taskboard-api/state");return {status:r.status,type:r.headers.get("content-type"),state:await r.json()}}')
        assert result['status']==200 and 'application/json' in result['type']
        before=result['state']
        guest=context_for(board_browser,origin)
        try:
            reply=guest.request.get(origin+'/studio-taskboard-api/state',max_redirects=0)
            assert reply.status!=200,'Unauthenticated guest got board data'
        finally: guest.close()
        csrf=page.evaluate('async workspace=>await fetch("/studio-taskboard-api/cards?workspace="+encodeURIComponent(workspace),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:"Unwanted mutation"})}).then(r=>r.status)',before['workspace'])
        assert csrf==403,'Mutation missing required header was accepted'
        assert page.evaluate("async()=>await (await fetch('/studio-taskboard-api/state')).json()")['cards']==before['cards']
        print('PASS: owner-only state and write guard.',flush=True)
        launcher.click()
        dialog = page.get_by_role('dialog', name='任务看板', exact=True)
        expect(dialog).to_be_visible()
        board = page.frame_locator('iframe[title="任务看板内容"]')
        expect(board.locator('#new')).to_be_enabled()
        # Messages not sent by the board frame are ignored even when same-origin.
        ignored = {'type': 'board-open-session', 'id': 'not-a-session'}
        page.evaluate('(event) => window.postMessage(event,location.origin)', ignored)
        expect(dialog).to_be_visible()
        # Create side-by-side test sessions: verify navigation by comparing distinct drafts.
        seen = []
        state = lambda: page.evaluate("async()=>await (await fetch('/studio-taskboard-api/state')).json()")
        baseline_rows = state()['sessions']
        baseline = len(baseline_rows)
        for n in (1, 2):
            title = 'UI smoke ' + str(n) + ' ' + uuid.uuid4().hex[:8]
            board.locator('#new').click()
            board.locator('#title').fill(title)
            board.locator('#description').fill('Explicit draft preparation; do not submit.')
            board.locator('#save').click()
            board.get_by_role('button', name=title, exact=True).click()
            board.locator('#compose').click()
            expect(dialog).not_to_be_visible(timeout=20000)
            editor = page.locator('[contenteditable="true"]').filter(has_text=title)
            expect(editor.first).to_be_visible(timeout=15000)
            record = next(c for c in state()['cards'] if c['title'] == title)
            assert record['sessionId'] and record['status'] == 'doing', 'Missing session binding/status'
            assert len(state()['sessions']) == baseline + n, 'Expected exactly one fresh session'
            seen.append((title, record['sessionId']))
            if close_login.is_visible(): close_login.click()
            launcher.click()
        assert seen[0][1] != seen[1][1], 'Two cards should not share an implicit blank'
        first = seen[0][0]
        board.get_by_role('button', name=first, exact=True).click()
        board.locator('#open-session').click()
        expect(dialog).not_to_be_visible()
        expect(page.locator('[contenteditable="true"]').filter(has_text=first).first).to_be_visible()
        # Returning to a card's linked draft must reuse its exact id, preserving previous text.
        launcher.click()
        board.get_by_role('button', name=first, exact=True).click()
        board.locator('#compose').click()
        expect(dialog).not_to_be_visible()
        expect(page.locator('[contenteditable="true"]').filter(has_text=first).first).to_contain_text(first)
        snapshot = state()
        assert len(snapshot['sessions']) == baseline + 2
        assert all(c['status'] == 'doing' for c in snapshot['cards'])
        assert next(c for c in snapshot['cards'] if c['title'] == first)['sessionId'] == seen[0][1]
        print('PASS: native sidebar, owner iframe, two real sessions, card links/status, draft-only preparation, exact navigation and linked reuse.',flush=True)
        return seen, {s['id'] for s in baseline_rows}
    except Exception:
        print('UI diagnostics:',page.locator('body').inner_text()[:1400],faults[-8:])
        raise
    finally:
        context.close()


def reopened_v1(browser,origin,login,seen,baseline):
    # Re-authenticate after a full Host restart using its newly issued credential.
    context=context_for(browser,origin)
    try:
        page=context.new_page();page.goto(login,wait_until='domcontentloaded')
        launcher=page.get_by_role('button',name='任务看板',exact=True)
        expect(launcher).to_be_visible(timeout=25000)
        try: page.get_by_role('button',name='继续',exact=True).click(timeout=3500)
        except Exception: pass
        close_login=page.get_by_role('dialog',name='开始使用').get_by_role('button',name='关闭',exact=True)
        if close_login.is_visible(): close_login.click()
        api=lambda:page.evaluate("async()=>await (await fetch('/studio-taskboard-api/state')).json()")
        state=api()
        assert baseline.union(sid for _,sid in seen).issubset({s['id'] for s in state['sessions']}),'Existing DSH sessions disappeared on restart'
        first,sid=seen[0]
        launcher.click()
        dialog=page.get_by_role('dialog',name='任务看板',exact=True)
        board=page.frame_locator('iframe[title="任务看板内容"]')
        board.get_by_role('button',name=first,exact=True).click()
        expect(board.locator('#session')).to_have_value(sid)
        board.locator('#open-session').click()
        expect(dialog).not_to_be_visible()
        if close_login.is_visible():close_login.click()
        # Returning to the same real session prepares another draft without another session.
        launcher.click();board.get_by_role('button',name=first,exact=True).click()
        board.locator('#compose').click()
        expect(dialog).not_to_be_visible()
        expect(page.locator('[contenteditable="true"]').filter(has_text=first).first).to_be_visible(timeout=15000)
        later=api()
        assert {x['id'] for x in state['sessions']}=={x['id'] for x in later['sessions']}
        assert any(c['title']==first and c['sessionId']==sid for c in later['cards'])
        print('PASS: Host restart preserves ordinary sessions, task links, and reopening without creating a session.',flush=True)
    finally:context.close()


def state_of(page,workspace=None):
    return page.evaluate("async id=>await (await fetch('/studio-taskboard-api/state'+(id?'?workspace='+encodeURIComponent(id):''))).json()",workspace)


def dismiss_notices(page):
    try: page.get_by_role('button',name='继续',exact=True).click(timeout=1800)
    except Exception: pass
    close=page.get_by_role('dialog',name='开始使用').get_by_role('button',name='关闭',exact=True)
    if close.is_visible():close.click()


def new_workspace(page, directory):
    # Use only official DSH native UI, not a plugin-side initialization helper.
    initial=state_of(page)
    page.get_by_role('button',name='添加工作区',exact=True).click()
    page.get_by_role('button',name='编辑路径',exact=True).click()
    field=page.get_by_role('textbox',name='编辑路径',exact=True)
    field.fill(str(directory));field.press('Enter')
    page.get_by_role('button',name='打开',exact=True).click()
    page.wait_for_function("async n=>(await (await fetch('/studio-taskboard-api/state')).json()).workspaces.length>n",arg=len(initial['workspaces']),timeout=20000)
    latest=state_of(page)
    before_ids={w['id'] for w in initial['workspaces']}
    return next(w['id'] for w in latest['workspaces'] if w['id'] not in before_ids)


def open_new_panel(page):
    launcher=page.get_by_role('button',name='任务看板',exact=True)
    expect(launcher).to_be_visible(timeout=25000)
    dismiss_notices(page)
    url_before=page.url
    count=len(page.context.pages)
    launcher.click()
    panel=page.locator('[data-taskboard-panel="dsh-taskboard-studio"]')
    expect(panel).to_be_visible()
    expect(launcher).to_be_visible() # sidebar remains available
    assert page.url==url_before and len(page.context.pages)==count, 'Board navigated tab or opened window'
    expect(page.locator('dialog.dsh-studio-board-dialog')).to_have_count(0)
    expect(page.get_by_role('button',name='返回会话',exact=True)).to_be_visible()
    board=page.frame_locator('iframe[title="任务看板内容"]')
    expect(board.locator('#new')).to_be_enabled()
    return panel,board


def upgrade_accept(browser,origin,login,old_records,seen,baseline,directory_b):
    context=context_for(browser,origin)
    page=context.new_page();page.set_default_timeout(12000)
    faults=[]
    page.on('pageerror',lambda exc:faults.append(scrub(exc)))
    try:
        page.goto(login,wait_until='domcontentloaded')
        expect(page.get_by_role('button',name='任务看板',exact=True)).to_be_visible(timeout=25000)
        dismiss_notices(page)
        old_state=state_of(page)
        assert old_state['workspace']=='','Board state must default to all projects'
        assert len(old_state['cards'])==len(old_records)
        assert baseline.union(sid for _,sid in seen).issubset({s['id'] for s in old_state['sessions']})
        ws_a=old_state['cards'][0]['workspaceId']
        assert all(c['workspaceId']==ws_a for c in old_state['cards'])
        before_open=state_of(page)
        ws_b=new_workspace(page,directory_b)
        assert ws_a!=ws_b
        snapshot=state_of(page)
        # Recheck guards against the *new installed tarball*, not just the legacy fixture.
        from urllib.parse import quote
        endpoint=origin+'/studio-taskboard-api/cards?workspace='+quote(ws_b,safe='')
        for name,headers in (
            ('missing-header',{'Origin':origin,'Sec-Fetch-Site':'same-origin'}),
            ('missing-origin',{'X-Board-Request':'local'}),
            ('null-origin',{'X-Board-Request':'local','Origin':'null'}),
            ('foreign-origin',{'X-Board-Request':'local','Origin':'https://unrelated.invalid'}),
            ('cross-site',{'X-Board-Request':'local','Origin':origin,'Sec-Fetch-Site':'cross-site'}),
        ):
            reply=context.request.post(endpoint,data={'title':'Rejected smoke '+name},headers=headers)
            assert reply.status==403, f'Upgraded plugin accepted {name} ({reply.status})'
        guest=context_for(browser,origin)
        try:
            reply=guest.request.get(origin+'/studio-taskboard-api/state',max_redirects=0)
            assert reply.status!=200,'Unauthenticated guest got board data after upgrade'
        finally: guest.close()
        assert state_of(page)['cards']==snapshot['cards'],'Rejected requests modified cards'
        print('PASS: upgraded package still rejects missing/opaque/foreign origins, missing header, cross-site and guest.',flush=True)
        original_sessions={s['id'] for s in snapshot['sessions']}
        panel,board=open_new_panel(page)
        # Main column must include the old v1 cards without selecting any project.
        for c in old_records:
            expect(board.get_by_role('button',name=c['title'],exact=True)).to_be_visible()
        new_seen=[]
        for wid,n in ((ws_a,'A'),(ws_b,'B')):
            title='Native global '+n+' '+uuid.uuid4().hex[:8]
            board.locator('#new').click()
            board.locator('#workspace').select_option(wid)
            board.locator('#title').fill(title)
            board.locator('#description').fill('Cross-project draft; do not submit.')
            board.locator('#save').click()
            tile=board.get_by_role('button',name=title,exact=True)
            expect(tile).to_be_visible()
            tile.click()
            expect(board.locator('#workspace')).to_have_value(wid)
            expect(board.locator('#workspace')).to_be_disabled()
            board.locator('#description').fill('Saved edited task in project '+n)
            board.locator('#save').click()
            tile.click()
            expect(board.locator('#description')).to_have_value('Saved edited task in project '+n)
            board.locator('#compose').click()
            expect(panel).not_to_be_visible(timeout=20000)
            expect(page.locator('[contenteditable="true"]').filter(has_text=title).first).to_be_visible(timeout=15000)
            scoped=state_of(page,wid)
            row=next(c for c in scoped['cards'] if c['title']==title)
            assert row['status']=='doing' and row['sessionId'] and row['workspaceId']==wid
            assert row['sessionId'] in {x['id'] for x in scoped['sessions']}
            other_state=state_of(page,ws_b if wid==ws_a else ws_a)
            assert row['id'] not in {x['id'] for x in other_state['cards']}
            assert row['sessionId'] not in {x['id'] for x in other_state['sessions']}
            new_seen.append((title,row['sessionId']))
            # Returning without picking a card must reveal the same current draft.
            dismiss_notices(page)
            panel,board=open_new_panel(page)
            page.get_by_role('button',name='返回会话',exact=True).click()
            expect(panel).not_to_be_visible()
            expect(page.locator('[contenteditable="true"]').filter(has_text=title).first).to_be_visible()
            panel,board=open_new_panel(page)
        assert new_seen[0][1]!=new_seen[1][1]
        for title,sid in seen+new_seen:
            expect(board.get_by_role('button',name=title,exact=True)).to_be_visible()
        # Explicitly choose a card in project A while current conversation is project B.
        first,first_sid=new_seen[0]
        board.get_by_role('button',name=first,exact=True).click()
        expect(board.locator('#session')).to_have_value(first_sid)
        board.locator('#open-session').click()
        expect(panel).not_to_be_visible()
        expect(page.locator('[contenteditable="true"]').filter(has_text=first).first).to_be_visible()
        final=state_of(page)
        assert len(final['cards'])==len(old_records)+2
        assert original_sessions.union(sid for _,sid in new_seen).issubset({x['id'] for x in final['sessions']})
        print('PASS: upgrade preserves v1 data; main panel (not modal/tab), all projects, create/edit/linked drafts in A & B, return preserves session, explicit cross-project navigation.',flush=True)
        return seen+new_seen,original_sessions
    except Exception:
        print('Upgrade UI diagnostics:',page.locator('body').inner_text()[:1400],faults[-8:])
        raise
    finally:context.close()


def reopened(browser,origin,login,seen,baseline):
    context=context_for(browser,origin)
    try:
        page=context.new_page();page.goto(login,wait_until='domcontentloaded')
        panel,board=open_new_panel(page)
        state=state_of(page)
        assert state['workspace']==''
        assert baseline.union(sid for _,sid in seen).issubset({s['id'] for s in state['sessions']})
        for title,sid in seen:
            expect(board.get_by_role('button',name=title,exact=True)).to_be_visible()
        title,sid=seen[-1]
        board.get_by_role('button',name=title,exact=True).click()
        expect(board.locator('#session')).to_have_value(sid)
        board.locator('#open-session').click()
        expect(panel).not_to_be_visible()
        panel,board=open_new_panel(page)
        board.get_by_role('button',name=title,exact=True).click()
        board.locator('#compose').click()
        expect(panel).not_to_be_visible()
        expect(page.locator('[contenteditable="true"]').filter(has_text=title).first).to_be_visible(timeout=15000)
        later=state_of(page)
        assert {x['id'] for x in state['sessions']}=={x['id'] for x in later['sessions']}
        assert any(c['title']==title and c['sessionId']==sid for c in later['cards'])
        print('PASS: restarted host still shows all projects, original links open exact sessions, repeat draft creates none.',flush=True)
    finally:context.close()


def read_card_rows(db):
    assert db.is_file(),'Taskboard DB not found'
    with sqlite3.connect('file:'+str(db)+'?mode=ro',uri=True) as con:
        return [json.loads(body) for body, in con.execute('SELECT body FROM board_cards ORDER BY id')]

def official_sessions(base,seen,baseline):
    # Official web template's default provider is JSONL. Decode only test logs;
    # zstandard is optional when a raw log was written.
    root=base/'dsh'/'sessions'
    ids=set();turns=0;calls=0
    grouped={}
    for path in root.rglob('session*.jsonl*'):
        m=re.fullmatch(r'session(?:\.v(\d+))?\.jsonl(?:\.zstd)?',path.name)
        if not m: continue
        version=int(m.group(1) or 0)
        if path.parent not in grouped or version>grouped[path.parent][0]:
            grouped[path.parent]=(version,path)
    assert grouped,'Official DSH session logs not found'
    for _,path in grouped.values():
        if path.suffix=='.zstd':
            import zstandard
            with path.open('rb') as src, zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as decoder:
                raw=decoder.read()
        else: raw=path.read_bytes()
        rows=[json.loads(line) for line in raw.splitlines() if line.strip()]
        ids.add(rows[0]['id'])
        turns+=sum(row.get('type')=='turn/start' for row in rows[1:])
        calls+=sum(row.get('type') in ('llm/call','request/header') for row in rows[1:])
    assert baseline.union(sid for _,sid in seen).issubset(ids),'Uninstall/restart lost an existing DSH session'
    assert turns==0 and calls==0,f'Unexpected turn/start or model-request events: {turns}, {calls}'
    print('PASS: official DSH session logs confirm all original sessions retained; zero turns started and zero model request headers.',flush=True)

def removed(browser,origin,login):
    context=context_for(browser,origin)
    try:
        page=context.new_page();page.goto(login,wait_until='domcontentloaded')
        page.wait_for_function("()=>window.__DSH_BOOT__?.entries?.length>0")
        assert not page.evaluate("(id)=>window.__DSH_BOOT__.entries.some(e=>e.id===id)",PACKAGE),'Uninstalled plugin still present in boot graph'
        expect(page.get_by_text('新会话',exact=True).first).to_be_visible(timeout=25000)
        expect(page.get_by_role('button',name='任务看板',exact=True)).to_have_count(0)
        reply=page.evaluate('async()=>{let r=await fetch("/studio-taskboard-api/state");return {status:r.status,type:r.headers.get("content-type")}}')
        assert reply['status']!=200 or 'application/json' not in (reply['type'] or ''),'Uninstalled plugin still serves its API'
        print('PASS: official CLI removal and restart; no native entry, graph row or board API remains.',flush=True)
    finally:
        context.close()


def run(tgz, old_tgz, expected_version="1.0.2"):
    cli=executable();assert old_tgz.is_file(), "Supply v1.0.0 .tgz for upgrade test";assert tgz.is_file(),'Pack the plugin tarball first.'
    with tempfile.TemporaryDirectory(prefix='dsh-taskboard-acceptance-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=isolated_env(base)
        manifest=Path(env['DSH_HOME'])/'profiles'/PROFILE/'package.json'
        cli_cmd(cli,ws,env,'--profile',PROFILE,'--from-default-profile','web','--help')
        assert manifest.exists(),'Official web template was not initialized'
        initial_manifest=json.loads(manifest.read_text())
        cli_cmd(cli,ws,env,'plugin','--profile',PROFILE,'add',str(old_tgz))
        model=json.loads(manifest.read_text())
        assert PACKAGE in model['dependencies'] and PACKAGE in model['dsh']['profile']['bundles'],'CLI did not enable installed bundle'
        print('PASS: official CLI installed packed bundle into disposable web profile.',flush=True)
        with socket.socket() as sock: sock.bind((LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{LOOP}:{port}'
        with sync_playwright() as pw:
            chrome=os.getenv('CHROMIUM_PATH') or shutil.which('google-chrome') or None
            browser=pw.chromium.launch(executable_path=chrome,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with boot(cli,ws,env,base,port) as login: seen,baseline=accept(browser,origin,login,ws)
                db=manifest.parent/'taskboard-studio-data'/'board.sqlite'
                old_records=read_card_rows(db)
                assert len(old_records)==2
                # Official plugin upgrade into the very same profile and data store.
                cli_cmd(cli,ws,env,'plugin','--profile',PROFILE,'add',str(tgz))
                installed=manifest.parent/'node_modules'/PACKAGE/'package.json'
                assert json.loads(installed.read_text())['version']==expected_version
                assert read_card_rows(db)==old_records,'Upgrade changed v1 card bodies'
                second_workspace=base/'workspace-b';second_workspace.mkdir()
                with boot(cli,ws,env,base,port) as login: seen,baseline=upgrade_accept(browser,origin,login,old_records,seen,baseline,second_workspace)
                with boot(cli,ws,env,base,port) as login: reopened(browser,origin,login,seen,baseline)
                official_sessions(base,seen,baseline)
                cli_cmd(cli,ws,env,'plugin','--profile',PROFILE,'remove',PACKAGE)
                db=manifest.parent/'taskboard-studio-data'/'board.sqlite'
                assert db.is_file(),'CLI uninstall removed separately stored board data'
                with sqlite3.connect('file:'+str(db)+'?mode=ro',uri=True) as con:
                    records=[json.loads(body) for body, in con.execute('SELECT body FROM board_cards')]
                    assert len(records)==4 and all(c['status']=='doing' and c['sessionId'] for c in records), 'Taskboard data was lost on uninstall'
                print('PASS: CLI uninstall retains all persisted task cards.',flush=True)
                model=json.loads(manifest.read_text())
                assert PACKAGE not in model.get('dependencies',{}) and PACKAGE not in model['dsh']['profile']['bundles']
                assert model['dsh']['profile']['bundles']==initial_manifest['dsh']['profile']['bundles'],'Other official bundles changed during uninstall'
                assert model.get('dependencies',{})==initial_manifest.get('dependencies',{}),'Original dependencies changed during uninstall'
                with boot(cli,ws,env,base,port) as login: removed(browser,origin,login)
                official_sessions(base,seen,baseline)
            finally: browser.close()


if __name__=='__main__':
    new_tgz=Path(sys.argv[1] if len(sys.argv)>1 else ROOT/'dsh-taskboard-studio-1.0.2.tgz').resolve()
    old_tgz=Path(sys.argv[2] if len(sys.argv)>2 else ROOT/'tests'/'fixtures'/'v1.0.0-for-upgrade-test.tgz').resolve()
    run(new_tgz,old_tgz,sys.argv[3] if len(sys.argv)>3 else '1.0.2')
