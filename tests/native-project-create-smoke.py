"""Real RC1/RC2 official DSH Workspace Picker from new task editor.

  CHROMIUM_PATH=/path/to/chromium DSH_TEST_CLI=/path/to/dsh/lib/bin.js \
      python tests/native-project-create-smoke.py /path/to/dsh-taskboard.tgz

Uses only the official native menu/directory browser/Workspace adoption. The
chosen folders exist in a disposable test tree; no external models, no user
configuration, no browser-side fake project or simulated Host mutation.
"""
import os,sys,socket,tempfile,json,uuid,re
from pathlib import Path
from importlib.util import spec_from_file_location,module_from_spec
from playwright.sync_api import sync_playwright,expect
sys.dont_write_bytecode=True
HERE=Path(__file__).resolve().parent
spec=spec_from_file_location('deletion',HERE/'native-deletion-smoke.py');d=module_from_spec(spec);spec.loader.exec_module(d)
n=d.native;u=d.util


def workspaces(page):return {w['id']:w for w in n.state(page)['workspaces']}


def draft_fields(board):
    return {'title':board.locator('#title').input_value(),'prompt':board.locator('#execution-prompt').input_value(),
            'model':board.locator('#model').input_value(),'reasoning':board.locator('#reasoning').input_value(),
            'checks':board.locator('#checklist input[type=text]').evaluate_all('els=>els.map(e=>e.value)')}


def open_picker(page,board,existing=True):
    expect(board.locator('#editor')).to_be_visible();expect(board.locator('#new-project')).to_be_enabled()
    board.locator('#new-project').click()
    if existing:
        # The official workspace.picker Factory lists existing Workspaces and
        # its own Add Workspace item. Never click DSH sidebar creation, which
        # could navigate to a new Session and discard the board draft.
        add=page.get_by_role('menuitem',name=re.compile('添加工作区|新建工作区|添加项目'))
        if not add.count():add=page.get_by_text(re.compile('^添加工作区(?:…|\\.\\.\\.)?$')).last
        expect(add).to_be_visible(timeout=15000);add.click()
    edit=page.get_by_role('button',name='编辑路径',exact=True)
    expect(edit).to_be_visible(timeout=18000)
    return edit


def type_directory(page,edit,path):
    edit.click();field=page.get_by_role('textbox',name='编辑路径',exact=True)
    expect(field).to_be_visible();field.fill(str(path));field.press('Enter')


def choose_directory(page,path,edit):
    type_directory(page,edit,path)
    choose=page.get_by_role('button',name='打开',exact=True)
    expect(choose).to_be_enabled(timeout=15000);choose.click()


def dismiss_directory(page):
    cancel=page.get_by_role('dialog').get_by_role('button',name='取消',exact=True)
    if cancel.count():cancel.last.click()
    else:page.keyboard.press('Escape')
    expect(page.get_by_role('button',name='编辑路径',exact=True)).not_to_be_visible(timeout=15000)


def assert_protected(page,board,original,projects,sessions,log,chosen):
    expect(board.locator('#editor')).to_be_visible()
    assert draft_fields(board)==original
    assert board.locator('#workspace').input_value()==chosen
    assert workspaces(page)==projects
    assert set(d.official_sessions(page))==sessions
    assert not n.read_calls(log),'Project picking performed an unauthorized model call'


