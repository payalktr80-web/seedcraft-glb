// map-export.js — interactive map area selection (2D map overlay + 3D box outline) and binary .glb export powered by Three.js.
//
// Hooks called by main.js (same pattern as finder.js / globalThis.__finder):
//   drawMap(ctx, v)                         2D map overlay: dim outside, border, chunk grid, resize handles, size badge
//   boxes3D()                               3D / fly view outline box for the active selection
//   hit(x, y, view3d)                       cursor handle hit ('nw'..'w' | 'move' | null), for resize cursors
//   cursor(x, y, view3d)                    CSS cursor for the current pointer position
//   pointerDown(e, v) / pointerMove(e, v) / pointerUp(e, v) / pointerCancel(e)
//
// Exporting delegates to the Astro/Vite-bundled Three.js module handed over via globalThis.__siteUi
// (src/lib/glb-export.ts: exportMapGlb, validateGlb, downloadGlbBlob, openGlbPreview).
import {
    dimYRange, normalizeBox, boxFromDrag, boxAroundPoint, boxFromView, boxStats, chunkList,
    hitTestSelection, applyHandleDrag, cursorForHandle, formatBoxSize, sameBox,
} from './selection.js';

const $ = id => document.getElementById(id);
const app = () => globalThis.__app;
const ui = () => globalThis.__ui;
const siteUi = () => globalThis.__siteUi;
const store = {
    get: k => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const say = (msg, cls) => ui()?.say?.(msg, cls);

const PREF_KEY = 'seedx-export-opts';
const DEFAULT_PREFS = {
    snapChunks: true,
    includeWater: true,
    includeCaves: true,
    includeWalls: true,
    center: true,
    lighting: 'sun',
};

function loadPrefs() {
    try {
        const raw = JSON.parse(store.get(PREF_KEY) ?? 'null');
        if (raw && typeof raw === 'object') return {...DEFAULT_PREFS, ...raw};
    } catch { /* ignore */ }
    return {...DEFAULT_PREFS};
}
const prefs = loadPrefs();
const savePrefs = () => store.set(PREF_KEY, JSON.stringify(prefs));

// ---- selection state -----------------------------------------------------------------------------------------------------
let selection = null;        // {x0, y0, z0, x1, y1, z1} inclusive block coords, or null
let selectMode = false;      // true while user is actively in area-select mode
let hoverHandle = null;      // handle under cursor on the 2D map
let dragState = null;        // {id, kind: 'draw'|'handle', handle, startBox, startWx, startWz}
let lastDim = 'overworld';
let lastMapView = null;      // cached view info from drawMap for pointer handlers
let exportAbort = null;      // AbortController for the running export
let exporting = false;
let lastGlb = null;          // {buffer, filename, meta} for quick re-download from preview
let previewHandle = null;    // active Three.js preview instance (dispose on dialog close)

const curDim = () => app()?.dimension ?? lastDim ?? 'overworld';
const surfaceYRange = dim => {
    if (dim === 'nether') return [20, app()?.netherCut ?? 100];
    if (dim === 'end') return [0, 160];
    return [40, 319];
};

function setSelection(next, {syncInputs = true} = {}) {
    const dim = curDim();
    const norm = next ? normalizeBox(next, {dim, snapChunks: prefs.snapChunks && !next._raw}) : null;
    if (norm && sameBox(norm, selection)) return;
    selection = norm;
    if (syncInputs) addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();
}

function setSelectMode(on) {
    const want = !!on;
    if (want === selectMode) return;
    selectMode = want;
    dragState = null;
    hoverHandle = null;
    document.body.classList.toggle('selecting-area', selectMode);
    if (selectMode) {
        // Switching into select mode from 3D/fly gently returns to 2D map where drawing a rectangle is easiest
        const a = app();
        if (a && a.mode !== '2d') {
            a.flyOut?.();
        }
        // On narrow mobile screens, collapse the sheet so the map is immediately usable for dragging
        if (innerWidth <= 700) ui()?.setPanel?.(false);
        say(selection
            ? 'Select mode on: drag handles to resize, drag inside to move, or drag outside to redraw'
            : 'Select mode on: drag across the map to choose the area to export');
    }
    addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();
}

// ---- mount UI inside #sec-export -----------------------------------------------------------------------------------------
const MOUNT_HTML = `
  <div class="row">
    <button class="btn primary" id="expSelectBtn" type="button" aria-pressed="false" data-tip="Draw a box on the map to export as a 3D .glb file · B">Select area <kbd>B</kbd></button>
    <button class="btn" id="expClearBtn" type="button" disabled>Clear</button>
  </div>
  <p class="note" id="expHint" aria-live="polite"></p>
  <label class="check" data-tip="Align selection edges to 16×16 chunk boundaries"><input type="checkbox" id="expSnap"><span class="box" aria-hidden="true"></span><span class="txt">Snap to chunks (16×16)</span></label>
  <div class="slice-levels exp-presets" role="group" aria-label="Area presets">
    <button class="btn" type="button" data-exp-chunks="3">3×3</button>
    <button class="btn" type="button" data-exp-chunks="5">5×5</button>
    <button class="btn" type="button" data-exp-chunks="9">9×9</button>
    <button class="btn" type="button" data-exp-chunks="15">15×15</button>
    <button class="btn" type="button" id="expVisibleBtn" data-tip="Select the area visible in the 2D map view">Visible</button>
    <button class="btn" type="button" id="expLoadedBtn" data-tip="Select all currently loaded 3D chunks">Loaded</button>
  </div>
  <div class="exp-bounds" role="group" aria-label="Selection coordinates">
    <label class="field"><span>X0</span><input id="expX0" type="number" step="1" aria-label="X min"></label>
    <label class="field"><span>X1</span><input id="expX1" type="number" step="1" aria-label="X max"></label>
    <label class="field"><span>Z0</span><input id="expZ0" type="number" step="1" aria-label="Z min"></label>
    <label class="field"><span>Z1</span><input id="expZ1" type="number" step="1" aria-label="Z max"></label>
    <label class="field"><span>Y0</span><input id="expY0" type="number" step="1" aria-label="Y min"></label>
    <label class="field"><span>Y1</span><input id="expY1" type="number" step="1" aria-label="Y max"></label>
  </div>
  <div class="slice-levels exp-ypresets" role="group" aria-label="Height presets">
    <button class="btn" type="button" id="expYFull">Full height</button>
    <button class="btn" type="button" id="expYSurf">Surface</button>
    <button class="btn" type="button" id="expYXray" hidden>X-ray slice</button>
  </div>
  <p class="note strong" id="expSize" aria-live="polite">No area selected.</p>
  <p class="note bad" id="expWarn" aria-live="polite" hidden></p>
  <label class="sel"><span>Shading</span><select id="expLighting">
    <option value="sun">Sun + AO</option>
    <option value="mc">Minecraft light</option>
    <option value="flat">Flat (unlit)</option>
  </select></label>
  <div class="checks">
    <label class="check"><input type="checkbox" id="expWater"><span class="box" aria-hidden="true"></span><span class="txt">Water and glass</span></label>
    <label class="check" data-tip="Turning this off keeps only surface-visible faces for smaller, faster .glb files"><input type="checkbox" id="expCaves"><span class="box" aria-hidden="true"></span><span class="txt">Underground caves</span></label>
    <label class="check" data-tip="Keep chunk side walls on the outer boundary so the export looks like a solid slice"><input type="checkbox" id="expWalls"><span class="box" aria-hidden="true"></span><span class="txt">Outer cutaway walls</span></label>
    <label class="check" data-tip="Place the model at the origin (0, 0, 0) so it appears immediately in Blender and 3D viewers"><input type="checkbox" id="expCenter"><span class="box" aria-hidden="true"></span><span class="txt">Centre at origin</span></label>
  </div>
  <div class="row">
    <button class="btn primary" id="expDownloadBtn" type="button" disabled>Download .glb</button>
    <button class="btn" id="expPreviewBtn" type="button" disabled data-tip="Open the exported binary .glb right here in a Three.js viewer">Preview 3D</button>
  </div>
  <div id="expProgress" class="exp-prog" hidden>
    <div class="exp-prog-row"><span id="expProgTxt">Preparing…</span><button class="btn ghost" id="expCancelBtn" type="button">Cancel</button></div>
    <div class="exp-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div id="expBarFill"></div></div>
  </div>
  <p class="note" id="expResult" aria-live="polite" hidden></p>
`;

const FLOATING_HTML = `
<div id="selectBar" class="surface chrome" role="toolbar" aria-label="Area selection" hidden>
  <span id="selectBarTxt">Drag on the map to select an area</span>
  <button class="btn" id="selectBarClear" type="button" hidden>Clear</button>
  <button class="btn primary" id="selectBarDownload" type="button" hidden>Download .glb</button>
  <button class="btn" id="selectBarDone" type="button">Done</button>
</div>
<dialog id="glbPreviewDlg" class="surface dialog exp-preview-dlg" aria-labelledby="glbPreviewH">
  <div class="exp-preview-head">
    <h2 id="glbPreviewH">3D .glb preview</h2>
    <div class="exp-preview-actions">
      <button class="btn" id="glbWireBtn" type="button" aria-pressed="false">Wireframe</button>
      <button class="btn" id="glbResetCamBtn" type="button">Reset view</button>
    </div>
  </div>
  <div class="exp-preview-stage">
    <canvas id="glbPreviewCanvas"></canvas>
    <div id="glbPreviewMsg" class="exp-preview-msg" hidden></div>
  </div>
  <p class="note" id="glbPreviewStats" aria-live="polite"></p>
  <form method="dialog">
    <button class="btn primary" id="glbPreviewDownload" type="button">Download .glb</button>
    <button class="btn" type="submit">Close</button>
  </form>
</dialog>
`;

const host = $('expMount');
if (host) host.innerHTML = MOUNT_HTML;
document.body.insertAdjacentHTML('beforeend', FLOATING_HTML);

// Wire initial preference states
if ($('expSnap')) $('expSnap').checked = prefs.snapChunks;
if ($('expWater')) $('expWater').checked = prefs.includeWater;
if ($('expCaves')) $('expCaves').checked = prefs.includeCaves;
if ($('expWalls')) $('expWalls').checked = prefs.includeWalls;
if ($('expCenter')) $('expCenter').checked = prefs.center;
if ($('expLighting')) $('expLighting').value = ['sun', 'mc', 'flat'].includes(prefs.lighting) ? prefs.lighting : 'sun';

function syncUI() {
    const dim = curDim(), has = !!selection, st = has ? boxStats(selection) : null;
    const selectBtn = $('expSelectBtn'), clearBtn = $('expClearBtn');
    if (selectBtn) {
        selectBtn.classList.toggle('on', selectMode);
        selectBtn.setAttribute('aria-pressed', String(selectMode));
        selectBtn.innerHTML = selectMode ? 'Selecting… <kbd>B</kbd>' : 'Select area <kbd>B</kbd>';
    }
    if (clearBtn) clearBtn.disabled = !has || exporting;

    const hint = $('expHint');
    if (hint) {
        hint.textContent = selectMode
            ? 'Drag to draw a box, drag inside to move it, or drag any corner or edge to resize. Press B or Esc when done.'
            : has
                ? 'Drag any corner or edge on the map to resize, or turn on Select area to redraw.'
                : 'Turn on Select area (or press B) and drag across the map, or pick a preset below.';
    }

    const ids = ['expX0', 'expX1', 'expZ0', 'expZ1', 'expY0', 'expY1'];
    const keys = ['x0', 'x1', 'z0', 'z1', 'y0', 'y1'];
    ids.forEach((id, i) => {
        const el = $(id); if (!el) return;
        el.disabled = exporting;
        if (has && document.activeElement !== el) el.value = String(selection[keys[i]]);
        if (!has && document.activeElement !== el) el.value = '';
    });

    const [minY, maxY] = dimYRange(dim);
    for (const id of ['expY0', 'expY1']) {
        const el = $(id); if (el) { el.min = String(minY); el.max = String(maxY); }
    }
    const xrayBtn = $('expYXray');
    if (xrayBtn) xrayBtn.hidden = !app()?.xray;
    const loadedBtn = $('expLoadedBtn');
    if (loadedBtn) loadedBtn.disabled = !app()?.loadedChunkBounds?.();

    const sizeEl = $('expSize'), warnEl = $('expWarn');
    if (sizeEl) {
        sizeEl.textContent = has ? formatBoxSize(selection) : 'No area selected.';
    }
    if (warnEl) {
        if (!has) { warnEl.hidden = true; warnEl.textContent = ''; }
        else if (st.tooBig) {
            warnEl.hidden = false;
            warnEl.textContent = `Too large (${st.chunks.toLocaleString('en-GB')} chunks). Keep the selection at 1,024 chunks or fewer (up to 32×32 chunks).`;
        } else if (st.warn) {
            warnEl.hidden = false;
            warnEl.textContent = `Large selection (${st.chunks.toLocaleString('en-GB')} chunks): generating and packing the .glb may take a moment and use more memory.`;
        } else { warnEl.hidden = true; warnEl.textContent = ''; }
    }

    const canExport = has && !st.tooBig && !exporting;
    if ($('expDownloadBtn')) $('expDownloadBtn').disabled = !canExport;
    if ($('expPreviewBtn')) $('expPreviewBtn').disabled = !canExport;

    // Floating toolbar while in select mode
    const bar = $('selectBar');
    if (bar) {
        bar.hidden = !selectMode;
        if (selectMode) {
            const compact = innerWidth <= 700;
            $('selectBarTxt').textContent = has
                ? (compact ? `${st.chunksX}×${st.chunksZ}` : `${st.chunksX}×${st.chunksZ} chunks (${st.width}×${st.depth})`)
                : (compact ? 'Drag to select' : 'Drag on the map to select an area');
            $('selectBarClear').hidden = !has;
            $('selectBarDownload').hidden = !has;
            $('selectBarDownload').disabled = !canExport;
        }
    }
}

// ---- event wiring --------------------------------------------------------------------------------------------------------
$('expSelectBtn')?.addEventListener('click', () => setSelectMode(!selectMode));
$('expClearBtn')?.addEventListener('click', () => { setSelection(null); if ($('expResult')) $('expResult').hidden = true; });
$('selectBarDone')?.addEventListener('click', () => setSelectMode(false));
$('selectBarClear')?.addEventListener('click', () => setSelection(null));
$('selectBarDownload')?.addEventListener('click', () => runExport({preview: false}));

$('expSnap')?.addEventListener('change', () => {
    prefs.snapChunks = $('expSnap').checked; savePrefs();
    if (selection && prefs.snapChunks) setSelection(selection);
});
for (const [id, key] of [['expWater', 'includeWater'], ['expCaves', 'includeCaves'], ['expWalls', 'includeWalls'], ['expCenter', 'center']]) {
    $(id)?.addEventListener('change', () => { prefs[key] = $(id).checked; savePrefs(); });
}
$('expLighting')?.addEventListener('change', () => { prefs.lighting = $('expLighting').value; savePrefs(); });

for (const btn of document.querySelectorAll('[data-exp-chunks]')) {
    btn.addEventListener('click', () => {
        const a = app(); if (!a) return;
        const n = Number(btn.dataset.expChunks);
        const p = a.fly ?? a.cam;
        const [minY, maxY] = dimYRange(curDim());
        const y0 = selection?.y0 ?? minY, y1 = selection?.y1 ?? maxY;
        setSelection(boxAroundPoint(p.x, p.z, n, y0, y1, curDim()));
        say(`Selected ${n}×${n} chunks around X ${Math.round(p.x)}, Z ${Math.round(p.z)}`);
    });
}
$('expVisibleBtn')?.addEventListener('click', () => {
    const a = app(); if (!a) return;
    const [minY, maxY] = dimYRange(curDim());
    const W = innerWidth, H = innerHeight;
    const b = boxFromView(a.cam, W, H, a.pxPerBlock, selection?.y0 ?? minY, selection?.y1 ?? maxY, curDim(), prefs.snapChunks);
    setSelection(b);
    const st = boxStats(selection);
    say(`Selected visible area (${st.chunksX}×${st.chunksZ} chunks)`);
});
$('expLoadedBtn')?.addEventListener('click', () => {
    const a = app(), b = a?.loadedChunkBounds?.();
    if (!b) return say('No 3D chunks are loaded yet. Zoom into 3D first, or pick a chunk preset.', 'warn');
    const [minY, maxY] = dimYRange(curDim());
    setSelection({...b, y0: selection?.y0 ?? minY, y1: selection?.y1 ?? maxY});
    say(`Selected loaded 3D area (${formatBoxSize(selection)})`);
});

// Numeric bounds inputs
const BOUND_KEYS = [['expX0', 'x0'], ['expX1', 'x1'], ['expZ0', 'z0'], ['expZ1', 'z1'], ['expY0', 'y0'], ['expY1', 'y1']];
for (const [id, key] of BOUND_KEYS) {
    $(id)?.addEventListener('change', () => {
        const val = Number($(id).value);
        if (!Number.isFinite(val)) return addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();
        const a = app(), p = a?.fly ?? a?.cam ?? {x: 0, z: 0};
        const [minY, maxY] = dimYRange(curDim());
        const base = selection ? {...selection} : boxAroundPoint(p.x, p.z, 5, minY, maxY, curDim());
        base[key] = Math.floor(val);
        base._raw = true;
        setSelection(base);
    });
}
$('expYFull')?.addEventListener('click', () => {
    const [minY, maxY] = dimYRange(curDim());
    if (!selection) {
        const p = app()?.fly ?? app()?.cam ?? {x: 0, z: 0};
        setSelection(boxAroundPoint(p.x, p.z, 5, minY, maxY, curDim()));
    } else setSelection({...selection, y0: minY, y1: maxY});
});
$('expYSurf')?.addEventListener('click', () => {
    const [y0, y1] = surfaceYRange(curDim());
    if (!selection) {
        const p = app()?.fly ?? app()?.cam ?? {x: 0, z: 0};
        setSelection(boxAroundPoint(p.x, p.z, 5, y0, y1, curDim()));
    } else setSelection({...selection, y0, y1});
});
$('expYXray')?.addEventListener('click', () => {
    const sl = app()?.xraySlice;
    if (!sl) return;
    if (!selection) {
        const p = app()?.fly ?? app()?.cam ?? {x: 0, z: 0};
        setSelection(boxAroundPoint(p.x, p.z, 5, sl[0], sl[1], curDim()));
    } else setSelection({...selection, y0: sl[0], y1: sl[1]});
});

$('expDownloadBtn')?.addEventListener('click', () => runExport({preview: false}));
$('expPreviewBtn')?.addEventListener('click', () => runExport({preview: true}));
$('expCancelBtn')?.addEventListener('click', () => exportAbort?.abort());

$('glbPreviewDownload')?.addEventListener('click', async () => {
    if (!lastGlb) return;
    const mod = await loadGlbModule();
    mod?.downloadGlbBlob(lastGlb.buffer, lastGlb.filename);
    say(`Downloaded ${lastGlb.filename}`);
});
$('glbWireBtn')?.addEventListener('click', () => {
    if (!previewHandle) return;
    const on = previewHandle.toggleWireframe();
    $('glbWireBtn').setAttribute('aria-pressed', String(on));
    $('glbWireBtn').classList.toggle('on', on);
});
$('glbResetCamBtn')?.addEventListener('click', () => previewHandle?.resetCamera());
$('glbPreviewDlg')?.addEventListener('close', () => {
    previewHandle?.dispose();
    previewHandle = null;
});

// Keyboard: B toggles area selection; Esc leaves select mode cleanly without colliding with Fly exit
addEventListener('keydown', e => {
    const typing = e.target.matches?.('input:not([type=range]):not([type=checkbox]), textarea, select');
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'b' || e.key === 'B') {
        e.preventDefault();
        setSelectMode(!selectMode);
        return;
    }
    if (e.key === 'Escape' && selectMode && !$('glbPreviewDlg')?.open && !app()?.fly) {
        e.stopPropagation();
        setSelectMode(false);
    }
}, true);

