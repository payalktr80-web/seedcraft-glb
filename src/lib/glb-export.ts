// glb-export.ts — Three.js binary .glb (glTF 2.0) map exporter, validator, downloader and interactive preview viewer.
//
// Always exports real binary GLB (`{ binary: true }`), verifies the `glTF` v2 magic header and JSON/BIN chunks,
// and downloads with MIME type `model/gltf-binary` so browsers and 3D viewers never treat the file as text.
// Uses pure TypeScript syntax compatible with Node 24 type stripping so `test/glb-export.test.ts` can import it directly.

const MINY = -64;
const QUAD_LOW = 8192;
const QUAD_SPAN = 32768 - QUAD_LOW;
const SECTIONS = 24;
const GROUPS = 11;
const EDGE_GROUP = 7;
const CAVE_KEY = GROUPS * SECTIONS;
const EDGE_NB: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const AO_TABLE = [0.5, 0.68, 0.84, 1.0];

export const GLB_MAGIC = 0x46546c67;      // "glTF"
export const GLB_VERSION = 2;
export const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
export const GLB_CHUNK_BIN = 0x004e4942;  // "BIN\0"
export const GLB_MIME = 'model/gltf-binary';

export type LightingMode = 'sun' | 'mc' | 'flat';

export interface GpuAssets {
    quadTex: Float32Array;
    texData: Uint8Array;
    hiData: Uint8Array;
    texInfo: Float32Array;
    tintTable: Uint8Array;
    tintW: number;
}

export interface ChunkMeshInput {
    cx: number;
    cz: number;
    opaque: Uint32Array | null;
    groups?: Uint32Array | null;
    water?: Uint32Array | null;
    pal?: Int32Array | null;
    maxY?: number;
}

export interface ExportBounds {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
}

export interface ExportOptions {
    includeWater?: boolean;
    includeCaves?: boolean;
    includeWalls?: boolean;
    center?: boolean;
    lighting?: LightingMode;
    xray?: boolean;
}

export interface ExportMeta {
    seed?: string;
    version?: string;
    dimension?: string;
}

export interface ExportMapInput {
    chunks: ChunkMeshInput[];
    gpu: GpuAssets;
    bounds: ExportBounds;
    options?: ExportOptions;
    meta?: ExportMeta;
    onProgress?: (stage: string, fraction: number) => void;
}

export interface GlbValidation {
    ok: true;
    version: number;
    byteLength: number;
    jsonLength: number;
    binLength: number;
    json: Record<string, unknown>;
}

export interface ExportStats {
    bytes: number;
    triangles: number;
    vertices: number;
    meshes: number;
    textures: number;
    chunks: number;
}

export interface AtlasTile {
    hi: boolean;
    layer: number;
    isFluid: boolean;
}

export interface PackedAtlas {
    width: number;
    height: number;
    cell: number;
    pad: number;
    tileSize: number;
    rgba: Uint8ClampedArray;
    rects: Map<number, {u0: number; v0: number; du: number; dv: number}>;
}

export interface PreviewHandle {
    toggleWireframe: () => boolean;
    resetCamera: () => void;
    dispose: () => void;
}

