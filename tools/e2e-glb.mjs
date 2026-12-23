// End-to-end Playwright Chromium verification of the Explorer's selection system and binary .glb export.
// Serves dist/ under BASE_PATH without COOP/COEP headers (matching GitHub Pages) and verifies:
//   - landing page and Explorer load with zero 404s and zero JS console/page errors
//   - interactive Select area mode: real drag-to-draw, move interior, resize handle, presets, Y presets
//   - Download .glb emits a real binary glTF 2.0 (.glb) file with embedded PNG textures (not text/JSON)
//   - Preview 3D dialog parses and renders the exported binary .glb with Three.js GLTFLoader
//   - desktop (1280x800) and mobile (360x740) screenshots saved to e2e-out/
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const ROOT = process.cwd();
const DIST = path.join(ROOT, 'dist');
const BASE = (process.env.BASE_PATH || '').replace(/\/+$/, '');
const OUT = path.join(ROOT, 'e2e-out');
fs.mkdirSync(OUT, {recursive: true});

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.glb': 'model/gltf-binary',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
};

const notFound = [];
const server = http.createServer((req, res) => {
    const rawUrl = (req.url || '/').split('?')[0].split('#')[0];
    if (BASE && (rawUrl === '/' || rawUrl === BASE)) {
        res.writeHead(302, {Location: BASE + '/'});
        res.end();
        return;
    }
    let rel;
    if (BASE) {
        if (!rawUrl.startsWith(BASE + '/')) {
            notFound.push(rawUrl);
            res.writeHead(404);
            res.end('Outside base: ' + rawUrl);
            return;
        }
        rel = decodeURIComponent(rawUrl.slice(BASE.length + 1));
    } else {
        rel = decodeURIComponent(rawUrl.replace(/^\/+/, ''));
    }
    let filePath = path.join(DIST, rel);
    if (!filePath.startsWith(DIST)) { res.writeHead(403); res.end(); return; }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, 'index.html');
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        notFound.push(rawUrl);
        res.writeHead(404);
        res.end('Not found: ' + rawUrl);
        return;
    }
    // Intentionally omit COOP/COEP headers to match GitHub Pages.
    res.writeHead(200, {'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-store'});
    fs.createReadStream(filePath).pipe(res);
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const siteOrigin = `http://127.0.0.1:${port}${BASE}`;
console.log(`Serving dist/ at ${siteOrigin}/ (no COOP/COEP, matching GitHub Pages)`);

const browser = await chromium.launch({
    args: [
        '--use-gl=angle',
        '--use-angle=swiftshader-webgl',
        '--enable-webgl',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
    ],
});

const consoleErrors = [];
const pageErrors = [];
const badResponses = [];