// Reset Y bounds when switching dimension (keep selection null so old Overworld coords aren't confusing in Nether)
addEventListener('app-dimension', e => {
    lastDim = e.detail?.dimension ?? 'overworld';
    selection = null;
    dragState = null;
    hoverHandle = null;
    addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();
});

// Refresh Loaded button / X-ray slice preset periodically only when the Export section is open
setInterval(() => {
    if ($('sec-export')?.open && !exporting) {
        const loadedBtn = $('expLoadedBtn');
        if (loadedBtn) loadedBtn.disabled = !app()?.loadedChunkBounds?.();
        const xrayBtn = $('expYXray');
        if (xrayBtn) xrayBtn.hidden = !app()?.xray;
    }
}, 500);

addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();

// ---- coordinate helpers for 2D map ---------------------------------------------------------------------------------------
function screenToWorld(v, px, py) {
    const sx = px * v.dpr, sy = py * v.dpr;
    const u = (sx - v.cxp) / v.z, w = (sy - v.cyp) / v.z;
    return [v.cam.x + v.c * u - v.s * w, v.cam.z + v.s * u + v.c * w];
}
function worldToScreen(v, wx, wz) {
    const dx = wx - v.cam.x, dz = wz - v.cam.z;
    return [v.cxp + (v.c * dx + v.s * dz) * v.z, v.cyp + (-v.s * dx + v.c * dz) * v.z];
}

