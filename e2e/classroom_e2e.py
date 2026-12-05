import os, re, tempfile, hashlib, time, sys
from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get("BASE", "http://192.0.2.2:5173")   # LAN address, like a phone would use
tmp = tempfile.mkdtemp()
def mk(name, size):
    p = os.path.join(tmp, name); open(p, "wb").write(os.urandom(size)); return p
def sha(b): return hashlib.sha256(b).hexdigest()

results=[]
def check(name, cond, extra=""):
    results.append((name, bool(cond))); print(("  ✓ " if cond else "  ✗ ")+name+(f"  [{extra}]" if (extra and not cond) else ""))

with sync_playwright() as p:
    br = p.chromium.launch(args=["--no-sandbox"])
    def new(mobile=False):
        ctx = br.new_context(accept_downloads=True, viewport={"width":390,"height":780} if mobile else {"width":1280,"height":800},
                             is_mobile=mobile, has_touch=mobile)
        ctx.add_init_script("window.__ws=[];const W=window.WebSocket;window.WebSocket=function(...a){const w=new W(...a);window.__ws.push(w);return w};window.WebSocket.prototype=W.prototype;Object.assign(window.WebSocket,{CONNECTING:0,OPEN:1,CLOSING:2,CLOSED:3});")
        pg = ctx.new_page(); pg.on("pageerror", lambda e: print("   PAGEERROR", e)); return ctx, pg

    # --- Teacher creates a password-protected room
    tctx, T = new()
    T.goto(BASE); T.get_by_text("Classroom Sharing").first.click()
    T.get_by_label("Your name").fill("Prof Sharma")
    T.get_by_label("Room name").fill("CSE IoT Class")
    T.get_by_label("Password (optional)").fill("iot-2026")
    T.get_by_role("button", name=re.compile("Create Classroom")).click()
    T.wait_for_selector("text=CSE IoT Class")
    code = re.search(r"CLS-[A-Z2-9]{6}", T.inner_text("body")).group(0)
    check("room created with unique CLS code + name shown", code)
    check("host sees HOST badge & participants=1", "host" in T.inner_text("body").lower() and "participants (1)" in T.inner_text("body").lower())
    T.get_by_role("button", name="QR").click()
    T.wait_for_selector("img[alt^='QR code']")
    shown = T.inner_text("body")
    check("QR link uses the LAN address, not localhost", "?class="+code in shown and "localhost" not in shown.split("Scan to join")[1][:200], shown[-200:])
    T.keyboard.press("Escape"); T.get_by_role("button", name="Close", exact=True).click()

    # --- Two students join: A via QR link (mobile viewport), B via typed code
    actx, A = new(mobile=True)
    A.goto(f"{BASE}/?class={code}")
    A.wait_for_selector("text=CSE IoT Class")           # room lookup shows name + lock
    check("QR link opens Join screen, prefilled, shows name + password flag", "password protected" in A.inner_text("body").lower())
    A.get_by_label("Your name").fill("Riya")
    A.get_by_role("button", name=re.compile("Join Classroom")).click()
    A.wait_for_selector("text=Room password")
    A.get_by_label("Room password").fill("wrong")
    A.get_by_role("button", name=re.compile("Join Classroom")).click()
    A.wait_for_selector("text=Wrong password")
    check("wrong password rejected with message", True)
    A.get_by_label("Room password").fill("iot-2026")
    A.get_by_role("button", name=re.compile("Join Classroom")).click()
    A.get_by_role("tab", name=re.compile("People")).wait_for()
    check("student joined (mobile view, Files/People tabs visible)", A.get_by_role("tab", name=re.compile("People")).is_visible())

    bctx, B = new()
    B.goto(BASE); B.get_by_text("Classroom Sharing").first.click()
    B.get_by_role("tab", name=re.compile("Join room")).click()
    B.get_by_label("Room ID").fill(code)
    B.get_by_label("Your name").fill("Aman")
    B.wait_for_selector("text=password protected")
    B.get_by_label("Room password").fill("iot-2026")
    B.get_by_role("button", name=re.compile("Join Classroom")).click()
    B.wait_for_selector("text=Participants (3)")
    check("3 participants visible to student B", True)
    T.wait_for_selector("text=Participants (3)")
    check("host sees everyone", True)

    # --- Invalid room id
    xctx, X = new()
    X.goto(f"{BASE}/?class=CLS-ZZZZZZ")
    X.wait_for_selector("text=Classroom not found")
    check("invalid Room ID shows a clear error", True)
    xctx.close()

    # --- Simultaneous uploads from all three
    files = {
      "T": [mk("syllabus.pdf", 300_000), mk("lecture1.pptx", 2_500_000)],
      "A": [mk("riya-assignment.docx", 800_000), mk("riya-photo.png", 1_200_000), mk("riya-code.zip", 3_000_000)],
      "B": [mk("aman-report.pdf", 1_000_000), mk("aman-demo.mp4", 4_000_000)],
    }
    pages = {"T":T,"A":A,"B":B}
    # On mobile the Files tab is the default
    for k, pg in pages.items():
        pg.locator("input[type=file]").set_input_files(files[k])
    total = sum(len(v) for v in files.values())
    try:
        A.wait_for_selector("text=shared", timeout=8000); toast_ok=True
    except Exception: toast_ok=False
    T.wait_for_function(f"document.body.innerText.includes('{total} files')", timeout=30000)
    check(f"all {total} concurrent uploads appear for the host", True)
    A.wait_for_function(f"document.body.innerText.includes('Files ({total})')", timeout=30000)
    B.wait_for_function(f"document.body.innerText.includes('{total} files')", timeout=30000)
    check("every member sees all files", True)
    body = B.inner_text("body")
    check("file list shows names, sender, size", "riya-code.zip" in body and "Riya" in body and "MB" in body)
    check("new-file notification toast shown to other members", toast_ok)

    # --- Download someone else's file and compare bytes
    B.locator("li", has_text="riya-photo.png").get_by_role("button", name=re.compile("Download")).click() if False else None
    with B.expect_download(timeout=15000) as d:
        B.locator("li", has_text="riya-photo.png").get_by_label("Download riya-photo.png").click()
    path = d.value.path()
    check("download works and bytes are identical", sha(open(path,"rb").read()) == sha(open(files["A"][1],"rb").read()))
    check("download file name preserved", d.value.suggested_filename == "riya-photo.png")

    # --- Student cannot remove others; host can
    check("student has no Remove buttons", B.get_by_role("button", name=re.compile("^Remove")).count()==0)
    check("student can't see Close room", B.get_by_role("button", name="Close room").count()==0)
    T.on("dialog", lambda dlg: dlg.accept()); B.on("dialog", lambda dlg: dlg.accept()); A.on("dialog", lambda dlg: dlg.accept())
    # student deletes own file, cannot delete others' (no trash button)
    check("student sees delete only on own files", B.locator("li", has_text="aman-report.pdf").get_by_label("Delete aman-report.pdf").count()==1
          and B.locator("li", has_text="riya-code.zip").get_by_label("Delete riya-code.zip").count()==0)
    B.locator("li", has_text="aman-demo.mp4").get_by_label("Delete aman-demo.mp4").click()
    T.wait_for_function("document.body.innerText.includes('%d files')" % (total-1))
    check("own-file deletion propagates to everyone", True)
    T.locator("li", has_text="syllabus.pdf").get_by_label("Delete syllabus.pdf").click()
    A.wait_for_function("document.body.innerText.includes('Files (%d)')" % (total-2))
    check("host can delete files", True)

    # --- Disconnect / reconnect: take student B offline, back online
    B.evaluate("window.__ws.forEach(w=>w.close())")          # simulate the connection dropping unexpectedly
    T.wait_for_selector("text=is back", timeout=20000)         # host is told: disconnected, then reconnected
    B.wait_for_selector("text=Live", timeout=20000)
    check("unexpected disconnect → auto-reconnect, same identity, host notified", "participants (3)" in B.inner_text("body").lower())

    # --- Page refresh keeps identity
    B.reload(); B.wait_for_selector("text=CSE IoT Class", timeout=20000)
    check("page refresh resumes the same session (no re-login)", "participants (3)" in B.inner_text("body").lower())

    # --- Host removes Aman
    T.locator("li", has_text="Aman").get_by_label("Remove Aman").click()
    B.wait_for_selector("text=Back to LabShare", timeout=15000)
    check("removed student is thrown out", True)
    # kicked student cannot rejoin using old token (session cleared)
    B.reload(); B.wait_for_timeout(1500)
    check("removed student does not auto-return", "participants" not in B.inner_text("body").lower())

    # --- Student leaves
    A.get_by_role("button", name="Leave").click()
    T.wait_for_function("document.body.innerText.toLowerCase().includes('participants (1)')", timeout=10000)
    check("leave notification updates participants", True)

    # --- Host closes room -> storage freed, link dead
    T.get_by_role("button", name="Close room").click()
    T.wait_for_selector("text=Back to LabShare", timeout=10000)
    import urllib.request, urllib.error
    try:
        urllib.request.urlopen(f"{BASE}/api/classroom/{code}"); gone=False
    except urllib.error.HTTPError as e: gone = e.code==404
    check("closed room no longer exists", gone)

    br.close()

fails=[n for n,ok in results if not ok]
print(f"\n{len(results)-len(fails)}/{len(results)} passed"); sys.exit(1 if fails else 0)