def accept(browser,origin,login,base,log):
    ctx,page,board=d.open_board(browser,origin,login)
    try:
        initial=workspaces(page);assert initial
        old=next(iter(initial))
        # Explicit fixture-only blank native Session so the project switch
        # proves that a selected session from an earlier project is cleared.
        sid=d.rpc(page,'session/create',{'workspaceId':old,'sessionId':str(uuid.uuid4())})['sessionId']
        d.wait_for(page,lambda:d.exists(page,sid),'existing native blank session')
        sessions=set(d.official_sessions(page))
        new_folder=base/'Existing project B';new_folder.mkdir()
        nonexistent=base/'Must NOT be created silently'
        before=set(new_folder.iterdir())
        board.locator('#new').click();expect(board.locator('#new-project')).to_be_visible()
        if board.locator('#workspace').input_value()!=old:board.locator('#workspace').select_option(old)
        board.locator('#title').fill('Preserve this task title')
        board.locator('#execution-prompt').fill('  Keep exact Prompt text\nincluding line breaks.  ')
        for text in ('first checklist row','second checklist row'):
            board.locator('#add-check').click();board.locator('#checklist input[type=text]').last.fill(text)
        board.locator('#model').select_option(json.dumps([n.provider,'fixture-success'],separators=(',',':')),timeout=15000)
        board.locator('#reasoning').select_option('fixture-deep')
        board.locator('#session').select_option(sid)
        original=draft_fields(board)
        # Actual official picker menu and directory cancellation. No mutation.
        edit=open_picker(page,board);dismiss_directory(page)
        assert_protected(page,board,original,initial,sessions,log,old)
        assert board.locator('#session').input_value()==sid
        print('PASS: new task opens official Workspace picker, cancel preserves exact title/Prompt/checklist/model/reasoning/project/session; no writes or model requests.',flush=True)
        edit=open_picker(page,board)
        type_directory(page,edit,nonexistent)
        # Official route rejects/does not list nonexistent folder. It must
        # not silently create it; operator may back out of the picker.
        page.wait_for_timeout(500)
        assert not nonexistent.exists() and workspaces(page)==initial
        dismiss_directory(page)
        assert_protected(page,board,original,initial,sessions,log,old)
        print('PASS: invalid absolute path cannot silently create a folder or workspace; cancel retains draft.',flush=True)
        edit=open_picker(page,board);choose_directory(page,new_folder,edit)
        new=d.wait_for(page,lambda:next((wid for wid in workspaces(page) if wid not in initial),None),'real DSH adopted existing folder')
        assert len(workspaces(page))==len(initial)+1
        expect(board.locator('#workspace')).to_have_value(new,timeout=20000)
        assert draft_fields(board)==original
        assert board.locator('#session').input_value()==''
        assert set(d.official_sessions(page))==sessions and not n.read_calls(log)
        assert set(new_folder.iterdir())==before and not (new_folder/'.git').exists()
        print('PASS: actual official directory adoption creates one authoritative DSH Workspace and auto-selects it in the same open task draft; old-project Session cleared, all other fields retained, no session/model or folder files created.',flush=True)
        projects=workspaces(page)
        edit=open_picker(page,board);choose_directory(page,new_folder,edit)
        expect(page.get_by_role('button',name='编辑路径',exact=True)).not_to_be_visible(timeout=15000)
        expect(board.locator('#workspace')).to_have_value(new,timeout=15000)
        page.wait_for_timeout(300)
        assert_protected(page,board,original,projects,sessions,log,new)
        print('PASS: duplicate directory follows official reuse, no duplicate Workspace, no task draft loss.',flush=True)
        with page.expect_request(lambda r:r.method=='POST' and r.url.split('?')[0].endswith('/studio-taskboard-api/cards')) as sent:
            board.locator('#save').click()
        payload=sent.value.post_data_json;assert payload['title']==original['title'] and payload['executionPrompt']==original['prompt']
        assert payload['checklist']==[{'text':text,'done':False} for text in original['checks']]
        assert payload['modelSelection']['reasoningEffort']=='fixture-deep' and payload['sessionId'] is None
        expect(board.locator('#editor')).not_to_be_visible(timeout=15000)
        card=n.card_of(page,original['title']);assert card['workspaceId']==new and card['execution'] is None and card['status']=='todo'
        assert not n.read_calls(log) and set(d.official_sessions(page))==sessions
        n.detail(board,card['title']);board.locator('#detail-edit').click();expect(board.locator('#editor')).to_be_visible()
        expect(board.locator('#new-project')).not_to_be_visible();expect(board.locator('#workspace')).to_be_disabled()
        print('PASS: explicitly creating task writes only to selected official Workspace, leaves model idle; existing task edit has no new-project action.',flush=True)
        return new,card,sessions
    finally:ctx.close()


def run(tgz):
    cli=u.executable();pkgs=Path(cli[-1]).resolve().parents[3]/'@deepseek-ai'
    with tempfile.TemporaryDirectory(prefix='dsh-native-project-create-') as tmp:
        base=Path(tmp);ws=base/'workspace';ws.mkdir();env=u.isolated_env(base);log=base/'calls.jsonl'
        env.update({'STUDIO_TEST_CALL_LOG':str(log),'STUDIO_TEST_LLM_MODULE':str(pkgs/'dsh-llm/lib/index.js')})
        patch=base/'test-only.patch.yml';patch.write_text('- id: llm-pi-ai\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- id: llm-deepseek-account\n  disabled: true\n- id: session-title-llm\n  disabled: true\n- id: agent-default-model\n  config:\n    provider: studio-local-fixture\n    model: fixture-success\n    reasoningEffort: fixture-quick\n- insert:\n    - id: test-native-project-fixture\n      name: '+json.dumps(str(n.fixture))+'\n')
        u.cli_cmd(cli,ws,env,'--profile',u.PROFILE,'--from-default-profile','web','--help')
        u.cli_cmd(cli,ws,env,'plugin','--profile',u.PROFILE,'add',str(tgz))
        with socket.socket() as sock:sock.bind((u.LOOP,0));port=sock.getsockname()[1]
        origin=f'http://{u.LOOP}:{port}'
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or None,args=['--no-proxy-server','--disable-background-networking','--no-sandbox','--disable-dev-shm-usage'])
            try:
                with n.boot(cli,ws,env,base,port,patch) as login:accept(browser,origin,login,base,log)
            finally:browser.close()
if __name__=='__main__':run(Path(sys.argv[1]).resolve())
