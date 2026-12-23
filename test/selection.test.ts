// Unit tests for the Explorer's interactive map selection geometry and hit-testing (demo/selection.js).
// Run: npm test
import {test} from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore: plain ES module of the engine
import {
    normalizeBox, boxFromDrag, boxAroundPoint, boxFromView, boxStats, chunkList,
    hitTestSelection, applyHandleDrag, cursorForHandle, formatBoxSize, sameBox,
    WARN_EXPORT_CHUNKS, MAX_EXPORT_CHUNKS,
} from '../demo/selection.js';

test('normalizeBox sorts reversed corners, clamps Y to dimension limits, and snaps to chunks', () => {
    const raw = {x0: 20, x1: -5, z0: 33, z1: 18, y0: 500, y1: -999};
    const b = normalizeBox(raw, {dim: 'overworld', snapChunks: true});
    assert.deepEqual(b, {x0: -16, z0: 16, x1: 31, z1: 47, y0: -64, y1: 319});

    const nether = normalizeBox({x0: 0, x1: 15, z0: 0, z1: 15, y0: -64, y1: 300}, {dim: 'nether', snapChunks: false});
    assert.deepEqual(nether, {x0: 0, z0: 0, x1: 15, z1: 15, y0: 0, y1: 127});

    const end = normalizeBox({x0: 0, x1: 10, z0: 0, z1: 10, y0: -20, y1: 319}, {dim: 'end', snapChunks: false});
    assert.deepEqual(end, {x0: 0, z0: 0, x1: 10, z1: 10, y0: 0, y1: 255});
});

test('boxFromDrag handles dragging in every diagonal direction', () => {
    const a = boxFromDrag(100, 100, 10, 20, 0, 100, {dim: 'overworld', snapChunks: false});
    const b = boxFromDrag(10, 20, 100, 100, 0, 100, {dim: 'overworld', snapChunks: false});
    assert.equal(sameBox(a, b), true);
    assert.deepEqual(a, {x0: 10, y0: 0, z0: 20, x1: 100, y1: 100, z1: 100});
});

test('boxAroundPoint creates chunk-aligned squares centred on the given point', () => {
    const b3 = boxAroundPoint(8, 8, 3, 0, 128, 'overworld');
    assert.deepEqual(b3, {x0: -16, z0: -16, x1: 31, z1: 31, y0: 0, y1: 128});
    assert.equal(boxStats(b3).chunks, 9);

    const b1 = boxAroundPoint(-1, -1, 1, null, null, 'overworld');
    assert.deepEqual(b1, {x0: -16, z0: -16, x1: -1, z1: -1, y0: -64, y1: 319});
    assert.equal(boxStats(b1).chunks, 1);
});

test('boxFromView respects viewport scale and camera rotation yaw', () => {
    const cam = {x: 0, z: 0, yaw: 0};
    const b0 = boxFromView(cam, 200, 100, 2, -64, 319, 'overworld', false);
    assert.deepEqual(b0, {x0: -50, z0: -25, x1: 49, z1: 24, y0: -64, y1: 319});

    const b90 = boxFromView({x: 0, z: 0, yaw: Math.PI / 2}, 200, 100, 2, -64, 319, 'overworld', false);
    assert.deepEqual(b90, {x0: -25, z0: -50, x1: 24, z1: 49, y0: -64, y1: 319});
});

test('boxStats reports dimensions, chunk counts, warning and hard-limit flags', () => {
    const small = boxAroundPoint(0, 0, 4);
    const s = boxStats(small);
    assert.equal(s.chunks, 16);
    assert.equal(s.width, 64);
    assert.equal(s.depth, 64);
    assert.equal(s.height, 384);
    assert.equal(s.warn, false);
    assert.equal(s.tooBig, false);
    assert.equal(formatBoxSize(small), '64 × 384 × 64 blocks (4×4 = 16 chunks)');

    const warnBox = boxAroundPoint(0, 0, 17); // 289 > WARN_EXPORT_CHUNKS (256)
    assert.ok(boxStats(warnBox).chunks > WARN_EXPORT_CHUNKS);
    assert.equal(boxStats(warnBox).warn, true);
    assert.equal(boxStats(warnBox).tooBig, false);

    const bigBox = boxAroundPoint(0, 0, 33); // 1089 > MAX_EXPORT_CHUNKS (1024)
    assert.ok(boxStats(bigBox).chunks > MAX_EXPORT_CHUNKS);
    assert.equal(boxStats(bigBox).tooBig, true);
});

