"""Official RC1: actual v1.0.16 same-name install -> v1.0.17 schema upgrade.

Run with exact old and new local tarballs. No user data or external models.
"""
import os,sys,socket,tempfile,json,sqlite3
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('deletion',HERE/'native-deletion-smoke.py')
d=module_from_spec(spec);spec.loader.exec_module(d)
n=d.native;u=d.util

def snapshot(p):
    with sqlite3.connect(p.as_uri()+'?mode=ro',uri=True) as db:
        return (db.execute('PRAGMA user_version').fetchone()[0],
                db.execute('SELECT id,workspace,body FROM board_cards ORDER BY rowid').fetchall(),
                db.execute('SELECT seq,card_id,at,text FROM board_events ORDER BY seq').fetchall())

def run(old,new):
    cli=u.executable();llm=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai/dsh-llm/lib/index.js'
    with tempfile.TemporaryDirectory(prefix='dsh-delete-upgrade-') as tmp:
        base=Path(tmp);work=base/'workspace';work.mkdir();env=u.isolated_env(base)
        log=base/'local-model-calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(llm)})
        patch=base/'test-only.patch.yml'
        patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(n.fixture))+'\n')
        u.cli_cmd(cli,work,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,work,env,'plugin','--profile',u.PROFILE,'add',str(old))
        profile=base/'dsh'/'profiles'/u.PROFILE
        db=profile/'taskboard-studio-data'/'board.sqlite'
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,work,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        ws=n.state(page)['workspaces'][0]['id']
                        sid=d.manual_session(page,ws,'Fixture success a1234 old version durable synthetic conversation',log=log)
                        card=d.fixture_card(board,page,ws,'Old linked card to remove',sid)
                        keep=n.create(board,page,'Old task to keep','fixture-success',prompt='Stable old prompt',checklist=True)
                        old_state=n.state(page)
                        old_calls=n.read_calls(log)
                        assert len(old_calls)==1 and old_calls[0]['sessionId']==sid,old_calls
                    finally:ctx.close()
                before=snapshot(db);assert before[0]==1
                u.cli_cmd(cli,work,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                assert snapshot(db)==before
                u.cli_cmd(cli,work,env,'plugin','--profile',u.PROFILE,'add',str(new))
                assert snapshot(db)==before
                with n.boot(cli,work,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        after=snapshot(db)
                        assert after[0]==2 and after[1:]==before[1:]
                        current=n.state(page)
                        normalized=[{k:v for k,v in c.items() if k!='deletion'} for c in current['cards']]
                        assert normalized==old_state['cards']
                        assert n.read_calls(log)==old_calls and not d.official_state(page,sid)['active']
                        print('PASS: actual v1.0.16 uninstall/add v1.0.17 in same isolated profile; schema 1→2, old card bodies and audit rows byte-identical, old linked session cold, no model calls on migration.',flush=True)
                        d.delete_ui(board,page,card,delete_session=True)
                        d.absent(page,sid)
                        assert d.record(page,keep) and n.read_calls(log)==old_calls
                        print('PASS: actual upgraded DSH view checked delete removes old linked cold session, independent official session/list+state confirm absent, other old task retained.',flush=True)
                    finally:ctx.close()
            finally:browser.close()

if __name__=='__main__':
    assert len(sys.argv)==3,__doc__
    run(*(Path(x).resolve() for x in sys.argv[1:]))