// ---- pointer interaction (called by main.js) -----------------------------------------------------------------------------
function hitHandle(px, py, view3d = false) {
    if (view3d || !selection || !lastMapView) return null;
    const [wx, wz] = screenToWorld(lastMapView, px, py);
    const hitPx = matchMedia?.('(pointer: coarse)')?.matches ? 16 : 10;
    return hitTestSelection(selection, wx, wz, lastMapView.zc, hitPx);
}

function pointerCursor(px, py, view3d = false) {
    if (view3d) return null;
    if (dragState) return dragState.kind === 'draw' ? 'crosshair' : cursorForHandle(dragState.handle, lastMapView?.cam?.yaw ?? 0);
    const h = hitHandle(px, py, false);
    if (h && (selectMode || h !== 'move')) return cursorForHandle(h, lastMapView?.cam?.yaw ?? 0);
    return selectMode ? 'crosshair' : null;
}

function pointerDown(e, view3d = false) {
    if (view3d || !lastMapView) return false;
    // Allow right-click, middle-click, Shift-drag and multi-touch to keep panning/rotating/zooming the map normally
    if (e.button === 2 || e.button === 1 || e.shiftKey) return false;
    const [wx, wz] = screenToWorld(lastMapView, e.offsetX, e.offsetY);
    const h = hitHandle(e.offsetX, e.offsetY, false);

    // When NOT in select mode: allow grabbing a resize handle on an existing selection, leave interior/outside for panning
    if (!selectMode) {
        if (!h || h === 'move') return false;
        dragState = {id: e.pointerId, kind: 'handle', handle: h, startBox: {...selection}, startWx: wx, startWz: wz};
        return true;
    }

    // In select mode: resize handle, move interior, or start a brand new selection box
    if (h) {
        dragState = {id: e.pointerId, kind: 'handle', handle: h, startBox: {...selection}, startWx: wx, startWz: wz};
    } else {
        const [minY, maxY] = dimYRange(curDim());
        const y0 = selection?.y0 ?? minY, y1 = selection?.y1 ?? maxY;
        dragState = {id: e.pointerId, kind: 'draw', startWx: wx, startWz: wz, y0, y1};
        setSelection(boxFromDrag(wx, wz, wx, wz, y0, y1, {dim: curDim(), snapChunks: prefs.snapChunks}));
    }
    return true;
}

