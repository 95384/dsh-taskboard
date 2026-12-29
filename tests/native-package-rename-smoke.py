"""Actual official DSH 0.4.0-rc.1 same-profile rename acceptance (no external models).

Run with the old and new local release tarballs:
  CHROMIUM_PATH=/path/to/chromium python tests/native-package-rename-smoke.py \
      /path/to/dsh-taskboard-studio-1.0.15.tgz /path/to/dsh-taskboard-1.0.16.tgz

The source old Host, the installed new Host, actual CLI and Chromium are used.
Only a disposable DSH_HOME/profile/workspace and deterministic local LlmAdapter
are used. A test-only uncertain row is reserved via the installed OLD BoardStore
while that disposable host is stopped; no fake model acceptance/turn is created.
"""
import hashlib
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import uuid
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect

sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('native_execution',HERE/'native-execution-smoke.py')
native=module_from_spec(spec);spec.loader.exec_module(native)
util=native.util
OLD='dsh-taskboard-studio'
NEW='dsh-taskboard'
STATUS='/dsh-taskboard-package-status'
STABLE_PANEL='[data-taskboard-panel="dsh-taskboard-studio"]'

def package(tgz):
    with tarfile.open(tgz,'r:gz') as archive:
        return json.load(archive.extractfile('package/package.json'))

def package_state(profile):
    manifest=json.loads((profile/'package.json').read_text())
    return (manifest.get('dependencies',{}),manifest.get('dsh',{}).get('profile',{}).get('bundles',[]))

def assert_packages(profile,*names):
    deps,bundles=package_state(profile)
    for name in (OLD,NEW):
        assert (name in deps)==(name in names),(name,list(deps))
        assert (name in bundles)==(name in names),(name,bundles)
        if name in names:
            installed=json.loads((profile/'node_modules'/name/'package.json').read_text())
            assert installed['name']==name

def db_snapshot(path):
    assert path.is_file(),path
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as db:
        return (
            db.execute('PRAGMA user_version').fetchone()[0],
            db.execute('SELECT id,workspace,body FROM board_cards ORDER BY rowid').fetchall(),
            db.execute('SELECT seq,card_id,at,text FROM board_events ORDER BY seq').fetchall(),
        )

def card_title(kind):
    return 'Fixture '+kind+' '+uuid.uuid4().hex[:5]

def watch_open(browser,origin,login,modules,status=None):
    context=util.context_for(browser,origin)
    page=context.new_page();page.set_default_timeout(12000)
    page.goto(login,wait_until='domcontentloaded')
    launcher=page.get_by_role('button',name='任务看板',exact=True)
    expect(launcher).to_be_visible(timeout=25000)
    util.dismiss_notices(page)
    observed=page.evaluate("()=>window.__DSH_BOOT__.entries.map(e=>e.id)")
    # The official boot graph can enumerate discoverable client modules even
    # when their Host bundle is not selected. Installed/selected identity is
    # asserted separately via the actual per-profile manifest in run().
    assert modules.issubset(set(observed)),[x for x in observed if x in (OLD,NEW)]
    print('Official boot discoverable taskboard IDs:',[x for x in observed if x in (OLD,NEW)],flush=True)
    if status is not None:
        payload=page.evaluate("async()=>{const r=await fetch('/dsh-taskboard-package-status');return {code:r.status,body:await r.json()}}")
        assert payload['code']==200,payload
        assert payload['body']['ready'] is status,payload
        if not status:assert payload['body'].get('reason') or payload['body'].get('message'),payload
    else:
        # Old-only Host must not expose the renamed package's actual status
        # handler, even if its discoverable client module appears in boot.
        payload=page.evaluate("async()=>{const r=await fetch('/dsh-taskboard-package-status');let body=null;try{body=await r.json()}catch{}return {code:r.status,body}}")
        assert not (payload['code']==200 and isinstance(payload['body'],dict) and 'ready' in payload['body']),payload
    expect(launcher).to_have_count(1)
    launcher.click()
    expect(page.locator(STABLE_PANEL)).to_be_visible(timeout=15000)
    expect(page.locator('iframe[title="任务看板内容"]')).to_have_count(1)
    board=page.frame_locator('iframe[title="任务看板内容"]')
    expect(board.locator('#new')).to_be_enabled(timeout=15000)
    return context,page,board

