"""Official RC1 actual v1.0.17 → v1.0.18 same-name package upgrade.

Usage: CHROMIUM_PATH=/path/to/chromium python tests/native-delete-upgrade-smoke.py old-1.0.17.tgz new-1.0.18.tgz

Creates real synthetic ordinary Sessions using pinned official Host. Seeds
historical pending/uncertain/retired records using the actual installed v1.0.17
BoardStore while that isolated Host is stopped, not a simulated delete call.
Only old fixture metadata is constructed; no native conversation deletion is
invoked by either the test or new package. All work is disposable and local.
"""
import os,sys,socket,tempfile,json,sqlite3,uuid,subprocess,tarfile,re
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('deletion',HERE/'native-deletion-smoke.py')
d=module_from_spec(spec);spec.loader.exec_module(d)
n=d.native;u=d.util


def package_version(tgz):
    with tarfile.open(tgz,'r:gz') as t:return json.load(t.extractfile('package/package.json'))['version']


def snapshot(path):
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as db:
        schema=db.execute('PRAGMA user_version').fetchone()[0]
        tabs={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        return {'schema':schema,'cards':db.execute('SELECT id,workspace,body FROM board_cards ORDER BY rowid').fetchall(),
                'events':db.execute('SELECT seq,card_id,at,text FROM board_events ORDER BY seq').fetchall(),
                'ledger':db.execute('SELECT * FROM board_session_deletions ORDER BY session_id').fetchall(),
                'abandonments':db.execute('SELECT session_id,workspace,card_id,reservation_id,previous_error FROM board_session_deletion_abandonments ORDER BY session_id').fetchall() if 'board_session_deletion_abandonments' in tabs else None}


def official_created_at(base,session):
    # This fixture examines only the synthetic isolated official durable log.
    # DSH's ordinary header is the first JSONL record, never fabricated.
    for path in (base/'dsh/sessions').rglob('session*.jsonl*'):
        if not re.fullmatch(r'session(?:\.v\d+)?\.jsonl(?:\.zstd)?',path.name):continue
        if path.suffix=='.zstd':
            import zstandard
            with path.open('rb') as src,zstandard.ZstdDecompressor().stream_reader(src,read_across_frames=True) as reader:
                data=reader.read()
        else:data=path.read_bytes()
        lines=data.splitlines()
        if not lines:continue
        header=json.loads(lines[0])
        if header.get('id')==session:
            assert isinstance(header.get('createdAt'),int),header
            return header['createdAt']
    raise AssertionError('Official synthetic Session header not found')


def seed_old(profile,base,card,missing,retired,env,cwd):
    entry=profile/'node_modules/dsh-taskboard/store.mjs';dbdir=profile/'taskboard-studio-data'
    assert json.loads((entry.parent/'package.json').read_text())['version']=='1.0.17'
    data={'workspace':card['workspaceId'],'card':card,'createdAt':official_created_at(base,card['sessionId']),'missing':missing,'retired':retired}
    code=r'''import {pathToFileURL} from 'node:url';
const [entry,dbdir,raw]=process.argv.slice(1);const q=JSON.parse(raw);const {BoardStore}=await import(pathToFileURL(entry).href);const s=new BoardStore(dbdir);
try{
 const reserve=(c,identity)=>s.reserveDeletion(q.workspace,c.id,{version:c.version,deleteSession:true,sessionId:c.sessionId,sessionCreatedAt:identity}).card;
 // A real old task/session gets a historical uncertain reservation. This
 // fixture does not actually delete its Session or invoke a native API.
 const presentReserved=reserve(q.card,q.createdAt);
 const present=s.failDeletion(q.workspace,presentReserved.id,presentReserved.deletion.id,presentReserved.deletion.workerId,{uncertain:true,error:'Synthetic old lost result; Session deliberately retained.'});
 // Independently known nonexistent synthetic identities simulate an old
 // interrupted reservation and an old retired ledger record. They are never
 // created in the official Session system.
 const absent=s.create(q.workspace,{title:'Historical pending reservation without actual Session',sessionId:q.missing});
 const pending=reserve(absent,null);
 const retiredCard=s.create(q.workspace,{title:'Historical retired synthetic reservation',sessionId:q.retired});
 const retiredReserved=reserve(retiredCard,null);
 const result=s.finishDeletion(q.workspace,retiredCard.id,retiredReserved.deletion.id,retiredReserved.deletion.workerId);
 if(!result.deleted||!result.sessionDeleted)throw Error('Synthetic historical retirement not prepared');
 console.log(JSON.stringify({present,pending,retiredCard}));
}finally{s.close();}'''
    proc=subprocess.run(['node','--no-warnings','--input-type=module','-e',code,str(entry),str(dbdir),json.dumps(data)],cwd=cwd,env=env,capture_output=True,text=True,timeout=25)
    assert proc.returncode==0,proc.stderr
    out=json.loads(proc.stdout.strip().splitlines()[-1])
    assert out['present']['deletion']['phase']=='uncertain' and out['pending']['deletion']['phase']=='pending'
    return out


def old_card_protected(board,page,card):
    n.detail(board,card['title'])
    expect(board.locator('#detail-deletion-status')).to_contain_text('尚未确认')
    expect(board.locator('#detail-deletion-status')).to_contain_text('不会继续删除会话或重建会话')
    expect(board.locator('#detail-edit')).not_to_be_visible()
    expect(board.locator('#detail-execute')).not_to_be_visible()
    expect(board.locator('#detail-open-session')).not_to_be_visible()
    expect(board.locator('#detail-delete')).to_be_enabled()
    expect(board.locator('#detail-delete')).to_have_text('删除任务')
    n.close_detail(board)
    assert d.request_delete(page,card,True)['status']==400
    assert d.request_delete(page,card,version=card['version']-1)['status']==409
    assert n.api_write(page,card,'',{'version':card['version'],'title':'MAY NOT MODIFY FROZEN OLD ROW'},'PATCH')['status']==409
    assert n.api_write(page,card,'start',{'version':card['version']},'POST')['status']==409
    assert d.record(page,card)==card


def run(old,new):
    assert package_version(old)=='1.0.17' and package_version(new)=='1.0.18'
    cli=u.executable();llm=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai/dsh-llm/lib/index.js'
    with tempfile.TemporaryDirectory(prefix='dsh-delete-upgrade-118-') as tmp:
        base=Path(tmp);work=base/'workspace';work.mkdir();env=u.isolated_env(base)
        log=base/'local-model-calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(llm)})
        patch=base/'test-only.patch.yml'
        patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(n.fixture))+'\n')
        u.cli_cmd(cli,work,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,work,env,'plugin','--profile',u.PROFILE,'add',str(old))
        profile=base/'dsh/profiles'/u.PROFILE
        db=profile/'taskboard-studio-data/board.sqlite'
        missing='session-'+str(uuid.uuid4());retired='session-'+str(uuid.uuid4())
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with n.boot(cli,work,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        workspace=n.state(page)['workspaces'][0]['id']
                        sid=d.manual_session(page,workspace,d.unique('Fixture success'),log=log)
                        card=d.fixture_card(board,page,workspace,'Old linked uncertain reservation fixture',sid)
                        keep=n.create(board,page,'Old unrelated retained task','fixture-success',prompt='Stable old prompt',checklist=True)
                        history=d.official_history(page,sid);assert history
                        d.absent(page,missing);d.absent(page,retired)
                        old_calls=n.read_calls(log);assert len([r for r in old_calls if r['purpose'] is None])==1
                    finally:ctx.close()
                seeded=seed_old(profile,base,card,missing,retired,env,work)
                before=snapshot(db)
                assert before['schema']==2 and before['abandonments'] is None
                assert {row[0]:row[7] for row in before['ledger']}=={sid:'uncertain',missing:'pending',retired:'retired'},before['ledger']
                print('PASS: exact installed v117 BoardStore seeded old schema2 uncertain-present, pending-missing, retired synthetic records while isolated Host stopped; one real local synthetic message, no native Session deletion.',flush=True)
                # Actual same-profile same-name upgrade: stopped remove old
                # bundle and add exact new local archive. No migration by hand.
                u.cli_cmd(cli,work,env,'plugin','--profile',u.PROFILE,'remove','dsh-taskboard')
                assert snapshot(db)==before
                u.cli_cmd(cli,work,env,'plugin','--profile',u.PROFILE,'add',str(new))
                assert snapshot(db)==before
                assert json.loads((profile/'node_modules/dsh-taskboard/package.json').read_text())['version']=='1.0.18'
                with n.boot(cli,work,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        migrated=snapshot(db)
                        assert migrated['schema']==2 and migrated['abandonments']==[]
                        for key in ('cards','events','ledger'):assert migrated[key]==before[key],key
                        present=d.record(page,seeded['present']);pending=d.record(page,seeded['pending'])
                        for current,key in [(present,'present'),(pending,'pending')]:
                            prior=seeded[key]
                            assert current['deletion']==prior['deletion'] and current['version']==prior['version']
                        assert d.record(page,keep)==keep
                        assert d.exists(page,sid) and d.official_history(page,sid)==history
                        d.absent(page,missing);d.absent(page,retired)
                        assert n.read_calls(log)==old_calls
                        print('PASS: actual v117→v118 same-profile install retains schema2, exact raw card/audit/ledger rows; empty additive abandonment audit; official original history intact and missing IDs not recreated.',flush=True)
                        old_card_protected(board,page,present);old_card_protected(board,page,pending)
                        assert snapshot(db)==migrated and n.read_calls(log)==old_calls
                        d.delete_ui(board,page,present,cancel=True)
                        assert snapshot(db)==migrated
                        d.delete_ui(board,page,present)
                        assert d.exists(page,sid) and d.official_history(page,sid)==history
                        d.delete_ui(board,page,pending)
                        d.absent(page,missing);d.absent(page,retired)
                        after=snapshot(db)
                        assert after['ledger']==before['ledger'] and after['schema']==2
                        expected=sorted([(sid,workspace,present['id'],present['deletion']['id'],present['deletion'].get('error')),
                            (missing,workspace,pending['id'],pending['deletion']['id'],pending['deletion'].get('error'))])
                        assert after['abandonments']==expected,(after['abandonments'],expected)
                        assert {r[0] for r in after['cards']}=={keep['id']}
                        assert all(r[1]==keep['id'] for r in after['events'])
                        assert d.record(page,keep)==keep and n.read_calls(log)==old_calls
                        # Old reservation ID remains guarded rather than falsely
                        # retired. Never attempt to link a known missing Session.
                        refused=d.create_owner_card(page,workspace,{'title':'Abandoned old identity cannot be rebound','sessionId':sid})
                        assert refused['status']==409,refused
                        print('PASS: old pending/uncertain cards frozen against edits/execution/true-delete; ordinary confirm deletes ONLY card, exact old reservation/retirement rows retained with two explicit abandonment markers. Existing Session/history remains, missing/retired not recreated; guarded old ID not rebound.',flush=True)
                    finally:ctx.close()
                after_close=snapshot(db);assert after_close==after
                with n.boot(cli,work,env,base,port,patch) as login:
                    ctx,page,board=d.open_board(browser,origin,login)
                    try:
                        assert snapshot(db)==after_close
                        assert [c['id'] for c in n.state(page)['cards']]==[keep['id']]
                        assert d.exists(page,sid) and d.official_history(page,sid)==history
                        d.absent(page,missing);d.absent(page,retired)
                        page.wait_for_timeout(800);assert n.read_calls(log)==old_calls
                        print('PASS: second actual official restart preserves retained chat and exact abandonment/retirement evidence, no old task/session resurrection or automatic model dispatch.',flush=True)
                    finally:ctx.close()
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)!=3:raise SystemExit(__doc__)
    run(*(Path(x).resolve() for x in sys.argv[1:]))