function pointerMove(e, view3d = false) {
    if (!view3d && lastMapView && !dragState) {
        hoverHandle = hitHandle(e.offsetX, e.offsetY, false);
    }
    if (!dragState || dragState.id !== e.pointerId || !lastMapView) return false;
    const [wx, wz] = screenToWorld(lastMapView, e.offsetX, e.offsetY);
    if (dragState.kind === 'draw') {
        setSelection(boxFromDrag(dragState.startWx, dragState.startWz, wx, wz, dragState.y0, dragState.y1, {
            dim: curDim(), snapChunks: prefs.snapChunks,
        }));
    } else {
        setSelection(applyHandleDrag(dragState.startBox, dragState.handle, wx, wz, dragState.startWx, dragState.startWz, {
            dim: curDim(), snapChunks: prefs.snapChunks,
        }));
    }
    return true;
}

function pointerUp(e) {
    if (!dragState || dragState.id !== e.pointerId) return false;
    dragState = null;
    addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();
    return true;
}

function pointerCancel() {
    if (!dragState) return false;
    dragState = null;
    return true;
}

// ---- 2D map overlay (called by main.js drawMap, screen pass) -------------------------------------------------------------
function drawMap(ctx, v) {
    lastMapView = v;
    lastDim = app()?.dimension ?? lastDim;
    if (!selection) return;

    const {dpr, W, H, z} = v;
    const x0 = selection.x0, z0 = selection.z0, x1 = selection.x1 + 1, z1 = selection.z1 + 1;
    const p0 = worldToScreen(v, x0, z0);
    const p1 = worldToScreen(v, x1, z0);
    const p2 = worldToScreen(v, x1, z1);
    const p3 = worldToScreen(v, x0, z1);

    ctx.save();
    // Dim outside the selection using even-odd fill
    ctx.fillStyle = selectMode ? 'rgba(9, 12, 16, 0.56)' : 'rgba(9, 12, 16, 0.34)';
    ctx.beginPath();
    ctx.rect(0, 0, W * dpr, H * dpr);
    ctx.moveTo(p0[0], p0[1]);
    ctx.lineTo(p1[0], p1[1]);
    ctx.lineTo(p2[0], p2[1]);
    ctx.lineTo(p3[0], p3[1]);
    ctx.closePath();
    ctx.fill('evenodd');

    // Subtle internal chunk grid inside selection when zoomed in enough
    if (16 * z >= 12 * dpr) {
        const cx0 = Math.ceil(x0 / 16) * 16, cz0 = Math.ceil(z0 / 16) * 16;
        ctx.beginPath();
        for (let x = cx0; x < x1; x += 16) {
            const a = worldToScreen(v, x, z0), b = worldToScreen(v, x, z1);
            ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
        }
        for (let zz = cz0; zz < z1; zz += 16) {
            const a = worldToScreen(v, x0, zz), b = worldToScreen(v, x1, zz);
            ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
        }
        ctx.strokeStyle = 'rgba(165, 224, 124, 0.25)';
        ctx.lineWidth = Math.max(1, dpr);
        ctx.stroke();
    }

    // Selection border (dark halo + bright green edge; amber/red if over limit)
    const st = boxStats(selection);
    const strokeCol = st.tooBig ? '#ff8f85' : st.warn ? '#ffd75e' : '#a5e07c';
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.lineTo(p2[0], p2[1]); ctx.lineTo(p3[0], p3[1]); ctx.closePath();
    ctx.lineWidth = 4 * dpr;
    ctx.strokeStyle = 'rgba(11, 13, 17, 0.78)';
    ctx.stroke();
    ctx.lineWidth = 2 * dpr;
    ctx.strokeStyle = strokeCol;
    if (dragState?.kind === 'draw') ctx.setLineDash([6 * dpr, 4 * dpr]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Resize handles: hide crowded midpoint/corner squares when the box is tiny on screen so the selection reads cleanly.
    const boxWpx = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const boxHpx = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    const minSidePx = Math.min(boxWpx, boxHpx);
    if (minSidePx >= 18 * dpr) {
        const showEdges = minSidePx >= 52 * dpr;
        const handles = [
            ['nw', x0, z0], ['ne', x1, z0], ['se', x1, z1], ['sw', x0, z1],
            ...(showEdges ? [['n', (x0 + x1) / 2, z0], ['e', x1, (z0 + z1) / 2], ['s', (x0 + x1) / 2, z1], ['w', x0, (z0 + z1) / 2]] : []),
        ];
        const rCorner = (selectMode ? 5 : 4) * dpr, rEdge = 3.5 * dpr;
        for (const [id, hx, hz] of handles) {
            const [sx, sy] = worldToScreen(v, hx, hz);
            const active = (dragState?.handle === id) || (!dragState && hoverHandle === id);
            const r = (id.length === 2 ? rCorner : rEdge) + (active ? 1.5 * dpr : 0);
            ctx.fillStyle = active ? '#ffffff' : strokeCol;
            ctx.strokeStyle = '#0b0d11';
            ctx.lineWidth = 1.5 * dpr;
            ctx.fillRect(sx - r, sy - r, r * 2, r * 2);
            ctx.strokeRect(sx - r, sy - r, r * 2, r * 2);
        }
    }

    // Live dimensions pill positioned above the top midpoint of the selection
    const topMidX = Math.min(Math.max((p0[0] + p1[0]) / 2, 70 * dpr), W * dpr - 70 * dpr);
    const topMidY = Math.max(Math.min(p0[1], p1[1], p2[1], p3[1]) - 18 * dpr, 64 * dpr);
    const label = `${st.width} × ${st.depth} · ${st.chunksX}×${st.chunksZ} chunk${st.chunks === 1 ? '' : 's'}`;
    ctx.font = `600 ${12 * dpr}px system-ui, -apple-system, sans-serif`;
    const tw = ctx.measureText(label).width, pw = tw + 14 * dpr, ph = 22 * dpr;
    ctx.fillStyle = 'rgba(17, 19, 23, 0.9)';
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.roundRect(topMidX - pw / 2, topMidY - ph / 2, pw, ph, 2 * dpr);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, topMidX, topMidY + 0.5 * dpr);
    ctx.restore();
}

