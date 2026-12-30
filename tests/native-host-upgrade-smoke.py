"""Cross-host/cross-plugin upgrade with one real testing profile and no real model.

CHROMIUM_PATH=/path/to/chromium python tests/native-host-upgrade-smoke.py \
  /rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js /rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js \
  /path/to/dsh-taskboard-1.0.19.tgz /path/to/dsh-taskboard-1.0.20.tgz

Preserves genuine unresolved native waits, an approved card, a never-started
card, their DSH workspace/Session IDs, and the original SQLite database. Uses
the official CLI to install/remove, and the native Web view and native answer
RPCs. Only the deterministic local provider exists in these temporary Hosts.
"""
import json, os, socket, sqlite3, sys, tarfile, tempfile
from importlib.util import spec_from_file_location, module_from_spec
from pathlib import Path
from playwright.sync_api import sync_playwright,expect

sys.dont_write_bytecode=True
spec=spec_from_file_location('questions',Path(__file__).with_name('native-questions-smoke.py'))
q=module_from_spec(spec);spec.loader.exec_module(q)
n,d,u=q.n,q.d,q.u

def pkg_version(path):
    with tarfile.open(path,mode='r:gz') as tar:
        return json.load(tar.extractfile('package/package.json'))['version']

def schema(path):
    assert path.is_file()
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as db:
        return db.execute('PRAGMA user_version').fetchone()[0]