test('chunkList emits every chunk covering the box ordered from the centre outward', () => {
    const b = {x0: 0, z0: 0, x1: 47, z1: 47, y0: -64, y1: 319}; // 3x3 chunks: (0..2, 0..2)
    const list = chunkList(b);
    assert.equal(list.length, 9);
    assert.deepEqual(list[0], [1, 1]); // exact centre chunk first
    const keys = new Set(list.map(([cx, cz]) => `${cx},${cz}`));
    assert.equal(keys.size, 9);
});

test('hitTestSelection detects corners, edge midpoints, edges, interior move, and misses', () => {
    const b = {x0: 0, z0: 0, x1: 99, z1: 99, y0: -64, y1: 319}; // spans [0..100, 0..100]
    assert.equal(hitTestSelection(b, 0, 0, 1, 10), 'nw');
    assert.equal(hitTestSelection(b, 100, 0, 1, 10), 'ne');
    assert.equal(hitTestSelection(b, 0, 100, 1, 10), 'sw');
    assert.equal(hitTestSelection(b, 100, 100, 1, 10), 'se');
    assert.equal(hitTestSelection(b, 50, 0, 1, 10), 'n');
    assert.equal(hitTestSelection(b, 50, 100, 1, 10), 's');
    assert.equal(hitTestSelection(b, 0, 50, 1, 10), 'w');
    assert.equal(hitTestSelection(b, 100, 50, 1, 10), 'e');
    assert.equal(hitTestSelection(b, 50, 50, 1, 10), 'move');
    assert.equal(hitTestSelection(b, 150, 150, 1, 10), null);
});

test('hitTestSelection prefers moving interior when box is tiny on screen', () => {
    const b = {x0: 0, z0: 0, x1: 15, z1: 15, y0: -64, y1: 319}; // 16px x 16px at 1 px/block
    assert.equal(hitTestSelection(b, 8, 8, 1, 10), 'move');
});

test('applyHandleDrag moves and resizes cleanly including edge flipping and chunk snapping', () => {
    const start = {x0: 0, z0: 0, x1: 31, z1: 31, y0: -64, y1: 319};
    const moved = applyHandleDrag(start, 'move', 40, 20, 10, 10, {dim: 'overworld', snapChunks: true});
    assert.deepEqual(moved, {x0: 32, z0: 16, x1: 63, z1: 47, y0: -64, y1: 319});

    // Resize east edge outward
    const grown = applyHandleDrag(start, 'e', 50, 10, 31, 10, {dim: 'overworld', snapChunks: false});
    assert.deepEqual(grown, {x0: 0, z0: 0, x1: 50, z1: 31, y0: -64, y1: 319});

    // Flip west edge across east edge cleanly
    const flipped = applyHandleDrag(start, 'w', 60, 10, 0, 10, {dim: 'overworld', snapChunks: false});
    assert.deepEqual(flipped, {x0: 31, z0: 0, x1: 60, z1: 31, y0: -64, y1: 319});
});

test('cursorForHandle rotates resize cursors cleanly with map yaw', () => {
    assert.equal(cursorForHandle(null, 0), 'crosshair');
    assert.equal(cursorForHandle('move', 0), 'move');
    assert.equal(cursorForHandle('e', 0), 'ew-resize');
    assert.equal(cursorForHandle('n', 0), 'ns-resize');
    assert.equal(cursorForHandle('se', 0), 'nwse-resize');
    assert.equal(cursorForHandle('ne', 0), 'nesw-resize');
    assert.equal(cursorForHandle('e', Math.PI / 2), 'ns-resize');
});