/** Validate that an ArrayBuffer is a well-formed binary glTF 2.0 (.glb) file and never plain JSON/text. */
export function validateGlb(buffer: ArrayBuffer): GlbValidation {
    if (!(buffer instanceof ArrayBuffer)) {
        throw new Error('GLB export did not return a binary ArrayBuffer.');
    }
    if (buffer.byteLength < 20) {
        throw new Error(`GLB buffer is too short (${buffer.byteLength} bytes).`);
    }
    const dv = new DataView(buffer);
    const magic = dv.getUint32(0, true);
    if (magic !== GLB_MAGIC) {
        const preview = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(24, buffer.byteLength)));
        throw new Error(`Invalid GLB magic header (got "${preview.replace(/[^\x20-\x7e]/g, '.')}"). Expected binary "glTF".`);
    }
    const version = dv.getUint32(4, true);
    if (version !== GLB_VERSION) {
        throw new Error(`Unsupported GLB version ${version} (expected 2).`);
    }
    const totalLength = dv.getUint32(8, true);
    if (totalLength !== buffer.byteLength) {
        throw new Error(`GLB length mismatch: header declares ${totalLength} bytes, got ${buffer.byteLength}.`);
    }
    const jsonLength = dv.getUint32(12, true);
    const jsonType = dv.getUint32(16, true);
    if (jsonType !== GLB_CHUNK_JSON) {
        throw new Error(`GLB first chunk is not JSON (type 0x${jsonType.toString(16)}).`);
    }
    if (20 + jsonLength > buffer.byteLength) {
        throw new Error('GLB JSON chunk extends past end of file.');
    }
    const jsonText = new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength));
    let json: Record<string, unknown>;
    try {
        json = JSON.parse(jsonText) as Record<string, unknown>;
    } catch {
        throw new Error('GLB JSON chunk is not valid JSON.');
    }
    const asset = json.asset as {version?: string} | undefined;
    if (asset?.version !== '2.0') {
        throw new Error(`Unexpected glTF asset version "${String(asset?.version)}".`);
    }
    let binLength = 0;
    const binOffset = 20 + jsonLength;
    if (binOffset < buffer.byteLength) {
        if (binOffset + 8 > buffer.byteLength) {
            throw new Error('GLB BIN chunk header is truncated.');
        }
        binLength = dv.getUint32(binOffset, true);
        const binType = dv.getUint32(binOffset + 4, true);
        if (binType !== GLB_CHUNK_BIN) {
            throw new Error(`GLB second chunk is not BIN (type 0x${binType.toString(16)}).`);
        }
        if (binOffset + 8 + binLength > buffer.byteLength) {
            throw new Error('GLB BIN chunk extends past end of file.');
        }
    }
    return {ok: true, version, byteLength: buffer.byteLength, jsonLength, binLength, json};
}

/** Wrap a validated binary GLB ArrayBuffer into a Blob with the proper `model/gltf-binary` MIME type. */
export function createGlbBlob(buffer: ArrayBuffer): Blob {
    validateGlb(buffer);
    return new Blob([buffer], {type: GLB_MIME});
}

