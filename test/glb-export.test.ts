// Unit tests for the Three.js binary .glb exporter, validator, atlas packer, and geometry decoder (src/lib/glb-export.ts).
// Run: npm test
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {GLTFExporter} from 'three/examples/jsm/exporters/GLTFExporter.js';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
// @ts-ignore: plain ES module of the engine
import {quadCode} from '../demo/assets.js';
import {
    GLB_MAGIC, GLB_VERSION, GLB_CHUNK_JSON, GLB_CHUNK_BIN, GLB_MIME,
    validateGlb, createGlbBlob, decodeQuadIndex, packTextureAtlas, buildMapBuckets,
} from '../src/lib/glb-export.ts';
import type {GpuAssets} from '../src/lib/glb-export.ts';

function makeSolidQuadGpu(): GpuAssets {
    // One solid 16x16 opaque green texture (layer 0), one cutout 16x16 texture (layer 1), one translucent blue water (layer 2).
    const texData = new Uint8Array(3 * 16 * 16 * 4);
    for (let i = 0; i < 256; i++) {
        // layer 0: opaque stone grey
        texData.set([128, 128, 128, 255], i * 4);
        // layer 1: cutout leaves (checkerboard alpha 0 / 255)
        const cut = ((i & 1) ^ ((i >> 4) & 1)) ? 255 : 0;
        texData.set([80, 160, 60, cut], 256 * 4 + i * 4);
        // layer 2: translucent water (alpha 100 -> should be bumped to 153 for fluids)
        texData.set([40, 100, 220, 100], 2 * 256 * 4 + i * 4);
    }
    const hiData = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < 4096; i++) hiData.set([200, 150, 90, 255], i * 4);

    // 3 quads: 0 = opaque top (+Y), 1 = cutout top (+Y, emissive off), 2 = opaque side (+X, emissive on)
    const quadTex = new Float32Array(3 * 20);
    const writeQuad = (q: number, tex: number, tint: number, shade: number, fl: number) => {
        const o = q * 20;
        const cs: Array<[number, number, number, number, number]> = [
            [0, 1, 1, 0, 512],
            [1, 1, 1, 512, 512],
            [1, 1, 0, 512, 0],
            [0, 1, 0, 0, 0],
        ];
        cs.forEach(([x, y, z, u, v], c) => quadTex.set([x, y, z, u * 1024 + v], o + c * 4));
        quadTex.set([tex, tint, shade, fl], o + 16);
    };
    writeQuad(0, 0, 1, 1.0, 0);  // opaque, grass tint, shade 1
    writeQuad(1, 1, 0, 0.8, 0);  // cutout, untinted
    writeQuad(2, 2, 0, 1.0, 1);  // emissive

    const texInfo = new Float32Array(3 * 4);
    texInfo.set([0, 0, 0, 1], 0);
    texInfo.set([1, 0, 0, 1], 4);
    texInfo.set([2, 0, 0, 1], 8);

    const tintW = 16;
    const tintTable = new Uint8Array(tintW * 32 * 4).fill(255);
    // TINT.grass (row 1), biome 0 -> vibrant green
    tintTable.set([120, 200, 90, 255], (1 * tintW + 0) * 4);

    return {quadTex, texData, hiData, texInfo, tintTable, tintW};
}

function packFace(lx: number, ly: number, lz: number, q: number, biomeSlot = 0, ao = 0xff, sky = 15, blk = 0): [number, number, number] {
    const a = ((lx & 15) | ((lz & 15) << 4) | ((ly & 255) << 8) | ((ao & 255) << 16) | ((((blk * 2) >> 3) & 3) * 0x55 << 24)) >>> 0;
    const b = ((quadCode(q) >>> 0) | (((ly >> 8) & 1) << 15) | ((biomeSlot & 15) << 16)) >>> 0;
    const s5 = sky * 2, b5 = blk * 2;
    const l2 = ((s5 * 0x8421) | (((b5 & 7) * 0x249) << 20)) >>> 0;
    return [a, b, l2];
}

test('decodeQuadIndex round-trips both low and high quad indices from demo/assets.js', () => {
    for (const q of [0, 1, 123, 8191, 8192, 8193, 12345, 50000, 120000]) {
        const b = quadCode(q) | (7 << 16);
        assert.equal(decodeQuadIndex(b), q, `quad ${q}`);
    }
});