def run(first,second,old,new):
    for cli,release in ((first,'0.4.0-rc.1'),(second,'0.4.0-rc.2')):
        assert json.loads((cli.parents[1]/'package.json').read_text())['version']==release
    assert pkg_version(old)=='1.0.19' and pkg_version(new)=='1.0.20'
    with tempfile.TemporaryDirectory(prefix='dsh-board-rc1-rc2-upgrade-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base)
        log=base/'calls.jsonl';c1=['node',str(first)];c2=['node',str(second)]
        patch=q.prepare_fixture(base,env,first.parents[3]/'@deepseek-ai',log)
        u.cli_cmd(c1,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(c1,ws,env,'plugin','--profile',u.PROFILE,'add',str(old))
        profile=base/'dsh/profiles'/u.PROFILE
        installed=profile/'node_modules/dsh-taskboard/package.json'
        assert json.loads(installed.read_text())['version']=='1.0.19'
        db=profile/'taskboard-studio-data/board.sqlite'
        with socket.socket() as sock:
            sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(c1,ws,env,base,port,patch) as login:
                    awaited,_=q.timed_initial(browser,origin,login,log)
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        todo=n.create(board,page,d.unique('Synthetic never started'),'fixture-success',prompt='Keep unsubmitted',checklist=True)
                        title=d.unique('Synthetic questions plain')
                        old_done=n.create(board,page,title,'fixture-success');n.start(board,title)
                        n.await_card(page,title,'finished');n.approve(board,title)
                        old_done=n.await_field(page,title,lambda c:c['status']=='done')
                        expected_sessions={awaited['sessionId'],old_done['sessionId']}
                        assert expected_sessions.issubset(d.official_sessions(page))
                        assert len({x['workspaceId'] for x in (awaited,todo,old_done)})==1
                        initial=n.read_calls(log);assert len(initial)==3
                    finally:ctx.close()
                inode=db.stat().st_ino;assert schema(db)==2
                print('PASS: rc.1/v1.0.19 created real timed A+B, accepted ordinary reply, and untouched draft with checklist; captured schema 2, 2 session IDs and 3 local model steps.',flush=True)
                # Apply the normal UI-equivalent same-profile plugin replacement.
                # Do not reset the profile or copy/migrate data files.
                u.cli_cmd(c2,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                u.cli_cmd(c2,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                assert json.loads(installed.read_text())['version']=='1.0.20'
                assert schema(db)==2 and db.stat().st_ino==inode
                patch=q.prepare_fixture(base,env,second.parents[3]/'@deepseek-ai',log)
                with n.boot(c2,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        assert d.record(page,todo)==todo and d.record(page,old_done)==old_done
                        assert d.record(page,awaited)==awaited and expected_sessions.issubset(d.official_sessions(page))
                        assert n.read_calls(log)==initial
                        print('PASS: rc.2/v1.0.20 loaded the same DB and three exact card snapshots (including history, model, wait IDs, approved handoff, unchecked todo); same sessions; zero passive dispatch.',flush=True)
                    finally:ctx.close()
                    final,unrelated=q.timed_continue(browser,origin,login,awaited,initial,log)
                    assert unrelated and final['sessionId']==awaited['sessionId'] and final['execution']['id']==awaited['execution']['id']
                    assert final['execution']['nativeWait']['relatedTurns']==[1,2,4,5]
                    end=n.read_calls(log)
                with n.boot(c2,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        assert d.record(page,final)==final and d.record(page,todo)==todo and d.record(page,old_done)==old_done
                        assert expected_sessions.issubset(d.official_sessions(page)) and n.read_calls(log)==end
                        print('PASS: answering old pending questions in the new Host kept original session/attempt, excluded unrelated turn, reached review only after C; full RC2 restart preserved all cards and did not resubmit.',flush=True)
                    finally:ctx.close()
            finally:browser.close()
def lifecycle(cli,new):
    """Short independent RC2 test: remove, clean restart and reinstall."""
    assert json.loads((cli.parents[1]/'package.json').read_text())['version']=='0.4.0-rc.2'
    assert pkg_version(new)=='1.0.20'
    exe=['node',str(cli)]
    with tempfile.TemporaryDirectory(prefix='dsh-board-rc2-removal-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        patch=q.prepare_fixture(base,env,cli.parents[3]/'@deepseek-ai',log)
        u.cli_cmd(exe,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        profile=base/'dsh/profiles'/u.PROFILE;manifest=profile/'package.json';db=profile/'taskboard-studio-data/board.sqlite'
        original=json.loads(manifest.read_text())
        u.cli_cmd(exe,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
        with socket.socket() as sock:
            sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(exe,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        title=d.unique('Synthetic questions plain')
                        done=n.create(board,page,title,'fixture-success');n.start(board,title)
                        n.await_card(page,title,'finished');n.approve(board,title)
                        done=n.await_field(page,title,lambda c:c['status']=='done')
                        draft=n.create(board,page,d.unique('Keep draft'),'fixture-success',checklist=True)
                        other=d.manual_session(page,done['workspaceId'])
                        linked=n.create(board,page,d.unique('Bound draft'),'fixture-success',session=other)
                        saved=[done,draft,linked]
                        all_sids=set(d.official_sessions(page));assert {done['sessionId'],other}<=all_sids
                        runs=n.read_calls(log);assert len(runs)==1
                    finally:ctx.close()
                inode=db.stat().st_ino;assert schema(db)==2
                u.cli_cmd(exe,ws,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                after=json.loads(manifest.read_text())
                assert after.get('dependencies',{})==original.get('dependencies',{})
                assert after['dsh']['profile']['bundles']==original['dsh']['profile']['bundles']
                with n.boot(exe,ws,env,base,port,patch) as login:
                    ctx=u.context_for(browser,origin);page=ctx.new_page()
                    try:
                        page.goto(login,wait_until='domcontentloaded')
                        page.wait_for_function("()=>window.__DSH_BOOT__?.entries?.length>0")
                        expect(page.get_by_text('新会话',exact=True).first).to_be_visible(timeout=25000)
                        expect(page.get_by_role('button',name='任务看板',exact=True)).to_have_count(0)
                        assert not page.evaluate("()=>window.__DSH_BOOT__.entries.some(e=>e.id==='dsh-taskboard')")
                        for route in ('/studio-taskboard-api/state','/dsh-taskboard-package-status'):
                            unavailable=page.evaluate("async url=>{const r=await fetch(url);return [r.status,r.headers.get('content-type')]}",route)
                            assert unavailable[0]!=200 or 'application/json' not in (unavailable[1] or ''),unavailable
                        assert all_sids==set(d.official_sessions(page)) and n.read_calls(log)==runs
                        assert schema(db)==2 and db.stat().st_ino==inode
                    finally:ctx.close()
                print('PASS: real RC2 CLI remove + restart restores original profile bundles/dependencies; sidebar, boot entry, readiness and board APIs absent, native sessions and DB retained.',flush=True)
                u.cli_cmd(exe,ws,env,'plugin','--profile',u.PROFILE,'add',str(new))
                with n.boot(exe,ws,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        assert all(d.record(page,card)==card for card in saved)
                        assert all_sids==set(d.official_sessions(page))
                        assert schema(db)==2 and db.stat().st_ino==inode and n.read_calls(log)==runs
                        print('PASS: exact RC2 reinstall restored all 3 original full cards (accepted, draft with checklist, bound draft), session IDs and handoff; no model replay.',flush=True)
                    finally:ctx.close()
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)==4 and sys.argv[1]=='--lifecycle':
        lifecycle(*(Path(arg).resolve() for arg in sys.argv[2:]))
    elif len(sys.argv)==5:
        run(*(Path(arg).resolve() for arg in sys.argv[1:]))
    else:raise SystemExit(__doc__+"\nAlternatively: --lifecycle /rc.2/.../bin.js /path/to/dsh-taskboard-1.0.20.tgz")
