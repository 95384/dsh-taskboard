"""Optional isolated UI acceptance: install Playwright + Chromium separately.
DSH_TEST_CHROMIUM=/path/to/chromium python tests/frontend-ui-smoke.py
Mock DSH bridge and API only: no model requests, credentials or user profiles.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlparse
import json
from playwright.sync_api import expect, sync_playwright


class Static(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self'; "
                         "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()


def run(top,url):
    projects={"A":"甲项目","B":"乙项目"}
    state={"A":[],"B":[],"O":[]}
    sessions={"A":"a-session","B":"b-session"}
    writes=[]; executions=[]; errors=[]; opens=[]
    top.on("pageerror",lambda exc: errors.append(str(exc)))
    def card(wid,cid,**values):
        return {"id":cid,"workspaceId":wid,"workspaceTitle":projects.get(wid,"已移除项目"),
                "workspaceAvailable":wid in projects,"version":1,"status":"todo","priority":"normal",
                "description":"","checklist":[],"sessionId":None,"execution":None,"modelSelection":None,
                "updatedAt":"2025-01-01T00:00:00Z","history":[{"at":"2025-01-01T00:00:00Z","text":"创建任务"}],**values}
    state["B"].append(card("B","old-b",title="乙的旧任务",sessionId="b-session"))
    state["O"].append(card("O","orphan",title="孤立任务",status="done",sessionId="missing"))

    def api(route):
        req=route.request;u=urlparse(req.url);m=req.method
        if m=="GET":
            assert u.path=="/studio-taskboard-api/state" and not u.query
            result={"workspace":"","workspaces":[{"id":k,"title":v} for k,v in projects.items()],
                    "cards":[c for rows in state.values() for c in rows],
                    "sessions":[{"id":sessions[k],"workspaceId":k,"title":v+"会话"} for k,v in projects.items()]}
        else:
            wid=parse_qs(u.query)["workspace"][0]
            assert wid in projects and req.headers["x-board-request"]=="local"
            body=req.post_data_json;assert "workspaceId" not in body
            if body.get("sessionId"): assert body["sessionId"]==sessions[wid]
            writes.append((wid,m,body))
            rows=state[wid]
            if m=="POST":
                assert body.get("status","todo")=="todo"
                result=card(wid,"new-"+wid+"-"+str(len(rows)),**body);rows.append(result)
            else:
                cid=u.path.rsplit("/",1)[-1]; idx=next(i for i,c in enumerate(rows) if c["id"]==cid)
                c=rows[idx]
                if body["version"]!=c["version"]:
                    route.fulfill(status=409,json={"error":"任务已更新。请刷新后再试。"});return
                if m=="PATCH":
                    assert not (c["status"]=="todo" and body.get("status")=="doing"), "Start must use bridge, not status patch"
                    result={**c,**body,"version":c["version"]+1};rows[idx]=result
                else:
                    assert m=="DELETE";rows.pop(idx);result={}
        route.fulfill(status=200,json=result)

    def bridge(msg):
        kind=msg["type"]
        if kind=="board-models-request":
            return {"type":"board-models","groups":[{"id":"fixture-provider","title":"Fixture provider","models":[
                {"id":"thinker","title":"Fixture model","reasoning":{"levels":[{"effort":"medium","label":"Medium"},{"effort":"high","label":"High"}],"defaultEffort":"medium"}},
                {"id":"simple","title":"No reasoning fixture"}]}],"defaultSelection":{"provider":"fixture-provider","model":"simple"}}
        if kind=="board-execute":
            wid=msg["workspaceId"]; c=next(c for c in state[wid] if c["id"]==msg["cardId"]);assert c["version"]==msg["version"]
            phase=(c.get("execution") or {}).get("phase")
            assert bool(msg.get("retry"))==(phase in ("failed","canceled"))
            assert bool(msg.get("resume"))==(phase in ("preparing","uncertain"))
            executions.append(dict(msg)); c.update(status="doing",sessionId=sessions[wid],version=c["version"]+1,
                execution={"id":"attempt-"+str(len(executions)),"phase":"running"})
            return {"type":"board-execution","workspaceId":wid,"cardId":c["id"],"phase":"done"}
        if kind=="board-open-session":
            assert msg["id"]==sessions[msg["workspaceId"]]; opens.append(msg);return None
        raise AssertionError("Unexpected native bridge message: "+kind)

    top.expose_function("fixtureBridge",bridge)
    shell="""<!doctype html><iframe title='board' src='/index.html?workspace=B' style='width:100%;height:95vh;border:0'></iframe><script>
    window.addEventListener('message',async e=>{
      if(e.origin!==location.origin||e.source!==document.querySelector('iframe').contentWindow)return;
      if(e.data.type==='board-execute')e.source.postMessage({type:'board-execution',workspaceId:e.data.workspaceId,cardId:e.data.cardId,phase:'busy'},e.origin);
      const r=await window.fixtureBridge(e.data);if(r)e.source.postMessage(r,e.origin);
    });
    </script>"""
    top.route("**/fixture-shell",lambda r:r.fulfill(status=200,content_type="text/html",body=shell))
    top.route("**/studio-taskboard-api/**",api)
    top.goto(url+"/fixture-shell")
    expect(top.frame_locator("iframe").locator("#new")).to_be_enabled()
    page=next(f for f in top.frames if "/index.html" in f.url)
    q=page.locator
    expect(q(".lane")).to_have_count(4);expect(q(".card")).to_have_count(2)
    expect(q("#project-count")).to_contain_text("全部项目")
    assert q(".intro").count()==0 and q("#summary").count()==0
    assert q(".foot").inner_text().startswith("已同步")
    assert q(".filters #new").count()==1 and q(".filters #refresh").count()==1
    boxes=[q(x).bounding_box() for x in ("#search","#priority-filter","#new","#refresh")]
    assert max(b["y"] for b in boxes)-min(b["y"] for b in boxes)<8, boxes
    assert boxes[2]["x"] < boxes[3]["x"]
    assert q("#lanes").bounding_box()["y"] < 140, "Removed hero must not leave excess blank space"
    expect(q("#app select#workspace")).to_have_count(0)
    page.click("#new");expect(q("#workspace")).to_have_value("");expect(q("#save")).to_be_disabled()
    page.select_option("#workspace","B");page.select_option("#session","b-session")
    page.select_option("#workspace","A");expect(q("#session")).to_have_value("")
    assert q("#session option").evaluate_all("(opts)=>opts.map(o=>o.value)")==["","a-session"]
    page.fill("#title","<img onerror=test> 甲任务");page.fill("#description","说明");page.fill("#execution-prompt","执行原文\n\n第二段  ");page.select_option("#priority","high")
    wanted=json.dumps(["fixture-provider","thinker"],separators=(",",":"))
    simple=json.dumps(["fixture-provider","simple"],separators=(",",":"))
    page.select_option("#model",wanted);expect(q("#effort-field")).to_be_visible();page.select_option("#reasoning","high")
    page.select_option("#model",simple);expect(q("#effort-field")).to_be_hidden()
    page.select_option("#model",wanted);expect(q("#reasoning")).to_have_value("");page.select_option("#reasoning","high")
    page.click("#add-check");q(".check-row input[type=text]").fill("核对成果");page.click("#save")
    a=q(".card[data-workspace=A]"); b=q(".card[data-id=old-b]")
    expect(a.locator(".card-title")).to_have_text("<img onerror=test> 甲任务")
    expect(a.locator(".card-project")).to_have_text("甲项目"); assert not a.locator("img").count()
    assert writes[-1][2]["executionPrompt"]=="执行原文\n\n第二段  "
    assert writes[-1][2]["modelSelection"]=={"provider":"fixture-provider","model":"thinker","reasoningEffort":"high"}
    assert executions==[], "Saving a new todo must not execute"

    a.locator(".execute-action").click();expect(a.locator(".execution-badge")).to_have_text("执行中")
    assert len(executions)==1 and executions[0]["workspaceId"]=="A" and len(writes)==1
    assert a.get_attribute("draggable")=="false"
    a.locator(".card-title").click()
    expect(q("#execution-prompt")).to_have_value("执行原文\n\n第二段  ")
    for name in ("#title","#description","#execution-prompt","#model","#reasoning","#status","#session","#add-check","#delete"):
        expect(q(name)).to_be_disabled()
    page.click("#cancel")
    # Host ends a matched execution; approval remains strictly manual.
    state["A"][0].update(status="review",version=state["A"][0]["version"]+1)
    state["A"][0]["execution"]["phase"]="finished" # read-only poll will refresh
    expect(q("[data-status=review] .card[data-workspace=A]")).to_have_count(1,timeout=8000)
    a.get_by_role("button",name="人工验收：<img onerror=test> 甲任务").click()
    expect(q("#form-error")).to_contain_text("未核对");q(".check-row input[type=checkbox]").check();page.click("#save")
    a.get_by_role("button",name="人工验收：<img onerror=test> 甲任务").click();page.click("#confirm-yes")
    expect(q("[data-status=done] .card[data-workspace=A]")).to_have_count(1)
    a.locator(".card-title").click();expect(q("#title")).to_be_disabled()
    page.select_option("#status","doing");page.click("#save")
    expect(a.locator(".execute-action")).to_have_text("开始返工")
    assert len(executions)==1, "Manual reopen must not dispatch"

    # Drag an unrelated pending task into doing, and explicitly retry/verify.
    b.drag_to(q("[data-status=doing]"));expect(b.locator(".execution-badge")).to_have_text("执行中")
    assert len(executions)==2 and executions[-1]["workspaceId"]=="B"
    state["B"][0]["execution"]["phase"]="failed";state["B"][0]["version"]+=1;page.click("#refresh")
    expect(b.locator(".execution-badge")).to_have_text("执行失败");assert len(executions)==2
    b.locator(".execute-action").click();expect(b.locator(".execution-badge")).to_have_text("执行中")
    assert len(executions)==3 and executions[-1]["retry"]
    state["B"][0]["execution"]["phase"]="uncertain";state["B"][0]["version"]+=1;page.click("#refresh")
    expect(b.locator(".execution-badge")).to_have_text("需要核验")
    b.locator(".execute-action").click();expect(b.locator(".execution-badge")).to_have_text("执行中")
    assert len(executions)==4 and executions[-1]["resume"] and not executions[-1].get("retry")
    b.locator(".session-link").click();top.wait_for_function("()=>true")
    # Detail status change persists edits first, then starts exact new version.
    page.click("#new");page.select_option("#workspace","B");page.fill("#title","详情开始");page.click("#save")
    detail=page.get_by_role("button",name="详情开始",exact=True);expect(detail).to_be_visible();assert len(executions)==4
    detail.click();expect(q("#execution-prompt")).to_have_value("");page.fill("#execution-prompt","更新的 Prompt\n保持换行");page.select_option("#model",wanted);page.select_option("#reasoning","medium");page.select_option("#status","doing");page.click("#save")
    tile=detail.locator("xpath=ancestor::article");expect(tile.locator(".execution-badge")).to_have_text("执行中")
    assert len(executions)==5 and executions[-1]["version"]==2
    assert writes[-1][1]=="PATCH" and "status" not in writes[-1][2]
    assert writes[-1][2]["modelSelection"]["reasoningEffort"]=="medium"
    assert writes[-1][2]["executionPrompt"]=="更新的 Prompt\n保持换行"

    page.select_option("#priority-filter","low");expect(q(".card")).to_have_count(0);page.click("#reset")
    page.fill("#search","乙");expect(q(".card")).to_have_count(1);page.click("#reset")
    expect(q(".card")).to_have_count(4)
    top.set_viewport_size({"width":360,"height":740})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    for control in ("#search","#priority-filter","#new","#refresh","#sync-indicator"):
        expect(q(control)).to_be_visible()
    orphan=q(".card[data-workspace=O]"); assert not orphan.locator(".quick").count()
    orphan.locator(".card-title").click();expect(q("#project-unavailable")).to_be_visible();expect(q("#title")).to_be_disabled()
    for name in ("#save","#delete","#open-session","#compose-section"):expect(q(name)).to_be_hidden()
    page.click("#cancel")
    a.locator(".card-title").click();page.fill("#execution-prompt","待复制的修改");state["A"][0]["version"]+=1;page.click("#save")
    expect(q("#form-error")).to_contain_text("重新打开");expect(q("#execution-prompt")).to_have_value("待复制的修改")
    page.click("#cancel");page.click("#confirm-yes")
    a.locator(".card-title").click();page.click("#delete");page.click("#confirm-yes");expect(a).to_have_count(0)
    projects.pop("A");page.click("#refresh");expect(q("#project-count")).to_contain_text("1 个可用")
    page.click("#new");expect(q("#workspace")).to_have_value("B");expect(q("#workspace")).to_be_disabled();page.click("#cancel")
    assert len(executions)==5 and not errors, errors
    print(f"PASS: global board, exact execution Prompt field, model and reasoning, explicit start click/drop/detail, retry/resume, review, scoped sessions, conflict and mobile. {len(writes)} writes, {len(executions)} simulated dispatches (no models).")


if __name__=="__main__":
    directory=Path(__file__).resolve().parents[1]/"public"
    with ThreadingHTTPServer(("127.0.0.1",0),partial(Static,directory=str(directory))) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(headless=True,executable_path=environ.get("DSH_TEST_CHROMIUM") or None,
                    args=["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"])
                try:
                    page=browser.new_page(viewport={"width":1200,"height":740});page.set_default_timeout(8000)
                    run(page,f"http://127.0.0.1:{server.server_port}")
                finally:browser.close()
        finally:server.shutdown()