def stop_profile_rpc(page,profile):
    """Actual official plugin manager RPC, not a CLI pretend stop guard."""
    before=package_state(profile)
    result=page.evaluate('''async arg=>{
      const method='pluginManager/removeBundle',r=await fetch('/api/'+method,{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({type:'client-request',rpcId:arg.id,method,payload:{args:{name:arg.name}}})});
      return {code:r.status,body:await r.json()};
    }''',{'id':str(uuid.uuid4()),'name':OLD})
    assert result['code']==200 and result['body']['result']['ok'] is True,result
    changed=result['body']['result']['value']
    assert changed['application']=='failed' and changed['changed'] is False and changed['error']['code']=='stop-profile',changed
    assert package_state(profile)==before
    print('PASS: running non-HMR official plugin manager refuses removal with stop-profile and leaves manifest unchanged.',flush=True)

def cards_by_id(snapshot):
    return {c['id']:c for c in snapshot['cards']}

def assert_preserved(page,previous):
    now=native.state(page)
    assert cards_by_id(now)==cards_by_id(previous),'Card records/versions/executions/metadata/audit history changed across package operation'
    assert {s['id'] for s in now['sessions']}=={s['id'] for s in previous['sessions']},'Official session identity changed'
    assert {w['id'] for w in now['workspaces']}=={w['id'] for w in previous['workspaces']}
    return now

def initial_old(browser,origin,login,profile,log):
    ctx,page,board=watch_open(browser,origin,login,{OLD})
    print('PASS: old-only official Host starts with original native panel and no new status route.',flush=True)
    attest={}
    try:
        stop_profile_rpc(page,profile)
        done_title=card_title('success')
        native.create(board,page,done_title,'fixture-success',checklist=True,
            legacy_description=native.LEGACY_DESC+' migration',legacy_priority='low')
        native.start(board,done_title)
        done=native.await_card(page,done_title,'finished')
        native.verify_message(attest,done,native.calls_for(log,done_title)[0],done_title)
        done=native.assert_handoff(board,page,done,done_title)
        native.detail(board,done_title)
        native.check_items(board,[False,False])
        expected=native.checklist_patch(board,page,done,0,200)
        done=native.await_field(page,done_title,lambda c:c['checklist']==expected)
        native.check_items(board,[True,False])
        expected=native.checklist_patch(board,page,done,1,200)
        done=native.await_field(page,done_title,lambda c:c['checklist']==expected)
        native.check_items(board,[True,True])
        native.approve(board,done_title,already_open=True)
        accepted=native.await_field(page,done_title,lambda c:c['status']=='done')
        print('PASS: old package accepted completed two-item task.',flush=True)
        review_title=card_title('drag')
        prompt='  Original migration fixture prompt.\nKeep exact line breaks.  '
        native.create(board,page,review_title,'fixture-success',effort='fixture-quick',session=accepted['sessionId'],
                      prompt=prompt,checklist=True,legacy_priority='high')
        native.start(board,review_title)
        review=native.await_card(page,review_title,'finished')
        native.verify_message(attest,review,native.calls_for(log,review_title)[0],native.exact_prompt(review_title,prompt))
        review=native.assert_handoff(board,page,review,native.exact_prompt(review_title,prompt))
        native.detail(board,review_title)
        feedback='  Please revise the wording for this migration fixture.\n\nUse the original facts.  '
        native.send_feedback(board,feedback)
        revised=native.await_new_attempt(page,review_title,review['execution']['id'],'finished')
        assert revised['sessionId']==review['sessionId']==accepted['sessionId']
        native.verify_message(attest,revised,native.calls_body(log,feedback)[0],feedback)
        revised=native.assert_handoff(board,page,revised,feedback)
        native.detail(board,review_title)
        items=native.checklist_patch(board,page,revised,0,200)
        revised=native.await_field(page,review_title,lambda c:c['checklist']==items)
        native.check_items(board,[True,False]);native.close_detail(board)
        print('PASS: old package preserved actual same-session feedback and partial review checklist.',flush=True)
        failed_title=card_title('failure')
        native.create(board,page,failed_title,'fixture-failure')
        native.start(board,failed_title)
        failed=native.await_card(page,failed_title,'failed')
        native.verify_message(attest,failed,native.calls_for(log,failed_title)[0],failed_title)
        wait_title=card_title('waits')
        native.create(board,page,wait_title,'fixture-waiting')
        native.start(board,wait_title)
        waiting=native.await_card(page,wait_title,'waiting')
        native.verify_message(attest,waiting,native.calls_for(log,wait_title)[0],wait_title)
        native.detail(board,wait_title)
        expect(board.locator('#detail .detail-phase')).to_contain_text('等待',timeout=15000)
        native.close_detail(board)
        native.board_action(board,wait_title,selector='.cancel-action')
        expect(board.locator('#confirm')).to_be_visible()
        with page.expect_response(lambda response:response.request.method=='POST' and response.url.split('?')[0].endswith('/cancel')) as canceled_response:
            board.locator('#confirm-yes').click()
        assert canceled_response.value.status==200,canceled_response.value.json()
        canceled=native.await_card(page,wait_title,'canceled')
        assert canceled['execution']['id']==waiting['execution']['id']
        uncertain=native.create(board,page,'Uncertain rename fixture '+uuid.uuid4().hex[:5],
                                'fixture-success',session=failed['sessionId'])
        todo=native.create(board,page,'Dormant rename fixture '+uuid.uuid4().hex[:5],'fixture-success')
        assert todo['execution'] is None
        print('PASS: actual old package created done, review with partial checks/feedback, failed/canceled doing and dormant todo; existing real linked sessions and five local-adapter messages.',flush=True)
        return {'attest':attest,'done':accepted,'review':revised,'feedback':feedback,'uncertain':uncertain}
    finally:ctx.close()

