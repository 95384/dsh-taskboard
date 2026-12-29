"""Optional frontend-only smoke: Python Playwright + an already-installed Chromium.

  python tests/frontend-ui-smoke.py
  DSH_TEST_CHROMIUM=/absolute/path/to/chromium python tests/frontend-ui-smoke.py

Starts a loopback static server and uses fixture API data only. No credentials,
model requests, existing user profiles, or browser downloads.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright


class Static(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self'; "
                         "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()


def run(page, url):
    projects = {"A": "甲项目", "B": "乙项目"}
    state = {"A": [], "B": [], "O": []}
    session_for = {"A": "a-session", "B": "b-session"}
    attempts, errors = [], []
    page.on("pageerror", lambda exc: errors.append(str(exc)))

    def card(wid, card_id, **fields):
        return {"status": "todo", "priority": "normal", "id": card_id, "version": 1,
                "workspaceId": wid, "workspaceTitle": projects.get(wid, "已移除项目"),
                "workspaceAvailable": wid in projects, "description": "", "sessionId": None,
                "checklist": [], "updatedAt": "2025-01-01T00:00:00Z",
                "history": [{"at": "2025-01-01T00:00:00Z", "text": "创建任务"}], **fields}

    state["B"].append(card("B", "old-b", title="乙的旧任务", sessionId="b-session"))
    state["O"].append(card("O", "orphan", title="孤立任务", status="done", sessionId="missing"))

    def api(route):
        request, parts = route.request, urlparse(route.request.url)
        method = request.method
        if method == "GET":
            assert parts.path == "/studio-taskboard-api/state"
            assert not parts.query, "Global board must not scope GET to the current DSH workspace"
            result = {"workspace": "", "workspaces": [{"id": k, "title": v} for k, v in projects.items()],
                      "cards": [item for rows in state.values() for item in rows],
                      "sessions": [{"id": session_for[k], "title": v + "会话", "workspaceId": k}
                                   for k, v in projects.items()]}
        else:
            workspace = parse_qs(parts.query)["workspace"][0]
            assert workspace in projects, "Mutations require an actual available project"
            assert request.headers["x-board-request"] == "local"
            assert "application/json" in request.headers["content-type"]
            fields = request.post_data_json
            assert "workspaceId" not in fields, "Scope belongs in the query, not a mutable card field"
            if fields.get("sessionId"):
                assert fields["sessionId"] == session_for[workspace], "Cross-project session selection"
            attempts.append((workspace, method, fields))
            cards = state[workspace]
            if method == "POST":
                result = card(workspace, "one-" + workspace, **fields)
                cards.append(result)
            else:
                target = parts.path.rsplit("/", 1)[-1]
                assert any(c["id"] == target for c in cards), "A card must mutate only its own project"
                idx = next(i for i, c in enumerate(cards) if c["id"] == target)
                if fields["version"] != cards[idx]["version"]:
                    route.fulfill(status=409, json={"error": "任务已更新。请刷新后再试。"})
                    return
                if method == "PATCH":
                    result = {**cards[idx], **fields, "version": cards[idx]["version"] + 1}
                    cards[idx] = result
                else:
                    assert method == "DELETE"
                    cards.pop(idx)
                    result = {}
        route.fulfill(status=200, json=result)

    page.route("**/studio-taskboard-api/**", api)
    page.goto(url + "/index.html?workspace=B")
    expect(page.locator(".lane")).to_have_count(4)
    expect(page.locator(".card")).to_have_count(2)
    expect(page.locator(".card-project").first).to_have_text("乙项目")
    expect(page.locator("#project-count")).to_contain_text("全部项目")
    expect(page.locator("#app select#workspace")).to_have_count(0)

    # Create an item in A despite DSH opening the iframe from B; project must be explicit.
    page.click("#new")
    expect(page.locator("#workspace")).to_have_value("")
    expect(page.locator("#save")).to_be_disabled()
    page.select_option("#workspace", "B")
    page.select_option("#session", "b-session")
    page.select_option("#workspace", "A")
    expect(page.locator("#session")).to_have_value("")
    assert page.locator("#session option").evaluate_all("(opts) => opts.map(o => o.value)") == ["", "a-session"]
    page.fill("#title", "<img onerror=test> 甲的任务")
    page.fill("#description", "交付说明")
    page.select_option("#priority", "high")
    page.click("#add-check")
    page.locator(".check-row input[type=text]").fill("核对成果")
    page.click("#save")
    a = page.locator(".card[data-workspace=A]")
    b = page.locator(".card[data-workspace=B]")
    expect(a.locator(".card-title")).to_have_text("<img onerror=test> 甲的任务")
    expect(a.locator(".card-project")).to_have_text("甲项目")
    expect(b).to_have_count(1)
    assert not a.locator("img").count()
    assert attempts[-1][0] == "A" and attempts[-1][2]["sessionId"] is None

    # Each card advances independently in a shared column.
    a.locator(".quick").click()
    doing = page.locator("[data-status=doing] .card[data-workspace=A]")
    review = page.locator("[data-status=review] .card[data-workspace=A]")
    expect(doing).to_have_count(1)
    expect(page.locator("[data-status=todo] .card[data-workspace=B]")).to_have_count(1)
    doing.drag_to(page.locator("[data-status=review]"))
    expect(review).to_have_count(1)
    review.locator(".quick").click()
    expect(page.locator("#form-error")).to_contain_text("未核对")
    expect(page.locator("#workspace")).to_be_disabled()
    expect(page.locator("#workspace")).to_have_value("A")
    page.locator(".check-row input[type=checkbox]").check()
    page.select_option("#session", "a-session")
    page.click("#save")
    a.locator(".quick").click()
    expect(page.locator("#confirm")).to_be_visible()
    page.click("#confirm-yes")
    expect(page.locator("[data-status=done] .card[data-workspace=A]")).to_have_count(1)

    a.locator(".card-title").click()
    expect(page.locator("#title")).to_be_disabled()
    page.select_option("#status", "doing")
    page.click("#save")
    expect(doing).to_have_count(1)
    assert attempts[-1][2].keys() == {"version", "status"}

    # Edit B via keyboard-accessible status selector while A is also visible.
    b.locator(".card-title").click()
    expect(page.locator("#workspace")).to_have_value("B")
    expect(page.locator("#workspace")).to_be_disabled()
    assert page.locator("#session option").evaluate_all("(opts) => opts.map(o => o.value)") == ["", "b-session"]
    page.select_option("#status", "doing")
    page.click("#save")
    expect(page.locator("[data-status=doing] .card[data-workspace=B]")).to_have_count(1)
    assert attempts[-1][0] == "B"

    # Search/priority filters still span both projects; no hidden project filter.
    page.select_option("#priority-filter", "low")
    expect(page.locator(".card")).to_have_count(0)
    page.click("#reset")
    page.fill("#search", "乙")
    expect(page.locator(".card")).to_have_count(1)
    page.click("#reset")
    expect(page.locator(".card")).to_have_count(3)
    page.set_viewport_size({"width": 360, "height": 740})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    # Removed project remains readable but cannot edit/delete/open/compose/drag.
    orphan = page.locator(".card[data-workspace=O]")
    assert not orphan.locator(".quick").count()
    assert orphan.get_attribute("draggable") == "false"
    orphan.locator(".card-title").click()
    expect(page.locator("#project-unavailable")).to_be_visible()
    expect(page.locator("#workspace")).to_be_disabled()
    expect(page.locator("#title")).to_be_disabled()
    expect(page.locator("#status")).to_be_disabled()
    expect(page.locator("#session")).to_be_disabled()
    for name in ["#save", "#delete", "#open-session", "#compose-section"]:
        expect(page.locator(name)).to_be_hidden()
    page.click("#cancel")

    # A stale edit must not overwrite changes or silently discard typed text.
    a.locator(".card-title").click()
    page.fill("#description", "待复制的修改")
    state["A"][0]["version"] += 1
    page.click("#save")
    expect(page.locator("#form-error")).to_contain_text("重新打开")
    expect(page.locator("#description")).to_have_value("待复制的修改")
    expect(page.locator("#save")).to_be_disabled()
    page.click("#cancel")
    expect(page.locator("#confirm")).to_be_visible()
    page.click("#confirm-yes")

    a.locator(".card-title").click()
    page.click("#delete")
    page.click("#confirm-yes")
    expect(a).to_have_count(0)
    expect(b).to_have_count(1)
    assert all(workspace == "A" for workspace, _, _ in attempts[:-1] if workspace != "B")
    assert attempts[-1][0] == "A"

    # One remaining project is selected automatically on new card entry.
    projects.pop("A")
    page.click("#refresh")
    expect(page.locator("#project-count")).to_contain_text("1 个可用")
    page.click("#new")
    expect(page.locator("#workspace")).to_have_value("B")
    expect(page.locator("#workspace")).to_be_disabled()
    page.click("#cancel")
    assert not errors, errors
    print(f"PASS: global multi-project board, explicit mutations, project provenance, orphan read-only, "
          f"manual review, drag/drop, scoped sessions, conflict, deletion, filters and 360px layout "
          f"({len(attempts)} mutation attempts).")


if __name__ == "__main__":
    directory = Path(__file__).resolve().parents[1] / "public"
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Static, directory=str(directory))) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(
                    headless=True, executable_path=environ.get("DSH_TEST_CHROMIUM") or None,
                    args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])
                try:
                    page = browser.new_page(viewport={"width": 1200, "height": 740})
                    page.set_default_timeout(7000)
                    run(page, f"http://127.0.0.1:{server.server_port}")
                finally:
                    browser.close()
        finally:
            server.shutdown()
