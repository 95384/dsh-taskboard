"""Isolated actual board iframe date selection, no models or user profiles."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from os import environ
from urllib.parse import urlparse, parse_qs
import time
import re
from playwright.sync_api import sync_playwright, expect

class Static(SimpleHTTPRequestHandler):
    def log_message(self,*args): pass
    def end_headers(self):
        self.send_header("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()

DAY="2026-12-31"
A="2026-12-21"; B="2026-12-22"; ZERO="2026-12-23"; UNKNOWN="2026-12-24"; PART="2026-12-25"
def usage(n):
    return {"totalTokens":n,"inputTokens":n,"outputTokens":0,"uncachedInputTokens":n,"cacheReadTokens":0,"cacheWriteTokens":0,"reportedCalls":1 if n else 0,"missingCalls":0,"incompleteCalls":0,"cacheReadIncomplete":0,"cacheWriteIncomplete":0,"unclassifiedCacheTokens":0}
def details(label,n,t):
    return {"composition":{"userMessage":n},"compositionPartial":False,"countsPartial":False,"coverage":{"covered":1,"expected":1},
        "timing":{"activeMs":t*1000,"modelWait":t*1000,"modelReasoning":0,"modelReply":0,"toolArguments":0,"toolExecution":0,"other":0,"counts":{"modelCalls":1,"timedModelCalls":1,"reasoningBlocks":0,"replyBlocks":1,"argumentBlocks":0,"timedToolCalls":0},"partial":False},
        "projects":[{"name":label+"-project","tokens":n,"sessions":1,"status":"ready"}],"skills":[{"name":label+"-skill","count":1}],"tools":[{"name":label+"-tool","count":2}],"commands":[{"name":label+"-cmd","count":3}]}
zero={**details("zero",0,0),"projects":[],"skills":[],"tools":[],"commands":[]}
unknown={**zero,"composition":None,"timing":None,"compositionPartial":True,"countsPartial":True}
selected={A:{"day":A,"usage":usage(1000),"details":details("alpha",1000,61),"status":"ready"},
          B:{"day":B,"usage":usage(222),"details":details("beta",222,62),"status":"ready"},
          ZERO:{"day":ZERO,"usage":usage(0),"details":zero,"status":"ready"},
          UNKNOWN:{"day":UNKNOWN,"usage":None,"details":unknown,"status":"unknown"},
          PART:{"day":PART,"usage":usage(33),"details":{**details("part",33,3),"compositionPartial":True,"countsPartial":True},"status":"partial"},
          DAY:{"day":DAY,"usage":usage(163),"details":details("today",163,30),"status":"ready"}}
base={"scope":"retained-profile-sessions","status":"ready","day":DAY,"timezone":"Asia/Shanghai","today":usage(163),"total":usage(34567),"sessions":{"total":2,"scanned":2,"unavailable":0}}
analytics={"status":"ready","periods":{"today":details("today",163,30),"total":details("total",34567,3600)},
           "days":[{"day":v["day"],"tokens":v["usage"]["totalTokens"] if v["usage"] is not None else None,"status":v["status"]} for v in selected.values()]}

def run(page,url):
    reads=[]; held=[]; hold=set(); wrong=set(); errors=[]; writes=[]; bridge=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    def response(day=None):
        a={**analytics}
        if day:a["selectedDay"]=selected[B if day in wrong else day]
        return {**base,"analytics":a}
    def route(r):
        u=urlparse(r.request.url)
        if r.request.method!="GET":writes.append(r.request.url);r.abort();return
        if u.path.endswith("/state"):r.fulfill(json={"workspace":"","cards":[],"workspaces":[],"sessions":[],"revision":"fixture"});return
        if u.path.endswith("/analytics"):
            query=parse_qs(u.query);assert not query or set(query)=={"day"},query
            assert r.request.headers["x-board-analytics"]=="local"
            day=query.get("day",[None])[0];reads.append(day)
            if day in hold:held.append((r,day));return
            r.fulfill(json=response(day));return
        if u.path.endswith("/usage"):r.fulfill(json=base);return
        r.fulfill(status=404,json={"error":"fixture polling"})
    def fixture_bridge(msg):
        bridge.append(msg)
        if msg.get("type")=="board-models-request":return {"type":"board-models","groups":[]}
        return None
    page.expose_function("fixtureBridge",fixture_bridge)
    html="""<!doctype html><iframe src='/index.html' style='width:100%;height:95vh;border:0'></iframe><script>
    addEventListener('message',async e=>{if(e.origin!==location.origin)return;const r=await fixtureBridge(e.data);if(r)e.source.postMessage(r,e.origin)});
    </script>"""
    page.route("**/fixture-shell",lambda r:r.fulfill(content_type="text/html",body=html))
    page.route("**/studio-taskboard-api/**",route)
    page.goto(url+"/fixture-shell")
    frame=next(f for f in page.frames if "/index.html" in f.url)
    q=frame.locator
    expect(q("#usage-today")).to_have_text("163")
    assert not reads
    q("#token-usage").click()
    expect(q("#analytics-composition .chart-center strong")).to_have_text("163")
    cell=lambda d:q(f'#analytics-heatmap [data-day="{d}"]')
    center=q("#analytics-composition .chart-center strong"); timing=q("#analytics-timing .chart-center strong")
    ranks=("projects","skills","tools","commands")
    def check(label,tok,duration):
        expect(center).to_have_text(tok,timeout=10000)
        expect(timing).to_have_text(duration)
        for k,v in zip(ranks,("project","skill","tool","cmd")):
            expect(q(f"#analytics-{k} .analytics-rank-name")).to_have_text(f"{label}-{v}")
        expect(q("#usage-today")).to_have_text("163")
    def pressed(day):
        expect(q('#analytics-heatmap [aria-pressed="true"]')).to_have_count(1)
        expect(cell(day)).to_have_attribute("aria-pressed","true")
    def date(day):
        expect(q("#analytics-date")).to_have_text(day)
        expect(q("#analytics-date")).to_be_visible()
        expect(q("#analytics-today")).to_have_attribute("aria-pressed","false")
        expect(q("#analytics-total")).to_have_attribute("aria-pressed","false")
        pressed(day)
    def spin(predicate,timeout=8):
        limit=time.monotonic()+timeout
        while not predicate() and time.monotonic()<limit:page.wait_for_timeout(25)
        assert predicate(),(reads,held)
    assert q("#analytics-heatmap .heat-day").count()==365
    pressed(DAY);expect(q("#analytics-date")).to_be_hidden()
    cell(A).hover();expect(q("#analytics-heat-detail")).to_contain_text("2026-12-21")
    cell(A).focus();cell(A).press("ArrowDown")
    expect(cell(B)).to_be_focused();pressed(DAY);check("today","163","30s")
    assert all(d is None for d in reads)
    # Hold A response; no today's values, rankings, or duration under A header.
    hold.add(A);cell(A).click();date(A)
    expect(center).to_have_text("—");expect(timing).to_have_text("—")
    for k in ranks:expect(q(f"#analytics-{k} .analytics-rank-name")).to_have_count(0)
    spin(lambda:any(day==A for _,day in held))
    # A late A request cannot overwrite selected B.
    cell(B).click();date(B);check("beta","222","1m 2s")
    for r,day in held[:]:
        try:r.fulfill(json=response(day))
        except Exception:pass
    held.clear();hold.clear()
    check("beta","222","1m 2s")
    # Keyboard activation only; Escape/close etc handled by dialog.
    cell(A).focus();pressed(B);cell(A).press("Enter")
    date(A);check("alpha","1k","1m 1s")
    cell(PART).hover();pressed(A);check("alpha","1k","1m 1s")
    cell(PART).focus();cell(PART).press("Space");date(PART);check("part","33","3s")
    expect(q("#analytics-composition-heading")).to_have_attribute("title",re.compile("部分统计不完整"))
    cell(ZERO).click();date(ZERO);expect(center).to_have_text("0");expect(timing).to_have_text("0s")
    for k in ranks:expect(q(f"#analytics-{k}")).to_contain_text("暂无记录")
    cell(UNKNOWN).click();date(UNKNOWN);expect(center).to_have_text("—");expect(timing).to_have_text("—")
    for k in ranks:expect(q(f"#analytics-{k}")).to_contain_text("部分记录")
    # Three clicks in one DOM task trigger one read, never intermediate values.
    start=len(reads)
    frame.evaluate("""days=>{for(const d of days)document.querySelector('#analytics-heatmap [data-day="'+d+'"]').click()}""",[A,ZERO,B])
    date(B);check("beta","222","1m 2s")
    assert reads[start:]==[B],reads[start:]
    # A deliberately wrong day identity is never rendered. Later exact response recovers.
    wrong.add(A);cell(A).click();date(A)
    spin(lambda:reads[-1:]==[A]);expect(center).to_have_text("—");expect(timing).to_have_text("—")
    page.wait_for_timeout(100);assert q("#analytics-heatmap .heat-day").count()==365
    wrong.clear()
    check("alpha","1k","1m 1s")
    q("#analytics-total").click();expect(q("#analytics-date")).to_be_hidden()
    expect(q('#analytics-heatmap [aria-pressed="true"]')).to_have_count(0);check("total","34.6k","1h")
    q("#analytics-today").click();pressed(DAY);check("today","163","30s")
    cell(A).click();date(A);check("alpha","1k","1m 1s")
    # Responsive layout and scrolling: the active date and close button are visible.
    page.set_viewport_size({"width":360,"height":680})
    expect(q("#analytics-date")).to_be_visible();expect(q("#analytics-close")).to_be_visible()
    assert q("#analytics-head-actions").count()==0  # actual class only; no new duplicate controls
    assert q(".analytics-head").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    expect(q("#analytics-heatmap .heat-day")).to_have_count(365)
    q("#analytics-close").click();expect(q("#token-usage-info")).to_be_hidden()
    q("#token-usage").click();expect(q("#analytics-today")).to_have_attribute("aria-pressed","true")
    expect(q("#analytics-date")).to_be_hidden();pressed(DAY);check("today","163","30s")
    assert not errors and not writes and all(m.get("type") in ("board-models-request","board-theme-request") for m in bridge),(errors,writes,bridge)
    assert not q("#analytics-scan-progress,.analytics-scan-progress").count()
    print("PASS: exact six historical metrics, hover/arrow independent, Enter/Space activate; strict delayed/mismatched date and rapid clicks, zero/unknown/partial, full calendar + pressed affordance, today/total/close default, narrow layout, zero writes/models",flush=True)

if __name__=="__main__":
    directory=Path(__file__).resolve().parents[1]/"public"
    with ThreadingHTTPServer(("127.0.0.1",0),partial(Static,directory=str(directory))) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(headless=True,executable_path=environ.get("DSH_TEST_CHROMIUM") or None,args=["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"])
                try:run(browser.new_page(viewport={"width":1282,"height":820}),f"http://127.0.0.1:{server.server_port}")
                finally:browser.close()
        finally:server.shutdown()
