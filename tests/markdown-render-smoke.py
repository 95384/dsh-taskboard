"""Isolated real Chromium acceptance for the local Markdown bundle.
Run DSH_TEST_CHROMIUM=/path/to/chromium python tests/markdown-render-smoke.py.
No model, user profile, external request, external link click or credential.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from os import environ
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright

HTML = b"""<!doctype html><html><head><meta charset="utf-8">
<script defer src="/vendor/markdown-it.min.js"></script><script defer src="/markdown.js"></script>
</head><body><div id="rendered"></div></body></html>"""


class Fixture(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def end_headers(self):
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self'; "
                         "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()

    def do_GET(self):
        if self.path == "/":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(HTML)
        else:
            super().do_GET()


def run(page, origin):
    outside = []
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))

    def requests(route):
        if route.request.url.startswith(origin + "/"):
            route.continue_()
        else:
            outside.append(route.request.url)
            route.abort()

    page.route("**/*", requests)
    page.goto(origin)
    page.wait_for_function("typeof renderAgentMarkdown === 'function'")
    root = page.locator("#rendered")

    def render(raw):
        page.evaluate("""raw => {
          window.didExecute = false;
          renderAgentMarkdown(document.querySelector('#rendered'),raw);
          window.originalTestText = raw;
        }""", raw)
        assert page.evaluate("originalTestText") == raw
        assert not page.evaluate("didExecute")

    formatted = """# 实际交付

**加粗**、*斜体*、~~删除~~、`inline <b>code</b>`。  
第二行

- 第一项
  - 嵌套项
- 第二项

3. 三
4. 四

> 引用段落
>
> 第二段

| 部件 | 数量 |
| :--- | ---: |
| 电机 | 2 |

---

```js
const text = '<script>window.didExecute=true</script>';
```

    indented code