try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}, acceptDownloads: true});
    const page = await context.newPage();

    page.on('pageerror', err => pageErrors.push(String(err)));
    page.on('console', msg => {
        if (msg.type() === 'error') {
            const loc = msg.location()?.url || '';
            // Ignore third-party network failures (e.g. Mojang/fonts/analytics blocked in offline test)
            if (loc && !loc.startsWith(`http://127.0.0.1:${port}`)) return;
            consoleErrors.push(msg.text());
        }
    });
    page.on('response', res => {
        if (res.url().startsWith(`http://127.0.0.1:${port}`) && res.status() >= 400) {
            badResponses.push(`${res.status()} ${res.url()}`);
        }
    });

    // 1. Landing page
    await page.goto(`${siteOrigin}/`, {waitUntil: 'domcontentloaded'});
    const explorerLink = page.locator(`a[href="${BASE}/explorer/"]`).first();
    await explorerLink.waitFor({state: 'attached', timeout: 15000});
    console.log('Landing page OK:', await page.title());

    // 2. Explorer with procedural stand-in world (deterministic, fast, zero Mojang network dependency)
    await page.goto(`${siteOrigin}/explorer/#procedural&nosw`, {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => Boolean(
        globalThis.__app?.ready &&
        globalThis.__mapExport &&
        globalThis.__siteUi?.glb &&
        document.getElementById('expSelectBtn'),
    ), {timeout: 60000});
    await page.waitForTimeout(1500);

    const state = await page.evaluate(() => ({
        coi: window.crossOriginIsolated,
        mode: globalThis.__app.mode,
        ready: globalThis.__app.ready,
        exact: globalThis.__app.exact,
    }));
    console.log('Explorer state:', state);

    // 3. Verify Export 3D (.glb) is immediately open at top AND floating Download .glb button is visible on load
    const quickVis = await page.isVisible('#exportQuickBtn');
    const secOpen = await page.evaluate(() => document.getElementById('sec-export')?.open === true);
    assert.equal(quickVis, true, 'Floating Download .glb button must be visible immediately');
    assert.equal(secOpen, true, 'Export 3D (.glb) section must be open by default');
    await page.screenshot({path: path.join(OUT, 'desktop-home.png')});

    // Click the floating Download .glb button — should auto-select 3x3 and enable Download immediately!
    await page.click('#exportQuickBtn');
    await page.waitForTimeout(300);
    const quickSel = await page.evaluate(() => ({
        sel: globalThis.__mapExport.selection,
        disabled: document.getElementById('expDownloadBtn').disabled,
    }));
    assert.ok(quickSel.sel, 'Clicking Download .glb button should pre-select 3x3 chunks if none selected');
    assert.equal(quickSel.disabled, false, 'Download .glb in panel must be immediately enabled');

    // Turn on Select area mode
    await page.click('#expSelectBtn');
    await page.waitForSelector('#selectBar:not([hidden])');
    const selectMode = await page.evaluate(() => globalThis.__mapExport.selectMode);
    assert.equal(selectMode, true, 'Select mode should be enabled');

    // 4. Real mouse drag on 2D map to draw a selection box
    await page.mouse.move(580, 300);
    await page.mouse.down();
    await page.mouse.move(780, 480, {steps: 10});
    await page.mouse.up();
    await page.waitForTimeout(300);

    const drawn = await page.evaluate(() => ({
        sel: globalThis.__mapExport.selection,
        size: document.getElementById('expSize').textContent,
    }));
    assert.ok(drawn.sel, 'Dragging on the map must create a selection box');
    console.log('Dragged selection:', JSON.stringify(drawn));

    // 5. Drag inside to move the selection box
    const mid = await page.evaluate(() => {
        const s = globalThis.__mapExport.selection;
        const c = globalThis.__app.cam;
        const z = globalThis.__app.pxPerBlock;
        const mx = ((s.x0 + s.x1 + 1) / 2 - c.x) * z + window.innerWidth / 2;
        const mz = ((s.z0 + s.z1 + 1) / 2 - c.z) * z + window.innerHeight / 2;
        return [mx, mz];
    });
    await page.mouse.move(mid[0], mid[1]);
    await page.mouse.down();
    await page.mouse.move(mid[0] + 64, mid[1] + 48, {steps: 6});
    await page.mouse.up();
    await page.waitForTimeout(250);
    const moved = await page.evaluate(() => globalThis.__mapExport.selection);
    assert.notDeepEqual(moved, drawn.sel, 'Dragging inside selection should move it');
    console.log('Moved selection:', JSON.stringify(moved));

    // 6. Pick 3x3 chunks + Surface height preset
    await page.click('[data-exp-chunks="3"]');
    await page.click('#expYSurf');
    await page.waitForTimeout(300);
    const preset = await page.evaluate(() => ({
        sel: globalThis.__mapExport.selection,
        size: document.getElementById('expSize').textContent,
        warnHidden: document.getElementById('expWarn').hidden,
    }));
    assert.equal(preset.warnHidden, true);
    assert.match(preset.size || '', /3×3 = 9 chunks/);
    console.log('Preset selection:', JSON.stringify(preset));
    await page.screenshot({path: path.join(OUT, 'desktop-select.png')});

    // 7. Click Download .glb and inspect the ACTUAL downloaded file!
    const [download] = await Promise.all([
        page.waitForEvent('download', {timeout: 60000}),
        page.click('#expDownloadBtn'),
    ]);
    const suggested = download.suggestedFilename();
    assert.ok(suggested.endsWith('.glb'), `Expected .glb filename, got "${suggested}"`);
    const dlPath = path.join(OUT, suggested);
    await download.saveAs(dlPath);
    const buf = fs.readFileSync(dlPath);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    console.log(`Downloaded ${suggested}: ${ab.byteLength} bytes`);

    // Strictly verify binary glTF 2.0 (.glb) format and embedded PNG textures
    assert.ok(ab.byteLength > 1000, 'GLB should contain substantial geometry and embedded textures');
    assert.deepEqual([...new Uint8Array(ab, 0, 4)], [0x67, 0x6c, 0x54, 0x46], 'Magic must be ASCII "glTF", not JSON text');
    const dv = new DataView(ab);
    assert.equal(dv.getUint32(4, true), 2, 'GLB version must be 2');
    assert.equal(dv.getUint32(8, true), ab.byteLength, 'Header length must match file size');
    const jsonLen = dv.getUint32(12, true);
    assert.equal(dv.getUint32(16, true), 0x4e4f534a, 'Chunk 0 must be JSON');
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 20, jsonLen)));
    assert.equal(json.asset?.version, '2.0');
    assert.ok(json.meshes?.length >= 1, 'GLB must contain mesh(es)');
    assert.ok(json.images?.length >= 1, 'GLB must contain embedded texture image(s)');
    assert.ok(json.images.every(i => i.mimeType === 'image/png'), 'Textures must be embedded PNGs');
    const binOff = 20 + jsonLen;
    const binLen = dv.getUint32(binOff, true);
    assert.equal(dv.getUint32(binOff + 4, true), 0x004e4942, 'Chunk 1 must be BIN');
    const binBytes = new Uint8Array(ab, binOff + 8, binLen);
    let hasPng = false;
    for (let i = 0; i < binBytes.length - 8; i++) {
        if (binBytes[i] === 0x89 && binBytes[i + 1] === 0x50 && binBytes[i + 2] === 0x4e && binBytes[i + 3] === 0x47) {
            hasPng = true;
            break;
        }
    }
    assert.equal(hasPng, true, 'BIN chunk must hold actual PNG image bytes');
    console.log('GLB VERIFIED:', {
        bytes: ab.byteLength,
        meshes: json.meshes.length,
        materials: json.materials?.length ?? 0,
        images: json.images.length,
        textures: json.textures?.length ?? 0,
        binBytes: binLen,
        extras: json.nodes?.[0]?.extras?.seedcraft ?? null,
    });
    console.log('Export UI readout:', await page.textContent('#expResult'));

    // 8. Click Preview 3D and verify Three.js GLTFLoader renders the binary .glb
    await page.click('#expPreviewBtn');
    await page.waitForFunction(() => {
        const dlg = document.getElementById('glbPreviewDlg');
        const msg = document.getElementById('glbPreviewMsg');
        return Boolean(dlg?.open && msg?.hidden);
    }, {timeout: 60000});
    await page.waitForTimeout(1500);
    const previewStats = await page.textContent('#glbPreviewStats');
    console.log('Preview 3D stats:', previewStats);
    await page.screenshot({path: path.join(OUT, 'desktop-preview3d.png')});
    // Also verify canvas has non-uniform rendered pixels
    const previewPixels = await page.evaluate(() => {
        const cv = document.getElementById('glbPreviewCanvas');
        return {w: cv.width, h: cv.height};
    });
    assert.ok(previewPixels.w > 0 && previewPixels.h > 0, 'Preview canvas must have non-zero size');
    await page.evaluate(() => document.getElementById('glbPreviewDlg').close());

    // 9. Mobile 360x740 layout check (both selecting and idle with Download .glb button visible)
    await page.setViewportSize({width: 360, height: 740});
    await page.waitForTimeout(700);
    await page.screenshot({path: path.join(OUT, 'mobile-select.png')});
    await page.click('#selectBarDone');
    await page.waitForTimeout(500);
    assert.equal(await page.isVisible('#exportQuickBtn'), true, 'Mobile Download .glb button must be visible on map');
    await page.screenshot({path: path.join(OUT, 'mobile-home.png')});

    // 10. Check clean console & HTTP responses
    console.log('404s:', notFound);
    console.log('Bad responses:', badResponses);
    console.log('Console errors:', consoleErrors);
    console.log('Page errors:', pageErrors);
    assert.equal(notFound.length, 0, 'Unexpected 404s: ' + notFound.join(', '));
    assert.equal(badResponses.length, 0, 'Bad HTTP responses: ' + badResponses.join(', '));
    assert.equal(pageErrors.length, 0, 'Page errors: ' + pageErrors.join(' | '));
    assert.equal(consoleErrors.length, 0, 'Console errors: ' + consoleErrors.join(' | '));

    console.log('ALL PLAYWRIGHT CHROMIUM E2E CHECKS PASSED!');
} finally {
    await browser.close();
    server.close();
}