// ---- 3D outline box (called by main.js draw3D via drawBoxes3D) ----------------------------------------------------------
function boxes3D() {
    if (!selection) return null;
    const st = boxStats(selection);
    const color = st.tooBig ? '#ff8f85' : st.warn ? '#ffd75e' : '#a5e07c';
    return [{boxes: [[selection.x0, selection.y0, selection.z0, selection.x1, selection.y1, selection.z1]], color, pulse: 1}];
}

// ---- GLB export pipeline -------------------------------------------------------------------------------------------------
function setProgress(pct, text) {
    const box = $('expProgress'), fill = $('expBarFill'), txt = $('expProgTxt'), bar = box?.querySelector('[role="progressbar"]');
    if (!box) return;
    box.hidden = false;
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    if (fill) fill.style.width = clamped + '%';
    if (bar) bar.setAttribute('aria-valuenow', String(clamped));
    if (txt) txt.textContent = text;
}
function hideProgress() {
    const box = $('expProgress'); if (box) box.hidden = true;
}

async function loadGlbModule() {
    const mod = siteUi()?.glb;
    if (mod?.exportMapGlb) return mod;
    // Wait briefly in case the Explorer page's Astro script is still initializing globalThis.__siteUi
    await new Promise(resolve => {
        const done = () => resolve();
        addEventListener('site-ui', done, {once: true});
        setTimeout(done, 2500);
    });
    return siteUi()?.glb ?? null;
}

