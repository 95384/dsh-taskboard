"""Optional isolated UI acceptance: install Playwright + Chromium separately.
DSH_TEST_CHROMIUM=/path/to/chromium python tests/frontend-ui-smoke.py
Mock DSH bridge and API only: no model requests, credentials or user profiles.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Thread
import struct
import zlib
from urllib.parse import parse_qs, urlparse
import json
import time
import hashlib
import re
from playwright.sync_api import expect, sync_playwright


class Static(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; "
                         "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()


def run(top,url):
    projects={"A":"甲项目","B":"乙项目"}
    state={"A":[],"B":[],"O":[]}
    sessions={"A":"a-session","B":"b-session"}
    writes=[]; executions=[]; reworks=[]; errors=[]; opens=[]; failure={"rework":None,"bridge":None,"checklist":None,"state":None,"delete":None};bridge_errors=[];reads=[0]
    usage_fields={"reportedCalls":1,"missingCalls":0,"incompleteCalls":0,"cacheReadIncomplete":0,"cacheWriteIncomplete":0,"unclassifiedCacheTokens":0}
    usage_day={**usage_fields,"totalTokens":163,"inputTokens":133,"outputTokens":30,"uncachedInputTokens":70,"cacheReadTokens":60,"cacheWriteTokens":3}
    usage_total={**usage_fields,"totalTokens":34567,"inputTokens":30567,"outputTokens":4000,"uncachedInputTokens":30000,"cacheReadTokens":560,"cacheWriteTokens":7}
    usage={"scope":"retained-profile-sessions","status":"ready","today":usage_day.copy(),"total":usage_total.copy(),
           "day":"2026-12-31","timezone":"Asia/Shanghai","sessions":{"total":3,"scanned":3,"unavailable":0}}
    usage_reads=[];usage_down=[False];analytics_reads=[];analytics_down=[False];analytics_hold=[False];analytics_held=[]
    handoff_pages={};handoff_hold=set();handoff_held=[];handoff_reads=[];handoff_images=[];handoff_opens=[];present_opens=[];asset_held=[]
    RASTER="a"*32;MARKDOWN_RASTER="b"*32;FILE_ID="c"*32;BAD_RASTER="d"*32;UNKNOWN_FILE="e"*32
    def png():
        def chunk(name,data):return struct.pack(">I",len(data))+name+data+struct.pack(">I",zlib.crc32(name+data)&0xffffffff)
        w,h=240,120
        scan=b"".join(b"\x00"+bytes((43,95,167))*w for _ in range(h))
        return b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",w,h,8,2,0,0,0))+chunk(b"IDAT",zlib.compress(scan))+chunk(b"IEND",b"")
    image_fixture=png()
    keys=("systemPrompt","toolDefinitions","userMessage","injectedContent","skillInjection","toolCall","modelReasoning","modelReply","unattributed")
    def analytics_period(total,day=False):
        sample=[11,12,13,14,15,16,17,18]
        if not day: sample=[n*100 for n in sample]
        composition=dict(zip(keys,sample+[total-sum(sample)]))
        active=(48*60+16)*1000 if day else (109*3600+49*60)*1000
        return {"composition":composition,"compositionEstimated":True,"compositionPartial":False,
            "coverage":{"covered":3,"expected":3},"countsPartial":False,
            "timing":{"modelWait":active-9000,"modelReasoning":2000,"modelReply":1500,"toolArguments":500,
                "toolExecution":3000,"other":2000,"activeMs":active,"outputTokens":300,"outputMs":2000,"partial":False,
                "counts":{"modelCalls":9,"timedModelCalls":8,"reasoningBlocks":3,"replyBlocks":4,"argumentBlocks":2,"timedToolCalls":5}},
            "projects":[{"id":"a","name":"甲项目","sessions":2,"tokens":total-3,"status":"ready"},
                        {"id":"b","name":"<img onerror=BAD> 乙项目","sessions":1,"tokens":3,"status":"ready"}],
            "skills":[{"name":"code-review","count":2}],"tools":[{"name":"read","count":4},{"name":"shell","count":2}],
            "commands":[{"name":"git","count":2},{"name":"python3","count":1},{"name":"other","count":8}]}
    analytics={"status":"ready","periods":{"today":analytics_period(163,True),"total":analytics_period(34567)},
        "days":[{"day":"2026-03-01","tokens":0,"status":"ready"}]+
        [{"day":"2026-03-%02d"%day,"tokens":10*(day-1),"status":"ready"} for day in range(2,10)]+
        [{"day":"2026-03-10","tokens":123,"status":"partial"},{"day":"2026-03-11","tokens":None,"status":"unknown"},
         {"day":"2026-12-31","tokens":163,"status":"ready"},{"day":"2026-10-11","tokens":1000000000,"status":"ready"},
         {"day":"2026-04-01","tokens":123,"status":"ready"},{"day":"2026-04-02","tokens":0,"status":"partial"},
         {"day":"2026-04-03","tokens":None,"status":"partial"}]+
        [{"day":"2026-04-%02d"%(i+4),"tokens":5+i,"status":"partial"} for i in range(5)]}

    top.on("pageerror",lambda exc: errors.append(str(exc)))
    def card(wid,cid,**values):
        return {"id":cid,"workspaceId":wid,"workspaceTitle":projects.get(wid,"已移除项目"),
                "workspaceAvailable":wid in projects,"version":1,"status":"todo","priority":"normal",
                "description":"","checklist":[],"sessionId":None,"execution":None,"modelSelection":None,
                "intervention":{"mode":"auto","note":""},"comments":[],"handoffs":[],
                "updatedAt":"2025-01-01T00:00:00Z","history":[{"at":"2025-01-01T00:00:00Z","text":"创建任务"}],**values}
    legacy_description="只保存在历史数据库中的旧描述，不应显示或搜索"
    state["B"].append(card("B","old-b",title="乙的旧任务",sessionId="b-session",description=legacy_description,priority="high",checklist=[{"text":"旧已核对","done":True},{"text":"旧未核对","done":False}]))
    state["O"].append(card("O","orphan",title="孤立任务",status="done",sessionId="missing"))

    def session_row(k,title):
        sid=sessions[k]; owners=[c for c in state[k] if c["sessionId"]==sid]
        return {"id":sid,"workspaceId":k,"title":title+"会话","boundCount":len(owners),
                "boundCardId":owners[0]["id"] if len(owners)==1 else None,
                "boundCardTitle":owners[0]["title"] if len(owners)==1 else None,
                "sessionShared":len(owners)>1}

    def api(route):
        req=route.request;u=urlparse(req.url);m=req.method
        if u.path.endswith("/handoffs") and m=="GET":
            query=parse_qs(u.query);cid=u.path.split("/")[-2];cursor=int(query["cursor"][0])
            expected=next((c["workspaceId"] for items in state.values() for c in items if c["id"]==cid),None)
            assert req.headers.get("x-board-handoff")=="local"
            if expected is None:route.fulfill(status=404,json={"error":"card unavailable"});return
            assert query["workspace"]==[expected]
            handoff_reads.append((cid,cursor))
            rows=handoff_pages.get(cid)
            if rows is None:result={"snapshot":"0"*64,"throughSeq":0,"rows":[],"coveredTurns":[],"nextCursor":None,"partial":False}
            else:
                result=rows[cursor]
                if cursor:assert query["snapshot"]==[result["snapshot"]] and query["throughSeq"]==[str(result["throughSeq"])]
            if (cid,cursor) in handoff_hold:handoff_held.append((route,result));return
            route.fulfill(json=result);return
        if u.path.endswith("/handoff-image") and m=="GET":
            query=parse_qs(u.query);cid=u.path.split("/")[-2];rid=query["resource"][0]
            assert query["workspace"]==["A"] and req.headers.get("x-board-handoff")=="local" and re.fullmatch("[a-f0-9]{32}",rid)
            handoff_images.append((cid,rid))
            if cid=="rich-limits":asset_held.append(route);return
            if rid in (RASTER,MARKDOWN_RASTER):route.fulfill(status=200,body=image_fixture,content_type="image/png")
            else:route.fulfill(status=200,body=b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',content_type="image/svg+xml")
            return
        if u.path.endswith("/handoff-open") and m=="POST":
            cid=u.path.split("/")[-2];query=parse_qs(u.query);body=req.post_data_json
            assert req.headers.get("x-board-request")=="local" and query["workspace"]==["A"] and set(body)=={"resourceId"}
            handoff_opens.append((cid,body["resourceId"]))
            if body["resourceId"]==FILE_ID:route.fulfill(json={"kind":"presented","sessionId":"a-session","seq":22,"index":0})
            else:route.fulfill(json={"kind":"original"})
            return
        if m=="GET":
            if u.path.endswith("/analytics"):
                assert not u.query and req.headers.get("x-board-analytics")=="local"
                analytics_reads.append(time.monotonic())
                if analytics_hold[0]:analytics_held.append(route);return
                if analytics_down[0]: route.fulfill(status=503,json={"error":"analysis temporarily unavailable"});return
                route.fulfill(json={**usage,"analytics":analytics});return
            if u.path.endswith("/usage"):
                assert not u.query and req.method=="GET"
                usage_reads.append(time.monotonic())
                if usage_down[0]: route.fulfill(status=404,json={"error":"usage temporarily missing"});return
                route.fulfill(json=usage);return
            if u.path.endswith("/watch"):
                # The fixture intentionally omits streaming transport to verify
                # the periodic conditional GET fallback independently.
                route.fulfill(status=404,json={"error":"fixture polling only"});return
            if u.path.endswith("/detail"):
                wid=parse_qs(u.query)["workspace"][0]; cid=u.path.split("/")[-2]
                result=next(c for c in state[wid] if c["id"]==cid)
            else:
                assert u.path=="/studio-taskboard-api/state" and set(parse_qs(u.query))<={"known"}
                reads[0]+=1
                if failure["state"]=="block":
                    route.abort();return
                if failure["state"]=="once":
                    failure["state"]=None;route.abort();return
                result={"workspace":"","workspaces":[{"id":k,"title":v} for k,v in projects.items()],
                        "cards":[c for rows in state.values() for c in rows],
                        "sessions":[session_row(k,v) for k,v in projects.items() if k in sessions]}
                revision=hashlib.sha256(json.dumps(result,sort_keys=True).encode()).hexdigest()
                result={"unchanged":True,"revision":revision} if parse_qs(u.query).get("known")==[revision] else {**result,"revision":revision}
        else:
            wid=parse_qs(u.query)["workspace"][0]
            assert wid in projects and req.headers["x-board-request"]=="local"
            body=req.post_data_json;assert "workspaceId" not in body and "description" not in body and "priority" not in body
            if body.get("sessionId"): assert body["sessionId"]==sessions[wid]
            writes.append((wid,m,body))
            rows=state[wid]
            action=u.path.split("/")[-1]
            if m=="POST" and action=="cards":
                assert body.get("status","todo")=="todo"
                result=card(wid,"new-"+wid+"-"+str(len(rows)),**body);rows.append(result)
            else:
                cid=u.path.split("/")[-2] if action in ("intervention","comments","cancel","rework") else action
                idx=next(i for i,c in enumerate(rows) if c["id"]==cid)
                c=rows[idx]
                # Deterministic stale-write races: external mutation arrives
                # after the rendered snapshot, immediately before the request.
                if m=="PATCH" and set(body)=={"version","checklist"} and failure["checklist"]=="stale":
                    c["version"]+=1;failure["checklist"]=None
                if m=="POST" and action=="rework" and failure["rework"]=="stale":
                    c["version"]+=1;failure["rework"]=None
                if m=="DELETE" and failure["delete"]=="stale":
                    c["version"]+=1;failure["delete"]=None
                if body["version"]!=c["version"]:
                    route.fulfill(status=409,json={"error":"任务已更新。请刷新后再试。"});return
                if m=="POST":
                    if action=="rework":
                        assert set(body)=={"version","feedback"} and body["feedback"].strip()
                        assert c["sessionId"] and (c["status"]=="review" or c["status"] in ("todo","doing") and c["execution"]["phase"]=="finished")
                        if failure["rework"]=="before":
                            failure["rework"]=None;route.abort();return
                        aid="rework-"+str(len(reworks)+1); reworks.append(dict(body))
                        c["comments"].append({"id":aid,"at":"2025-01-01T00:00:0"+str(3+len(reworks))+"Z","kind":"rework","attemptId":aid,"text":body["feedback"]})
                        c.update(status="doing",execution={"id":aid,"phase":"running","sessionId":c["sessionId"]})
                        c["version"]+=1;result=c
                        if failure["rework"]=="after":
                            failure["rework"]=None;route.abort();return
                    else:
                        assert action=="cancel", "No manual intervention or generic comment API in v106"
                        assert c["execution"]["phase"] in ("running","waiting","submitted","uncertain")
                        c["version"]+=1;result=c
                elif m=="PATCH":
                    assert not (c["status"] in ("todo","review") and body.get("status")=="doing"), "Start/rework must not PATCH status"
                    if c["status"]=="done" and "status" in body:
                        assert body["status"]=="todo" and set(body)=={"version","status"}, "Reopen must be passive done→todo"
                    is_check=set(body)=={"version","checklist"} and [i["text"] for i in body["checklist"]]==[i["text"] for i in c["checklist"]]
                    if is_check:
                        assert c["status"]=="review" and [i["text"] for i in body["checklist"]]==[i["text"] for i in c["checklist"]]
                        if failure["checklist"]=="before":
                            failure["checklist"]=None;route.abort();return
                    result={**c,**body,"version":c["version"]+1};rows[idx]=result
                    if is_check and failure["checklist"]=="get-fail":
                        failure["checklist"]=None;failure["state"]="block"
                else:
                    assert m=="DELETE" and set(body)=={"version"}, "Task deletion must never carry a session-delete request"
                    assert (c.get("execution") or {}).get("phase") not in ("preparing","submitted","running","waiting","uncertain")
                    fail=failure["delete"];failure["delete"]=None
                    if fail=="before": route.abort();return
                    # v118 never modifies the actual session registry, including
                    # a historical pending/uncertain deletion reservation.
                    rows.pop(idx);result={"deleted":True}
                    if fail=="after-get-block":failure["state"]="block";route.abort();return
        route.fulfill(status=200,json=result)

    def bridge(msg):
        kind=msg["type"]
        if kind=="board-theme-request":
            assert set(msg)=={"type"}
            return None  # Standalone fallback palette; native theme covered by native-theme-smoke.py.
        if kind=="board-models-request":
            return {"type":"board-models","groups":[{"id":"fixture-provider","title":"Fixture provider","models":[
                {"id":"thinker","title":"Fixture model","reasoning":{"levels":[{"effort":"medium","label":"Medium"},{"effort":"high","label":"High"}],"defaultEffort":"medium"}},
                {"id":"simple","title":"No reasoning fixture"}]}],"defaultSelection":{"provider":"fixture-provider","model":"simple"}}
        if kind=="board-execute":
            wid=msg["workspaceId"]; c=next(c for c in state[wid] if c["id"]==msg["cardId"]);assert c["version"]==msg["version"]
            if failure["bridge"]=="error":
                failure["bridge"]=None;bridge_errors.append(dict(msg))
                return {"type":"board-execution","workspaceId":wid,"cardId":c["id"],"phase":"error","error":"模拟启动失败，请重试"}
            phase=(c.get("execution") or {}).get("phase")
            assert bool(msg.get("retry"))==(phase in ("failed","canceled"))
            assert bool(msg.get("resume"))==(phase in ("preparing","uncertain"))
            executions.append(dict(msg)); c.update(status="doing",sessionId=sessions[wid],version=c["version"]+1,
                execution={"id":"attempt-"+str(len(executions)),"phase":"running","sessionId":sessions[wid]})
            return {"type":"board-execution","workspaceId":wid,"cardId":c["id"],"phase":"done"}
        if kind=="board-open-session":
            assert msg["id"]==sessions[msg["workspaceId"]]; opens.append(msg);return None
        # The real v124 Native Workspace picker bridge also consumes a
        # dismissal when any new-editor lifetime closes. Here this test
        # deliberately never opens the native picker; accept only its
        # harmless request-scoped cleanup, and leave real picking/creation
        # to native-project-create-smoke.py.
        if kind=="board-project-picker-dismiss":
            assert isinstance(msg.get("requestId"),str) and 0<len(msg["requestId"])<=128
            return None
        raise AssertionError("Unexpected native bridge message: "+kind)

    top.expose_function("fixtureBridge",bridge)
    shell="""<!doctype html><iframe title='board' src='/index.html?workspace=B' style='width:100%;height:95vh;border:0'></iframe><script>
    window.addEventListener('message',async e=>{
      if(e.origin!==location.origin||e.source!==document.querySelector('iframe').contentWindow)return;
      if(e.data.type==='board-execute')e.source.postMessage({type:'board-execution',workspaceId:e.data.workspaceId,cardId:e.data.cardId,phase:'busy'},e.origin);
      if(e.data.type==='board-execute')await new Promise(r=>setTimeout(r,500));
      const r=await window.fixtureBridge(e.data);if(r)e.source.postMessage(r,e.origin);
    });
    </script>"""
    top.route("**/fixture-shell",lambda r:r.fulfill(status=200,content_type="text/html",body=shell))
    top.route("**/studio-taskboard-api/**",api)
    def open_present(route):
        req=route.request;query=parse_qs(urlparse(req.url).query)
        assert req.method=="POST" and query=={"sessionId":["a-session"],"seq":["22"],"index":["0"],"action":["open"]}
        present_opens.append(query);route.fulfill(status=204)
    top.route("**/api/present.open**",open_present)
    top.goto(url+"/fixture-shell")
    expect(top.frame_locator("iframe").locator("#new")).to_be_enabled()
    page=next(f for f in top.frames if "/index.html" in f.url)
    q=page.locator
    def wait_poll(previous=None, timeout=12):
        target=(reads[0] if previous is None else previous)+1
        until=time.monotonic()+timeout
        while reads[0]<target and time.monotonic()<until: top.wait_for_timeout(60)
        assert reads[0]>=target,"Automatic state polling did not occur"
    def assert_full_height():
        geo=page.evaluate("""()=>{
          const l=document.querySelector('.lanes'), app=document.querySelector('.app');
          const lr=l.getBoundingClientRect(), ar=app.getBoundingClientRect();
          return {height:innerHeight, docHeight:document.documentElement.scrollHeight, docWidth:document.documentElement.scrollWidth,
            width:innerWidth, bottom:lr.bottom, top:lr.top, appBottom:ar.bottom, client:l.clientHeight,
            lanes:[...l.querySelectorAll('.lane')].map(n=>{const r=n.getBoundingClientRect();return [r.top,r.bottom,r.height]})};}""")
        assert geo["docHeight"]<=geo["height"]+1 and geo["docWidth"]<=geo["width"]+1,geo
        assert 0<=geo["height"]-geo["appBottom"]<=1 and 0<=geo["appBottom"]-geo["bottom"]<=15,geo
        assert max(r[2] for r in geo["lanes"])-min(r[2] for r in geo["lanes"])<=1,geo
        assert all(abs(r[0]-geo["top"])<=1 and abs(r[2]-geo["client"])<=1 for r in geo["lanes"]),geo
        assert geo["client"]>max(42,geo["height"]-180),geo
    def expand(tile):
        if tile.get_attribute("data-expanded")!="true":
            tile.locator(".card-title").click()
        expect(tile.locator(".card-title")).to_have_attribute("aria-expanded","true")
        expect(tile.locator(".card-body")).to_be_visible()
    def view_card(tile):
        expand(tile);tile.locator(".card-detail").click()
        expect(q("#detail")).to_be_visible();expect(q("#editor")).to_be_hidden()
        for selector in ("#status-title","#detail-stages","#detail-transition-actions","#detail-cancel-execution","#detail-state-evidence"):
            assert q(selector).count()==0
        assert q("#detail .detail-status").count()==1
        assert q("#detail .detail-kicker").all_text_contents()==["01 / 任务内容","02 / 协作记录"]
    def edit_card(title):
        view_card(title.locator("xpath=ancestor::article"))
        page.click("#detail-edit");expect(q("#editor")).to_be_visible()
        expect(q("#status")).to_be_disabled()
        assert not q("#compose,#compose-section,#edit-rework,#rework-edit-hint").count()
    def close_detail():
        page.click("#detail-close"); expect(q("#detail")).to_be_hidden()
    expect(q(".lane")).to_have_count(4);expect(q(".card")).to_have_count(2);expect(q(".card[data-expanded=false]")).to_have_count(2)
    expect(q("#project-count")).to_contain_text("全部项目")
    assert q(".intro").count()==0 and q("#summary").count()==0
    assert not q("#refresh,#sync-indicator,.foot").count()
    assert q(".filters #new").count()==1
    assert_full_height()
    # The detail-only official source is paged and authorization scoped. A
    # cached 12k suffix is not replaced until all pages of its snapshot arrive.
    def test_handoff_content():
        cid="rich-handoff";attempt="rich-attempt";stamp="2026-12-30T00:00:01Z"
        task=card("A",cid,title="官方原文与图片",status="review",sessionId="a-session",executionPrompt="读取交付",
            execution={"id":attempt,"sessionId":"a-session","turn":1,"phase":"finished"},
            handoffs=[{"attemptId":attempt,"sessionId":"a-session","turn":1,"at":stamp,"text":"旧版缓存仅此截取","truncated":True}],
            comments=[{"kind":"rework","at":"2026-12-29T23:59:59Z","text":"人工原始意见"}])
        state["A"].append(task)
        text1="## 首段原文\n\n"+"完整连续正文"*2400+"\n\n首段末尾不能丢"
        cut=12000
        text2="## 后续回复\n\n**加粗可见**\n\n![授权本机图](C:/project/safe.png)\n\n![不明外网图](https://example.invalid/unsafe.png)\n\n![未验证路径](file:///C:/secret.png)\n\n[授权交付文件](C:/project/a.txt)\n\n[打开同图的交付项](C:/project/safe.png)\n\n完整最终结尾"
        def row(seq,kind="text",blockIndex=0,**props):
            return dict(kind=kind,role="assistant",turn=1,seq=seq,blockIndex=blockIndex,at=stamp,attemptId=attempt,**props)
        def page_of(rows,nxt,snapshot="1"*64,through=25,cover=[1],partial=False):
            return dict(snapshot=snapshot,throughSeq=through,rows=rows,coveredTurns=cover,nextCursor=nxt,partial=partial)
        # Native image, Markdown image, unauthorized Markdown sources and a
        # deliberately bad MIME response all exercise different safe paths.
        page_a=page_of([row(10,text=text1[:cut],offset=0,done=False)],1)
        page_b=page_of([row(10,text=text1[cut:],offset=cut,done=True),
            row(10,"image",blockIndex=1,id=RASTER,name="原生会话图片",preview=True),
            row(11,text=text2,offset=0,done=True,resources=[
                dict(kind="image",target="C:/project/safe.png",id=MARKDOWN_RASTER,name="安全图",preview=True),
                dict(kind="file",target="C:/project/a.txt",id=FILE_ID,name="a.txt",preview=False),
                dict(kind="file",target="C:/project/safe.png",id=FILE_ID,name="safe.png",preview=True)]),
            row(12,"image",id=BAD_RASTER,name="无效格式图片",preview=True),
            row(22,"file",id=FILE_ID,name="真实交付文件.txt",description="来自原会话交付事件",preview=False,openable=True),
            row(23,"file",id=UNKNOWN_FILE,name="原会话附件",description="只能回原会话",preview=False,openable=True)],None)
        handoff_pages[cid]=[page_a,page_b];handoff_hold.add((cid,1))
        tile=q('.card[data-id="'+cid+'"]');expect(tile).to_be_visible(timeout=12000);view_card(tile)
        deadline=time.monotonic()+8
        while not handoff_held and time.monotonic()<deadline:top.wait_for_timeout(50)
        assert handoff_held and (cid,0) in handoff_reads and (cid,1) in handoff_reads,handoff_reads
        expect(q("#detail-messages")).to_contain_text("旧版缓存仅此截取")
        expect(q("#detail-messages")).not_to_contain_text("首段末尾不能丢")
        handoff_hold.clear()
        route,result=handoff_held.pop();route.fulfill(json=result)
        expect(q("#detail-messages")).to_contain_text("完整最终结尾",timeout=8000)
        expect(q("#detail-messages")).not_to_contain_text("旧版缓存仅此截取")
        expect(q("#detail-messages .chat-message[data-role=user]")).to_have_text(re.compile("人工原始意见"))
        blocks=q("#detail-messages .handoff-text-block")
        expect(blocks).to_have_count(2)
        assert blocks.first.locator("p").first.text_content()=="完整连续正文"*2400
        assert blocks.first.locator("h2").inner_text()=="首段原文"
        assert blocks.first.locator("p").last.text_content()=="首段末尾不能丢"
        assert blocks.last.locator("h2").inner_text()=="后续回复"
        assert blocks.last.locator("strong").inner_text()=="加粗可见"
        assert q("#detail-messages .chat-message[data-role=assistant]").count()==5
        first=q('#detail-messages .handoff-image-button').first
        first.scroll_into_view_if_needed();expect(first.locator("img")).to_be_visible(timeout=8000)
        assert first.locator("img").evaluate("e=>e.complete&&e.naturalWidth===240&&e.naturalHeight===120&&e.src.startsWith('blob:')")
        first.click();expect(q("#handoff-preview")).to_be_visible();expect(q("#detail")).to_be_visible()
        assert q("#handoff-preview-image").get_attribute("src").startswith("blob:")
        top.keyboard.press("Escape");expect(q("#handoff-preview")).to_be_hidden();expect(q("#detail")).to_be_visible()
        expect(first).to_be_focused();assert q("#handoff-preview-image").get_attribute("src") is None
        markdown_img=q("#detail-messages .handoff-text-block .handoff-image-button")
        for w,h in [(1920,1032),(1282,820),(360,640)]:
            top.set_viewport_size({"width":w,"height":h});markdown_img.scroll_into_view_if_needed()
            expect(markdown_img.locator("img")).to_be_visible(timeout=8000)
            assert q("#detail").evaluate("""d=>{const body=d.querySelector('.detail-body');const all=[...d.querySelectorAll('*')].filter(e=>e.getClientRects().length&&e.scrollHeight>e.clientHeight+2&&/auto|scroll/.test(getComputedStyle(e).overflowY));return all.every(e=>e===body)}""")
            assert markdown_img.locator("img").evaluate("e=>e.getBoundingClientRect().width<=e.closest('.chat-bubble').clientWidth")
            markdown_img.click();expect(q("#handoff-preview")).to_be_visible()
            assert q("#handoff-preview-image").evaluate("e=>e.getBoundingClientRect().width<=innerWidth&&e.getBoundingClientRect().height<=innerHeight")
            q("#handoff-preview-close").click();expect(q("#handoff-preview")).to_be_hidden()
        assert not q("#detail-messages img[src^='http'], #detail-messages img[src^='file:'],#detail-messages img[src^='data:'],#detail-messages svg").count()
        assert q("#detail-messages .markdown-image-placeholder").count()==2
        bad=q("#detail-messages .handoff-image").last;bad.scroll_into_view_if_needed()
        # Its surrounding bubble continues to show a recoverable original-session hint.
        expect(q("#detail-messages")).to_contain_text("图片暂不可用",timeout=8000)
        assert {rid for _,rid in handoff_images}=={RASTER,MARKDOWN_RASTER,BAD_RASTER},handoff_images
        expect(q("#detail-messages .handoff-resource-link")).to_have_count(2)
        q("#detail-messages").get_by_role("button",name="打开同图的交付项").click()
        deadline=time.monotonic()+5
        while not present_opens and time.monotonic()<deadline:top.wait_for_timeout(50)
        assert len(handoff_opens)==1 and len(present_opens)==1,(handoff_opens,present_opens)
        file=q("#detail-messages .handoff-file").filter(has_text="真实交付文件.txt")
        expect(file).to_contain_text("来自原会话交付事件");file.get_by_role("button",name="打开",exact=True).click()
        deadline=time.monotonic()+5
        while len(present_opens)<2 and time.monotonic()<deadline:top.wait_for_timeout(50)
        assert len(present_opens)==2
        draft="草稿保持，不能自动发送";q("#detail-feedback").fill(draft);q("#detail-feedback").focus()
        outer=q("#detail .detail-body");outer.evaluate("e=>e.scrollTop=500");saved=outer.evaluate("e=>e.scrollTop")
        # Subsequent completed-turn data is automatically read for the open
        # task. While the new pages load, do not discard visible old data.
        row_new=row(25,text="新官方完整回复",offset=0,done=True)
        handoff_pages[cid]=[page_of(page_a["rows"],1,snapshot="2"*64),page_of(page_b["rows"]+[row_new],None,snapshot="2"*64)]
        task["version"]+=1
        expect(q("#detail-messages")).to_contain_text("新官方完整回复",timeout=12000)
        expect(q("#detail-feedback")).to_have_value(draft);expect(q("#detail-feedback")).to_be_focused()
        assert abs(outer.evaluate("e=>e.scrollTop")-saved)<=2
        q("#detail-feedback").fill("")
        # Error or partial source keeps the saved excerpt with a visible state.
        handoff_pages[cid]=[page_of([],None,snapshot="3"*64,cover=[],partial=True)];task["version"]+=1
        expect(q("#detail-handoff-status")).to_be_visible(timeout=12000)
        expect(q("#detail-messages")).to_contain_text("旧版缓存仅此截取")
        # Reopening a different card cannot receive delayed data from this one.
        handoff_pages[cid]=[page_a,page_b];handoff_hold.add((cid,1));q("#detail-handoff-retry").click()
        deadline=time.monotonic()+8
        while not handoff_held and time.monotonic()<deadline:top.wait_for_timeout(50)
        assert handoff_held
        close_detail();other=q(".card[data-id=old-b]");view_card(other)
        held,late=handoff_held.pop();handoff_hold.clear()
        try:held.fulfill(json=late)
        except Exception:pass # already aborted by the actual browser
        top.wait_for_timeout(250)
        expect(q("#detail-messages")).not_to_contain_text("首段末尾不能丢")
        close_detail();state["A"].remove(task)
        expect(tile).to_have_count(0,timeout=12000)
        top.set_viewport_size({"width":1200,"height":740})
        # User-visible bound, not merely an implementation variable: 36
        # distinct, valid, small images all initially within the lazy viewport.
        # Hold every request so a fifth actual simultaneous read would fail.
        limit=card("A","rich-limits",title="大量交接图片",status="review",sessionId="a-session",
            execution={"id":attempt,"sessionId":"a-session","turn":1,"phase":"finished"},
            handoffs=[{"attemptId":attempt,"sessionId":"a-session","turn":1,"at":stamp,"text":"旧截图镜像"}])
        state["A"].append(limit)
        handoff_pages[limit["id"]]=[page_of([
          row(10,"image",blockIndex=i,id="%032x"%(i+1),name="图 %d"%(i+1),preview=True)
          for i in range(36)],None)]
        top.set_viewport_size({"width":1282,"height":2600})
        tile=q('.card[data-id=rich-limits]');expect(tile).to_be_visible(timeout=12000);view_card(tile)
        deadline=time.monotonic()+12
        while len(asset_held)<4 and time.monotonic()<deadline:top.wait_for_timeout(50)
        assert len(asset_held)==4, len(asset_held)
        top.wait_for_timeout(180);assert len(asset_held)==4,"More than four concurrent reads"
        deadline=time.monotonic()+18
        while len([v for v in handoff_images if v[0]=="rich-limits"])<32 and time.monotonic()<deadline:
            assert len(asset_held)<=4,len(asset_held)
            group=asset_held[:];asset_held.clear()
            for item in group:item.fulfill(status=200,body=image_fixture,content_type="image/png")
            top.wait_for_timeout(70)
        for item in asset_held:item.fulfill(status=200,body=image_fixture,content_type="image/png")
        asset_held.clear()
        expect(q("#detail-messages")).to_contain_text("图片较多或过大，预览已达上限",timeout=8000)
        assert len([v for v in handoff_images if v[0]=="rich-limits"])==32,handoff_images
        close_detail();state["A"].remove(limit)
        expect(tile).to_have_count(0,timeout=12000)
        top.set_viewport_size({"width":1200,"height":740})
        assert not writes and not executions and not reworks and not errors,errors
        print("PASS: full official multi-page ordered handoff (14k+ text), native and verified Markdown images, safe MIME/URI fallback, zoom and close, official file open including dual image/file destination; snapshot only swaps after all pages, partial fallback, resize/scroll/draft and cross-card abort; 4 concurrent and 32 resource caps actually enforced; no model/write.",flush=True)
    if environ.get("DSH_TEST_HANDOFF_ONLY")=="1":
        test_handoff_content();return
    # Single detail scroll: the actual iframe receives a long authoritative
    # snapshot, not injected CSS. Prompt, Markdown, native questions and audit
    # all stay inside one vertical viewport at the same three DSH window sizes.
    def test_detail_scroll():
        cid="long-single-scroll"; attempt="single-scroll-attempt"; stamp="2026-12-30T00:00:01Z"
        prompt="\n".join("执行要求第 %02d 行：完整阅读与验证" % n for n in range(1,65))
        wide_code="const veryWide = '"+("abcdefghijklmnopqrstuvwxyz"*18)+"';"
        headers=["列%d"%n for n in range(1,24)]
        row=" | ".join(headers)
        table="| "+row+" |\n| "+(" --- |"*len(headers))+"\n| "+row+" |"
        reply="# 完整长回复\n\n"+"\n\n".join("回复段落 %02d：保留可见的正文" % n for n in range(1,38))+"\n\n```js\n"+wide_code+"\n" + "\n".join("console.log(%d)"%n for n in range(25))+"\n```\n\n"+table+"\n\n最后一段（不能截断）"
        task=card("A",cid,title="长详情单滚动测试",status="review",sessionId="a-session",executionPrompt=prompt,
             execution={"id":attempt,"sessionId":"a-session","turn":1,"phase":"finished"},
             handoffs=[{"attemptId":attempt,"sessionId":"a-session","turn":1,"at":stamp,"text":reply}],
             checklist=[{"text":"长回复核对","done":False}],
             history=[{"at":stamp,"text":"执行记录第 %02d 条：完整显示" % n} for n in range(1,51)])
        state["A"].append(task);tile=q('.card[data-id='+cid+']')
        expect(tile).to_have_count(1,timeout=12000)
        baseline=(len(writes),len(executions),len(reworks))
        def scrolling():
            return page.evaluate("""()=>{
              const d=document.querySelector('#detail'), body=d.querySelector('.detail-body');
              const vertical=[...d.querySelectorAll('*')].filter(e=>e.getClientRects().length &&
                /^(auto|scroll)$/.test(getComputedStyle(e).overflowY) && e.scrollHeight>e.clientHeight+2);
              return {only:vertical.map(e=>e.className||e.id||e.tagName),
                top:body.scrollTop,range:body.scrollHeight-body.clientHeight,
                dialogWidth:d.scrollWidth-d.clientWidth,dialogOverflow:d.scrollHeight-d.clientHeight,
                bodyWidth:body.scrollWidth-body.clientWidth,
                head:d.querySelector('.detail-head').getBoundingClientRect().y,
                bodyHeight:body.clientHeight,
                prompt:d.querySelector('#detail-prompt').clientHeight,
                messages:d.querySelector('#detail-messages').clientHeight,
                history:d.querySelector('#detail-history').clientHeight};
            }""")
        def set_top(v):
            q("#detail .detail-body").evaluate("(e,v)=>e.scrollTop=v",v)
        def assert_geometry(open_audit=True):
            g=scrolling()
            assert g["only"]==["detail-body"] and g["range"]>400 and g["bodyHeight"]>100,g
            assert g["dialogWidth"]<=2 and g["dialogOverflow"]<=2 and g["bodyWidth"]<=2,g
            assert g["prompt"]>220 and g["messages"]>420,g
            if open_audit:assert g["history"]>290,g
            for selector in ("#detail-messages pre","#detail-messages table"):
                geom=q(selector).evaluate("""e=>({x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight,overflow:getComputedStyle(e).overflowY})""")
                assert geom["x"]>10 and geom["y"]<=2 and geom["overflow"]=="hidden",(selector,geom)
            return g
        def wheel_over(selector):
            body=q("#detail .detail-body")
            body.evaluate("""(e,sel)=>{
              const t=e.querySelector(sel),r=e.getBoundingClientRect(),a=t.getBoundingClientRect();
              e.scrollTop+=a.top-r.top+10;
            }""",selector)
            before=scrolling();pos=body.bounding_box()
            # Genuine pointer & wheel over a visible inner node (not scrollbar).
            # Its vertical wheel must reach the modal's one outer scroller.
            target=q(selector).first.bounding_box()
            x=max(pos["x"]+18,target["x"]+12); y=max(pos["y"]+20,target["y"]+14)
            assert y<pos["y"]+pos["height"]-8 and x<pos["x"]+pos["width"]-8,(selector,pos,target)
            top.mouse.move(x,y);top.mouse.wheel(0,300)
            until=time.monotonic()+3
            while scrolling()["top"]<=before["top"]+10 and time.monotonic()<until:top.wait_for_timeout(50)
            after=scrolling()
            assert after["top"]>before["top"]+10 and abs(after["head"]-before["head"])<=1,(selector,before,after)
        for width,height in ((1920,1032),(1282,820),(360,740),(760,440)):
            top.set_viewport_size({"width":width,"height":height})
            view_card(tile);expect(q("#detail")).to_be_visible()
            expect(q("#detail .detail-body")).to_be_visible();assert scrolling()["top"]==0
            q("#execution-records summary").click()
            # Clicking an initially hidden-in-scroll summary is an explicit
            # navigation. Reset for repeatable wheel geometry.
            set_top(0);head=assert_geometry()["head"]
            wheel_over("#detail-prompt")
            wheel_over("#detail-messages .chat-bubble")
            wheel_over("#detail-history")
            assert abs(scrolling()["head"]-head)<=1
            draft="\n".join("保留人工修改意见 %02d"%n for n in range(1,31))
            page.fill("#detail-feedback",draft)
            textarea=q("#detail-feedback").evaluate("e=>({height:e.clientHeight,scroll:e.scrollHeight,overflow:getComputedStyle(e).overflowY})")
            assert textarea["height"]>160 and textarea["scroll"]-textarea["height"]<=2 and textarea["overflow"]=="hidden",textarea
            assert_geometry()
            # A completed native/user handoff arriving while this detail is
            # open must not flood inner scrollers or send/overwrite the draft.
            # Test a known middle reading location and keep current focus.
            set_top(380);saved=scrolling()["top"];assert saved>200
            newest="真实自动更新回复："+str(width)
            task["handoffs"].append({"attemptId":attempt,"sessionId":"a-session","turn":width,
                                    "at":"2026-12-30T01:00:01Z","text":newest+"\n\n"+"后续内容\n"*30})
            task["version"]+=1
            expect(q("#detail-messages")).to_contain_text(newest,timeout=12000)
            expect(q("#detail-feedback")).to_have_value(draft);expect(q("#detail-feedback")).to_be_focused()
            g=assert_geometry()
            assert abs(g["top"]-saved)<=2 and abs(g["head"]-head)<=2,(saved,g)
            assert (len(writes),len(executions),len(reworks))==baseline
            # All content and controls remain traversable. The detail header
            # close control never scrolls offscreen even at the end.
            page.fill("#detail-feedback","")
            q("#feedback-approve").scroll_into_view_if_needed();expect(q("#feedback-approve")).to_be_visible()
            q("#detail-checklist input").scroll_into_view_if_needed();expect(q("#detail-checklist input")).to_be_enabled()
            set_top(10**7)
            assert scrolling()["range"]-scrolling()["top"]<=2
            expect(q("#detail-close")).to_be_in_viewport()
            close_detail()
        # Long live native questions also use this same single scrollbar.
        task.update(status="doing",version=task["version"]+1,
            execution={"id":attempt,"sessionId":"a-session","turn":1,"phase":"waiting",
              "sessionProgress":{"scope":"session","kind":"live","currentTurn":1,"startTurn":1,"lastTurn":1,
                "questions":[{"callId":"q","turn":1,"state":"open","items":[{"question":"待答问题 %02d：完整文本显示"%n} for n in range(1,31)]}]}})
        top.set_viewport_size({"width":360,"height":740})
        expect(tile.locator(".execution-badge")).to_have_text("等待用户回复",timeout=12000)
        view_card(tile);expect(q("#detail-native-questions li")).to_have_count(30)
        assert q("#detail-native-questions").evaluate("e=>e.clientHeight>220&&getComputedStyle(e).overflowY==='visible'")
        assert_geometry(False);wheel_over("#detail-native-questions");close_detail()
        state["A"].remove(task)
        top.set_viewport_size({"width":1200,"height":740})
        expect(tile).to_have_count(0,timeout=12000)
        assert (len(writes),len(executions),len(reworks))==baseline and not errors,errors
        print("PASS: exactly one detail vertical scrollbar, fixed header, long Prompt/chat/native questions/open audit and growing draft; horizontal code/table retained; genuine wheel and passive-update scroll/focus preservation at 1920x1032,1282x820,360x740,760x440; all controls reachable, zero writes/dispatches.",flush=True)
    if environ.get("DSH_TEST_ANALYTICS_ONLY")!="1":test_detail_scroll()
    if environ.get("DSH_TEST_DETAIL_SCROLL_ONLY")=="1":
        return
    assert not q("#priority-filter,#priority,[data-priority]").count()
    boxes=[q(x).bounding_box() for x in ("#search","#new")]
    assert max(b["y"] for b in boxes)-min(b["y"] for b in boxes)<8, boxes
    assert boxes[0]["x"] < boxes[1]["x"]
    assert q("#lanes").bounding_box()["y"] < 140, "Removed hero must not leave excess blank space"
    expect(q("#app select#workspace")).to_have_count(0)
    # Header meter: local retained sessions, not a context-window estimate.
    # Polling it must not dirty cards, move focus or add a single write.
    assert not analytics_reads,"Expensive analytics must not read while the dialog is closed"
    # Both the initial and ongoing analysis scans update silently: no loading
    # row, overlay or synthesized progress, even if the host reports loading.
    def no_analysis_loader():
        assert not q("#analytics-scan-progress,.analytics-scan-progress").count()
        assert q("#token-usage-info").evaluate("d=>d.children.length===2&&d.firstElementChild.classList.contains('analytics-head')&&d.lastElementChild.classList.contains('analytics-body')")
    analytics["status"]="loading"
    analytics["periods"]["total"]["coverage"]={"covered":1,"expected":3}
    usage.update(status="loading",today=None,total=None,sessions={"total":3,"scanned":0,"unavailable":0})
    q("#token-usage").focus();top.keyboard.press("Enter")
    expect(q("#token-usage-info")).to_be_visible()
    expect(q("#analytics-today")).to_have_attribute("aria-pressed","true")
    expect(q("#analytics-total")).to_have_attribute("aria-pressed","false")
    expect(q('#analytics-heatmap [data-day="2026-10-11"]')).to_have_attribute("data-status","ready",timeout=12000)
    expect(q("#analytics-composition .chart-center strong")).to_have_text("—")
    no_analysis_loader()
    usage.update(status="ready",today=usage_day.copy(),total=usage_total.copy(),sessions={"total":3,"scanned":3,"unavailable":0})
    expect(q("#analytics-composition .chart-center strong")).to_have_text("163",timeout=8000)
    no_analysis_loader()
    def assert_duration(value):
        timing=q("#analytics-timing .chart-center")
        expect(timing.locator("strong")).to_have_text(value)
        expect(timing.locator("span")).to_have_count(0)
        metrics=timing.evaluate("""el=>{
          const strong=el.querySelector('strong'),r=document.createRange();r.selectNodeContents(strong);
          const bounds=el.getBoundingClientRect(),textRects=[...r.getClientRects()];
          return {lines:textRects.length,fit:textRects.every(t=>t.left>=bounds.left-1&&t.right<=bounds.right+1&&t.top>=bounds.top-1&&t.bottom<=bounds.bottom+1),
            wrap:getComputedStyle(strong).whiteSpace,rects:textRects.map(t=>({x:t.x,y:t.y,width:t.width,height:t.height})),
            center:{x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height},font:getComputedStyle(strong).fontSize};
        }""")
        assert metrics["lines"]==1 and metrics["fit"] and metrics["wrap"]=="nowrap", (value,metrics)
    assert_duration("48m 16s")
    expect(q("#analytics-timing .chart-center strong")).to_have_attribute("title","今日活跃耗时：48 分 16 秒")
    analytics["periods"]["today"]["timing"]["partial"]=True
    analytics["periods"]["today"]["countsPartial"]=True
    analytics["status"]="partial"
    expect(q("#analytics-composition-heading")).to_have_attribute("title",re.compile("部分统计不完整"),timeout=8000)
    expect(q("#analytics-composition")).to_have_attribute("aria-label",re.compile("部分统计不完整"))
    expect(q("#analytics-timing-heading")).to_have_attribute("title",re.compile("计时可能不完整"))
    expect(q("#analytics-timing")).to_have_attribute("aria-label",re.compile("次数可能不完整"))
    no_analysis_loader()
    analytics["periods"]["today"]["timing"]["partial"]=False
    analytics["periods"]["today"]["countsPartial"]=False
    analytics["status"]="ready"
    analytics["periods"]["total"]["coverage"]={"covered":3,"expected":3}
    expect(q("#analytics-composition-heading")).not_to_have_attribute("title",re.compile("部分统计不完整"),timeout=8000)
    no_analysis_loader()
    # Selecting cumulative must remain an explicit owner choice, and a
    # passive update within this same dialog must not reset that choice.
    q("#analytics-total").click()
    expect(q("#analytics-total")).to_have_attribute("aria-pressed","true")
    expect(q("#analytics-composition .chart-center strong")).to_have_text("34.6k")
    assert_duration("109h 49m")
    expect(q("#analytics-timing .chart-center strong")).to_have_attribute("title","累计活跃耗时：109 小时 49 分")
    # Leave a normal refresh pending. A request merely being in flight
    # is not evidence of a new scan, and must not flash the progress row.
    analytics_hold[0]=True;until=time.monotonic()+6
    while not analytics_held and time.monotonic()<until:top.wait_for_timeout(50)
    assert analytics_held,"Expected a real in-flight analytics refresh"
    no_analysis_loader()
    expect(q("#analytics-composition .chart-center strong")).to_have_text("34.6k")
    analytics_hold[0]=False
    for pending_read in analytics_held:pending_read.fulfill(json={**usage,"analytics":analytics})
    analytics_held.clear()
    expect(q("#analytics-total")).to_have_attribute("aria-pressed","true")
    # Removed metadata/table/notice must not exist, even as invisible DOM.
    assert not q("#token-usage-info .eyebrow,#usage-scope,#usage-exact-heading,#usage-breakdown,#usage-metrics,#usage-note,#analytics-status,.analytics-account,.analytics-coverage").count()
    expect(q("#usage-heading")).to_have_text("Token 用量明细")
    assert q("#token-usage-info .analytics-body").evaluate("e=>e.firstElementChild.classList.contains('analytics-activity')")

    expect(q("#analytics-composition .chart-legend li")).to_have_count(9)
    expect(q("#analytics-timing .chart-legend li")).to_have_count(6)
    expect(q("#analytics-composition .chart-center strong")).to_have_text("34.6k")
    assert not q("#analytics-heat-help,#analytics-composition-note,#analytics-speed,#analytics-timing-note").count()
    assert "输出速度" not in q("#token-usage-info").inner_text()
    expect(q("#analytics-composition-heading")).to_have_attribute("title",re.compile("按日志估算分配"))
    expect(q("#analytics-composition")).to_have_attribute("aria-label",re.compile("圆心为实际报告"))
    expect(q("#analytics-timing-heading")).to_have_attribute("title",re.compile("未知耗时"))
    expect(q("#analytics-timing")).to_have_attribute("aria-label",re.compile("模型计时"))
    expect(q("#analytics-projects")).to_contain_text("甲项目")
    expect(q("#analytics-projects")).to_contain_text("<img onerror=BAD> 乙项目")
    assert not q("#analytics-projects img,#analytics-projects [onerror]").count()
    expect(q("#analytics-skills")).to_contain_text("code-review")
    expect(q("#analytics-tools")).to_contain_text("shell")
    expect(q("#analytics-commands")).to_contain_text("git")
    expect(q("#analytics-commands")).to_contain_text("其他 / 复合命令")
    expect(q("#analytics-commands-summary")).to_contain_text("已列 2 种程序 · 其他汇总 · 11 次执行")
    expect(q("#analytics-history,#analytics-detail-history")).to_have_count(0)
    expect(q("#analytics-total")).to_have_attribute("aria-pressed","true")
    q("#analytics-today").click()
    expect(q("#analytics-today")).to_have_attribute("aria-pressed","true")
    expect(q("#analytics-composition .chart-center strong")).to_have_text("163")
    q("#analytics-total").click();expect(q("#analytics-composition .chart-center strong")).to_have_text("34.6k")
    assert_duration("109h 49m")
    # Real later analysis response with a four-digit hour value. The entire
    # value remains text (not ellipsis/clip), and stays inside its donut at
    # all the desktop and narrow viewport widths below.
    long_ms=(1000*3600+16*60)*1000
    analytics["periods"]["total"]["timing"].update(activeMs=long_ms,modelWait=long_ms-9000)
    expect(q("#analytics-timing .chart-center strong")).to_have_text("1000h 16m",timeout=8000)
    assert_duration("1000h 16m")
    expect(q("#analytics-timing .chart-center strong")).to_have_attribute("title","累计活跃耗时：1000 小时 16 分")
    expect(q("#analytics-heatmap .heat-day")).to_have_count(365)
    assert set(q("#analytics-heatmap .heat-day").evaluate_all("(els)=>els.map(e=>e.dataset.level)"))=={"0","1","2","3","4","unknown"}
    # Only the nonzero intensity scale is shown in the legend. Actual
    # unknown and zero date cells retain their independent data, labels and
    # keyboard/hover behavior; no independent legend marker is present.
    legend=q(".analytics-heat-legend")
    expect(legend.locator(".heat-swatch")).to_have_count(4)
    assert legend.locator(".heat-unknown,.heat-0").count()==0 and "未知" not in legend.inner_text() and "0" not in legend.inner_text()
    expect(legend).to_contain_text("少");expect(legend).to_contain_text("多")
    expect(q('#analytics-heatmap [data-day="2026-03-01"]')).to_have_attribute("title","2026-03-01：0 Token")
    expect(q('#analytics-heatmap [data-day="2026-03-11"]')).to_have_attribute("aria-label","2026-03-11：未知（无完整统计）")

    expect(q('#analytics-heatmap [data-day="2026-03-01"]')).to_have_attribute("data-level","0")
    expect(q('#analytics-heatmap [data-day="2026-03-10"]')).to_have_attribute("data-status","partial")
    expect(q('#analytics-heatmap [data-day="2026-04-02"]')).to_have_attribute("data-status","partial")
    expect(q('#analytics-heatmap [data-day="2026-04-02"]')).to_have_attribute("data-level","0")
    expect(q('#analytics-heatmap [data-day="2026-04-02"]')).to_have_attribute("title","2026-04-02：0 Token，部分记录")
    expect(q('#analytics-heatmap [data-day="2026-04-03"]')).to_have_attribute("data-level","unknown")
    expect(q('#analytics-heatmap [data-day="2026-04-03"]')).to_have_attribute("title","2026-04-03：用量未报告，部分记录")
    # Exact matching visual colors for equal numeric amounts, regardless of
    # the independent partial coverage information in their accessible labels.
    def heat_visual(day):
        return q('#analytics-heatmap [data-day="'+day+'"]').evaluate("""e=>{
          const s=getComputedStyle(e);return {level:e.dataset.level,background:s.backgroundColor,image:s.backgroundImage,border:s.borderStyle,borderColor:s.borderColor,shape:s.borderRadius};
        }""")
    assert heat_visual("2026-03-10")==heat_visual("2026-04-01") and heat_visual("2026-03-10")["image"]=="none"
    assert heat_visual("2026-03-01")==heat_visual("2026-04-02")
    assert heat_visual("2026-04-03")==heat_visual("2026-03-11")
    expect(q('#analytics-heatmap [data-day="2026-03-10"]')).to_have_attribute("aria-label","2026-03-10：123 Token，部分记录")
    assert not q(".heat-partial").count()
    expect(q("#analytics-heat-range")).to_have_attribute("title",re.compile(re.escape("按已记录量（含部分日）统一四分位着色")))
    expect(q("#analytics-heatmap")).to_have_attribute("aria-label",re.compile("方向键可浏览"))
    from math import ceil
    values=sorted(row["tokens"] for row in analytics["days"] if row["status"] in ("ready","partial") and isinstance(row["tokens"],int) and row["tokens"]>0)
    complete_only=sorted(row["tokens"] for row in analytics["days"] if row["status"]=="ready" and isinstance(row["tokens"],int) and row["tokens"]>0)
    def cuts(v):return [v[ceil(len(v)*pct)-1] for pct in (.25,.5,.75)]
    def heat_level(row,thresholds):
        tokens=row["tokens"]
        return "unknown" if tokens is None or row["status"]=="unknown" else "0" if tokens==0 else str(1+sum(tokens>cut for cut in thresholds))
    assert cuts(values)!=cuts(complete_only),"Fixture must distinguish complete-only thresholds"
    assert any(heat_level(r,cuts(values))!=heat_level(r,cuts(complete_only)) for r in analytics["days"] if r["status"]=="ready")
    for r in analytics["days"]:
        expect(q('#analytics-heatmap [data-day="'+r["day"]+'"]')).to_have_attribute("data-level",heat_level(r,cuts(values)))
    expect(q('#analytics-heatmap [data-day="2026-03-11"]')).to_have_attribute("data-status","unknown")
    expect(q('#analytics-heatmap [data-day="2026-03-12"]')).to_have_attribute("data-status","unknown")
    expect(q('#analytics-heatmap [data-day="2026-10-11"]')).to_have_attribute("title","2026-10-11：1B Token（1,000,000,000）")
    expect(q("#analytics-composition .chart-center strong")).to_have_attribute("title","34,567 Token")
    expect(q('#analytics-heatmap [data-day="2026-12-31"]')).to_have_attribute("tabindex","0")
    cell=q('#analytics-heatmap [data-day="2026-03-10"]')
    cell.hover();expect(q("#analytics-heat-detail")).to_contain_text("123 Token")
    cell.focus();cell.press("ArrowDown")
    expect(q('#analytics-heatmap [data-day="2026-03-11"]')).to_be_focused()
    expect(q("#analytics-heat-detail")).to_contain_text("未知")

    meter=q("#token-usage");today_value=q("#usage-today")
    removed_header="#usage-total,#usage-input,#usage-output,#usage-health,#usage-extra,.usage-caret"
    def assert_meter_text(value,detail,timeout=5000):
        expect(today_value).to_have_text(value,timeout=timeout)
        expect(today_value).to_have_attribute("title",detail,timeout=timeout)
        expect(meter).to_have_attribute("title","Token 用量：今日 "+detail,timeout=timeout)
        expect(meter).to_have_attribute("aria-label","Token 用量：今日 "+detail+"，查看明细",timeout=timeout)
        assert not q(removed_header).count()
        # No persistent badges, extra values, or unwanted status beside the number.
        assert meter.evaluate("e=>e.childElementCount===2&&e.firstElementChild.className==='usage-key'&&e.lastElementChild.id==='usage-today'")
    def assert_meter_geometry(w):
        boxes=[q(x).bounding_box() for x in [".topbar .identity","#token-usage",".topbar .project"]]
        left,middle,right=boxes
        assert left["x"]+left["width"]<=middle["x"]+1 and middle["x"]+middle["width"]<=right["x"]+1,boxes
        assert max(b["y"]+b["height"]/2 for b in boxes)-min(b["y"]+b["height"]/2 for b in boxes)<2,boxes
        gap=right["x"]-(middle["x"]+middle["width"])
        assert 5<=gap<=13 and abs(middle["height"]-32)<=1,boxes
        if w>=760:assert 116<=middle["width"]<=150,boxes
        else:assert 35<=middle["width"]<=145,boxes
        assert meter.evaluate("""e=>{
          const r=e.getBoundingClientRect(),x=e.lastElementChild.getBoundingClientRect(),s=getComputedStyle(e);
          return e.scrollWidth<=e.clientWidth+1&&x.left>=r.left+1&&x.right<=r.right-1&&
            x.top>=r.top+1&&x.bottom<=r.bottom-1&&s.borderTopWidth==='1px'&&s.backgroundColor!=='rgba(0, 0, 0, 0)'
        }"""),boxes
        assert q(".topbar").evaluate("e=>e.scrollWidth<=e.clientWidth+1"),boxes
    assert_meter_text("163","163 Token")
    if environ.get("DSH_TEST_ANALYTICS_SCREENSHOT"):
        top.set_viewport_size({"width":1440,"height":1032})
        q("#token-usage-info .analytics-body").evaluate("e=>e.scrollTop=0")
        q("#token-usage-info").screenshot(path=environ["DSH_TEST_ANALYTICS_SCREENSHOT"])

    assert_meter_text("163","163 Token")
    rank_kinds=("projects","skills","tools","commands")
    def rankings_geometry():
        return q("#token-usage-info").evaluate("""d=>{
          const body=d.querySelector('.analytics-body');
          const cards=[...d.querySelectorAll('.analytics-rank-grid>.analytics-card')];
          return {top:body.scrollTop,ranks:cards.map(card=>{
            const list=card.querySelector('ul'),head=card.querySelector('h3'),summary=card.querySelector('p'),
              a=card.getBoundingClientRect(),l=list.getBoundingClientRect(),h=head.getBoundingClientRect(),s=summary.getBoundingClientRect();
            return {id:list.id,height:a.height,top:a.top,bottom:a.bottom,listTop:l.top,listBottom:l.bottom,
              head:h.top,summary:s.bottom,pos:list.scrollTop,range:list.scrollHeight-list.clientHeight,overflow:getComputedStyle(list).overflowY,
              contain:getComputedStyle(list).overscrollBehaviorY,tab:list.tabIndex,widthOverflow:list.scrollWidth-list.clientWidth};
          })};
        }""")
    def assert_rank_cards(width,height,overflow):
        g=rankings_geometry();r=g["ranks"]
        assert len(r)==4 and max(c["height"] for c in r)-min(c["height"] for c in r)<=1,g
        if width>620 and height>620:assert all(abs(c["height"]-460)<=1 for c in r),g
        else:assert all(239<=c["height"]<=361 for c in r),g
        for c in r:
            assert c["listTop"]>=c["summary"]-1 and c["listBottom"]<=c["bottom"]+1 and c["listTop"]>c["head"],g
            assert c["overflow"]=="auto" and c["contain"]=="contain" and c["tab"]==0 and c["widthOverflow"]<=2,g
            assert (c["range"]>100 if overflow else c["range"]<=2),g
        return g
    # All four short lists use the same fixed outer frame too.
    top.set_viewport_size({"width":1282,"height":820});assert_rank_cards(1282,820,False)
    long_period=analytics["periods"]["total"]
    saved_rankings={kind:long_period[kind] for kind in rank_kinds}
    added_projects=[{"id":"long-%02d"%i,"name":"项目长列表 %02d"%i,"sessions":1,"tokens":i,"status":"ready"} for i in range(1,41)]
    earlier_project=[dict(r) for r in saved_rankings["projects"]]
    earlier_project[0]["tokens"]-=sum(r["tokens"] for r in added_projects)
    long_period["projects"]=earlier_project+added_projects
    for kind in rank_kinds[1:]:
        long_period[kind]=saved_rankings[kind]+[{"name":kind+"-long-%02d"%i,"count":i} for i in range(1,41)]
    for kind in rank_kinds:expect(q("#analytics-"+kind+" .analytics-rank-row")).to_have_count(len(saved_rankings[kind])+40,timeout=12000)
    for w,h in [(1920,1032),(1282,820),(760,420),(620,640),(360,440)]:
        top.set_viewport_size({"width":w,"height":h});assert_full_height()
        assert_meter_geometry(w)
        assert q("#token-usage-info").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        geo=q("#token-usage-info").evaluate("""d=>{
          const body=d.querySelector('.analytics-body'), cards=[...d.querySelectorAll('.analytics-main-grid>.analytics-card,.analytics-rank-grid>.analytics-card')];
          const grid=d.querySelector('.analytics-heat-scroll');
          return {v:[...d.querySelectorAll('*')].filter(e=>e.getClientRects().length&&e.scrollHeight>e.clientHeight+2&&/auto|scroll/.test(getComputedStyle(e).overflowY)).map(e=>e.id||e.className),
            outer:body.scrollWidth-body.clientWidth,heat:grid.scrollWidth-grid.clientWidth,close:d.querySelector('#analytics-close').getBoundingClientRect().bottom,
            bottom:d.getBoundingClientRect().bottom,cards:cards.length,main:getComputedStyle(d.querySelector('.analytics-main-grid')).gridTemplateColumns,
            rank:getComputedStyle(d.querySelector('.analytics-rank-grid')).gridTemplateColumns,
            range:body.scrollHeight-body.clientHeight,
            heatFirst:body.firstElementChild.classList.contains('analytics-activity'),
            header:d.querySelector('.analytics-head').getBoundingClientRect().height,
            bodyFirst:body.firstElementChild.getBoundingClientRect().height};
        }""")
        expected_vertical={"analytics-"+kind for kind in rank_kinds}
        if geo["range"]>2:expected_vertical.add("analytics-body")
        assert set(geo["v"])==expected_vertical and len(geo["v"])==len(expected_vertical) and geo["outer"]<=2 and geo["close"]<geo["bottom"] and geo["cards"]==6,geo
        assert_rank_cards(w,h,True)
        assert_duration("1000h 16m")
        assert not q("#analytics-heat-help,#analytics-composition-note,#analytics-speed,#analytics-timing-note").count()
        assert geo["heatFirst"] and geo["header"]<100 and geo["bodyFirst"]<(330 if w<=360 else 290),geo
        no_analysis_loader()
        if w==1282:assert len(geo["main"].split())==2 and len(geo["rank"].split())==4,geo
        if w==360:
            assert geo["heat"]>20 and len(geo["main"].split())==1 and len(geo["rank"].split())==1,geo
            if environ.get("DSH_TEST_ANALYTICS_SCREENSHOT"):
                q("#token-usage-info .analytics-body").evaluate("e=>e.scrollTop=0")
                destination=Path(environ["DSH_TEST_ANALYTICS_SCREENSHOT"])
                q("#token-usage-info").screenshot(path=str(destination.with_name(destination.stem+"-narrow.png")))
    top.set_viewport_size({"width":1282,"height":820})
    outer=q("#token-usage-info .analytics-body")
    outer.evaluate("e=>e.scrollTop=e.scrollHeight")
    baseline=assert_rank_cards(1282,820,True)
    assert baseline["top"]>5
    screenshots=environ.get("DSH_TEST_ANALYTICS_SCREENSHOT")
    if screenshots:
        destination=Path(screenshots)
        q("#token-usage-info").screenshot(path=str(destination.with_name(destination.stem+"-ranking.png")))
    # Actual wheel events over each list move only that list. The parent
    # modal position and all four card titles stay where they were.
    for index,kind in enumerate(rank_kinds):
        listing=q("#analytics-"+kind)
        before=rankings_geometry();box=listing.bounding_box()
        top.mouse.move(box["x"]+box["width"]/2,box["y"]+min(box["height"]/2,100));top.mouse.wheel(0,230)
        deadline=time.monotonic()+3
        while rankings_geometry()["ranks"][index]["pos"]<=before["ranks"][index]["pos"]+10 and time.monotonic()<deadline:top.wait_for_timeout(40)
        after=rankings_geometry();assert after["ranks"][index]["pos"]>before["ranks"][index]["pos"]+10,(kind,before,after)
        assert abs(after["top"]-before["top"])<=2 and all(abs(x["head"]-y["head"])<=2 for x,y in zip(before["ranks"],after["ranks"])),(kind,before,after)
        assert all(abs(a["pos"]-b["pos"])<=2 for j,(a,b) in enumerate(zip(after["ranks"],before["ranks"])) if j!=index),(kind,after,before)
        # The focused list itself is keyboard scrollable to both endpoints,
        # and the actual first/last row is reachable rather than clipped.
        listing.evaluate("e=>e.focus({preventScroll:true})")
        expect(listing).to_be_focused();listing.press("End")
        deadline=time.monotonic()+3
        while listing.evaluate("e=>e.scrollHeight-e.clientHeight-e.scrollTop")>2 and time.monotonic()<deadline:top.wait_for_timeout(40)
        assert listing.evaluate("e=>{const a=e.getBoundingClientRect(),b=e.lastElementChild.getBoundingClientRect();return e.scrollHeight-e.clientHeight-e.scrollTop<=2&&b.bottom<=a.bottom+2&&b.top>=a.top-2}"),kind
        listing.press("Home")
        deadline=time.monotonic()+3
        while listing.evaluate("e=>e.scrollTop")>2 and time.monotonic()<deadline:top.wait_for_timeout(40)
        assert listing.evaluate("e=>{const a=e.getBoundingClientRect(),b=e.firstElementChild.getBoundingClientRect();return e.scrollTop<=2&&b.top>=a.top-2&&b.bottom<=a.bottom+2}"),kind
        before=rankings_geometry();box=listing.bounding_box()
        top.mouse.move(box["x"]+box["width"]/2,box["y"]+min(box["height"]/2,100));top.mouse.wheel(0,-300);top.wait_for_timeout(130)
        after=rankings_geometry()
        assert abs(after["top"]-before["top"])<=2,"Reached list top must not chain vertical wheel to the modal"
    # A genuine later server snapshot changes an actual ranking while all
    # four lists have independent positions and one retains keyboard focus.
    for j,kind in enumerate(rank_kinds):q("#analytics-"+kind).evaluate("(e,n)=>e.scrollTop=n",80+60*j)
    q("#analytics-tools").evaluate("e=>e.focus({preventScroll:true})")
    before=rankings_geometry();long_period["tools"].append({"name":"new-real-tool","count":99})
    expect(q("#analytics-tools .analytics-rank-name").first).to_have_text("new-real-tool",timeout=12000)
    after=rankings_geometry()
    assert abs(after["top"]-before["top"])<=2 and all(abs(a["pos"]-b["pos"])<=2 and abs(a["head"]-b["head"])<=2 for a,b in zip(after["ranks"],before["ranks"])),(before,after)
    expect(q("#analytics-tools")).to_be_focused()
    for kind,old_rows in saved_rankings.items():long_period[kind]=old_rows
    for kind in rank_kinds:expect(q("#analytics-"+kind+" .analytics-rank-row")).to_have_count(len(saved_rankings[kind]),timeout=12000)
    assert_rank_cards(1282,820,False)
    print("PASS: four fixed 460px ranking frames, equal responsive heights, four actual long-list overflow scrollers with fixed headers; real wheel/keyboard endpoints and no scroll chaining, passive update preserves focus and every independent scrollTop; partial and complete heat days share actual recorded-value quantiles/colors.",flush=True)
    q('#analytics-heatmap [data-day="2026-03-11"]').focus()
    scroll=q("#token-usage-info .analytics-body");scroll.evaluate("e=>e.scrollTop=Math.min(220,e.scrollHeight-e.clientHeight)")
    before_pos=scroll.evaluate("e=>e.scrollTop")
    analytics["days"][9].update(tokens=321,status="partial")
    expect(q('#analytics-heatmap [data-day="2026-03-10"]')).to_have_attribute("title","2026-03-10：321 Token，部分记录",timeout=8000)
    expect(q('#analytics-heatmap [data-day="2026-03-11"]')).to_be_focused()
    assert abs(scroll.evaluate("e=>e.scrollTop")-before_pos)<=2
    # Optional detail-fold failure is not the same as loss of transport:
    # an authoritative 200 can contain exact reported usage/daily activity
    # while composition, timing and rankings are explicitly unavailable.
    saved_periods=analytics["periods"]
    analytics.update(status="unavailable",periods={"today":None,"total":None})
    expect(q("#analytics-composition-heading")).to_have_attribute("title",re.compile("详细分析暂不可用"),timeout=8000)
    no_analysis_loader()
    expect(q("#analytics-composition .chart-center strong")).to_have_text("34.6k")
    assert q("#analytics-composition .chart-amount").all_text_contents()==["—"]*9
    assert_duration("—")
    expect(q("#analytics-timing-heading")).to_have_attribute("title",re.compile("暂无可用的耗时证据"))
    expect(q('#analytics-heatmap [data-day="2026-03-10"]')).to_have_attribute("title","2026-03-10：321 Token，部分记录")
    expect(q('#analytics-heatmap [data-day="2026-10-11"]')).to_have_attribute("title","2026-10-11：1B Token（1,000,000,000）")
    q('#analytics-heatmap [data-day="2026-10-11"]').hover()
    expect(q("#analytics-heat-detail")).to_contain_text("1B Token")
    assert_meter_text("163","163 Token")
    # A network error cannot claim old days are known. The independent
    # compact meter may itself have restarted a scan during that outage;
    # its loading flag must not resurrect analysis loading after a failed GET.
    usage.update(status="loading",today=None,total=None,sessions={"total":3,"scanned":0,"unavailable":0})
    assert_meter_text("—","用量未报告（统计中）",timeout=7000)
    analytics_down[0]=True
    expect(q('#analytics-heatmap [data-day="2026-10-11"]')).to_have_attribute("data-status","unknown",timeout=12000)
    expect(q("#analytics-composition .chart-center strong")).to_have_text("—")
    no_analysis_loader()
    assert set(q("#analytics-heatmap .heat-day").evaluate_all("(els)=>els.map(e=>e.dataset.status)"))=={"unknown"}
    assert_meter_text("—","用量未报告（统计中）")
    usage.update(status="ready",today=usage_day.copy(),total=usage_total.copy(),sessions={"total":3,"scanned":3,"unavailable":0})
    assert_meter_text("163","163 Token",timeout=7000)
    no_analysis_loader()
    top.keyboard.press("Escape");expect(q("#token-usage-info")).to_be_hidden();expect(q("#token-usage")).to_be_focused()
    # Reopen immediately rather than waiting out network-failure backoff.
    # This also verifies closed polling at the normal healthy 2.5s interval.
    analytics_down[0]=False;analytics.update(status="ready",periods=saved_periods)
    q("#token-usage").click();expect(q('#analytics-heatmap [data-day="2026-10-11"]')).to_have_attribute("data-status","ready",timeout=8000)
    no_analysis_loader()
    expect(q("#analytics-today")).to_have_attribute("aria-pressed","true")
    expect(q("#analytics-total")).to_have_attribute("aria-pressed","false")
    expect(q("#analytics-composition .chart-center strong")).to_have_text("163")
    # A short initial calendar fragment should keep its dates but not crowd
    # out the label for January, the first complete month of this window.
    usage["day"]="2026-12-29"
    expect(q("#analytics-heat-range")).to_have_text("2025-12-30 至 2026-12-29",timeout=8000)
    expect(q('#analytics-heatmap [data-day="2025-12-30"]')).to_have_count(1)
    expect(q('#analytics-heatmap [data-day="2025-12-31"]')).to_have_count(1)
    expect(q("#analytics-heatmap .heat-day")).to_have_count(365)
    expect(q('#analytics-heatmap .heat-month[title="2025-12"]')).to_have_count(0)
    expect(q('#analytics-heatmap .heat-month[title="2026-01"]')).to_have_text("1月")
    expect(q("#analytics-heatmap .heat-month")).to_have_count(12)
    labels=q("#analytics-heatmap .heat-month").evaluate_all("(nodes)=>nodes.map(n=>{const r=n.getBoundingClientRect();return [r.left,r.right]})")
    assert all(a[1]<=b[0]+1 for a,b in zip(labels,labels[1:])),labels
    usage["day"]="2026-12-31"
    top.keyboard.press("Escape");expect(q("#token-usage-info")).to_be_hidden()
    closed_reads=len(analytics_reads);top.wait_for_timeout(3400);assert len(analytics_reads)==closed_reads,"Closed modal must stop analytics polling"
    print("PASS: analytics 200 detail-unavailable retains exact known/partial daily cells; transport failure resets activity to unknown while independent usage still works.",flush=True)
    print("PASS: removed all four visible analysis notes/speed, preserves title/ARIA including partial; one-line full duration 48m 16s / 109h 49m / 1000h 16m / unknown, 1920/1282/narrow fits. Streamlined modal, no old metadata/table DOM, heatmap first, today default on every open, preserves explicit cumulative through refresh, no loading bar in any host state, only nonzero heat legend, 1920/1282/760/620/360 geometry, independent failure, exact today-only compact usage, six charts/ranks, 365-day heatmap keyboard/hover, retained focus/position, no writes.",flush=True)
    top.set_viewport_size({"width":1200,"height":740})
    q("#search").focus();page.evaluate("window.__originalMeterCard=document.querySelector('.card')")
    usage.update(status="partial");usage["total"].update(missingCalls=1,cacheReadIncomplete=1,cacheReadTokens=0,unclassifiedCacheTokens=560)
    # No special signal: consume the metering timer while the normal state stays unchanged.
    assert_meter_text("163","163 Token（部分记录）",timeout=6000)
    expect(q("#search")).to_be_focused();assert page.evaluate("window.__originalMeterCard===document.querySelector('.card')")
    q("#token-usage").click();expect(q("#analytics-composition-heading")).to_have_attribute("title",re.compile("部分统计不完整"),timeout=8000)
    expect(q("#analytics-today")).to_have_attribute("aria-pressed","true")
    q("#analytics-total").click()
    expect(q("#analytics-composition-heading")).to_have_attribute("title",re.compile("缺失 1 次用量记录"))
    no_analysis_loader()
    assert_meter_text("163","163 Token（部分记录）")
    usage["today"].update(missingCalls=1,incompleteCalls=2)
    assert_meter_text("163","163 Token（部分记录；缺失 1 次用量记录；2 次用量记录不完整）",timeout=6000)
    usage.update(status="ready",today=None,total=usage_total.copy())
    assert_meter_text("—","用量未报告",timeout=6000)
    no_analysis_loader()
    usage_down[0]=True;assert_meter_text("—","用量未报告（暂不可用）",timeout=7000)
    expect(q("#new")).to_be_enabled();expect(q("#page-error")).to_be_hidden()
    usage_down[0]=False;usage.update(status="ready",today=usage_day.copy(),total=usage_total.copy())
    assert_meter_text("163","163 Token",timeout=7800)
    top.keyboard.press("Escape");expect(q("#token-usage-info")).to_be_hidden();assert not writes and not executions
    # Exact decimal engineering suffixes, independent of UI locale, including
    # rounding from 999,999 to 1M instead of displaying 1000k.
    for amount,compact,exact in [(0,"0","0"),(999,"999","999"),(1000,"1k","1,000"),(999999,"1M","999,999"),(70200000,"70.2M","70,200,000"),(1000000000,"1B","1,000,000,000")]:
        usage["today"].update(totalTokens=amount)
        usage["total"].update(totalTokens=9000000000,inputTokens=8999999000,outputTokens=1000)
        assert_meter_text(compact,exact+" Token",timeout=6800)
        if amount==70200000:
            for w,h in [(1920,1032),(1282,820),(760,420),(620,640),(360,440)]:
                top.set_viewport_size({"width":w,"height":h});assert_full_height();assert_meter_geometry(w)
                # The number remains fully visible even with the compact label.
                assert today_value.is_visible()
                if w>=620:expect(meter.locator(".usage-unit")).to_be_visible()
                else:expect(meter.locator(".usage-unit")).to_be_hidden()
                if environ.get("DSH_TEST_ANALYTICS_SCREENSHOT") and w in (1282,360):
                    destination=Path(environ["DSH_TEST_ANALYTICS_SCREENSHOT"])
                    q(".topbar").screenshot(path=str(destination.with_name(destination.stem+"-meter-%d.png"%w)))
            top.set_viewport_size({"width":1200,"height":740})
    usage.update(today=usage_day.copy(),total=usage_total.copy())
    assert_meter_text("163","163 Token",timeout=6800)
    # Changes to the unrelated all-time bucket must not alter the compact today button.
    usage["total"].update(totalTokens=10000000001)
    prior=len(usage_reads);top.wait_for_timeout(2300);assert len(usage_reads)>prior
    assert_meter_text("163","163 Token")
    usage.update(total=usage_total.copy())
    assert not writes and not executions and not errors,errors
    print("PASS: today-only outlined 116×32 header button adjacent to project label at 1920/1282/760/620/360; 0 vs unreported, k/M/B rounding, exact today title/ARIA and state without badges, partial/missing/404 recovery, keyboard/mouse modal entry; no card redraw, lost focus or sends.",flush=True)
    if environ.get("DSH_TEST_ANALYTICS_ONLY")=="1":return
    # Four lanes: every dashed placeholder is exactly the same height as a
    # collapsed short or long card, including the inline create action.
    long_title="非常长的任务标题"+"超长文本"*30
    long_project="完整项目名称"+"超长路径"*30
    state["B"][0]["status"]="doing";state["B"][0]["version"]+=1
    state["A"].append(card("A","geometry",title=long_title,workspaceTitle=long_project,status="doing"))
    expect(q(".card[data-id=geometry]")).to_be_visible(timeout=12000)
    # Normal-priority fixture A remains before high-priority fixture B in API order.
    assert q("[data-status=doing] .card").evaluate_all("(els)=>els.map(e=>e.dataset.id)")==["geometry","old-b"]
    def verify_geometry():
        short=q(".card[data-id=old-b]");long=q(".card[data-id=geometry]")
        for tile in (short,long):
            expect(tile).to_have_attribute("data-expanded","false")
            title=tile.locator(".card-title-text").bounding_box()
            project=tile.locator(".card-project").bounding_box()
            arrow=tile.locator(".card-chevron").bounding_box()
            assert title["x"]+title["width"]<=project["x"]+1
            assert project["x"]+project["width"]<=arrow["x"]+1
            assert abs(title["y"]+title["height"]/2-project["y"]-project["height"]/2)<=2
            assert abs(project["y"]+project["height"]/2-arrow["y"]-arrow["height"]/2)<=2
        for selector in (".card-title-text",".card-project span"):
            assert long.locator(selector).evaluate("el => getComputedStyle(el).whiteSpace==='nowrap' && getComputedStyle(el).textOverflow==='ellipsis' && el.scrollWidth>el.clientWidth")
        expect(long.locator(".card-title")).to_have_attribute("aria-label",long_title)
        expect(long.locator(".card-title-text")).to_have_attribute("title",long_title)
        expect(long.locator(".card-project")).to_have_attribute("title",long_project)
        heights=q(".card[data-expanded=false],.lane-empty:not([hidden])").evaluate_all("els=>els.map(e=>e.getBoundingClientRect().height)")
        assert heights and max(heights)-min(heights)<.5 and abs(heights[0]-42)<.5,heights
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    for width,height in ((1200,740),(1200,520),(820,600),(760,420),(360,740),(360,440)):
        top.set_viewport_size({"width":width,"height":height});assert_full_height()
        expect(q("[data-status=todo] .lane-empty button")).to_be_visible()
        expect(q("[data-status=review] .lane-empty")).to_be_visible();verify_geometry()
    for row,status in ((state["B"][0],"todo"),(state["A"][0],"todo"),(state["O"][0],"review")):
        row["status"]=status;row["version"]+=1
    expect(q("[data-status=doing] .lane-empty")).to_be_visible(timeout=12000)
    for width,height in ((1200,740),(1200,520),(820,600),(760,420),(360,740),(360,440)):
        top.set_viewport_size({"width":width,"height":height});assert_full_height()
        expect(q("[data-status=done] .lane-empty")).to_be_visible();verify_geometry()
    state["A"].clear();state["O"][0]["status"]="done";state["O"][0]["version"]+=1
    top.set_viewport_size({"width":1200,"height":520})
    expect(q(".card[data-id=geometry]")).to_have_count(0,timeout=12000)
    # Real scroll containers: two long lists scroll independently, headers stay
    # put while external snapshot changes preserve the scrolled/expanded card.
    before_layout_writes=len(writes)
    for i in range(20):
        state["A"].append(card("A","scroll-doing-"+str(i),title="执行长列表 "+str(i),status="doing"))
        state["A"].append(card("A","scroll-review-"+str(i),title="验收长列表 "+str(i),status="review",executionPrompt="初始执行 Prompt"))
    doing_cards=q('[data-status=doing] .cards');review_cards=q('[data-status=review] .cards')
    last=q('.card[data-id=scroll-review-19]')
    expect(last).to_have_count(1,timeout=12000)
    assert doing_cards.evaluate("e=>e.scrollHeight>e.clientHeight") and review_cards.evaluate("e=>e.scrollHeight>e.clientHeight")
    head=q('[data-status=review] .lane-head');head_y=head.bounding_box()["y"]
    review_cards.evaluate("e=>e.scrollTop=e.scrollHeight")
    assert review_cards.evaluate("e=>e.scrollTop")>0 and doing_cards.evaluate("e=>e.scrollTop")==0
    assert abs(head.bounding_box()["y"]-head_y)<1
    last.locator(".card-project").click();expect(last).to_have_attribute("data-expanded","true")
    review_cards.evaluate("e=>e.scrollTop=e.scrollHeight")
    review_scroll=review_cards.evaluate("e=>e.scrollTop")
    # Snapshot change arrives from another project/card, not from user action.
    state["A"].append(card("A","new-external",title="外部新增任务",status="doing"))
    expect(q('.card[data-id=new-external]')).to_have_count(1,timeout=12000)
    expect(last).to_have_attribute("data-expanded","true")
    assert abs(review_cards.evaluate("e=>e.scrollTop")-review_scroll)<2
    assert doing_cards.evaluate("e=>e.scrollTop")==0 and abs(head.bounding_box()["y"]-head_y)<1
    assert_full_height()
    # Actual drag from a scrolled review lane must focus detail approval only.
    last.drag_to(q('[data-status=done]'))
    expect(q("#feedback-approve")).to_be_focused();assert len(writes)==before_layout_writes and not executions
    close_detail()
    # No-change polling must not replace a focused card control or reset scroll.
    review_cards.evaluate("e=>e.scrollTop=e.scrollHeight")
    review_scroll=review_cards.evaluate("e=>e.scrollTop")
    assert last.locator(".card-title").evaluate("e=>{window.__sameCardTitle=e;return true}")
    wait_poll()
    assert last.locator(".card-title").evaluate("e=>e===window.__sameCardTitle")
    assert abs(review_cards.evaluate("e=>e.scrollTop")-review_scroll)<2
    # Updating the *focused card itself* rebuilds its title control. Keep
    # semantic keyboard focus, but never jump back to that title after the
    # reader has manually scrolled to other tasks in the lane.
    focused_title=last.locator(".card-title")
    focused_title.focus();expect(focused_title).to_be_focused()
    review_cards.evaluate("e=>e.scrollTop=0")
    review_scroll=review_cards.evaluate("e=>e.scrollTop")
    assert review_scroll==0
    assert focused_title.bounding_box()["y"]>review_cards.bounding_box()["y"]+review_cards.bounding_box()["height"]
    assert focused_title.evaluate("e=>{window.__changedCardTitle=e;return document.activeElement===e}")
    changed=next(c for c in state["A"] if c["id"]=="scroll-review-19")
    changed.update(executionPrompt="外部更新当前聚焦任务的 Prompt",version=changed["version"]+1)
    expect(last.locator(".card-prompt")).to_have_text("外部更新当前聚焦任务的 Prompt",timeout=12000)
    assert focused_title.evaluate("e=>e!==window.__changedCardTitle&&!window.__changedCardTitle.isConnected")
    expect(focused_title).to_be_focused();expect(last).to_have_attribute("data-expanded","true")
    assert abs(review_cards.evaluate("e=>e.scrollTop")-review_scroll)<2,"Focused card update must not scroll it into view"
    assert focused_title.bounding_box()["y"]>review_cards.bounding_box()["y"]+review_cards.bounding_box()["height"]
    assert len(writes)==before_layout_writes and not executions
    # Headless Chromium may keep multiple pages visible. Simulate a visibility
    # transition on the real document and exercise production event handlers,
    # rather than simulating the polling function or merely assuming a tab hid.
    assert page.evaluate("document.visibilityState") == "visible"
    page.evaluate("""()=>{
        Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    assert page.evaluate("document.visibilityState")=="hidden"
    # Drain callback(s) already in transit when the document became hidden.
    top.wait_for_timeout(150)
    hidden_reads=reads[0]; hidden_usage=len(usage_reads)
    state["A"].append(card("A","hidden-external",title="隐藏时外部新增任务",status="doing"))
    page.evaluate("()=>{window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('online'));}")
    top.wait_for_timeout(2600)
    assert reads[0]==hidden_reads,"Hidden board must suspend state GETs"
    assert len(usage_reads)==hidden_usage,"Hidden board must suspend usage GETs"
    assert q('.card[data-id=hidden-external]').count()==0
    assert len(writes)==before_layout_writes and not executions
    page.evaluate("()=>{delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'));}")
    assert page.evaluate("document.visibilityState")=="visible"
    wait_poll(hidden_reads,timeout=1.2)
    expect(q("#usage-today")).to_have_text("163");assert len(usage_reads)>hidden_usage
    expect(q('.card[data-id=hidden-external]')).to_have_count(1,timeout=2000)
    assert len(writes)==before_layout_writes and not executions
    state["A"].clear();top.set_viewport_size({"width":1200,"height":740})
    expect(last).to_have_count(0,timeout=12000)
    # Native evidence only: a real blocking question, generic native approval,
    # timed continuation between turns, and an actual related resumed turn.
    # All mutations below are simulated external Host snapshots, not UI writes.
    native_title="DSH 原生等待测试"
    waiter=card("A","native-wait",title=native_title,status="doing",sessionId="a-session",checklist=[{"text":"交付检查","done":False}])
    original_turn=7;attempt="native-attempt"
    qtext="请确认参数 <img onerror=fixture>\n**保留原文**"
    question={"callId":"PRIVATE-CALL-ID","turn":original_turn,"state":"open","items":[{"id":"PRIVATE-ITEM-ID","question":qtext,"options":["PRIVATE-OPTION"]}]}
    waiter["execution"]={"id":attempt,"phase":"waiting","sessionId":"a-session","turn":original_turn,
        "nativeWait":{"kind":"live","currentTurn":original_turn,"relatedTurns":[original_turn],"questions":[question]}}
    state["A"].append(waiter);native=q('.card[data-id=native-wait]')
    expect(native).to_have_count(1,timeout=12000);expect(native).to_have_attribute("data-expanded","false")
    expect(native.locator(".execution-badge")).to_be_hidden()
    view_card(native);expect(native.locator(".execution-badge")).to_have_text("等待用户回复")
    expect(q("#detail .detail-phase")).to_have_text("等待用户回复")
    expect(q("#detail-native-wait-title")).to_have_text("等待用户回复")
    expect(q("#detail-native-wait-hint")).to_contain_text("本轮尚未结束")
    expect(q("#detail-native-wait-count")).to_have_text("1 组待回复问题")
    expect(q("#detail-native-questions li")).to_have_count(1)
    assert q("#detail-native-questions li").text_content()==qtext
    assert not q("#detail-native-questions img,#detail-native-questions strong,#detail-native-wait input,#detail-native-wait textarea,#detail-native-wait button").count()
    assert "PRIVATE-CALL-ID" not in q("#detail-native-wait").inner_text() and "PRIVATE-ITEM-ID" not in q("#detail-native-wait").inner_text() and "PRIVATE-OPTION" not in q("#detail-native-wait").inner_text()
    expect(q("#detail-open-session")).to_have_text("打开会话处理")
    expect(q("#detail-edit")).to_be_disabled();expect(q("#detail-delete")).to_be_disabled();expect(q("#detail-execute")).to_be_hidden()
    expect(q("#feedback-approve")).to_be_hidden();expect(q("#feedback-form")).to_be_hidden();expect(q("#detail-checklist input")).to_be_disabled()
    expect(native.locator(".cancel-action")).to_be_visible();expect(native).to_have_attribute("draggable","false")
    before_native=len(writes);before_opens=len(opens);before_exec=len(executions)
    page.click("#detail-open-session");expect(q("#detail")).to_be_hidden()
    until=time.monotonic()+5
    while len(opens)==before_opens and time.monotonic()<until:top.wait_for_timeout(50)
    assert len(opens)==before_opens+1 and opens[-1]=={"type":"board-open-session","id":"a-session","workspaceId":"A"}
    assert len(writes)==before_native and len(executions)==before_exec
    # A live approval pause may carry no public question text; display no invented
    # content or in-board approval form. It still uses the official conversation.
    waiter["execution"]["nativeWait"]["questions"]=[];waiter["version"]+=1
    expect(native.locator(".native-wait-count")).to_have_count(0,timeout=12000)
    view_card(native);expect(q("#detail-native-wait-hint")).to_contain_text("审批")
    expect(q("#detail-native-wait-count")).to_be_hidden();expect(q("#detail-native-questions")).to_be_hidden();close_detail()
    # A timed native question has outlived the original finished turn. Other
    # settled calls are not shown as questions and no cancellation/retry is offered.
    question["state"]="continued"
    second={"callId":"native-second","turn":original_turn,"state":"continued","items":[{"id":"native-second-id","question":"请补充第二组问题"}]}
    closed=[{"callId":"old-"+status,"turn":original_turn,"state":status,"items":[{"id":"old-item","question":"不应显示旧问题 "+status}]} for status in ("answered","resolved","closed")]
    waiter["execution"]["nativeWait"]={"kind":"continued","currentTurn":None,"relatedTurns":[original_turn],"questions":[question,second,*closed]}
    waiter["handoffs"].append({"attemptId":attempt,"sessionId":"a-session","turn":original_turn,"at":"2025-01-01T00:00:01Z","text":"**本轮已结束，仍等待原生续答**"})
    waiter["version"]+=1
    expect(native.locator(".native-wait-count")).to_have_text("2 组待回复问题",timeout=12000)
    assert not native.locator(".cancel-action").count()
    view_card(native);expect(q("#detail-native-wait-hint")).to_contain_text("上一轮已结束")
    expect(q("#detail-native-questions li")).to_have_count(2)
    assert "不应显示旧问题" not in q("#detail-native-wait").inner_text()
    expect(q("#detail-messages [data-role=assistant]")).to_have_count(1)
    expect(q("#detail-messages")).to_contain_text("DSH 本轮回复")
    expect(q("#detail-messages strong")).to_have_text("本轮已结束，仍等待原生续答")
    expect(q("#detail-edit")).to_be_disabled();expect(q("#detail-delete")).to_be_disabled();expect(q("#detail-execute")).to_be_hidden()
    expect(q("#feedback-approve")).to_be_hidden();expect(q("#feedback-form")).to_be_hidden()
    top.set_viewport_size({"width":360,"height":740});assert q("#detail").evaluate("el=>el.scrollWidth<=el.clientWidth+2")
    expect(q("#detail-open-session")).to_be_visible();top.set_viewport_size({"width":1200,"height":740})
    close_detail();native.drag_to(q('[data-status=review]'))
    expect(q('[data-status=doing] .card[data-id=native-wait]')).to_have_count(1);expect(q("#detail")).to_be_hidden()
    assert len(writes)==before_native and len(executions)==before_exec
    view_card(native);page.click("#detail-open-session");expect(q("#detail")).to_be_hidden()
    until=time.monotonic()+5
    while len(opens)<before_opens+2 and time.monotonic()<until:top.wait_for_timeout(50)
    assert opens[-1]=={"type":"board-open-session","id":"a-session","workspaceId":"A"} and len(opens)==before_opens+2
    # Related turn running: preserve真实 running label, only unresolved count,
    # never offer generic cancellation of a non-original native answer turn.
    question["state"]="answered";question["replyTurn"]=8
    waiter["execution"].update(phase="running",nativeWait={"kind":"running","currentTurn":8,"relatedTurns":[original_turn,8],"questions":[question,second,*closed]});waiter["version"]+=1
    expect(native.locator(".execution-badge")).to_have_text("执行中",timeout=12000)
    expect(native.locator(".native-wait-count")).to_have_text("1 组待回复问题")
    assert not native.locator(".cancel-action").count();view_card(native)
    expect(q("#detail-native-wait-hint")).to_contain_text("正在执行")
    expect(q("#detail-native-questions li")).to_have_text("请补充第二组问题")
    expect(q("#detail-execute")).to_be_hidden();expect(q("#detail-delete")).to_be_disabled()
    # Host cannot prove a continuation: keep it protected, not a resend/retry.
    waiter["execution"].update(phase="uncertain",nativeWait={"kind":"uncertain","currentTurn":None,"relatedTurns":[original_turn,8],"questions":[question,second,*closed]});waiter["version"]+=1
    expect(q("#detail .detail-phase")).to_have_text("需要核验",timeout=12000)
    expect(q("#detail-native-wait-hint")).to_contain_text("不要重新派发任务")
    expect(q("#detail-execute")).to_be_hidden();expect(q("#detail-open-session")).to_have_text("打开会话处理")
    expect(q("#detail-edit")).to_be_disabled();expect(q("#detail-delete")).to_be_disabled();assert not native.locator(".cancel-action").count()
    # Actual final handoff after native replies. Multiple handoffs for the same
    # attempt remain chronologically visible, and normal review returns. The
    # final plain-text question is not treated as native waiting evidence.
    second["state"]="resolved"
    waiter["execution"].update(phase="finished",nativeWait={"kind":"settled","currentTurn":None,"relatedTurns":[original_turn,8],"questions":[question,second,*closed]})
    waiter["status"]="review";waiter["version"]+=1
    waiter["handoffs"].append({"attemptId":attempt,"sessionId":"a-session","turn":8,"at":"2025-01-01T00:00:02Z","text":"交付完成。请问是否还有其他要求？"})
    expect(q("#detail .detail-phase")).to_have_text("待验收",timeout=12000)
    expect(q("#detail-native-wait")).to_be_hidden();expect(q("#detail-native-questions li")).to_have_count(0)
    expect(q("#detail-open-session")).to_have_text("打开会话")
    expect(q("#feedback-form")).to_be_visible();expect(q("#feedback-approve")).to_be_visible()
    expect(q("#detail-messages [data-role=assistant]")).to_have_count(2)
    expect(q("#detail-messages [data-role=assistant]").first).to_contain_text("DSH 本轮回复")
    expect(q("#detail-messages [data-role=assistant]").last).to_contain_text("DSH 最终回复")
    expect(q("#detail-messages [data-role=assistant]").last).to_contain_text("请问是否还有其他要求？")
    assert len(writes)==before_native and len(executions)==before_exec
    close_detail();state["A"].clear();expect(native).to_have_count(0,timeout=12000)
    # Ordinary assistant punctuation and natural-language questions without
    # official native proof never gain a waiting badge or new answer UI.
    plain=card("A","ordinary-question",title="普通自然语言问题",status="review",sessionId="a-session",execution={"id":"ordinary-attempt","phase":"finished","sessionId":"a-session","turn":3},handoffs=[{"attemptId":"ordinary-attempt","sessionId":"a-session","turn":3,"at":"2025-01-01T00:00:01Z","text":"请问是否希望继续？"}])
    state["A"].append(plain);ordinary=q('.card[data-id=ordinary-question]');expect(ordinary).to_have_count(1,timeout=12000)
    view_card(ordinary);expect(q("#detail .detail-phase")).to_have_text("待验收");expect(q("#detail-native-wait")).to_be_hidden()
    expect(q("#feedback-form")).to_be_visible();expect(q("#feedback-approve")).to_be_visible();expect(q("#detail-messages")).to_contain_text("请问是否希望继续？")
    # Session-wide authoritative snapshots supersede historical turn proofs.
    # A user's pending review draft is retained while native turns start/settle;
    # the iframe must neither send it nor offer a second action while busy.
    page.fill("#detail-feedback","暂存的个人意见，不应自动发送")
    def session_snapshot(status,phase,kind,current,questions=None):
        plain.update(status=status,version=plain["version"]+1)
        e=plain["execution"]
        e.update(kind="observed",phase=phase,sessionProgress={"scope":"session","kind":kind,
            "currentTurn":current,"startTurn":3,"lastTurn":current if current is not None else 3,
            "questions":questions or []})
        # A superseded v119 status must not be resurrected.
        e["nativeWait"]={"kind":"continued","questions":[{"state":"continued","items":[{"question":"旧问题不可见"}]}]}
    session_snapshot("doing","running","queued",None)
    expect(q("#detail .detail-status")).to_have_text("进行中",timeout=12000)
    expect(q("#detail-native-wait")).to_be_hidden();expect(q("#detail .detail-phase")).to_have_text("会话已排队")
    expect(q("#feedback-approve")).to_be_hidden();expect(q("#feedback-send")).to_be_disabled()
    expect(q("#detail-feedback")).to_have_value("暂存的个人意见，不应自动发送")
    assert not ordinary.locator(".cancel-action").count()
    session_snapshot("doing","running","running",4)
    expect(q("#detail .detail-phase")).to_have_text("执行中",timeout=12000)
    expect(ordinary.locator(".cancel-action")).to_have_count(1)
    expect(q("#detail-native-wait")).to_be_hidden();expect(q("#detail-execute")).to_be_hidden()
    expect(q("#detail-open-session")).to_have_text("打开会话")
    session_snapshot("doing","waiting","live",4,[{"callId":"private-current","state":"open","items":[{"question":"当前会话要等你确认"}]}])
    expect(q("#detail-native-questions li")).to_have_text("当前会话要等你确认",timeout=12000)
    assert "旧问题不可见" not in q("#detail").inner_text() and "private-current" not in q("#detail").inner_text()
    expect(ordinary.locator(".cancel-action")).to_have_count(1);expect(q("#detail-open-session")).to_have_text("打开会话处理")
    session_snapshot("doing","uncertain","uncertain",None)
    expect(q("#detail-native-wait-title")).to_have_text("会话状态需要核验",timeout=12000)
    expect(q("#detail-execute")).to_be_hidden();expect(ordinary.locator(".cancel-action")).to_have_count(0)
    session_snapshot("doing","failed","settled",None)
    expect(q("#detail .detail-phase")).to_have_text("执行失败",timeout=12000)
    expect(q("#detail-execute")).to_be_hidden();expect(q("#detail-native-wait")).to_be_hidden()
    expect(q("#feedback-status")).to_contain_text("不会重发")
    session_snapshot("review","finished","settled",None)
    expect(q("#detail .detail-status")).to_have_text("待验收",timeout=12000)
    expect(q("#feedback-send")).to_be_enabled();expect(q("#detail-feedback")).to_have_value("暂存的个人意见，不应自动发送")
    expect(q("#detail-native-wait")).to_be_hidden();expect(q("#feedback-approve")).to_be_visible()
    page.fill("#detail-feedback","")
    session_snapshot("done","finished","settled",None)
    expect(q("#detail .detail-status")).to_have_text("已完成",timeout=12000);expect(q("#feedback-approve")).to_be_hidden()
    session_snapshot("doing","running","running",5)
    expect(q("#detail .detail-status")).to_have_text("进行中",timeout=12000);expect(q("#detail-execute")).to_be_hidden()
    expect(q("#detail-native-wait")).to_be_hidden();expect(ordinary.locator(".cancel-action")).to_have_count(1)
    assert len(writes)==before_native and len(executions)==before_exec and not reworks
    print("PASS: session-wide queued, normal running, real native wait, uncertain, observed failure and settled review; review/done reopen on external state, no fabricated question or replay; draft and open detail retained.",flush=True)
    close_detail();state["A"].clear();expect(ordinary).to_have_count(0,timeout=12000)
    assert len(writes)==before_native and len(executions)==before_exec
    legacy=q(".card[data-id=old-b]")
    assert "description" not in q("#search").get_attribute("placeholder").lower()
    expect(q("#search")).to_have_attribute("placeholder","搜索标题或执行 Prompt…")
    view_card(legacy);expect(q("#detail-prompt")).to_have_text("未填写")
    assert not q("#description,#detail-description,.card-desc,.card-prompt").count()
    assert legacy_description not in q("#detail").inner_text()
    page.click("#detail-edit");expect(q("#execution-prompt")).to_have_value("")
    assert not q("#description").count()
    assert not q("#priority,#priority-filter,[data-priority]").count()
    assert "高优先级" not in q("#detail-meta").inner_text()
    # Removing a checked earlier row must not transfer true to the later
    # unchecked row, even if a new item reuses the deleted text.
    assert q(".check-row").evaluate_all("(els)=>els.map(e=>e.dataset.done)")==["true","false"]
    q(".check-row").first.get_by_role("button",name="移除检查项").click()
    expect(q(".check-row input[type=text]")).to_have_value("旧未核对")
    page.click("#add-check");q(".check-row input[type=text]").last.fill("旧已核对")
    assert q(".check-row").evaluate_all("(els)=>els.map(e=>e.dataset.done)")==["false","false"]
    page.fill("#title","乙的旧任务已编辑");page.click("#save")
    assert writes[-1][2].keys()=={"version","title","checklist"}
    assert state["B"][0]["checklist"]==[{"text":"旧未核对","done":False},{"text":"旧已核对","done":False}]
    assert state["B"][0]["priority"]=="high" and state["B"][0]["description"]==legacy_description and "executionPrompt" not in state["B"][0]
    close_detail();legacy.locator(".card-title").click();expect(legacy).to_have_attribute("data-expanded","false")
    page.fill("#search",legacy_description);expect(legacy).to_have_count(0);page.click("#reset")
    state["B"][0]["executionPrompt"]="历史保留的执行Prompt关键词";state["B"][0]["version"]+=1
    page.fill("#search","执行Prompt关键词");expect(legacy).to_have_count(1,timeout=12000)
    expand(legacy);expect(legacy.locator(".card-prompt")).to_have_text("历史保留的执行Prompt关键词")
    assert legacy_description not in legacy.inner_text()
    view_card(legacy);expect(q("#detail-prompt")).to_have_text("历史保留的执行Prompt关键词")
    close_detail();legacy.locator(".card-title").click();expect(legacy).to_have_attribute("data-expanded","false")
    page.click("#reset")
    # A saved model no longer available must be rejected inside detail, no native dispatch.
    state["B"][0]["modelSelection"]={"provider":"missing-provider","model":"missing-model"}
    state["B"][0]["version"]+=1
    expand(legacy);expect(legacy.locator(".model-label")).to_contain_text("missing-model")
    view_card(legacy);expect(q("#detail-execute")).to_have_text("开始执行");page.click("#detail-execute")
    expect(q("#detail-error")).to_contain_text("当前不可用")
    assert not executions and not bridge_errors and state["B"][0]["status"]=="todo"
    close_detail();legacy.locator(".card-title").click()
    state["B"][0]["modelSelection"]=None;state["B"][0]["version"]+=1
    expand(legacy);expect(legacy.locator(".model-label")).to_have_text("DSH 默认模型",timeout=12000)
    legacy.locator(".card-title").click()
    base_writes=len(writes)
    page.click("#new");expect(q("#workspace")).to_have_value("");expect(q("#save")).to_be_disabled();expect(q("#status")).to_be_disabled();expect(q("#status")).to_have_value("todo")
    page.select_option("#workspace","B")
    occupied=q('#session option[value="b-session"]');expect(occupied).to_be_disabled();assert "乙的旧任务已编辑" in occupied.text_content()
    page.select_option("#workspace","A");expect(q("#session")).to_have_value("")
    assert q("#session option").evaluate_all("(opts)=>opts.map(o=>o.value)")==["","a-session"]
    page.fill("#title","<img onerror=test> 甲任务");page.fill("#execution-prompt","执行原文\n\n第二段  ")
    wanted=json.dumps(["fixture-provider","thinker"],separators=(",",":"))
    simple=json.dumps(["fixture-provider","simple"],separators=(",",":"))
    page.select_option("#model",wanted);expect(q("#effort-field")).to_be_visible();page.select_option("#reasoning","high")
    page.select_option("#model",simple);expect(q("#effort-field")).to_be_hidden()
    page.select_option("#model",wanted);expect(q("#reasoning")).to_have_value("");page.select_option("#reasoning","high")
    page.click("#add-check");q(".check-row input[type=text]").fill("核对成果")
    page.click("#add-check");q(".check-row input[type=text]").last.fill("确认可交付")
    assert not q("#editor input[type=checkbox],#priority").count()
    expect(q("#check-count")).to_have_text("2 项")
    assert q(".check-row").evaluate_all("(els)=>els.map(e=>e.dataset.done)")==["false","false"]
    page.click("#save")
    a=q(".card[data-workspace=A]"); b=q(".card[data-id=old-b]")
    expect(a.locator(".card-title")).to_have_text("<img onerror=test> 甲任务")
    expect(a.locator(".card-project")).to_have_text("甲项目"); assert not a.locator("img").count()
    assert writes[-1][2]["executionPrompt"]=="执行原文\n\n第二段  "
    assert writes[-1][2]["modelSelection"]=={"provider":"fixture-provider","model":"thinker","reasoningEffort":"high"}
    assert executions==[], "Saving a new todo must not execute"
    assert "description" not in writes[-1][2] and "priority" not in writes[-1][2]
    assert writes[-1][2]["checklist"]==[{"text":"核对成果","done":False},{"text":"确认可交付","done":False}]

    # Newly created and pre-existing cards show only project/title by default.
    expect(a).to_have_attribute("data-expanded","false")
    expect(a.locator(".card-body")).to_be_hidden();expect(a.locator(".card-detail")).to_be_hidden()
    expect(a.locator(".card-title")).to_have_attribute("aria-expanded","false")
    compact_height=a.bounding_box()["height"]
    a.locator(".card-project").click();expect(a).to_have_attribute("data-expanded","true")
    expect(q("#detail")).to_be_hidden();expect(a.locator(".card-detail")).to_be_visible()
    assert a.bounding_box()["height"]>compact_height+20
    a.locator(".card-project").click();expect(a).to_have_attribute("data-expanded","false")
    title=a.locator(".card-title");title.focus();title.press("Enter")
    expect(title).to_have_attribute("aria-expanded","true")
    title.press("Space");expect(title).to_have_attribute("aria-expanded","false")
    expect(q("#detail")).to_be_hidden();assert not executions and len(writes)==base_writes+1
    # Expansion survives global refresh and hiding via a filter.
    expand(a);wait_poll();expect(a).to_have_attribute("data-expanded","true")
    expect(b).to_have_attribute("data-expanded","false")
    page.fill("#search","乙");expect(a).to_have_count(0);page.click("#reset")
    expect(a).to_have_attribute("data-expanded","true")
    # Only the explicit detail action opens the independent read view.
    view_card(a)
    expect(q("#detail-delete")).to_be_enabled()
    assert not a.get_by_role("button",name="删除任务",exact=True).count()
    assert not q("#detail-description,#description").count()
    expect(q("#detail-prompt")).to_contain_text("第二段")
    assert q("#detail").bounding_box()["width"]>750 and not q("#detail img").count()
    close_detail();expect(a).to_have_attribute("data-expanded","true")
    # Attempting to drag a real action button must not run it or open/collapse a card.
    assert not q(".card .execute-action").count()
    a.locator(".card-detail").drag_to(q("[data-status=doing]"))
    expect(q("[data-status=todo] .card[data-workspace=A]")).to_have_count(1)
    expect(q("#detail")).to_be_hidden();expect(a).to_have_attribute("data-expanded","true")
    assert not executions and len(writes)==base_writes+1
    view_card(a);expect(q("#detail-execute")).to_have_text("开始执行")
    failure["bridge"]="error"
    page.click("#detail-execute");expect(q("#detail-execute")).to_be_disabled()
    q("#detail-execute").evaluate("b=>b.click()")
    expect(q("#detail-error")).to_contain_text("模拟启动失败");expect(q("#detail-execute")).to_be_enabled()
    assert len(bridge_errors)==1 and not executions and state["A"][0]["status"]=="todo"
    page.click("#detail-execute");expect(q("#detail-execute")).to_be_disabled()
    q("#detail-execute").evaluate("b=>b.click()")  # disabled busy control cannot dispatch twice
    expect(q("#detail .detail-phase")).to_have_text("执行中")
    expect(q("#detail-delete")).to_be_disabled()
    expect(q("#detail-execute")).to_be_hidden();expect(q("#detail")).to_be_visible()
    expect(a.locator(".execution-badge")).to_have_text("执行中");close_detail()
    assert len(executions)==1 and executions[0]["workspaceId"]=="A" and len(writes)==base_writes+1
    assert a.get_attribute("draggable")=="false"
    edit_card(a.locator(".card-title"))
    expect(q("#execution-prompt")).to_have_value("执行原文\n\n第二段  ")
    for name in ("#title","#execution-prompt","#model","#reasoning","#status","#session","#add-check","#delete"):
        expect(q(name)).to_be_disabled()
    page.click("#cancel");expect(q("#detail")).to_be_visible()
    expect(q("#detail-checklist input[type=checkbox]")).to_have_count(2)
    expect(q("#detail-checklist input[type=checkbox]").first).to_be_disabled()
    expect(q("#detail-check-count")).to_contain_text("0/2")
    # Actual waiting remains and old intervention/comments persist only as historical data.
    state["A"][0]["intervention"]={"mode":"required","note":"历史介入备注"}
    state["A"][0]["history"].append({"at":"2025-01-01T00:00:01Z","text":"旧人工介入记录"})
    state["A"][0]["comments"].append({"id":"old-human","at":"2025-01-01T00:00:01Z","text":"<img onerror=fixture> 旧评论 **纯文本**"})
    state["A"][0]["execution"]["phase"]="waiting";state["A"][0]["version"]+=1
    expect(q("#detail .detail-phase")).to_have_text("等待用户回复",timeout=8000)
    expect(q("#feedback-form")).to_be_hidden()
    assert not q(".manual-badge,#intervention-note,#detail-comment").count()
    expect(q("#detail-messages [data-role=user]")).to_contain_text("<img onerror=fixture> 旧评论")
    assert not q("#detail-messages img").count()
    expect(q("#detail-messages [data-role=user]")).to_contain_text("**纯文本**")
    assert not q("#detail-messages [data-role=user] strong").count()
    expect(q("#execution-records")).not_to_have_attribute("open","")
    assert "旧人工介入记录" not in q("#detail-messages").inner_text()
    close_detail();a.get_by_role("button",name="取消执行：<img onerror=test> 甲任务").click();page.click("#confirm-yes")
    expect(q("#announce")).to_contain_text("等待 DSH 确认")
    expect(a.locator(".execution-badge")).to_have_text("等待用户回复")
    assert state["A"][0]["execution"]["phase"]=="waiting"
    view_card(a);expect(q("#detail .detail-phase")).to_have_text("等待用户回复")
    state["A"][0].update(status="review",version=state["A"][0]["version"]+1)
    state["A"][0]["execution"]["phase"]="finished"
    state["A"][0]["handoffs"].append({"attemptId":"attempt-1","sessionId":"a-session","turn":1,"at":"2025-01-01T00:00:02Z","text":'## 交接标题\n\n**加粗内容** 和 *斜体内容*\n\n- 项目一\n- 项目二\n\n> 引用说明\n\n```js\nconst example = 123;\n```\n\n| 名称 | 数值 |\n| --- | --- |\n| 测项 | 42 |\n\n[本地文件](./example.txt) [正常链接](https://example.invalid/) [危险](javascript:alert%281%29)\n\n![远端图片](https://example.invalid/never.png)\n\n真实最终回复 <img onerror=fixture> <script>alert(1)</script>','truncated':True})
    chat=q("#detail-messages")
    expect(chat).to_contain_text("DSH 最终回复（节选）",timeout=8000)
    expect(chat).to_contain_text("真实最终回复 <img onerror=fixture>")
    markdown=chat.locator(".agent-markdown")
    expect(markdown.locator("h2")).to_have_text("交接标题")
    expect(markdown.locator("strong")).to_have_text("加粗内容")
    expect(markdown.locator("em")).to_have_text("斜体内容")
    expect(markdown.locator("ul li")).to_have_count(2)
    expect(markdown.locator("blockquote")).to_contain_text("引用说明")
    expect(markdown.locator("pre code")).to_contain_text("const example")
    expect(markdown.locator("table")).to_contain_text("测项")
    expect(markdown).to_contain_text("本地文件")
    expect(markdown.locator("a")).to_have_count(1)
    expect(markdown.locator("a")).to_have_attribute("href","https://example.invalid/")
    assert not markdown.locator("img,script,iframe,object,[onerror],[onclick],a[href^=javascript],a[href^=file]").count()
    if environ.get("DSH_TEST_SCREENSHOT"):
        q("#detail .detail-body").evaluate("(e)=>{e.scrollTop=0}")
        q("#records-title").scroll_into_view_if_needed()
        q("#detail").screenshot(path=environ["DSH_TEST_SCREENSHOT"])

    assert chat.locator(".chat-message").evaluate_all("(els)=>els.map(e=>e.dataset.role)")==["user","assistant"]
    assert not chat.locator("img").count()
    # Editor is task-field-only even if a disabled status element is tampered with.
    page.click("#detail-edit");expect(q("#status")).to_be_disabled();expect(q("#status")).to_have_value("review")
    page.fill("#execution-prompt","更新的执行 Prompt")
    q("#status").evaluate("e=>e.value='doing'")
    page.click("#save");expect(q("#editor")).to_be_hidden()
    assert state["A"][0]["status"]=="review" and "status" not in writes[-1][2] and len(executions)==1
    close_detail()
    # No card review/rework shortcuts remain. Chat is the only explicit entry.
    assert not a.locator(".rework-action,.execute-action").count()
    assert not a.get_by_role("button",name="人工验收：<img onerror=test> 甲任务").count()
    before=len(writes);view_card(a)
    checks=q("#detail-checklist input[type=checkbox]")
    first=page.get_by_role("checkbox",name="核对成果",exact=True)
    second_checkbox=page.get_by_role("checkbox",name="确认可交付",exact=True)
    expect(checks).to_have_count(2);expect(q("#detail-check-count")).to_contain_text("0/2")
    assert q("#detail-check-wrap").evaluate("e=>!!(document.querySelector('#detail-messages').compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING) && !!(e.compareDocumentPosition(document.querySelector('#feedback-form'))&Node.DOCUMENT_POSITION_FOLLOWING)")
    expect(first).to_be_enabled();expect(second_checkbox).to_be_enabled()
    expect(q("#feedback-approve")).to_be_disabled();expect(q("#feedback-send")).to_be_disabled()
    page.fill("#detail-feedback","尚未发送的意见")
    # Hold the first actual PATCH at the browser fetch boundary; no optimistic
    # check and no second write are allowed before the first saves.
    page.evaluate("""()=>{const original=window.fetch.bind(window);window.__holdCheck=true;
      window.fetch=(url,opts)=>{
        if(window.__holdCheck&&opts?.method==='PATCH'&&JSON.parse(opts.body||'{}').checklist){
          window.__holdCheck=false;return new Promise(resolve=>window.__releaseCheck=()=>resolve(original(url,opts)));
        }return original(url,opts);
      };}""")
    first.click();expect(q("#detail-check-hint")).to_contain_text("正在保存")
    expect(first).not_to_be_checked();expect(first).to_be_disabled();expect(second_checkbox).to_be_disabled()
    expect(q("#feedback-approve")).to_be_disabled();second_checkbox.evaluate("e=>e.click()")
    assert len(writes)==before
    page.evaluate("()=>window.__releaseCheck()")
    expect(first).to_be_checked();expect(second_checkbox).to_be_enabled()
    expect(q("#detail-check-count")).to_contain_text("1/2")
    assert len(writes)==before+1 and set(writes[-1][2])=={"version","checklist"}
    assert state["A"][0]["checklist"]==[{"text":"核对成果","done":True},{"text":"确认可交付","done":False}]
    expect(q("#detail-feedback")).to_have_value("尚未发送的意见");expect(q("#feedback-approve")).to_be_disabled()
    # Stale version and uncertain network outcome both restore actual state.
    failure["checklist"]="stale";second_checkbox.click()
    expect(q("#detail-error")).to_contain_text("已刷新为服务器的实际勾选状态")
    expect(second_checkbox).not_to_be_checked();expect(second_checkbox).to_be_enabled()
    failure["checklist"]="before";second_checkbox.click()
    expect(q("#detail-error")).to_contain_text("已刷新为服务器的实际勾选状态")
    expect(second_checkbox).not_to_be_checked();expect(q("#detail-feedback")).to_have_value("尚未发送的意见")
    # Confirmed successful PATCH with subsequent GET failure still shows the
    # acknowledged server check; cannot approve while unsynchronized.
    failure["checklist"]="get-fail";second_checkbox.click()
    expect(q("#detail-error")).to_contain_text("本次勾选已确认保存")
    expect(second_checkbox).to_be_checked();expect(q("#detail-check-count")).to_contain_text("2/2")
    expect(q("#feedback-approve")).to_be_disabled();expect(q("#detail-check-refresh")).to_be_visible()
    # No manual refresh needed after connectivity returns.
    failure["state"]=None
    expect(q("#detail-check-refresh")).to_be_hidden(timeout=12000)
    expect(q("#feedback-approve")).to_be_enabled();expect(q("#detail-feedback")).to_have_value("尚未发送的意见")
    # Clearing a check is also immediately durable and blocks approval again.
    first.click();expect(first).not_to_be_checked();expect(first).to_be_enabled()
    expect(q("#detail-check-count")).to_contain_text("1/2");expect(q("#feedback-approve")).to_be_disabled()
    assert state["A"][0]["checklist"][0]["done"] is False
    first.click();expect(first).to_be_checked();expect(q("#feedback-approve")).to_be_enabled()
    assert state["A"][0]["checklist"][0]["done"] is True and len(executions)==1
    # Clear first item, then delete it in editor. Existing checked second row
    # moves to index 0 and text changes, but retains its own done flag. A new
    # identical text in its place must be false (not inherit the neighboring flag).
    first.click();expect(first).not_to_be_checked();expect(first).to_be_enabled()
    page.click("#detail-edit");expect(q("#editor")).to_be_visible()
    assert not q("#editor input[type=checkbox],#priority").count()
    expect(q("#check-count")).to_have_text("2 项")
    assert q(".check-row").evaluate_all("(els)=>els.map(e=>e.dataset.done)")==["false","true"]
    q(".check-row").first.get_by_role("button",name="移除检查项").click()
    q(".check-row input[type=text]").first.fill("确认可交付（已修订）")
    page.click("#add-check");q(".check-row input[type=text]").last.fill("核对成果")
    assert q(".check-row").evaluate_all("(els)=>els.map(e=>e.dataset.done)")==["true","false"]
    expect(q("#check-count")).to_have_text("2 项")
    page.click("#save");expect(q("#editor")).to_be_hidden()
    assert set(writes[-1][2])=={"version","checklist"}
    assert state["A"][0]["checklist"]==[{"text":"确认可交付（已修订）","done":True},{"text":"核对成果","done":False}]
    expect(q("#detail-check-count")).to_contain_text("1/2")
    expect(page.get_by_role("checkbox",name="确认可交付（已修订）",exact=True)).to_be_checked()
    expect(q("#feedback-approve")).to_be_disabled()
    expect(q("#detail-feedback")).to_have_value("尚未发送的意见")
    first.click();expect(first).to_be_checked();expect(q("#feedback-approve")).to_be_enabled()
    page.click("#feedback-approve");expect(q("#detail-error")).to_contain_text("还有未发送")
    assert state["A"][0]["status"]=="review"
    page.fill("#detail-feedback","");before=len(writes);close_detail()
    # Drag review→doing also only opens feedback and leaves task in review.
    a.drag_to(q("[data-status=doing]"));expect(q("#detail")).to_be_visible();expect(q("#detail-feedback")).to_be_focused()
    assert len(writes)==before and not reworks
    page.fill("#detail-feedback","  ");expect(q("#feedback-send")).to_be_disabled()
    exact="请修正第一处\n\n保持换行  "
    page.fill("#detail-feedback",exact)
    # Version conflict and network failure (without durable write) preserve draft.
    failure["rework"]="stale";page.click("#feedback-send")
    expect(q("#detail-error")).to_contain_text("输入内容仍保留");expect(q("#detail-feedback")).to_have_value(exact);assert not reworks
    failure["rework"]="before";page.click("#feedback-send")
    expect(q("#detail-error")).to_contain_text("输入内容仍保留");expect(q("#detail-feedback")).to_have_value(exact);assert not reworks
    # A separate explicit send performs real rework using the raw feedback only.
    page.click("#feedback-send")
    expect(q("#detail .detail-phase")).to_have_text("执行中")
    expect(q("#detail-feedback")).to_have_value("")
    assert len(reworks)==1 and reworks[0]["feedback"]==exact and len(executions)==1
    expect(q("#detail-messages [data-role=user]").last.locator(".chat-bubble")).to_have_text(exact.strip())
    expect(q("#feedback-form")).to_be_hidden()
    state["A"][0].update(status="review",version=state["A"][0]["version"]+1)
    state["A"][0]["execution"]["phase"]="finished"
    state["A"][0]["handoffs"].append({"attemptId":"rework-1","sessionId":"a-session","turn":2,"at":"2025-01-01T00:00:05Z","text":"第一轮返工完成"})
    expect(chat).to_contain_text("第一轮返工完成",timeout=8000)
    assert chat.locator(".chat-message").evaluate_all("(els)=>els.map(e=>e.dataset.role)")==["user","assistant","user","assistant"]
    close_detail()
    expect(q("[data-status=review] .card[data-workspace=A]")).to_have_count(1,timeout=8000)
    # Drag review→done opens and focuses approval in chat, with no status write.
    view_card(a)
    second_checkbox=page.get_by_role("checkbox",name="确认可交付（已修订）",exact=True)
    if second_checkbox.is_checked():
        second_checkbox.click();expect(second_checkbox).not_to_be_checked();expect(second_checkbox).to_be_enabled()
    close_detail();before_approval=len(writes)
    a.drag_to(q("[data-status=done]"))
    expect(q("#detail")).to_be_visible();expect(q("#feedback-approve")).to_be_disabled()
    expect(page.get_by_role("checkbox",name="确认可交付（已修订）",exact=True)).to_be_focused()
    assert len(writes)==before_approval and state["A"][0]["status"]=="review" and not q("#editor").is_visible()
    second_checkbox=page.get_by_role("checkbox",name="确认可交付（已修订）",exact=True)
    second_checkbox.click();expect(second_checkbox).to_be_checked();expect(q("#feedback-approve")).to_be_enabled()
    assert state["A"][0]["status"]=="review" and len(writes)==before_approval+1
    page.click("#feedback-approve");page.click("#confirm-yes")
    expect(q("[data-status=done] .card[data-workspace=A]")).to_have_count(1)
    expect(q("#feedback-approve")).to_be_hidden();close_detail()
    edit_card(a.locator(".card-title"));expect(q("#title")).to_be_disabled();expect(q("#status")).to_be_disabled()
    page.click("#cancel");close_detail()
    snapshot=json.loads(json.dumps(state["A"][0]))
    a.get_by_role("button",name="重新打开：<img onerror=test> 甲任务").click()
    expect(q("[data-status=todo] .card[data-workspace=A]")).to_have_count(1)
    assert writes[-1][2]=={"version":snapshot["version"],"status":"todo"}
    for key in ("sessionId","execution","comments","handoffs","history","executionPrompt"):
        assert state["A"][0][key]==snapshot[key], key
    assert len(executions)==1, "Manual reopen must not dispatch"
    assert not a.locator(".execute-action").count()
    before_reopen_feedback=len(writes)
    view_card(a);expect(q("#detail-execute")).to_have_text("开始执行");page.click("#detail-execute")
    expect(q("#detail-feedback")).to_be_focused()
    assert state["A"][0]["status"]=="todo" and len(writes)==before_reopen_feedback and len(executions)==1
    close_detail()
    a.drag_to(q("[data-status=doing]"));expect(q("#detail-feedback")).to_be_focused()
    assert state["A"][0]["status"]=="todo" and len(writes)==before_reopen_feedback and len(executions)==1
    second="重新打开后继续修改"
    page.fill("#detail-feedback",second);failure["rework"]="after";page.click("#feedback-send")
    expect(q("#detail-action-status")).to_contain_text("本次修改意见已记录")
    expect(q("#detail-feedback")).to_have_value("")
    assert len(reworks)==2 and reworks[1]["feedback"]==second and len(executions)==1
    assert state["A"][0]["sessionId"]==snapshot["sessionId"]
    state["A"][0].update(status="review",version=state["A"][0]["version"]+1)
    state["A"][0]["execution"]["phase"]="finished"
    expect(q("#detail .detail-phase")).to_have_text("待验收",timeout=8000)
    page.click("#feedback-approve");page.click("#confirm-yes");expect(q("[data-status=done] .card[data-workspace=A]")).to_have_count(1)
    close_detail();before_drag=len(writes)
    # Invalid completed→doing drag must do nothing. Completed→todo performs a single passive write.
    a.drag_to(q("[data-status=doing]"));expect(q("[data-status=done] .card[data-workspace=A]")).to_have_count(1)
    assert len(writes)==before_drag
    a.drag_to(q("[data-status=todo]"));expect(q("[data-status=todo] .card[data-workspace=A]")).to_have_count(1)
    assert len(writes)==before_drag+1 and writes[-1][2]["status"]=="todo" and len(executions)==1
    expect(q("#detail")).to_be_hidden()
    # Legacy doing+finished rows remain in their old column and can enter feedback via detail.
    state["A"][0]["status"]="doing";state["A"][0]["version"]+=1
    expect(q("[data-status=doing] .card[data-workspace=A]")).to_have_count(1)
    assert not a.locator(".execute-action").count()
    view_card(a);expect(q("#detail-execute")).to_have_text("填写修改意见");page.click("#detail-execute")
    expect(q("#detail-feedback")).to_be_focused();close_detail()
    assert len(executions)==1
    before_park=len(writes);a.drag_to(q("[data-status=todo]"))
    expect(q("[data-status=todo] .card[data-workspace=A]")).to_have_count(1)
    assert len(writes)==before_park+1 and writes[-1][2]["status"]=="todo" and len(executions)==1
    expect(q("#detail")).to_be_hidden()
    assert not a.locator(".execute-action").count()
    view_card(a);expect(q("#detail-execute")).to_have_text("开始执行");close_detail()

    # Drag an unrelated pending task into doing, and explicitly retry/verify.
    expect(b).to_have_attribute("data-expanded","false")
    b.locator(".card-title").drag_to(q("[data-status=doing]"));expect(q("[data-status=doing] .card[data-id=old-b]")).to_have_count(1)
    expect(b).to_have_attribute("data-expanded","false");expect(q("#detail")).to_be_hidden()
    b.locator(".card-title").focus();b.locator(".card-title").press("Enter");expect(b.locator(".execution-badge")).to_have_text("执行中")
    assert len(executions)==2 and executions[-1]["workspaceId"]=="B"
    state["B"][0]["execution"]["phase"]="failed";state["B"][0]["version"]+=1
    expect(b.locator(".execution-badge")).to_have_text("执行失败");assert len(executions)==2
    view_card(b);expect(q("#detail-execute")).to_have_text("重试执行")
    page.click("#detail-execute");expect(q("#detail .detail-phase")).to_have_text("执行中");close_detail()
    assert len(executions)==3 and executions[-1]["retry"]
    state["B"][0]["execution"]["phase"]="uncertain";state["B"][0]["version"]+=1
    expect(b.locator(".execution-badge")).to_have_text("需要核验")
    view_card(b);expect(q("#detail-execute")).to_have_text("恢复核验")
    page.click("#detail-execute");expect(q("#detail .detail-phase")).to_have_text("执行中");close_detail()
    assert len(executions)==4 and executions[-1]["resume"] and not executions[-1].get("retry")
    b.locator(".session-link").click();expect(q("#detail")).to_be_hidden();expect(b).to_have_attribute("data-expanded","true")
    # Detail editor persists fields only; separate board action starts the saved version.
    page.click("#new");page.select_option("#workspace","B");page.fill("#title","详情开始");page.click("#save")
    detail=page.get_by_role("button",name="详情开始",exact=True);expect(detail).to_be_visible();assert len(executions)==4
    edit_card(detail);expect(q("#execution-prompt")).to_have_value("");page.fill("#execution-prompt","更新的 Prompt\n保持换行");page.select_option("#model",wanted);page.select_option("#reasoning","medium");expect(q("#status")).to_be_disabled();page.click("#save")
    tile=detail.locator("xpath=ancestor::article");expect(tile).to_have_attribute("data-expanded","true")
    expect(q("#detail")).to_be_visible();expect(q("#detail-execute")).to_have_text("开始执行")
    assert len(executions)==4
    page.click("#detail-execute");expect(q("#detail .detail-phase")).to_have_text("执行中");close_detail()
    assert not q(".card .execute-action").count()
    assert len(executions)==5 and executions[-1]["version"]==2
    assert writes[-1][1]=="PATCH" and "status" not in writes[-1][2]
    assert writes[-1][2]["modelSelection"]["reasoningEffort"]=="medium"
    assert writes[-1][2]["executionPrompt"]=="更新的 Prompt\n保持换行"

    page.fill("#search","高优先级");expect(q(".card")).to_have_count(0);page.click("#reset")
    page.fill("#search","乙");expect(q(".card")).to_have_count(1);page.click("#reset")
    expect(q(".card")).to_have_count(4)
    top.set_viewport_size({"width":360,"height":740})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    expect(a).to_have_attribute("data-expanded","true");expect(b).to_have_attribute("data-expanded","true")
    b.locator(".card-title").click();expect(b.locator(".card-body")).to_be_hidden()
    b.locator(".card-title").click();expect(b.locator(".card-body")).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    for control in ("#search","#new"):
        expect(q(control)).to_be_visible()
    orphan=q(".card[data-workspace=O]"); assert not orphan.locator(".execute-action,.session-link").count()
    expect(orphan).to_have_attribute("data-expanded","false")
    view_card(orphan)
    expect(q("#detail-edit")).to_be_hidden();expect(q("#feedback-send")).to_be_disabled()
    expect(q("#detail-delete")).to_be_hidden()
    assert q("#detail").evaluate("el => el.scrollWidth <= el.clientWidth+2");close_detail()
    edit_card(a.locator(".card-title"));page.fill("#execution-prompt","待复制的修改")
    state["B"][0]["title"]="乙的任务外部更新";state["B"][0]["version"]+=1
    expect(q(".card[data-id=old-b] .card-title")).to_have_text("乙的任务外部更新",timeout=12000)
    expect(q("#execution-prompt")).to_have_value("待复制的修改")
    state["A"][0]["version"]+=1
    expect(q("#form-error")).to_contain_text("重新打开",timeout=12000);expect(q("#execution-prompt")).to_have_value("待复制的修改")
    expect(q("#save")).to_be_disabled()
    page.click("#cancel");page.click("#confirm-yes");close_detail()
    # Detail and editor both use the same card-only confirmation. Nothing
    # concerning session deletion remains in the DOM, including hidden inputs.
    def verify_delete_confirm(title,legacy=False):
        expect(q("#confirm-heading")).to_have_text("永久删除任务？")
        expect(q("#confirm-text")).to_contain_text(title)
        expect(q("#confirm-text")).to_contain_text("此次只删除任务，不会删除关联 DSH 会话或聊天记录")
        expect(q("#confirm-yes")).to_have_text("删除任务")
        assert not q("#confirm input,#confirm-delete-option,#confirm-delete-session,#confirm-session-identity,#confirm-delete-hint").count()
        if legacy:
            expect(q("#confirm-text")).to_contain_text("此前版本的会话删除结果尚未确认")
            expect(q("#confirm-text")).to_contain_text("不会继续原删除请求或重建会话")
        else:
            assert "尚未确认" not in q("#confirm-text").inner_text()
    view_card(a);page.fill("#detail-feedback","待保留返工草稿")
    before_delete=len(writes);page.click("#detail-delete");verify_delete_confirm("甲任务")
    assert len(writes)==before_delete
    page.click("#confirm-no");expect(q("#detail-feedback")).to_have_value("待保留返工草稿");assert len(writes)==before_delete
    page.click("#detail-edit");page.fill("#execution-prompt","删除前编辑草稿")
    page.click("#delete");verify_delete_confirm("甲任务");page.click("#confirm-no")
    expect(q("#execution-prompt")).to_have_value("删除前编辑草稿");assert len(writes)==before_delete
    # Stale editor version preserves the draft and asks the owner to reopen.
    failure["delete"]="stale";page.click("#delete");page.click("#confirm-yes")
    expect(q("#form-error")).to_contain_text("关闭编辑后重新打开任务")
    expect(q("#execution-prompt")).to_have_value("删除前编辑草稿");expect(q("#delete")).to_be_disabled()
    page.click("#cancel");page.click("#confirm-yes");expect(q("#editor")).to_be_hidden()
    expect(q("#detail-feedback")).to_have_value("待保留返工草稿")
    page.click("#detail-edit");page.click("#delete");verify_delete_confirm("甲任务");page.click("#confirm-yes")
    expect(a).to_have_count(0);expect(q("#editor")).to_be_hidden();expect(q("#detail")).to_be_hidden()
    assert writes[-1][1]=="DELETE" and set(writes[-1][2])=={"version"} and sessions["A"]=="a-session"
    assert len(writes)==before_delete+2

    # Both shared and unique associations are left intact. Deleting either
    # task never affects the other task or the actual DSH session registry.
    state["A"].extend([card("A","delete-shared",title="共享会话任务一",sessionId="a-session",sessionShared=True),
        card("A","delete-exclusive",title="共享会话任务二",sessionId="a-session",sessionShared=True,status="review"),
        card("A","delete-plain",title="无会话任务")])
    shared=q('.card[data-id=delete-shared]');other=q('.card[data-id=delete-exclusive]');plain=q('.card[data-id=delete-plain]')
    expect(shared).to_have_count(1,timeout=12000)
    assert not shared.get_by_role("button",name="删除任务",exact=True).count()
    session_snapshot=dict(sessions)
    view_card(other);expect(q("#feedback-approve")).to_be_hidden();expect(q("#feedback-form")).to_be_hidden()
    expect(q("#feedback-status")).to_contain_text("同时关联多张旧任务卡")
    expect(other).to_have_attribute("draggable","false");expect(other.locator(".cancel-action")).to_have_count(0)
    close_detail();view_card(shared);expect(q("#detail-execute")).to_be_hidden();expect(q("#detail-delete")).to_be_enabled()
    page.click("#detail-edit");expect(q('#session option[value="a-session"]')).to_be_enabled()
    expect(q("#session")).to_have_value("a-session");expect(q("#session-hint")).to_contain_text("同时关联多张旧任务卡")
    page.click("#cancel");page.click("#detail-delete");verify_delete_confirm("共享会话任务一");page.click("#confirm-yes")
    expect(shared).to_have_count(0);expect(q("#detail")).to_be_hidden();expect(other).to_have_count(1)
    assert set(writes[-1][2])=={"version"} and sessions==session_snapshot
    view_card(other);page.click("#detail-delete");verify_delete_confirm("共享会话任务二");page.click("#confirm-yes")
    expect(other).to_have_count(0);expect(q("#detail")).to_be_hidden();assert sessions==session_snapshot
    assert set(writes[-1][2])=={"version"}
    expect(q("#announce")).to_contain_text("本次未删除会话")
    view_card(plain);page.click("#detail-delete");verify_delete_confirm("无会话任务");before_plain=len(writes)
    page.click("#confirm-no");expect(plain).to_have_count(1);assert len(writes)==before_plain
    # Lost response plus failed reconciliation freezes the last known row.
    failure["delete"]="after-get-block";page.click("#detail-delete");page.click("#confirm-yes")
    expect(q("#detail-error")).to_contain_text("不会自动重试删除")
    expect(q("#detail-delete")).to_be_disabled();expect(plain).to_have_count(1)
    assert len(writes)==before_plain+1 and set(writes[-1][2])=={"version"}
    failure["state"]=None;expect(plain).to_have_count(0,timeout=12000);expect(q("#detail")).to_be_hidden()
    assert len(writes)==before_plain+1 and sessions==session_snapshot

    # A stale version and a lost request leave the ordinary task and feedback
    # draft intact. Explicitly retrying card-only deletion is the only write.
    state["A"].append(card("A","delete-conflict",title="删除冲突任务",status="review",sessionId="a-session"))
    conflict_task=q('.card[data-id=delete-conflict]');expect(conflict_task).to_have_count(1,timeout=12000)
    view_card(conflict_task);page.fill("#detail-feedback","保留的修改意见")
    failure["delete"]="stale";page.click("#detail-delete");page.click("#confirm-yes")
    expect(q("#detail-error")).to_contain_text("任务已更新")
    expect(q("#detail-feedback")).to_have_value("保留的修改意见");expect(conflict_task).to_have_count(1)
    failure["delete"]="before";page.click("#detail-delete");page.click("#confirm-yes")
    expect(q("#detail-error")).to_contain_text("实际状态")
    expect(q("#detail-feedback")).to_have_value("保留的修改意见");expect(conflict_task).to_have_count(1)
    before_retry=len(writes);wait_poll();assert len(writes)==before_retry
    page.click("#detail-delete");verify_delete_confirm("删除冲突任务");page.click("#confirm-yes")
    expect(conflict_task).to_have_count(0);expect(q("#detail")).to_be_hidden()
    assert len(writes)==before_retry+1 and sessions==session_snapshot

    # Historical v117 pending and uncertain rows remain frozen. One existing
    # association and one missing association exercise both migration states.
    # The same ordinary card-only delete can remove either card without
    # replaying old deletion, re-creating a missing session, or modifying chat.
    for phase,sid in (("pending","a-session"),("uncertain","missing-old-session")):
        cid="legacy-delete-"+phase;title="历史会话删除待定 "+phase
        state["A"].append(card("A",cid,title=title,status="review",sessionId=sid,
            deletion={"phase":phase,"deleteSession":True,"sessionId":sid,"error":"旧版等待核验"}))
        frozen=q('.card[data-id='+cid+']');expect(frozen).to_have_count(1,timeout=12000)
        view_card(frozen);expect(q("#detail-delete")).to_have_text("删除任务");expect(q("#detail-delete")).to_be_enabled()
        expect(q("#detail-deletion-status")).to_contain_text("此前版本的关联会话删除结果尚未确认")
        expect(q("#detail-deletion-status")).to_contain_text("不会继续删除会话或重建会话")
        expect(q("#detail-edit")).to_be_hidden();expect(q("#detail-open-session")).to_be_hidden();expect(q("#detail-execute")).to_be_hidden()
        expect(q("#feedback-approve")).to_be_hidden();expect(q("#feedback-send")).to_be_disabled()
        expect(frozen).to_have_attribute("draggable","false")
        assert not frozen.locator(".deletion-badge").count()
        frozen_before=len(writes);page.click("#detail-delete");verify_delete_confirm(title,legacy=True);page.click("#confirm-no")
        expect(frozen).to_have_count(1);assert len(writes)==frozen_before
        page.click("#detail-delete");verify_delete_confirm(title,legacy=True);page.click("#confirm-yes")
        expect(frozen).to_have_count(0);expect(q("#detail")).to_be_hidden();assert sessions==session_snapshot
        assert len(writes)==frozen_before+1 and set(writes[-1][2])=={"version"}

    # A definitive old failed pre-call reservation is not a new deletion or
    # frozen operation. Legacy executing tasks and uncertain executions stay
    # protected by the same active guard.
    state["A"].extend([card("A","legacy-delete-failed",title="旧删除已失败",sessionId="a-session",deletion={"phase":"failed","deleteSession":True,"sessionId":"a-session"}),
                       card("A","legacy-doing",title="旧进行中任务",status="doing",sessionId="a-session")])
    failed=q('.card[data-id=legacy-delete-failed]');doing=q('.card[data-id=legacy-doing]')
    expect(failed).to_have_count(1,timeout=12000);view_card(failed)
    expect(q("#detail-deletion-status")).to_be_hidden();expect(q("#detail-edit")).to_be_visible();expect(q("#detail-execute")).to_have_text("开始执行")
    page.click("#detail-delete");verify_delete_confirm("旧删除已失败");page.click("#confirm-yes")
    expect(failed).to_have_count(0);expect(q("#detail")).to_be_hidden();assert sessions==session_snapshot
    view_card(doing);expect(q("#detail-delete")).to_be_disabled();close_detail()
    state["A"].clear();expect(doing).to_have_count(0,timeout=12000)
    projects.pop("A");expect(q("#project-count")).to_contain_text("1 个可用",timeout=12000)
    page.click("#new");expect(q("#workspace")).to_have_value("B");expect(q("#workspace")).to_be_disabled();page.click("#cancel")
    assert len(executions)==5 and len(reworks)==2 and not errors, errors
    print(f"PASS: native blocking/approval/continued/running/uncertain and settled handoffs, safe question text and original-session-only navigation, ordinary final text remains review, detail/editor task-only delete confirmation, no session-delete UI or requests, shared/unique chat retained, legacy pending and uncertain card-only cleanup, conflict/network recovery, no implicit delete or replay, simulated document visibility pause/immediate resume, live polling/failure recovery without manual controls, full-height independent lanes, scroll and draft preservation, no priority UI/body/order influence, text-only checklist editor preserves row flags/new false, interactive review checklist immediate persistence, stale/network/sync recovery, busy guard, detail-only execution/retry/recovery with busy, error and unavailable-model guards, passive reopen to todo, feedback-only restart and drag, legacy doing+finished support, title/Prompt-only UI and search, legacy description retained but hidden without fallback, chat-only approval/rework and safe drag focus, readonly detail/edit status, safe assistant Markdown and plain human text, equal empty/card row heights and inline geometry at 1200/820/760/360, compact default, keyboard/body toggle, explicit detail, retained expansion, wide read detail, real wait, chronological chat bubbles, genuine handoff, explicit rework/drag/focus, conflict and network uncertainty, cancel ack, global board, exact execution Prompt field, model and reasoning, explicit start click/drop/detail, retry/resume, review, scoped sessions, conflict and mobile. {len(writes)} writes, {len(executions)} simulated dispatches (no models).")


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
