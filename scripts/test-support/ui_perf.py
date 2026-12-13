import json
import os
import re
import sys
import time
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from playwright.sync_api import sync_playwright


def http_json(url, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = Request(url, data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, dict(resp.headers), json.loads(raw) if raw else None
    except HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw
        return e.code, dict(e.headers), parsed


def find_browser_exe():
    candidates = [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    for p in candidates:
        if os.path.exists(p):
            return p
    return None


def main():
    base_url = sys.argv[1].rstrip("/")
    results = {"passed": [], "failed": [], "metrics": {}}

    def ok(label, cond, detail=""):
        if cond:
            print(f"  ✓ {label}")
            results["passed"].append(label)
        else:
            print(f"  ✗ {label}" + (f" -> {detail}" if detail else ""))
            results["failed"].append(f"{label}: {detail}")

    print("\n── 1. HTTP API & OAuth Discovery Smoke Checks")
    for path in [
        "/api/auth/status",
        "/api/dashboard",
        "/api/status",
        "/api/projects",
        "/api/workers",
        "/api/tasks",
        "/api/settings",
        "/api/bundles",
        "/.well-known/oauth-authorization-server",
    ]:
        st, _, data = http_json(base_url + path)
        ok(f"GET {path} -> 200", st == 200 and data is not None, f"status={st}")

    st_mcp, hdr_mcp, _ = http_json(
        base_url + "/mcp",
        method="POST",
        body={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
    )
    www_auth = hdr_mcp.get("WWW-Authenticate") or hdr_mcp.get("www-authenticate") or ""
    ok("POST /mcp without token -> 401 with discovery header", st_mcp == 401 and "resource_metadata" in www_auth, f"status={st_mcp}")

    print("\n── 2. Backend Timing & Payload Checks")
    t0 = time.perf_counter()
    st_d, _, dash_data = http_json(base_url + "/api/dashboard")
    dash_ms = (time.perf_counter() - t0) * 1000
    dash_bytes = len(json.dumps(dash_data))
    results["metrics"]["dashboard_ms"] = round(dash_ms, 2)
    results["metrics"]["dashboard_bytes"] = dash_bytes
    ok(f"GET /api/dashboard fast on seeded DB ({dash_ms:.1f}ms, {dash_bytes}B)", st_d == 200 and dash_ms < 500, f"{dash_ms:.1f}ms")

    t1 = time.perf_counter()
    st_b1, _, _ = http_json(base_url + "/api/bundles")
    b1_ms = (time.perf_counter() - t1) * 1000
    t2 = time.perf_counter()
    st_b2, _, _ = http_json(base_url + "/api/bundles")
    b2_ms = (time.perf_counter() - t2) * 1000
    results["metrics"]["bundles_first_ms"] = round(b1_ms, 2)
    results["metrics"]["bundles_warm_ms"] = round(b2_ms, 2)
    ok(f"GET /api/bundles warm call fast ({b2_ms:.1f}ms vs first {b1_ms:.1f}ms)", st_b1 == 200 and st_b2 == 200 and b2_ms < 500)

    exe = find_browser_exe()
    if not exe:
        ok("Headless browser available", False, "Chrome/Edge executable not found")
        print(json.dumps(results))
        sys.exit(1)

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=exe, headless=True)

        # ── 3. Desktop Viewport (1280x800) ────────────────────────────────────
        print("\n── 3. Desktop UI, Workflows & Idle Polling (1280x800)")
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        console_errors = []
        page_errors = []
        api_failures = []
        poll_requests = []

        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.on("response", lambda r: api_failures.append(f"{r.status} {r.url}") if r.url.startswith(base_url + "/api/") and r.status >= 400 else None)
        page.on("request", lambda req: poll_requests.append((time.monotonic(), req.url)) if req.url.startswith(base_url + "/api/") else None)

        page.goto(base_url, wait_until="networkidle")
        page.wait_for_selector(".tabs", timeout=15000)

        # Measure idle polling for 7s with StatusPopup closed
        poll_requests.clear()
        page.wait_for_timeout(7000)
        idle_urls = [u.replace(base_url, "") for _, u in poll_requests]
        results["metrics"]["desktop_idle_7s_api_calls"] = len(idle_urls)
        ok(
            f"Idle 7s on Chat with StatusPopup closed emits minimal polls (got {len(idle_urls)}: {idle_urls})",
            not any("/api/status" in u for u in idle_urls)
            and not any("/api/workers" in u for u in idle_urls)
            and not any("/api/projects/active" in u for u in idle_urls)
            and len(idle_urls) <= 1,
            str(idle_urls),
        )

        # Check all primary tabs & More dropdown
        for tab_name in ["Chat", "Workers", "Tasks", "Projects", "Big files", "Connect", "Settings"]:
            page.locator(".tabs button", has_text=tab_name).first.click()
            page.wait_for_timeout(200)
            ov = page.evaluate("() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })")
            ok(f"Desktop tab '{tab_name}' has no horizontal overflow ({ov['sw']} <= {ov['iw']})", ov["sw"] <= ov["iw"], str(ov))

        # Test More menu unclipped
        page.locator(".more-wrap > button").click()
        page.wait_for_timeout(150)
        menu_box = page.locator(".menu").bounding_box()
        ok(
            "Desktop 'More' dropdown menu visible and unclipped within 1280x800",
            bool(menu_box) and menu_box["height"] > 20 and menu_box["x"] >= 0 and menu_box["x"] + menu_box["width"] <= 1280 and menu_box["y"] + menu_box["height"] <= 800,
            str(menu_box),
        )
        page.locator(".menu button", has_text="Overview").click()
        page.wait_for_timeout(200)
        page.locator(".more-wrap > button").click()
        page.locator(".menu button", has_text="Code map").click()
        page.wait_for_timeout(200)

        # Connect tab clutter removal check
        page.locator(".tabs button", has_text="Connect").first.click()
        page.wait_for_timeout(200)
        connect_text = page.locator(".main").inner_text()
        ok(
            "Connect tab removes obsolete OAuth banner and authorizeUrl step",
            "OAuth sign-in is now enabled" not in connect_text and "authorizeUrl" not in connect_text and "/mcp" in connect_text,
        )

        # Settings tab: graphify_enabled toggle + no scary Render warning on localhost
        page.locator(".tabs button", has_text="Settings").first.click()
        page.wait_for_timeout(200)
        settings_text = page.locator(".main").inner_text()
        ok(
            "Settings tab hides Render-only public-link warning on localhost and includes Graphify toggle",
            "Fix it in Render" not in settings_text and "Graphify" in settings_text,
        )
        g_checkbox = page.locator(".main input[type='checkbox']").first
        if g_checkbox.count() > 0:
            was_checked = g_checkbox.is_checked()
            g_checkbox.click()
            page.locator(".main button", has_text="Save settings").click()
            page.wait_for_timeout(300)
            ok("Workflow: toggled graphify_enabled in Settings", g_checkbox.is_checked() != was_checked)
            g_checkbox.click()
            page.locator(".main button", has_text="Save settings").click()
            page.wait_for_timeout(250)

        # Projects tab: DOM windowing check on 1500 seeded files
        page.locator(".tabs button", has_text="Projects").first.click()
        page.wait_for_timeout(350)
        page.locator(".main button", has_text="Show files").first.click()
        page.wait_for_timeout(400)
        proj_files_text = page.locator(".main").inner_text()
        proj_dom_nodes = page.evaluate("() => document.querySelectorAll('.main *').length")
        results["metrics"]["projects_1500_files_dom_nodes"] = proj_dom_nodes
        ok(
            f"Projects tab with 1,500+ files windows list & uses bounded DOM ({proj_dom_nodes} nodes <= 800)",
            bool(re.search(r"Showing 200 of 15\d\d", proj_files_text)) and proj_dom_nodes <= 800,
            f"nodes={proj_dom_nodes}",
        )
        page.locator(".main input[placeholder*='Filter files' i]").first.fill("mod_0042")
        page.wait_for_timeout(200)
        ok("Projects file filter narrows 1,500 files to 1 match", "Showing 1 of 1" in page.locator(".main").inner_text())
        page.locator(".main button", has_text="Hide files").first.click()
        page.wait_for_timeout(150)

        # Workflow: create project, create task, add worker, open Live status popup
        page.locator(".main input[aria-label='Project name']").fill("UI-Check-Proj")
        page.locator(".main button", has_text="Create project").click()
        try:
            page.locator(".main", has_text="UI-Check-Proj").wait_for(timeout=3000)
        except Exception:
            pass
        ok("Workflow: created project appears in Projects tab", "UI-Check-Proj" in page.locator(".main").inner_text())

        page.locator(".tabs button", has_text="Tasks").first.click()
        page.wait_for_timeout(250)
        page.locator(".main button", has_text="+ New Task").click()
        page.wait_for_timeout(150)
        page.locator(".main input[placeholder='Title *']").fill("UI Workflow Task")
        page.locator(".main textarea[placeholder='Description *']").fill("Verify task creation from Playwright")
        page.locator(".main button", has_text="Create Task").click()
        page.wait_for_timeout(350)
        tasks_text = page.locator(".main").inner_text()
        ok("Workflow: created task appears in Tasks tab", "UI Workflow Task" in tasks_text)

        # Keyboard accessibility check on task expand trigger
        kb_ok = page.evaluate("""() => {
            const btn = Array.from(document.querySelectorAll('.main [role="button"], .main button')).find(el => /UI Workflow Task/.test(el.textContent || ''));
            return !!(btn && (btn.tagName === 'BUTTON' || btn.tabIndex >= 0));
        }""")
        ok("Tasks row expand trigger is keyboard-focusable", kb_ok)

        page.locator(".tabs button", has_text="Workers").first.click()
        page.wait_for_timeout(250)
        workers_text = page.locator(".main").inner_text()
        ok("Workers tab uses 'Agent Hub MCP connection' (not 'Workable MCP')", "Workable MCP" not in workers_text)
        page.locator(".main input").first.fill("UI-Claude-Worker")
        page.locator(".main button", has_text="Add").first.click()
        page.wait_for_timeout(300)
        ok("Workflow: added worker appears in Workers tab", "UI-Claude-Worker" in page.locator(".main").inner_text())

        # Live status popup
        page.locator(".bar-right button", has_text="Live status").first.click()
        page.wait_for_timeout(300)
        status_ok = page.evaluate("""() => {
            const cards = Array.from(document.querySelectorAll('div')).filter(d => {
                const s = getComputedStyle(d);
                return (s.position === 'fixed' || s.position === 'absolute') && /Gemini|Claude|Live/i.test(d.textContent || '');
            });
            return cards.some(c => {
                const r = c.getBoundingClientRect();
                return r.height > 80 && r.bottom <= window.innerHeight + 2;
            });
        }""")
        ok("Workflow: Live status popup opens within viewport", status_ok)

        ok("Desktop zero console.error", len(console_errors) == 0, str(console_errors))
        ok("Desktop zero pageerror", len(page_errors) == 0, str(page_errors))
        ok("Desktop zero 4xx/5xx API failures", len(api_failures) == 0, str(api_failures))
        ctx.close()

        # ── 4. Mobile Viewport (375x812) ──────────────────────────────────────
        print("\n── 4. Mobile Layout & Overflow Checks (375x812)")
        mctx = browser.new_context(viewport={"width": 375, "height": 812})
        mpage = mctx.new_page()
        m_console_errors = []
        m_page_errors = []
        mpage.on("console", lambda m: m_console_errors.append(m.text) if m.type == "error" else None)
        mpage.on("pageerror", lambda e: m_page_errors.append(str(e)))
        mpage.goto(base_url, wait_until="networkidle")
        mpage.wait_for_selector(".tabs", timeout=15000)

        header_check = mpage.evaluate("""() => {
            const tabs = document.querySelector('.tabs').getBoundingClientRect();
            const right = document.querySelector('.bar-right').getBoundingClientRect();
            return { tabsRight: tabs.right, rightLeft: right.left, tabsHeight: tabs.height, rightHeight: right.height };
        }""")
        ok(
            f"Mobile header tabs and bar-right do not overlap ({header_check['tabsRight']:.1f} <= {header_check['rightLeft']:.1f})",
            header_check["tabsRight"] <= header_check["rightLeft"] + 2,
            str(header_check),
        )

        for tab_name in ["Chat", "Workers", "Tasks", "Projects", "Big files", "Connect", "Settings"]:
            btn = mpage.locator(".tabs button", has_text=tab_name).first
            btn.scroll_into_view_if_needed()
            btn.click()
            mpage.wait_for_timeout(200)
            ov = mpage.evaluate("() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })")
            ok(f"Mobile tab '{tab_name}' has no horizontal overflow ({ov['sw']} <= {ov['iw']})", ov["sw"] <= ov["iw"], str(ov))

        # Mobile More menu visibility & bounds
        more_btn = mpage.locator(".more-wrap > button")
        more_btn.scroll_into_view_if_needed()
        more_btn.click()
        mpage.wait_for_timeout(150)
        m_menu_box = mpage.locator(".menu").bounding_box()
        ok(
            "Mobile 'More' dropdown menu visible and unclipped within 375x812",
            bool(m_menu_box) and m_menu_box["height"] > 20 and m_menu_box["x"] >= 0 and m_menu_box["x"] + m_menu_box["width"] <= 375 and m_menu_box["y"] + m_menu_box["height"] <= 812,
            str(m_menu_box),
        )
        mpage.locator(".menu button", has_text="Overview").click()
        mpage.wait_for_timeout(150)
        more_btn.click()
        mpage.locator(".menu button", has_text="Code map").click()
        mpage.wait_for_timeout(150)

        ok("Mobile zero console.error", len(m_console_errors) == 0, str(m_console_errors))
        ok("Mobile zero pageerror", len(m_page_errors) == 0, str(m_page_errors))
        mctx.close()
        browser.close()

    print("\nMETRICS:", json.dumps(results["metrics"]))
    print(f"\nUI/Perf summary: {len(results['passed'])} passed, {len(results['failed'])} failed")
    sys.exit(1 if results["failed"] else 0)


if __name__ == "__main__":
    main()