test('validateGlb rejects plain JSON/text and malformed headers, accepts real binary glTF 2.0', async () => {
    const fakeJson = new TextEncoder().encode('{"asset":{"version":"2.0"}}').buffer;
    assert.throws(() => validateGlb(fakeJson), /Invalid GLB magic header/);
    assert.throws(() => validateGlb(new ArrayBuffer(8)), /too short/);

    // Construct a minimal valid binary GLB header + JSON chunk
    const jsonBytes = new TextEncoder().encode('{"asset":{"version":"2.0"}} ');
    const total = 12 + 8 + jsonBytes.length;
    const buf = new ArrayBuffer(total);
    const dv = new DataView(buf);
    dv.setUint32(0, GLB_MAGIC, true);
    dv.setUint32(4, GLB_VERSION, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, jsonBytes.length, true);
    dv.setUint32(16, GLB_CHUNK_JSON, true);
    new Uint8Array(buf, 20).set(jsonBytes);

    const ok = validateGlb(buf);
    assert.equal(ok.ok, true);
    assert.equal(ok.version, 2);
    assert.equal(ok.byteLength, total);

    const blob = createGlbBlob(buf);
    assert.equal(blob.type, GLB_MIME);
    assert.equal(blob.type, 'model/gltf-binary');

    // Wrong version
    const badVer = buf.slice(0);
    new DataView(badVer).setUint32(4, 1, true);
    assert.throws(() => validateGlb(badVer), /Unsupported GLB version/);

    // Wrong chunk type
    const badChunk = buf.slice(0);
    new DataView(badChunk).setUint32(16, GLB_CHUNK_BIN, true);
    assert.throws(() => validateGlb(badChunk), /first chunk is not JSON/);
});

test('packTextureAtlas extrudes 1-px borders and bumps translucent fluid alpha', () => {
    const gpu = makeSolidQuadGpu();
    const atlas = packTextureAtlas([
        {hi: false, layer: 0, isFluid: false},
        {hi: false, layer: 2, isFluid: true},
    ], gpu, false, 1);

    assert.equal(atlas.cell, 18);
    assert.equal(atlas.width, 36);
    assert.equal(atlas.height, 18);
    assert.equal(atlas.rects.size, 2);

    // Top-left extruded corner pixel of tile 0 matches its interior (0, 0) grey pixel
    assert.deepEqual([...atlas.rgba.slice(0, 4)], [128, 128, 128, 255]);
    // Fluid tile (col 1, ox = 19, oy = 1) has alpha bumped from 100 to 153
    const fluidPx = (1 * atlas.width + 19) * 4;
    assert.deepEqual([...atlas.rgba.slice(fluidPx, fluidPx + 4)], [40, 100, 220, 153]);

    const r0 = atlas.rects.get(0)!;
    assert.ok(Math.abs(r0.u0 - 1 / 36) < 1e-6);
    assert.ok(Math.abs(r0.du - 16 / 36) < 1e-6);
});

test('buildMapBuckets separates materials, clips Y bounds, centres origin, and handles edge walls/caves', () => {
    const gpu = makeSolidQuadGpu();
    const f0 = packFace(2, 128, 3, 0, 0);   // wy = -64 + 128 = 64 (opaque, grass tinted)
    const f1 = packFace(2, 129, 3, 1, 0);   // wy = 65 (cutout leaves)
    const f2 = packFace(2, 128, 4, 2, 0);   // wy = 64 (emissive)
    const fLow = packFace(2, 10, 3, 0, 0);  // wy = -54 (below Y0=0 -> clipped)

    const GROUPS = 11, SECTIONS = 24, EDGE_GROUP = 7, CAVE_KEY = GROUPS * SECTIONS;
    const sec8 = 2 * SECTIONS + 8;
    const edgeEastSec8 = (EDGE_GROUP + 0) * SECTIONS + 8;
    const caveSec8 = CAVE_KEY + 2 * SECTIONS + 8;
    const sec0 = 2 * SECTIONS + 0; // wy -64..-49 (contains fLow at wy -54, clipped by Y0=0)
    const opaque = new Uint32Array([...fLow, ...f0, ...f1, ...f2]);
    const groups = new Uint32Array(2 * GROUPS * SECTIONS + 1);
    let cur = 0;
    for (let k = 0; k < groups.length - 1; k++) {
        groups[k] = cur;
        if (k === sec0) cur += 1;         // fLow (clipped by Y0=0)
        if (k === sec8) cur += 1;         // f0
        if (k === edgeEastSec8) cur += 1; // f1 as east border edge wall
        if (k === caveSec8) cur += 1;     // f2 as cave face
    }
    groups[groups.length - 1] = 4;

    const water = new Uint32Array(packFace(4, 128, 4, 2, 0));

    const bounds = {x0: 0, y0: 0, z0: 0, x1: 15, y1: 128, z1: 15};
    const full = buildMapBuckets({
        chunks: [{cx: 0, cz: 0, opaque, groups, water}],
        gpu, bounds,
        options: {includeWater: true, includeCaves: true, includeWalls: true, center: true, lighting: 'sun'},
    });
    assert.equal(full.triangles, 8); // f0 + f1(wall) + f2(cave) + water
    assert.equal(full.buckets.some(b => b.kind === 'opaque'), true);
    assert.equal(full.buckets.some(b => b.kind === 'cutout'), true);
    assert.equal(full.buckets.some(b => b.kind === 'translucent'), true);
    assert.equal(full.buckets.some(b => b.emissive), true);
    assert.deepEqual(full.offset, [-8, 0, -8]);

    // Turning off water, caves and walls leaves only f0
    const minimal = buildMapBuckets({
        chunks: [{cx: 0, cz: 0, opaque, groups, water}],
        gpu, bounds,
        options: {includeWater: false, includeCaves: false, includeWalls: false, center: false, lighting: 'flat'},
    });
    assert.equal(minimal.triangles, 2);
    assert.deepEqual(minimal.offset, [0, 0, 0]);
});