function exportFilename(a, box) {
    const s = String(a.seed ?? 'world').replace(/[^0-9-]/g, '') || 'world';
    const dim = a.dimension ?? 'overworld';
    return `seedcraft_${s}_${dim}_${box.x0}_${box.z0}_to_${box.x1}_${box.z1}.glb`;
}

async function runExport({preview = false} = {}) {
    const a = app();
    if (!a) return;
    if (!selection) { say('Select an area first.', 'warn'); return; }
    const st = boxStats(selection);
    if (st.tooBig) { say('Selection is too large (max 1,024 chunks).', 'warn'); return; }
    if (!a.ready) { say('Wait for game data (or the stand-in world) to finish loading before exporting.', 'warn'); return; }
    if (exporting) return;

    const glbMod = await loadGlbModule();
    if (!glbMod?.exportMapGlb) {
        say('3D .glb export requires the Explorer page (/explorer/).', 'warn');
        return;
    }

    exporting = true;
    exportAbort = new AbortController();
    const signal = exportAbort.signal;
    const resEl = $('expResult');
    if (resEl) { resEl.hidden = true; resEl.textContent = ''; resEl.classList.remove('bad'); }
    addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();

    try {
        const box = {...selection};
        const coords = chunkList(box);
        setProgress(2, `Generating 0 of ${coords.length} chunks…`);

        const data = await a.exportChunks(coords, {
            signal,
            onProgress: (phase, done, total) => {
                if (phase === 'gen') setProgress(2 + 48 * done / Math.max(1, total), `Generating chunks (${done}/${total})…`);
                else setProgress(50 + 25 * done / Math.max(1, total), `Meshing chunks (${done}/${total})…`);
            },
        });
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');

        setProgress(78, 'Building Three.js scene and texture atlas…');
        await new Promise(r => setTimeout(r, 0));

        const exported = await glbMod.exportMapGlb({
            chunks: data.chunks,
            gpu: data.gpu,
            bounds: box,
            options: {
                includeWater: prefs.includeWater,
                includeCaves: prefs.includeCaves,
                includeWalls: prefs.includeWalls,
                center: prefs.center,
                lighting: prefs.lighting,
                xray: !!data.xray,
            },
            meta: {
                seed: String(data.seed),
                version: data.version,
                dimension: data.dimension,
            },
            onProgress: (stage, pct) => setProgress(78 + Math.round(pct * 21), stage),
        });
        if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');

        const filename = exportFilename(a, box);
        lastGlb = {buffer: exported.buffer, filename, meta: exported.stats};
        const mb = (exported.stats.bytes / (1024 * 1024)).toFixed(exported.stats.bytes >= 1024 * 1024 ? 2 : 2);
        const kb = Math.round(exported.stats.bytes / 1024);
        const sizeStr = exported.stats.bytes >= 1024 * 1024 ? `${mb} MB` : `${kb} KB`;

        setProgress(100, `Ready (${sizeStr})`);
        if (resEl) {
            resEl.hidden = false;
            resEl.textContent = `Verified binary glTF 2.0 (.glb): ${sizeStr} · ${exported.stats.triangles.toLocaleString('en-GB')} triangles · ${exported.stats.meshes} mesh${exported.stats.meshes === 1 ? '' : 'es'} · ${exported.stats.textures} texture${exported.stats.textures === 1 ? '' : 's'}.`;
        }

        if (preview) {
            openPreview(glbMod, exported.buffer, filename, exported.stats, sizeStr);
        } else {
            glbMod.downloadGlbBlob(exported.buffer, filename);
            say(`Downloaded ${filename} (${sizeStr})`);
        }
    } catch (err) {
        if (err?.name === 'AbortError') {
            say('Export cancelled');
        } else {
            console.error('GLB export failed', err);
            const msg = String(err?.message ?? err);
            say(`Export failed: ${msg}`, 'warn');
            if (resEl) { resEl.hidden = false; resEl.classList.add('bad'); resEl.textContent = `Export failed: ${msg}`; }
        }
    } finally {
        exporting = false;
        exportAbort = null;
        setTimeout(hideProgress, 900);
        addEventListener('resize', () => { if (selectMode) syncUI(); });
syncUI();
    }
}