def seed_uncertain(profile,record,env,ws):
    # Exact installed old package store, not new source and not fabricated
    # evidence of submission. Simulate an interrupted preparing request by
    # persisting its stable UUID/snapshot and then marking it uncertain.
    entry=profile/'node_modules'/OLD/'store.mjs'
    assert entry.is_file()
    dbdir=profile/'taskboard-studio-data'
    code="""import {pathToFileURL} from 'node:url';
const [entry,dbdir,w,id,version]=process.argv.slice(1);
const {BoardStore}=await import(pathToFileURL(entry).href);
const s=new BoardStore(dbdir);
try{
  const c=s.beginExecution(w,id,{version:Number(version)});
  if(!c.sessionId||c.execution.phase!=='preparing')throw Error('fixture preparing state not linked');
  const u=s.setExecutionPhase(w,id,c.execution.id,'uncertain','Synthetic interrupted preparation; no official request was appended.');
  console.log(JSON.stringify(u));
}finally{s.close();}"""
    r=subprocess.run(['node','--no-warnings','--input-type=module','-e',code,str(entry),str(dbdir),record['workspaceId'],record['id'],str(record['version'])],
                     cwd=ws,env=env,capture_output=True,text=True,timeout=25)
    assert r.returncode==0,r.stderr[-1500:]
    row=json.loads(r.stdout.strip().splitlines()[-1])
    assert row['execution']['phase']=='uncertain' and row['status']=='doing' and row['sessionId']==record['sessionId']
    assert not row['execution'].get('submittedAt')
    return row

def seed_foreign_sentinels(base):
    # Simulated *unrelated* cloader-like ledger and assets in this isolated
    # DSH_HOME. Do not install or read any real third-party plugin/data.
    ledger=base/'dsh'/'dsh-taskboard.json'
    ledger.write_text('{"synthetic":"UNRELATED-CLOADER-LEDGER-DO-NOT-IMPORT"}\n')
    other=base/'dsh'/'cloader-fixture'
    (other/'templates').mkdir(parents=True);(other/'assets').mkdir()
    (other/'templates'/'sentinel.txt').write_text('UNRELATED-CLOADER-TEMPLATE')
    (other/'assets'/'sentinel.txt').write_text('UNRELATED-CLOADER-ASSET')
    return {str(p):hashlib.sha256(p.read_bytes()).hexdigest() for p in [ledger,*other.rglob('*.txt')]}

