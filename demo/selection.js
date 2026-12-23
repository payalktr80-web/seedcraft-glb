// selection.js — pure geometry and hit-testing for the Explorer's map selection system (used by map-export.js and tests).
// Bounds are inclusive integer block coordinates: {x0, y0, z0, x1, y1, z1}, covering world space [x0..x1+1, y0..y1+1, z0..z1+1].

export const WORLD_BORDER = 29999984;
export const DIM_Y = {overworld: [-64, 319], nether: [0, 127], end: [0, 255]};
export const WARN_EXPORT_CHUNKS = 256;   // 16x16 chunks (256x256 blocks)
export const MAX_EXPORT_CHUNKS = 1024;   // 32x32 chunks (512x512 blocks)

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const toInt = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Math.floor(Number(v)) : fallback);

/** Dimension vertical limits [minY, maxY]. */
export function dimYRange(dim = 'overworld') {
    return DIM_Y[dim] ?? DIM_Y.overworld;
}

/** Normalize a selection box: integer inclusive block coords, sorted, clamped to world border and dimension Y limits,
 *  and optionally snapped outward to 16-block chunk boundaries. */
export function normalizeBox(raw, {dim = 'overworld', snapChunks = false} = {}) {
    const [minY, maxY] = dimYRange(dim);
    let ax = clamp(toInt(raw?.x0, 0), -WORLD_BORDER, WORLD_BORDER - 1);
    let bx = clamp(toInt(raw?.x1, ax), -WORLD_BORDER, WORLD_BORDER - 1);
    let az = clamp(toInt(raw?.z0, 0), -WORLD_BORDER, WORLD_BORDER - 1);
    let bz = clamp(toInt(raw?.z1, az), -WORLD_BORDER, WORLD_BORDER - 1);
    let ay = clamp(toInt(raw?.y0, minY), minY, maxY);
    let by = clamp(toInt(raw?.y1, maxY), minY, maxY);
    let x0 = Math.min(ax, bx), x1 = Math.max(ax, bx);
    let z0 = Math.min(az, bz), z1 = Math.max(az, bz);
    const y0 = Math.min(ay, by), y1 = Math.max(ay, by);
    if (snapChunks) {
        x0 = clamp(Math.floor(x0 / 16) * 16, -WORLD_BORDER, WORLD_BORDER - 16);
        z0 = clamp(Math.floor(z0 / 16) * 16, -WORLD_BORDER, WORLD_BORDER - 16);
        x1 = clamp(Math.floor(x1 / 16) * 16 + 15, x0 + 15, WORLD_BORDER - 1);
        z1 = clamp(Math.floor(z1 / 16) * 16 + 15, z0 + 15, WORLD_BORDER - 1);
    }
    return {x0, y0, z0, x1, y1, z1};
}

/** Build a normalized box from two arbitrary world corner points dragged on the map. */
export function boxFromDrag(ax, az, bx, bz, y0, y1, opts = {}) {
    return normalizeBox({x0: ax, x1: bx, z0: az, z1: bz, y0, y1}, opts);
}

/** Create a chunk-aligned square of `side x side` chunks centred around world coordinate (x, z). */
export function boxAroundPoint(x, z, side = 5, y0 = null, y1 = null, dim = 'overworld') {
    const [minY, maxY] = dimYRange(dim);
    const s = Math.max(1, Math.floor(side));
    const cx = Math.floor(x / 16), cz = Math.floor(z / 16);
    const half = Math.floor((s - 1) / 2);
    const cx0 = cx - half, cz0 = cz - half;
    return normalizeBox({
        x0: cx0 * 16, z0: cz0 * 16,
        x1: (cx0 + s) * 16 - 1, z1: (cz0 + s) * 16 - 1,
        y0: y0 ?? minY, y1: y1 ?? maxY,
    }, {dim, snapChunks: true});
}

/** World-aligned box covering the current 2D map viewport (respecting camera yaw). */
export function boxFromView(cam, W, H, pxPerBlock, y0, y1, dim = 'overworld', snapChunks = true) {
    const zc = Math.max(1e-6, pxPerBlock);
    const c = Math.abs(Math.cos(cam.yaw || 0)), s = Math.abs(Math.sin(cam.yaw || 0));
    const rx = (W * c + H * s) / 2 / zc, rz = (W * s + H * c) / 2 / zc;
    return normalizeBox({
        x0: Math.floor(cam.x - rx + 1e-9), x1: Math.ceil(cam.x + rx - 1e-9) - 1,
        z0: Math.floor(cam.z - rz + 1e-9), z1: Math.ceil(cam.z + rz - 1e-9) - 1,
        y0, y1,
    }, {dim, snapChunks});
}

/** Dimensions, chunk range and export limit status for a selection box. */
export function boxStats(b) {
    const width = b.x1 - b.x0 + 1, height = b.y1 - b.y0 + 1, depth = b.z1 - b.z0 + 1;
    const cx0 = Math.floor(b.x0 / 16), cx1 = Math.floor(b.x1 / 16);
    const cz0 = Math.floor(b.z0 / 16), cz1 = Math.floor(b.z1 / 16);
    const chunksX = cx1 - cx0 + 1, chunksZ = cz1 - cz0 + 1, chunks = chunksX * chunksZ;
    return {
        width, height, depth,
        blocks: width * height * depth,
        cx0, cz0, cx1, cz1, chunksX, chunksZ, chunks,
        warn: chunks > WARN_EXPORT_CHUNKS && chunks <= MAX_EXPORT_CHUNKS,
        tooBig: chunks > MAX_EXPORT_CHUNKS,
    };
}