test('Three.js GLTFExporter emits a real binary .glb that validates and round-trips through GLTFLoader', async () => {
    const gpu = makeSolidQuadGpu();
    const opaque = new Uint32Array(packFace(0, 64, 0, 0, 0)); // wy = 0
    const built = buildMapBuckets({
        chunks: [{cx: 0, cz: 0, opaque}],
        gpu,
        bounds: {x0: 0, y0: -64, z0: 0, x1: 15, y1: 64, z1: 15},
        options: {center: true, lighting: 'sun'},
    });

    const scene = new THREE.Scene();
    const bucket = built.buckets[0];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.nrm, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(bucket.col, 3));
    geo.setIndex(new THREE.Uint32BufferAttribute(bucket.idx, 1));
    const mat = new THREE.MeshStandardMaterial({vertexColors: true, roughness: 1, metalness: 0});
    scene.add(new THREE.Mesh(geo, mat));

    // Minimal FileReader shim for Node (Three.js GLTFExporter uses FileReader.readAsArrayBuffer when binary: true).
    const prevFileReader = (globalThis as Record<string, unknown>).FileReader;
    class NodeFileReader {
        result: ArrayBuffer | null = null;
        onloadend: (() => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        readAsArrayBuffer(blob: Blob) {
            blob.arrayBuffer().then(buf => {
                this.result = buf;
                this.onloadend?.();
            }, err => this.onerror?.(err));
        }
    }
    (globalThis as Record<string, unknown>).FileReader = NodeFileReader;
    let glb: ArrayBuffer | Record<string, unknown>;
    try {
        const exporter = new GLTFExporter();
        glb = await exporter.parseAsync(scene, {binary: true, onlyVisible: true});
    } finally {
        if (prevFileReader === undefined) delete (globalThis as Record<string, unknown>).FileReader;
        else (globalThis as Record<string, unknown>).FileReader = prevFileReader;
    }
    assert.ok(glb instanceof ArrayBuffer, 'GLTFExporter must return an ArrayBuffer for binary: true');

    // First 4 bytes must literally be ASCII "glTF" (binary magic, NOT "{" JSON text)
    const magicBytes = [...new Uint8Array(glb, 0, 4)];
    assert.deepEqual(magicBytes, [0x67, 0x6c, 0x54, 0x46]);

    const validation = validateGlb(glb);
    assert.equal(validation.ok, true);
    assert.ok(validation.binLength > 0, 'binary chunk must carry mesh data');

    // Round-trip back via GLTFLoader to confirm valid geometry
    const loader = new GLTFLoader();
    const parsed = await new Promise<{scene: THREE.Group}>((resolve, reject) => {
        loader.parse(glb.slice(0), '', resolve, reject);
    });
    let meshes = 0, tris = 0;
    parsed.scene.traverse(obj => {
        if ((obj as THREE.Mesh).isMesh) {
            meshes++;
            const m = obj as THREE.Mesh;
            tris += (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3;
        }
    });
    assert.equal(meshes, 1);
    assert.equal(tris, 2);

    geo.dispose();
    mat.dispose();
});