def run(old_tgz,new_tgz):
    old_meta=package(old_tgz);new_meta=package(new_tgz)
    assert (old_meta['name'],old_meta['version'])==(OLD,'1.0.15'),old_meta['name']
    assert (new_meta['name'],new_meta['version'])==(NEW,'1.0.16'),new_meta['name']
    cli=util.executable();node_modules=Path(cli[-1]).resolve().parents[3]
    llm=node_modules/'@deepseek-ai'/'dsh-llm'/'lib'/'index.js'
    assert llm.is_file()
    with tempfile.TemporaryDirectory(prefix='dsh-taskboard-rename-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=util.isolated_env(base)
        log=base/'local-model-calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(llm)})
        patch=base/'test-only.patch.yml'
        patch.write_text('- id: hmr\n  disabled: true\n- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-local-mock-provider\n      name: '+json.dumps(str(native.fixture))+'\n')
        util.cli_cmd(cli,ws,env,'--profile',util.PROFILE,'--from-default-profile','web','--help')
        profile=base/'dsh'/'profiles'/util.PROFILE
        foreign=seed_foreign_sentinels(base)
        util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'add',str(old_tgz))
        assert_packages(profile,OLD)
        db=profile/'taskboard-studio-data'/'board.sqlite'
        with socket.socket() as sock:sock.bind((util.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{util.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking'])
            try:
                with native.boot(cli,ws,env,base,port,patch) as login:
                    old=initial_old(browser,origin,login,profile,log)
                uncertain=seed_uncertain(profile,old['uncertain'],env,ws)
                native.verify_official_user_messages(base,old['attest'])
                observed=native.read_calls(log)
                assert len([c for c in observed if c['purpose'] is None])==5
                before=db_snapshot(db)
                # Read old persisted state again while still genuinely using
                # the old package, including the deliberately unsent uncertain ID.
                with native.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=watch_open(browser,origin,login,{OLD})
                    try:
                        old_state=native.state(page)
                        u=cards_by_id(old_state)[uncertain['id']]
                        assert u['execution']==uncertain['execution'] and u['version']==uncertain['version']
                        native.detail(board,u['title'])
                        expect(board.locator('#detail-execute')).to_have_text('恢复核验')
                        assert native.read_calls(log)==observed
                    finally:ctx.close()
                assert db_snapshot(db)==before
                # Real dual install. New package must expose readiness=false
                # without initializing its own board; old module/route continue
                # serving the exact database. No automatic uninstall/rewrite.
                util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'add',str(new_tgz))
                assert_packages(profile,OLD,NEW)
                assert db_snapshot(db)==before
                with native.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=watch_open(browser,origin,login,{OLD,NEW},False)
                    try:
                        assert_preserved(page,old_state)
                        native.detail(board,old['review']['title'])
                        native.check_items(board,[True,False]);native.close_detail(board)
                        assert native.read_calls(log)==observed
                    finally:ctx.close()
                assert db_snapshot(db)==before
                print('PASS: actual dual install blocks new readiness, leaves one old native board/route fully usable, database rows/history and model calls unchanged.',flush=True)
                # Exercise the supported normal rename order in the same profile:
                # first remove the blocked new package, then remove the old
                # one, then install the new package after the host has stopped.
                util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'remove',NEW)
                assert_packages(profile,OLD)
                util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'remove',OLD)
                assert_packages(profile)
                assert db_snapshot(db)==before
                assert not (profile/'node_modules'/OLD).exists()
                print('PASS: actual official CLI removes the old package/bundle, not its profile SQLite data or audit events.',flush=True)
                util.cli_cmd(cli,ws,env,'plugin','--profile',util.PROFILE,'add',str(new_tgz))
                assert_packages(profile,NEW)
                assert db_snapshot(db)==before
                with native.boot(cli,ws,env,base,port,patch) as login:
                    ctx,page,board=watch_open(browser,origin,login,{NEW},True)
                    try:
                        retained=assert_preserved(page,old_state)
                        done=cards_by_id(retained)[old['done']['id']]
                        review=cards_by_id(retained)[old['review']['id']]
                        native.detail(board,done['title']);native.check_items(board,[True,True],editable=False);native.close_detail(board)
                        native.assert_feedback_chat(board,review['title'],['assistant','user','assistant'],
                            [review['handoffs'][0]['text'],old['feedback'],review['handoffs'][1]['text']])
                        native.detail(board,review['title']);native.check_items(board,[True,False]);native.close_detail(board)
                        u=cards_by_id(retained)[uncertain['id']]
                        assert u['status']=='doing' and u['execution']['phase']=='uncertain' and u['execution']['id']==uncertain['execution']['id']
                        native.detail(board,u['title']);expect(board.locator('#detail-execute')).to_have_text('恢复核验');native.close_detail(board)
                        # Open the real already-linked DSH conversation and
                        # verify the last known official content is present.
                        native.detail(board,review['title'])
                        board.locator('#detail-open-session').click()
                        expect(page.locator(STABLE_PANEL)).not_to_be_visible(timeout=15000)
                        expect(page.get_by_text(native.summary_heading(review['handoffs'][-1]['text']),exact=True).first).to_be_visible(timeout=15000)
                        page.wait_for_timeout(1000)
                        assert native.read_calls(log)==observed,'Renaming/reopening/reconciling dispatched a model request'
                        assert 'UNRELATED-CLOADER' not in json.dumps(retained)
                    finally:ctx.close()
                assert db_snapshot(db)==before
                assert foreign=={p:hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in foreign}
                native.verify_official_user_messages(base,old['attest'])
                assert native.read_calls(log)==observed
                print('PASS: renamed installed package owns the native module, same panel/owner route/data directory, exactly preserves every card field/version/log/check/session/uncertain UUID, real linked conversation opens, unrelated ledger untouched and zero automatic dispatch.',flush=True)
            finally:browser.close()

if __name__=='__main__':
    if len(sys.argv)!=3:raise SystemExit(__doc__)
    run(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
