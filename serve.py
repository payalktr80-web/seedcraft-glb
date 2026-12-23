"""Serve the site locally: python serve.py [port] [--dist] [--prod]  (default port 8765).

Without flags it serves the repository as it is: the engine's development page is /demo/ (no build needed; edit, reload).
The site itself (the landing page, /explorer/, the tool pages) is built by Astro: `npm run build` writes dist/, and
--dist serves that (or use `npm run dev` / `npm run preview`, which send the same headers).

--prod serves dist/ and caches like seedcraft.app (Cloudflare static assets with _headers): _astro/* (hashed) may be reused
for a year, build.json is never cached, everything else (demo/* too) is revalidated (304 Not Modified when unchanged), so repeat-visit
timings (tools/vtest/browser/load-timing.mjs) match the site's. Otherwise nothing is cached (no-store).

The explorer uses module workers, which need http:// rather than file://. The COOP/COEP headers make every page
"cross-origin isolated" (SharedArrayBuffer, WebAssembly threads), as on the site. Like the site, it follows the rewrites
(status 200) and redirects in _redirects, and answers a missing file with 404.html, when the folder has them (dist/).
"""
import http.server, os, socketserver, sys, urllib.parse

ARGS = [a for a in sys.argv[1:] if not a.startswith('--')]
PORT = int(ARGS[0]) if ARGS else 8765
PROD = '--prod' in sys.argv
DIST = PROD or '--dist' in sys.argv


_rules = (None, [])
def load_redirects():
    """_redirects (Cloudflare's format): [(from, to, status)]; a trailing * in from matches the rest of the path.
    Parsed once, and again only when the file changes (this runs on every request)."""
    global _rules
    try: mtime = os.stat("_redirects").st_mtime
    except OSError: return []
    if _rules[0] != mtime:
        rules = []
        for line in open("_redirects", encoding="utf-8"):
            parts = line.split("#", 1)[0].split()
            if len(parts) >= 2: rules.append((parts[0], parts[1], int(parts[2]) if len(parts) > 2 else 302))
        _rules = (mtime, rules)
    return _rules[1]


def match(rule_from, path):
    if rule_from.endswith("*"): return path[len(rule_from) - 1:] if path.startswith(rule_from[:-1]) else None
    return "" if path == rule_from else None


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".glb": "model/gltf-binary"}

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        if not PROD: self.send_header("Cache-Control", "no-store")
        elif self.path.startswith("/build.json"): self.send_header("Cache-Control", "no-store")   # the deploy id (public/sw.js)
        elif self.path.startswith("/demo/"): self.send_header("Cache-Control", "public, max-age=0, must-revalidate")
        elif self.path.startswith("/_astro/"): self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else: self.send_header("Cache-Control", "public, max-age=0, must-revalidate")
        super().end_headers()

    def send_head(self):
        url = urllib.parse.urlsplit(self.path)
        for src, dst, status in load_redirects():
            splat = match(src, url.path)
            if splat is None: continue
            dst = dst.replace(":splat", splat)
            if status == 200: self.path = dst + ("?" + url.query if url.query else ""); break
            self.send_response(status); self.send_header("Location", dst); self.end_headers(); return None
        if DIST and not os.path.exists(self.translate_path(self.path)) and os.path.exists("404.html"):
            body = open("404.html", "rb").read()
            self.send_response(404); self.send_header("Content-Type", "text/html; charset=utf-8"); self.send_header("Content-Length", str(len(body))); self.end_headers()
            import io; return io.BytesIO(body)
        return super().send_head()


os.chdir(os.path.dirname(os.path.abspath(__file__)))
if DIST:
    if not os.path.isfile(os.path.join("dist", "index.html")): sys.exit("dist/ isn't built: run npm run build first")
    os.chdir("dist")
class Server(socketserver.ThreadingTCPServer):
    # Python queues only 5 pending connections by default. Eight workers importing dozens of
    # modules at once overflow that on Windows, and the browser reports "Failed to fetch
    # dynamically imported module". Queue plenty, and don't let threads block shutdown.
    request_queue_size = 512
    daemon_threads = True
    allow_reuse_address = True


with Server(("127.0.0.1", PORT), Handler) as httpd:
    print(f"Serving {'dist/' if DIST else 'the repository'} on http://localhost:{PORT}/" + (" (the Explorer: /explorer/)" if DIST else " (the engine's dev page: /demo/)"))
    httpd.serve_forever()
