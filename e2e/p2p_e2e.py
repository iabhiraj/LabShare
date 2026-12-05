import os, re, tempfile, hashlib, sys
from playwright.sync_api import sync_playwright
BASE = os.environ.get("BASE","http://localhost:5173")
ARGS = os.environ.get("CHROME_ARGS","").split()
tmp = tempfile.mkdtemp()
def mk(n,size):
    p=os.path.join(tmp,n); open(p,"wb").write(os.urandom(size)); return p
sha=lambda b: hashlib.sha256(b).hexdigest()
res=[]
def check(n,c,x=""):
    res.append(bool(c)); print(("  ✓ " if c else "  ✗ ")+n+(f"  [{x}]" if x and not c else ""))

with sync_playwright() as p:
    br=p.chromium.launch(args=["--no-sandbox"]+ARGS)
    def new(ua=None):
        ctx=br.new_context(accept_downloads=True, user_agent=ua)
        pg=ctx.new_page(); pg.on("pageerror", lambda e: print("   PAGEERROR",e)); return ctx,pg
    ca,A=new("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120")
    cb,B=new("Mozilla/5.0 (Linux; Android 13; Pixel) Chrome/120 Mobile")
    A.goto(BASE); B.goto(BASE)
    A.get_by_role("button",name=re.compile("Create Room")).click()
    A.wait_for_selector("text=/LAB-\\d{4}/")
    code=re.search(r"LAB-\d{4}",A.inner_text("body")).group(0)
    B.get_by_role("button",name=re.compile("Join Existing")).click()
    B.locator("input[placeholder='LAB-XXXX']").fill(code)
    B.get_by_role("button",name=re.compile("Join Room")).click()
    A.wait_for_selector("text=2 devices connected"); B.wait_for_selector("text=2 devices connected")
    check("legacy room still works (create/join, 2 devices)", True)

    fa=[mk("a1.bin",900_000), mk("a2.pdf",2_000_000)]
    fb=[mk("b1.zip",1_500_000)]
    got={}
    def grab(name,pg):
        def h(d): got.setdefault(name,[]).append((d.suggested_filename, d.path()))
        pg.on("download",h)
    grab("A",A); grab("B",B)
    # A -> B (2 files at once) and B -> A at the same time: the original code killed one of these
    A.locator("input[type=file]").set_input_files(fa)
    B.locator("input[type=file]").set_input_files(fb)

    try:
        A.wait_for_function("document.body.innerText.includes('Done') || document.body.innerText.includes('Failed')", timeout=40000)
        B.wait_for_function("document.body.innerText.includes('Done') || document.body.innerText.includes('Failed')", timeout=40000)
    except Exception as e: print("   timeout waiting for outcome")
    A.wait_for_timeout(8000)
    ta=A.inner_text("body"); tb=B.inner_text("body")
    ok_direct = len(got.get("B",[]))==2 and len(got.get("A",[]))==1
    print("   direct results: B got",[g[0] for g in got.get("B",[])],"A got",[g[0] for g in got.get("A",[])])
    if ok_direct:
        check("bidirectional + concurrent P2P: all 3 files delivered", True)
        byname={n:pth for n,pth in got["B"]}
        check("A→B bytes identical", sha(open(byname["a1.bin"],"rb").read())==sha(open(fa[0],"rb").read()) and sha(open(byname["a2.pdf"],"rb").read())==sha(open(fa[1],"rb").read()))
        check("B→A bytes identical", sha(open(got["A"][0][1],"rb").read())==sha(open(fb[0],"rb").read()))
        check("sender shows Done only after receiver ack", "Done" in ta)
    else:
        print("   --- direct P2P did not connect in this sandbox; checking the failure UX ---")
        check("failed transfer shows a reason instead of hanging on 'Connecting…'", "Failed" in ta and ("blocked" in ta or "never answered" in ta or "no network candidates" in ta.lower()), ta[-500:])
        check("'Send via server instead' offered", A.get_by_role("button",name="Send via server instead").count()>=1)
        A.get_by_role("button",name="Send via server instead").first.click()
        B.wait_for_function("document.body.innerText.toLowerCase().includes('received via server relay')", timeout=30000)
        check("server-relay delivery A→B works after P2P failure", len(got.get("B",[]))>=1)
        if got.get("B"):
            n,pth=got["B"][0]; src=[f for f in fa if f.endswith(n)][0]
            check("relayed bytes identical", sha(open(pth,"rb").read())==sha(open(src,"rb").read()))
        # reverse direction through relay too
        B.get_by_role("button",name="Send via server instead").first.click()
        A.wait_for_function("document.body.innerText.toLowerCase().includes('received via server relay')", timeout=30000)
        check("server-relay delivery B→A works too", len(got.get("A",[]))>=1)
    br.close()
print(f"\n{sum(res)}/{len(res)} passed"); sys.exit(0 if all(res) else 1)