"""
    render(formatted)
    assert root.locator("h1").inner_text() == "实际交付"
    assert root.locator("strong").inner_text() == "加粗"
    assert root.locator("em").inner_text() == "斜体"
    assert root.locator("s").inner_text() == "删除"
    assert root.locator("p code").inner_text() == "inline <b>code</b>"
    assert root.locator("br").count() == 1
    assert root.locator("ul ul li").inner_text() == "嵌套项"
    assert root.locator("ol").get_attribute("start") == "3"
    assert root.locator("blockquote p").count() == 2
    assert root.locator("table thead th").all_inner_texts() == ["部件", "数量"]
    assert root.locator("table tbody td").all_inner_texts() == ["电机", "2"]
    assert root.locator("th.markdown-align-right").count() == 1
    assert root.locator("hr").count() == 1
    assert root.locator("pre code").count() == 2
    assert "<script>window.didExecute=true</script>" in root.locator("pre code").first.inner_text()
    assert root.locator("script,b").count() == 0

    hostile = r"""[可打开页面](https://example.invalid/docs?q=1&x=2 "remote title")
[正常 HTTP](http://example.invalid/)
[本地 Windows 图纸](<C:\Users\Cerlink\private folder\cad.step> "DO NOT SHOW WINDOWS TITLE")
[本地 file 链接](file:///C:/private/model.step "DO NOT SHOW FILE TITLE")
[相对路径](../../private)
[共享目录](<\\server\share\private>)
[危险 JS](<javascript:alert(1)>)
[编码 JS](javascript&#x3A;alert%281%29)
[危险 data](data:text/html,hello)
[不完整 HTTP](<https://>)
[协议相对](//private.example.invalid/path)
[本机服务](http://localhost:12345/)
[回环地址](http://127.0.0.1:12345/)
[局域网服务](http://192.168.1.2/)
[IPv6 回环](http://[::1]:12345/)
[IPv6 映射](http://[::ffff:7f00:1]/)
[IPv6 兼容](http://[::7f00:1]/)
[认证 URL](https://username:password@example.invalid/)
[控制字符](https://example.invalid/%0aevil)
[非法转义](https://example.invalid/%xyz)
[**格式化本地标签**](file:///secret)

![本地图片](file:///C:/private.png)
![在线图片](https://example.invalid/x.png "hidden remote title")
![危险图片](<javascript:alert(1)>)
![嵌套 **图片说明**](https://example.invalid/y.png)

<script>window.didExecute=true</script>
<img src="https://example.invalid/raw.png" onerror="window.didExecute=true">
<svg onload="window.didExecute=true"><a href="javascript:alert(1)">raw SVG</a></svg>
<iframe src="https://example.invalid/iframe"></iframe>
<a href="javascript:window.didExecute=true" onclick="window.didExecute=true">raw HTML link</a>

&lt;img src=x onerror=alert(1)&gt;

```html
<img src=https://example.invalid/code.png onerror="window.didExecute=true">
```
"""
    render(hostile)
    page.wait_for_timeout(300)
    assert root.locator("a").all_inner_texts() == ["可打开页面", "正常 HTTP"]
    for a in root.locator("a").all():
        assert a.get_attribute("target") == "_blank"
        assert set(a.get_attribute("rel").split()) == {"noopener", "noreferrer"}
        assert a.get_attribute("referrerpolicy") == "no-referrer"
        assert a.get_attribute("title") is None
    assert root.locator("a").first.get_attribute("href") == "https://example.invalid/docs?q=1&x=2"
    inert = root.locator(".markdown-link-inert")
    assert inert.count() == 19
    assert inert.first.inner_text() == "本地 Windows 图纸"
    assert inert.locator("[href],[src],[title]").count() == 0
    assert inert.locator("strong").inner_text() == "格式化本地标签"
    text = root.inner_text()
    for secret in ("C:/private/model.step", "private folder", "DO NOT SHOW WINDOWS TITLE",
                   "DO NOT SHOW FILE TITLE", "username:password", "hidden remote title"):
        assert secret not in text, secret
    placeholders = root.locator(".markdown-image-placeholder").all_inner_texts()
    assert placeholders == ["[图片：本地图片]", "[图片：在线图片]", "[图片：危险图片]", "[图片：嵌套 图片说明]"]
    assert root.locator("img,script,svg,iframe,object,embed,form,[src],[srcset],[onclick],[onerror],[onload]").count() == 0
    assert "<script>window.didExecute=true</script>" in text
    assert '<img src="https://example.invalid/raw.png" onerror="window.didExecute=true">' in text
    assert root.locator("pre code").inner_text().startswith("<img src=https:")
    assert not page.evaluate("didExecute")

    # Repeated renders replace, never append old content. Headless browser's
    # network route records/aborts external attempts if any code tries to load.
    render("## 新内容\n\n保留原文")
    assert root.locator("h2").inner_text() == "新内容"
    assert root.locator("a,.markdown-image-placeholder").count() == 0
    long_raw = "<img src=https://example.invalid/oversized.png> " + "X" * 100_001
    render(long_raw)
    assert root.text_content() == long_raw
    assert root.evaluate("node => node.classList.contains('markdown-plaintext')")
    assert root.locator("img").count() == 0
    render("**再渲染**")
    assert root.locator("strong").inner_text() == "再渲染"
    assert not root.evaluate("node => node.classList.contains('markdown-plaintext')")
    assert not outside, outside
    assert not errors, errors
    print("PASS: Chromium Markdown headings, lists, formatting, code, quotes, tables, hr; safe HTTP(S), inert Windows/local/unsafe links, readable images, hostile HTML inert, exact input and large plaintext fallback; zero external requests.")


if __name__ == "__main__":
    public = Path(__file__).resolve().parents[1] / "public"
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Fixture, directory=str(public))) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True, executable_path=environ.get("DSH_TEST_CHROMIUM") or None,
                    args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-background-networking"])
                try:
                    page = browser.new_page()
                    run(page, f"http://127.0.0.1:{server.server_port}")
                finally:
                    browser.close()
        finally:
            server.shutdown()