async function openPreview(glbMod, buffer, filename, stats, sizeStr) {
    const dlg = $('glbPreviewDlg'), canvas = $('glbPreviewCanvas'), msg = $('glbPreviewMsg');
    if (!dlg || !canvas) return;
    $('glbPreviewStats').textContent = `${filename} · ${sizeStr} · ${stats.triangles.toLocaleString('en-GB')} triangles · ${stats.meshes} mesh${stats.meshes === 1 ? '' : 'es'} · glTF 2.0 binary verified`;
    $('glbWireBtn').setAttribute('aria-pressed', 'false');
    $('glbWireBtn').classList.remove('on');
    msg.hidden = false;
    msg.textContent = 'Loading binary .glb with Three.js…';
    dlg.showModal();
    previewHandle?.dispose();
    previewHandle = null;
    try {
        previewHandle = await glbMod.openGlbPreview(canvas, buffer);
        msg.hidden = true;
    } catch (e) {
        console.error('GLB preview failed', e);
        msg.textContent = `Could not preview: ${e?.message ?? e}`;
    }
}

// Register global hook for main.js
globalThis.__mapExport = {
    drawMap,
    boxes3D,
    hit: (px, py, view3d) => !!hitHandle(px, py, view3d),
    cursor: pointerCursor,
    pointerDown,
    pointerMove,
    pointerUp,
    pointerCancel,
    get selectMode() { return selectMode; },
    get selection() { return selection ? {...selection} : null; },
    setSelection,
    setSelectMode,
    exportGlb: runExport,
};