/** Return [cx, cz] chunk coordinates covering the selection, ordered from the centre outward. */
export function chunkList(b) {
    const {cx0, cz0, cx1, cz1} = boxStats(b);
    const mx = (cx0 + cx1) / 2, mz = (cz0 + cz1) / 2;
    const out = [];
    for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) out.push([cx, cz]);
    }
    out.sort((a, c) => ((a[0] - mx) ** 2 + (a[1] - mz) ** 2) - ((c[0] - mx) ** 2 + (c[1] - mz) ** 2) || a[1] - c[1] || a[0] - c[0]);
    return out;
}

/** Hit-test world coordinate (wx, wz) against a selection box's corners, edges and interior using screen-pixel tolerance.
 *  Returns 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move' | null. */
export function hitTestSelection(b, wx, wz, pxPerBlock, hitPx = 10) {
    if (!b) return null;
    const tol = Math.max(0.25, hitPx / Math.max(1e-6, pxPerBlock));
    const x0 = b.x0, x1 = b.x1 + 1, z0 = b.z0, z1 = b.z1 + 1;
    const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;

    const nearW = Math.abs(wx - x0) <= tol, nearE = Math.abs(wx - x1) <= tol;
    const nearN = Math.abs(wz - z0) <= tol, nearS = Math.abs(wz - z1) <= tol;
    const inX = wx >= x0 - tol && wx <= x1 + tol;
    const inZ = wz >= z0 - tol && wz <= z1 + tol;

    // Small boxes on screen: dragging inside moves the box cleanly instead of accidentally grabbing a corner.
    const wPx = (x1 - x0) * pxPerBlock, hPx = (z1 - z0) * pxPerBlock;
    const inside = wx >= x0 && wx <= x1 && wz >= z0 && wz <= z1;
    if (inside && Math.min(wPx, hPx) < hitPx * 2.2) return 'move';

    // Corners first (highest priority, choosing nearest if overlapping at very low zoom).
    const corners = [
        ['nw', x0, z0], ['ne', x1, z0], ['sw', x0, z1], ['se', x1, z1],
    ];
    let best = null, bestD = tol * 1.15;
    for (const [id, cx, cz] of corners) {
        const d = Math.hypot(wx - cx, wz - cz);
        if (d <= bestD) { bestD = d; best = id; }
    }
    if (best) return best;

    // Edges and midpoint handles.
    const midEdgeHit = (hx, hz) => Math.hypot(wx - hx, wz - hz) <= tol;
    if (midEdgeHit(mx, z0)) return 'n';
    if (midEdgeHit(mx, z1)) return 's';
    if (midEdgeHit(x0, mz)) return 'w';
    if (midEdgeHit(x1, mz)) return 'e';
    if (nearN && inX) return 'n';
    if (nearS && inX) return 's';
    if (nearW && inZ) return 'w';
    if (nearE && inZ) return 'e';

    return inside ? 'move' : null;
}

/** Update a selection box while dragging a handle or moving the interior. */
export function applyHandleDrag(start, handle, wx, wz, startWx, startWz, opts = {}) {
    const snap = !!opts.snapChunks;
    if (handle === 'move') {
        let dx = Math.round(wx - startWx), dz = Math.round(wz - startWz);
        if (snap) { dx = Math.round(dx / 16) * 16; dz = Math.round(dz / 16) * 16; }
        const w = start.x1 - start.x0, d = start.z1 - start.z0;
        const x0 = clamp(start.x0 + dx, -WORLD_BORDER, WORLD_BORDER - 1 - w);
        const z0 = clamp(start.z0 + dz, -WORLD_BORDER, WORLD_BORDER - 1 - d);
        return normalizeBox({x0, z0, x1: x0 + w, z1: z0 + d, y0: start.y0, y1: start.y1}, {...opts, snapChunks: snap});
    }
    let {x0, z0, x1, z1} = start;
    const gx = Math.floor(wx), gz = Math.floor(wz);
    if (handle.includes('w')) x0 = gx;
    if (handle.includes('e')) x1 = gx;
    if (handle.includes('n')) z0 = gz;
    if (handle.includes('s')) z1 = gz;
    return normalizeBox({x0, z0, x1, z1, y0: start.y0, y1: start.y1}, opts);
}

/** Return an appropriate CSS cursor for a selection handle, rotated to match the map camera yaw. */
export function cursorForHandle(handle, yaw = 0) {
    if (!handle) return 'crosshair';
    if (handle === 'move') return 'move';
    const BASE = {e: 0, se: 45, s: 90, sw: 135, w: 180, nw: 225, n: 270, ne: 315};
    const deg = ((BASE[handle] ?? 0) - yaw * 180 / Math.PI) % 360;
    const a = ((deg % 180) + 180) % 180;
    if (a < 22.5 || a >= 157.5) return 'ew-resize';
    if (a < 67.5) return 'nwse-resize';
    if (a < 112.5) return 'ns-resize';
    return 'nesw-resize';
}

/** Check if two boxes have identical integer bounds. */
export const sameBox = (a, b) => !!a && !!b && a.x0 === b.x0 && a.y0 === b.y0 && a.z0 === b.z0 && a.x1 === b.x1 && a.y1 === b.y1 && a.z1 === b.z1;

/** Friendly one-line description of a selection's size. */
export function formatBoxSize(b) {
    const s = boxStats(b);
    return `${s.width} × ${s.height} × ${s.depth} blocks (${s.chunksX}×${s.chunksZ} = ${s.chunks} chunk${s.chunks === 1 ? '' : 's'})`;
}