/** Trigger a binary `.glb` download in the browser (never opens as text). */
export function downloadGlbBlob(buffer: ArrayBuffer, filename: string): void {
    const blob = createGlbBlob(buffer);
    const safeName = (filename || 'seedcraft-map.glb').replace(/[^a-zA-Z0-9._-]+/g, '_');
    const finalName = safeName.toLowerCase().endsWith('.glb') ? safeName : `${safeName}.glb`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = finalName;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    // Generous delay so mobile browsers finish reading the binary blob before revocation.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Decode Seedcraft's packed quad index from a face's second word (matches `demo/assets.js` `QUAD_GLSL`). */
export function decodeQuadIndex(b: number): number {
    const u = b >>> 0;
    const ql = u & 0x7fff;
    return ql < QUAD_LOW ? ql : ql + ((u >>> 20) & 4095) * QUAD_SPAN;
}

/** Minecraft light curve with default gamma (matches `demo/main.js` `FACE_FS`). */
function mcLightCurve(level: number): number {
    const f = Math.max(0, Math.min(15, level)) / 15;
    const b = f / (4 - 3 * f);
    const g = 1 - b;
    return b + (1 - g * g * g * g - b) * 0.5;
}

function srgbToLinear(c: number): number {
    const v = Math.max(0, Math.min(1, c));
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Classify whether a texture layer has cutout transparency (any alpha < 255). */
function hasCutoutAlpha(src: Uint8Array, tileSize: number, layer: number): boolean {
    const px = tileSize * tileSize;
    const start = layer * px * 4;
    if (start < 0 || start + px * 4 > src.length) return false;
    for (let i = 0; i < px; i++) {
        if (src[start + i * 4 + 3] < 255) return true;
    }
    return false;
}

/** Pack a list of texture layers (all 16x16 or all 64x64) into one padded RGBA atlas with 1-px extruded borders. */
export function packTextureAtlas(tiles: AtlasTile[], gpu: GpuAssets, hi: boolean, pad = 1): PackedAtlas {
    const tileSize = hi ? 64 : 16;
    const src = hi ? gpu.hiData : gpu.texData;
    const cell = tileSize + pad * 2;
    const count = Math.max(1, tiles.length);
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const width = cols * cell;
    const height = rows * cell;
    const rgba = new Uint8ClampedArray(width * height * 4);
    const rects = new Map<number, {u0: number; v0: number; du: number; dv: number}>();
    const layerStride = tileSize * tileSize * 4;

    const putPixel = (dx: number, dy: number, r: number, g: number, b: number, a: number) => {
        const di = (dy * width + dx) * 4;
        rgba[di] = r; rgba[di + 1] = g; rgba[di + 2] = b; rgba[di + 3] = a;
    };

    for (let idx = 0; idx < tiles.length; idx++) {
        const tile = tiles[idx];
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const ox = col * cell + pad;
        const oy = row * cell + pad;
        const o0 = tile.layer * layerStride;
        const valid = o0 >= 0 && o0 + layerStride <= src.length;

        const read = (sx: number, sy: number): [number, number, number, number] => {
            if (!valid) return [248, 0, 248, 255];
            const si = o0 + (sy * tileSize + sx) * 4;
            const r = src[si], g = src[si + 1], b = src[si + 2];
            let a = src[si + 3];
            // Match Explorer's translucent fluid look: never invisible in external 3D viewers.
            if (tile.isFluid && a > 0 && a < 153) a = 153;
            return [r, g, b, a];
        };

        // Copy tile interior
        for (let y = 0; y < tileSize; y++) {
            for (let x = 0; x < tileSize; x++) {
                const [r, g, b, a] = read(x, y);
                putPixel(ox + x, oy + y, r, g, b, a);
            }
        }
        // Extrude edge pixels into padding gutter to eliminate bleeding in viewers with linear filtering/mipmaps
        for (let p = 1; p <= pad; p++) {
            for (let x = 0; x < tileSize; x++) {
                const top = read(x, 0), bot = read(x, tileSize - 1);
                putPixel(ox + x, oy - p, top[0], top[1], top[2], top[3]);
                putPixel(ox + x, oy + tileSize - 1 + p, bot[0], bot[1], bot[2], bot[3]);
            }
            for (let y = 0; y < tileSize; y++) {
                const left = read(0, y), right = read(tileSize - 1, y);
                putPixel(ox - p, oy + y, left[0], left[1], left[2], left[3]);
                putPixel(ox + tileSize - 1 + p, oy + y, right[0], right[1], right[2], right[3]);
            }
            const tl = read(0, 0), tr = read(tileSize - 1, 0), bl = read(0, tileSize - 1), br = read(tileSize - 1, tileSize - 1);
            for (let q = 1; q <= pad; q++) {
                putPixel(ox - p, oy - q, tl[0], tl[1], tl[2], tl[3]);
                putPixel(ox + tileSize - 1 + p, oy - q, tr[0], tr[1], tr[2], tr[3]);
                putPixel(ox - p, oy + tileSize - 1 + q, bl[0], bl[1], bl[2], bl[3]);
                putPixel(ox + tileSize - 1 + p, oy + tileSize - 1 + q, br[0], br[1], br[2], br[3]);
            }
        }

        rects.set(tile.layer, {
            u0: ox / width,
            v0: oy / height,
            du: tileSize / width,
            dv: tileSize / height,
        });
    }

    return {width, height, cell, pad, tileSize, rgba, rects};
}

type MaterialKind = 'opaque' | 'cutout' | 'translucent';

interface Bucket {
    key: string;
    hi: boolean;
    kind: MaterialKind;
    emissive: boolean;
    pos: number[];
    nrm: number[];
    uv: number[];
    col: number[];
    idx: number[];
    layers: Map<number, boolean>; // layer -> isFluid
    rawUvs: Array<{layer: number; u: number; v: number}>;
}

const IDENT_PAL = Int32Array.from({length: 16}, (_, i) => i);

/** Decode chunk face arrays into material-grouped vertex buffers + atlas metadata (pure JS, testable in Node). */
export function buildMapBuckets(input: ExportMapInput): {
    buckets: Bucket[];
    offset: [number, number, number];
    triangles: number;
    vertices: number;
} {
    const {chunks, gpu, bounds, options = {}} = input;
    const includeWater = options.includeWater !== false;
    const includeCaves = options.includeCaves !== false;
    const includeWalls = options.includeWalls !== false;
    const center = options.center !== false;
    const lighting: LightingMode = options.lighting ?? 'sun';

    const qt = gpu.quadTex;
    const ti = gpu.texInfo;
    const tt = gpu.tintTable;
    const tw = gpu.tintW || 16;

    const offset: [number, number, number] = center
        ? [-(bounds.x0 + bounds.x1 + 1) / 2 || 0, -bounds.y0 || 0, -(bounds.z0 + bounds.z1 + 1) / 2 || 0]
        : [0, 0, 0];

    const chunkSet = new Set(chunks.map(c => `${c.cx},${c.cz}`));
    const bucketMap = new Map<string, Bucket>();
    const cutoutCache = new Map<string, boolean>();

    const getBucket = (hi: boolean, kind: MaterialKind, emissive: boolean): Bucket => {
        const key = `${hi ? 64 : 16}:${kind}:${emissive ? 'e' : 'n'}`;
        let b = bucketMap.get(key);
        if (!b) {
            b = {
                key, hi, kind, emissive,
                pos: [], nrm: [], uv: [], col: [], idx: [],
                layers: new Map(), rawUvs: [],
            };
            bucketMap.set(key, b);
        }
        return b;
    };

    const isCutout = (hi: boolean, layer: number): boolean => {
        const k = `${hi ? 1 : 0}:${layer}`;
        let v = cutoutCache.get(k);
        if (v === undefined) {
            v = hasCutoutAlpha(hi ? gpu.hiData : gpu.texData, hi ? 64 : 16, layer);
            cutoutCache.set(k, v);
        }
        return v;
    };

    const emitFace = (
        chunk: ChunkMeshInput,
        data: Uint32Array,
        fi: number,
        translucentPass: boolean,
    ) => {
        const base = fi * 3;
        const a = data[base] >>> 0;
        const b = data[base + 1] >>> 0;
        const l2 = data[base + 2] >>> 0;

        const lx = a & 15;
        const lz = (a >>> 4) & 15;
        const ly = ((a >>> 8) & 255) | (((b >>> 15) & 1) << 8);
        const wx = chunk.cx * 16 + lx;
        const wy = MINY + ly;
        const wz = chunk.cz * 16 + lz;

        // Clip to the user's selected bounding box (including Y range)
        if (wx < bounds.x0 || wx > bounds.x1 || wy < bounds.y0 || wy > bounds.y1 || wz < bounds.z0 || wz > bounds.z1) {
            return;
        }

        const q = decodeQuadIndex(b);
        const qb = q * 20;
        if (qb + 19 >= qt.length) return;

        const texIdx = Math.round(qt[qb + 16]);
        if (texIdx < 0 || texIdx * 4 >= ti.length) return;
        const layer = Math.round(ti[texIdx * 4]);
        const tint = Math.round(qt[qb + 17]);
        const faceShade = qt[qb + 18];
        const fl = Math.round(qt[qb + 19]);

        const hi = (fl & 8) !== 0;
        const fluid = (fl & 16) !== 0;
        const emissive = (fl & 1) !== 0 && lighting !== 'flat';
        const kind: MaterialKind = translucentPass ? 'translucent' : isCutout(hi, layer) ? 'cutout' : 'opaque';
        const bucket = getBucket(hi, kind, emissive);

        const pal = chunk.pal ?? IDENT_PAL;
        const biome = pal[(b >>> 16) & 15] ?? pal[0] ?? 0;
        let tr = 1, tg = 1, tb = 1;
        if (tint > 0) {
            const to = (tint * tw + biome) * 4;
            if (to >= 0 && to + 2 < tt.length) {
                tr = tt[to] / 255;
                tg = tt[to + 1] / 255;
                tb = tt[to + 2] / 255;
            }
        }

        const offType = (fl >>> 1) & 3;
        const oxOff = offType > 0 ? (((b >>> 20) & 15) / 15 - 0.5) * 0.5 : 0;
        const oyOff = offType > 0 ? (((b >>> 24) & 15) / 15 - 1.0) * 0.2 : 0;
        const ozOff = offType > 0 ? (((b >>> 28) & 15) / 15 - 0.5) * 0.5 : 0;
        const hb = fluid ? (((a >>> 16) & 255) | (((b >>> 20) & 255) << 8)) : 0;

        const verts: Array<[number, number, number]> = [];
        const uvs: Array<[number, number]> = [];
        const cols: Array<[number, number, number]> = [];

        for (let c = 0; c < 4; c++) {
            let cxp = qt[qb + c * 4];
            let cyp = qt[qb + c * 4 + 1];
            let czp = qt[qb + c * 4 + 2];
            const kw = qt[qb + c * 4 + 3];
            let u = Math.floor(kw / 1024);
            let v = kw - u * 1024;

            if (fluid) {
                const hIdx = (cxp > 0.5 ? 1 : 0) + (czp > 0.5 ? 2 : 0);
                const h = ((hb >>> (hIdx * 4)) & 15) / 15;
                if (cyp > 0.5) {
                    if ((fl & 32) !== 0) {
                        v += (1 - h) * 4 * 32;
                        cyp = h;
                    } else {
                        cyp = h - 0.001;
                    }
                }
                if ((fl & 64) !== 0) {
                    const ang = ((b >>> 28) & 15) * (Math.PI * 2 / 16);
                    const sa = Math.sin(ang) * 0.25, co = Math.cos(ang) * 0.25;
                    const dx = cxp < 0.5 ? (czp < 0.5 ? -co - sa : -co + sa) : (czp > 0.5 ? co + sa : co - sa);
                    const dy = cxp < 0.5 ? (czp < 0.5 ? -co + sa : co + sa) : (czp > 0.5 ? co - sa : -co - sa);
                    u = (4 + 8 * dx) * 32;
                    v = (4 + 8 * dy) * 32;
                }
            }

            verts.push([wx + cxp + oxOff + offset[0], wy + cyp + oyOff + offset[1], wz + czp + ozOff + offset[2]]);
            uvs.push([Math.max(0, Math.min(1, u / 512)), Math.max(0, Math.min(1, v / 512))]);

            const ao = fluid ? 1 : AO_TABLE[(a >>> (16 + c * 2)) & 3];
            let lightR = 1, lightG = 1, lightB = 1;
            let shade = 1;

            if (lighting === 'sun') {
                shade = faceShade * ao;
            } else if (lighting === 'mc') {
                shade = faceShade * ao;
                if ((fl & 1) === 0) {
                    const sky = Math.min(15, ((l2 >>> (c * 5)) & 31) * 0.5);
                    const blk = Math.min(15, (((l2 >>> (20 + c * 3)) & 7) | (((a >>> (24 + c * 2)) & 3) << 3)) * 0.5);
                    const sc = mcLightCurve(sky);
                    const bc = mcLightCurve(blk);
                    lightR = Math.max(sc, bc, 0.14);
                    lightG = Math.max(sc, bc * 0.85, 0.14);
                    lightB = Math.max(sc, bc * 0.62, 0.14);
                }
            }

            // glTF 2.0 COLOR_0 MUST be linear RGB (not sRGB)
            cols.push([
                srgbToLinear(tr * lightR * shade),
                srgbToLinear(tg * lightG * shade),
                srgbToLinear(tb * lightB * shade),
            ]);
        }

        // Geometric normal from BL->BR->TR counter-clockwise quad winding
        const ux = verts[1][0] - verts[0][0], uy = verts[1][1] - verts[0][1], uz = verts[1][2] - verts[0][2];
        const vx = verts[2][0] - verts[0][0], vy = verts[2][1] - verts[0][1], vz = verts[2][2] - verts[0][2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz);
        if (nl > 1e-8) { nx /= nl; ny /= nl; nz /= nl; } else { nx = 0; ny = 1; nz = 0; }

        const v0 = bucket.pos.length / 3;
        bucket.layers.set(layer, (bucket.layers.get(layer) ?? false) || fluid);
        for (let c = 0; c < 4; c++) {
            bucket.pos.push(verts[c][0], verts[c][1], verts[c][2]);
            bucket.nrm.push(nx, ny, nz);
            bucket.rawUvs.push({layer, u: uvs[c][0], v: uvs[c][1]});
            bucket.uv.push(0, 0);
            bucket.col.push(cols[c][0], cols[c][1], cols[c][2]);
        }
        bucket.idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
    };

    for (const chunk of chunks) {
        const opaque = chunk.opaque;
        if (opaque && opaque.length >= 3) {
            const off = chunk.groups;
            const totalFaces = Math.floor(opaque.length / 3);
            if (off && off.length >= GROUPS * SECTIONS + 1) {
                const hasCave = off.length > CAVE_KEY + 1;
                const ng = hasCave && includeCaves ? GROUPS + EDGE_GROUP : GROUPS;
                for (let gg = 0; gg < ng; gg++) {
                    if (gg >= EDGE_GROUP && gg < GROUPS) {
                        if (!includeWalls) continue;
                        const [dx, dz] = EDGE_NB[gg - EDGE_GROUP];
                        if (chunkSet.has(`${chunk.cx + dx},${chunk.cz + dz}`)) continue;
                    }
                    const base = gg * SECTIONS;
                    for (let sy = 0; sy < SECTIONS; sy++) {
                        const secY0 = MINY + sy * 16;
                        if (secY0 + 15 < bounds.y0 || secY0 > bounds.y1) continue;
                        const s0 = off[base + sy];
                        const s1 = Math.min(totalFaces, off[base + sy + 1]);
                        for (let fi = s0; fi < s1; fi++) emitFace(chunk, opaque, fi, false);
                    }
                }
            } else {
                for (let fi = 0; fi < totalFaces; fi++) emitFace(chunk, opaque, fi, false);
            }
        }
        if (includeWater && chunk.water && chunk.water.length >= 3) {
            const waterFaces = Math.floor(chunk.water.length / 3);
            for (let fi = 0; fi < waterFaces; fi++) emitFace(chunk, chunk.water, fi, true);
        }
    }

    const buckets = [...bucketMap.values()].filter(b => b.idx.length > 0);
    let triangles = 0, vertices = 0;
    for (const b of buckets) {
        triangles += b.idx.length / 3;
        vertices += b.pos.length / 3;
    }
    return {buckets, offset, triangles, vertices};
}

/** Create a Three.js texture from a PackedAtlas (uses HTMLCanvasElement in browsers so GLTFExporter embeds real PNGs). */
function atlasToThreeTexture(THREE: typeof import('three'), atlas: PackedAtlas): import('three').Texture {
    let tex: import('three').Texture;
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        const canvas = document.createElement('canvas');
        canvas.width = atlas.width;
        canvas.height = atlas.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Could not create 2D canvas context for texture atlas.');
        const img = new ImageData(new Uint8ClampedArray(atlas.rgba), atlas.width, atlas.height);
        ctx.putImageData(img, 0, 0);
        tex = new THREE.CanvasTexture(canvas);
    } else {
        tex = new THREE.DataTexture(new Uint8Array(atlas.rgba), atlas.width, atlas.height, THREE.RGBAFormat);
    }
    // Critical for glTF 2.0 + crisp Minecraft pixel art:
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
}

/** Build a Three.js Scene from chunk mesh buffers and export it as a validated binary glTF 2.0 (.glb) ArrayBuffer. */
export async function exportMapGlb(input: ExportMapInput): Promise<{buffer: ArrayBuffer; stats: ExportStats; validation: GlbValidation}> {
    const [THREE, {GLTFExporter}] = await Promise.all([
        import('three'),
        import('three/examples/jsm/exporters/GLTFExporter.js'),
    ]);

    input.onProgress?.('Decoding chunk geometry…', 0.15);
    const built = buildMapBuckets(input);
    if (built.buckets.length === 0 || built.triangles === 0) {
        throw new Error('No visible blocks were found inside the selected region and height range.');
    }

    const scene = new THREE.Scene();
    scene.name = 'SeedcraftMapExport';
    const root = new THREE.Group();
    root.name = `seedcraft_${input.meta?.dimension ?? 'overworld'}`;
    root.userData = {
        seedcraft: {
            seed: input.meta?.seed ?? '',
            version: input.meta?.version ?? '',
            dimension: input.meta?.dimension ?? 'overworld',
            bounds: input.bounds,
            offset: built.offset,
            lighting: input.options?.lighting ?? 'sun',
            chunks: input.chunks.length,
            triangles: built.triangles,
        },
    };
    scene.add(root);

    const disposables: Array<{dispose: () => void}> = [];
    let textures = 0;

    try {
        input.onProgress?.('Packing texture atlases…', 0.4);
        for (const bucket of built.buckets) {
            const tileList: AtlasTile[] = [...bucket.layers.entries()].map(([layer, isFluid]) => ({
                hi: bucket.hi, layer, isFluid,
            }));
            const atlas = packTextureAtlas(tileList, input.gpu, bucket.hi, 1);

            for (let i = 0; i < bucket.rawUvs.length; i++) {
                const ru = bucket.rawUvs[i];
                const rect = atlas.rects.get(ru.layer);
                if (rect) {
                    bucket.uv[i * 2] = rect.u0 + ru.u * rect.du;
                    bucket.uv[i * 2 + 1] = rect.v0 + ru.v * rect.dv;
                }
            }

            const texture = atlasToThreeTexture(THREE, atlas);
            disposables.push(texture);
            textures++;

            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
            geometry.setAttribute('normal', new THREE.Float32BufferAttribute(bucket.nrm, 3));
            geometry.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uv, 2));
            geometry.setAttribute('color', new THREE.Float32BufferAttribute(bucket.col, 3));
            geometry.setIndex(new THREE.Uint32BufferAttribute(bucket.idx, 1));
            geometry.computeBoundingBox();
            geometry.computeBoundingSphere();
            disposables.push(geometry);

            const isCutout = bucket.kind === 'cutout';
            const isTrans = bucket.kind === 'translucent';
            const material = new THREE.MeshStandardMaterial({
                name: `mat_${bucket.key.replace(/:/g, '_')}`,
                map: texture,
                vertexColors: true,
                roughness: isTrans ? 0.15 : 1.0,
                metalness: 0.0,
                side: isCutout || isTrans ? THREE.DoubleSide : THREE.FrontSide,
                alphaTest: isCutout ? 0.5 : 0.0,
                transparent: isTrans,
                depthWrite: !isTrans,
                emissive: bucket.emissive ? new THREE.Color(0xffffff) : new THREE.Color(0x000000),
                emissiveMap: bucket.emissive ? texture : null,
                emissiveIntensity: bucket.emissive ? 1.0 : 0.0,
            });
            disposables.push(material);

            const mesh = new THREE.Mesh(geometry, material);
            mesh.name = `terrain_${bucket.key.replace(/:/g, '_')}`;
            root.add(mesh);
        }

        input.onProgress?.('Serialising binary .glb with Three.js…', 0.72);
        const exporter = new GLTFExporter();
        const raw = await exporter.parseAsync(scene, {
            binary: true,
            onlyVisible: true,
            embedImages: true,
            truncateDrawRange: true,
        });

        if (!(raw instanceof ArrayBuffer)) {
            throw new Error('GLTFExporter returned JSON instead of binary GLB.');
        }
        const validation = validateGlb(raw);
        input.onProgress?.('Verified binary .glb', 1);

        return {
            buffer: raw,
            validation,
            stats: {
                bytes: raw.byteLength,
                triangles: built.triangles,
                vertices: built.vertices,
                meshes: built.buckets.length,
                textures,
                chunks: input.chunks.length,
            },
        };
    } finally {
        for (const d of disposables) {
            try { d.dispose(); } catch { /* ignore */ }
        }
    }
}

/** Interactive Three.js previewer that parses the ACTUAL exported binary .glb ArrayBuffer via GLTFLoader. */
export async function openGlbPreview(canvas: HTMLCanvasElement, buffer: ArrayBuffer): Promise<PreviewHandle> {
    validateGlb(buffer);
    const [THREE, {GLTFLoader}, {OrbitControls}] = await Promise.all([
        import('three'),
        import('three/examples/jsm/loaders/GLTFLoader.js'),
        import('three/examples/jsm/controls/OrbitControls.js'),
    ]);

    const renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: false});
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x161b22);

    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x2b303a, 1.15);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff7e6, 1.45);
    sun.position.set(1, 1.8, 0.85);
    scene.add(sun);
    const fill = new THREE.DirectionalLight(0x93c5fd, 0.45);
    fill.position.set(-1, 0.6, -1);
    scene.add(fill);

    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 10_000);
    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    const loader = new GLTFLoader();
    const gltf = await new Promise<import('three/examples/jsm/loaders/GLTFLoader.js').GLTF>((resolve, reject) => {
        loader.parse(buffer.slice(0), '', resolve, reject);
    });

    const model = gltf.scene;
    const materials: import('three').Material[] = [];
    const geometries: import('three').BufferGeometry[] = [];
    model.traverse(obj => {
        if ((obj as import('three').Mesh).isMesh) {
            const mesh = obj as import('three').Mesh;
            if (mesh.geometry) geometries.push(mesh.geometry);
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const m of mats) {
                if (m) {
                    materials.push(m);
                    // Preserve crisp pixel textures in the preview viewer
                    const sm = m as import('three').MeshStandardMaterial;
                    if (sm.map) {
                        sm.map.magFilter = THREE.NearestFilter;
                        sm.map.minFilter = THREE.NearestFilter;
                        sm.map.needsUpdate = true;
                    }
                }
            }
        }
    });
    scene.add(model);

    const box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(1, sphere.radius);

    const resetCamera = () => {
        camera.near = Math.max(0.05, radius / 500);
        camera.far = Math.max(500, radius * 25);
        camera.updateProjectionMatrix();
        controls.target.copy(center);
        camera.position.set(center.x + radius * 1.45, center.y + radius * 1.1, center.z + radius * 1.45);
        controls.update();
    };
    resetCamera();

    const resize = () => {
        const w = Math.max(1, canvas.clientWidth || 640);
        const h = Math.max(1, canvas.clientHeight || 380);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    };
    resize();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
    ro?.observe(canvas);

    let wireframe = false;
    const toggleWireframe = () => {
        wireframe = !wireframe;
        for (const m of materials) {
            if ('wireframe' in m) (m as import('three').MeshStandardMaterial).wireframe = wireframe;
        }
        return wireframe;
    };

    let raf = 0;
    let disposed = false;
    const loop = () => {
        if (disposed) return;
        raf = requestAnimationFrame(loop);
        controls.update();
        renderer.render(scene, camera);
    };
    loop();

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        cancelAnimationFrame(raf);
        ro?.disconnect();
        controls.dispose();
        for (const g of geometries) g.dispose();
        for (const m of materials) {
            const sm = m as import('three').MeshStandardMaterial;
            sm.map?.dispose();
            sm.emissiveMap?.dispose();
            m.dispose();
        }
        renderer.dispose();
    };

    return {toggleWireframe, resetCamera, dispose};
}
