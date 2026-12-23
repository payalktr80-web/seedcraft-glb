// main.js — scheduler, worker pool, WebGL2 renderer, 2D <-> 3D hand-off, fly camera, game data.
import {World, BIOMES, SEA, MINY, MAP_TILE, runJob, setAssets, relightSeeds, firstSeeds, lockXray, xrayAllowedOn, SECTIONS, GROUPS, EDGE_GROUP, CAVE_KEY, PAIR, ALL_PAIRS} from './world.js';
import {compileAssets, jarSource, canonical, QUAD_GLSL, QUAD_LOW} from './assets.js';
import {fallbackSource} from './fallback.js';
import {versionedSource, isLegacyJar} from './legacy-assets.js';
import {loadGameFiles, prefetchRelease, cachedVersions, loadCachedFiles, loadBundle, isComplete, hasWorldgen} from './jar.js';
import {DIMENSION_INFO, dimensionFromParams, convertXZ} from './dimension.js';
import {VBIOMES, biomeLabel, packWorldgen, worldgenStateKeys, unsupportedWorldgen, worldgenVersionOf, NB_OFFSETS, NB_SIDE, generatorFingerprint, lodFingerprint, generatorId, mapKeyOf, mapKeyFrom, decodeMapTile, MAP_PALETTE, dimKey, startsKeyOf, WORLD_TYPES, flatSpecOf, flatParams, packLoader} from './exact.js';
import {cacheGetRaw, inflateEntry, cacheKeys} from './chunk-cache.js';
import {loadCompiled, saveCompiled, sourceFingerprint} from './asset-cache.js';
import {Conductor} from './conductor.js';
import {sharedRegistry} from './vanilla/surface.js';
import {createLodView} from './lod-view.js';
import {DEFS, findNearest, startOf} from './structures.js';
import {canonicalSeed, parseSeed} from './seed.js';
import {track, trackOnce, secondsBucket} from './track.js';
import {overworldTable} from './vanilla/biomes.js';
import {slimeChecker} from './slime.js';
import {XrayMap, parseSlice, sliceLink, SLICE_DEFAULT, SLICE_WAIT} from './xray-map.js';
import {mapPixelsWith, MAP_SEA} from './map-pixels.js';
import {heightPixels, HEIGHT_MODES, contourStep} from './height-map.js';

// stage marks for the load timings (tools/vtest/browser/load-timing.mjs prints every sc:* mark)
const mark = n => { try { performance.mark('sc:' + n); } catch { /* no User Timing */ } };
mark('main');

// ---- constants ---------------------------------------------------------------------------------
// The 2D map and every distance <-> zoom conversion use the 3D view's vertical field of view (the FOV slider), so the map
// and the 3D view frame the same ground at any FOV and the hand-off between them never jumps in scale.
const BORDER = 29999984;                                       // the world border, ±X and ±Z
const ARM = 1400, ENTER = 450, EXIT = 900, ENTRY_WAIT = 1000, ENTRY_FAR_WAIT = 400, FADE_MS = 200;
const MIN_DIST = 12, MAX_3D = 1250;
// the orbit camera's 3D view hands over to the 2D map beyond exitDist (further out with the far view: the LOD fills the view)
const exitDist = () => lodOn() ? Math.max(EXIT, Math.min(2000, farBlocks() * 0.9)) : Math.min(EXIT, MAX_3D);
// into 3D: with the exact pipeline the hand-off waits on the 2D map until the exact chunks near the target are in, so the 3D view
// opens close enough to show them (never on the far view's coarse voxels); the far view fills in behind them afterwards
const enterDist = () => Math.min(lodOn() ? exitDist() - 300 : ENTER, useConductor() && opts.exact ? EXACT_DIST - 60 : Infinity);
// zoomed right out: the whole world, border and all (a deliberate choice: no closer cap, even though the coarsest tiles blur biomes)
const maxDist = () => Math.ceil(BORDER * 1.12 / TAN3);
const MAX_BPP = 4 ** Math.ceil(Math.log(2 * BORDER * 1.12 / 240) / Math.log(4));               // the map's coarsest level (blocks per pixel), down to a 240 px tall view
const TILT_START = 220, TILT_FULL = 45, MAX_TILT = 35 * Math.PI / 180;
const EXACT_DIST = 560, SURF_TILE = 128, COV = 128;
const SPLIT_D = 900;   // depth partition boundary (blocks from the eye) for deep 3D views (draw3D)
// voxel layer 0's block y; the default fluid's surface (LOD): exactly where the exact chunks draw a still sea's surface (a source
// block's corners at 13/15, less the 0.001 FACE_VS takes off), so the two meet flush at the edge of the loaded chunks (it was
// 0.03 higher: a step there, #80)
const SEA_TOP = 13 / 15 - 0.001;
const LOD_FRAME = {overworld: [-64, 62 + SEA_TOP], nether: [0, 31 + SEA_TOP], end: [0, -1000]};
const ICON = {village: '#f5c542', outpost: '#e74c3c', trail_ruins: '#c0874f', portal: '#9b59b6', igloo: '#d6eaf8', well: '#e6c07b', shipwreck: '#a0522d', ocean_ruin: '#48c9b0', fossil: '#eeeeee'};

const $ = id => document.getElementById(id);
const glCanvas = $('gl'), mapCanvas = $('map'), ctx = mapCanvas.getContext('2d');
// the structure icons over the 3D view and fly (finder.js icons3D): their own canvas, faded in with the 3D view
const iconCanvas = $('icons3d'), ictx = iconCanvas?.getContext('2d');
const gl = glCanvas.getContext('webgl2', {antialias: true, alpha: false, stencil: true, powerPreference: 'high-performance'});   // stencil: drawChunkBorders3D
if (!gl) { $('fatal').hidden = false; throw new Error('WebGL 2 is required'); }

// ---- state -------------------------------------------------------------------------------------
const params = new URLSearchParams(location.hash.slice(1));
// #type=large_biomes | amplified | single_biome (&biome=desert): the world type (world preset). Large Biomes and Amplified are
// other noise settings, from the data; Single Biome is one biome everywhere (exact.js packLoader, vanilla/chunkgen.js)
const WORLD_TYPE = WORLD_TYPES.includes(params.get('type')) ? params.get('type') : 'normal';
const SINGLE_BIOME = 'minecraft:' + (params.get('biome') ?? 'plains').replace(/^minecraft:/, '').replace(/[^a-z0-9_]/g, '');
/** The world generator's data with this page's world type (normal when the data has no noise settings for it). */
const TYPE_NAME = {large_biomes: 'Large Biomes', amplified: 'Amplified', single_biome: 'Single Biome', flat: 'Superflat'};
const typeName = p => !p?.worldType ? '' : ' ' + TYPE_NAME[p.worldType] + (p.worldType === 'single_biome' ? ` (${biomeLabel(p.biome)})` : p.worldType === 'flat' && p.flat ? ` (${p.flat.preset ? biomeLabel(p.flat.preset) : 'custom'})` : '');
if (WORLD_TYPE !== 'normal') trackOnce('Explorer world type', {type: WORLD_TYPE});
// #type=flat (&preset=desert, or &layers=…: exact.js flatSpecOf): Superflat, made by vanilla/flat.js from the data's world preset
// or a flat_level_generator_preset; a preset or biome the port can't make (the void's biome) falls back to the world preset's own
const FLAT_SPEC = WORLD_TYPE === 'flat' ? flatSpecOf(params) : null;
function flatSpecFor(pack, files) {
    const biomes = overworldTable(pack.version).BIOMES, dec = new TextDecoder();
    if (FLAT_SPEC?.preset) {
        const f = files?.get(`data/minecraft/worldgen/flat_level_generator_preset/${FLAT_SPEC.preset}.json`);
        try { if (f && biomes.includes('minecraft:' + String(JSON.parse(dec.decode(f)).settings?.biome ?? 'plains').replace(/^minecraft:/, ''))) return FLAT_SPEC; } catch { /* not JSON */ }
        return null;
    }
    return FLAT_SPEC?.settings && biomes.includes(FLAT_SPEC.settings.biome) ? FLAT_SPEC : null;
}
const typed = (pack, files) => WORLD_TYPE === 'single_biome' ? (overworldTable(pack.version).BIOMES.includes(SINGLE_BIOME) ? {...pack, worldType: WORLD_TYPE, biome: SINGLE_BIOME} : pack)
    : WORLD_TYPE === 'flat' ? (files?.has('data/minecraft/worldgen/world_preset/flat.json') ? {...pack, worldType: 'flat', flat: flatSpecFor(pack, files)} : pack)
    : WORLD_TYPE !== 'normal' && files?.has(`data/minecraft/worldgen/noise_settings/${WORLD_TYPE}.json`) ? {...pack, worldType: WORLD_TYPE} : pack;
/** The overworld's water level as the page sees it (camera, under-water look): a superflat world's own (-63) */
const PAGE_SEA = WORLD_TYPE === 'flat' ? -63 : SEA;
/** The dimension a saved map tile is drawn for (map-pixels.js): 'flat' draws a superflat overworld's ground unshaded */
const mapDim = () => WORLD_TYPE === 'flat' && DIMENSION === 'overworld' ? 'flat' : DIMENSION;
const store = {get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } }};
// the field of view: 45° (the panel's slider is gone; a #fov= link still sets it, for screenshots). A value saved by the old
// slider is ignored, so nobody is left on one they can't change back
let fovDeg = Math.min(110, Math.max(30, Number(params.get('fov')) || 45)), TAN3 = Math.tan(fovDeg * Math.PI / 360);
// the seed: a signed 64-bit long kept as its canonical decimal string (seed.js); text seeds become String.hashCode like the game
let seed = params.get('seed') ? canonicalSeed(params.get('seed')) : '20261130';
// #dim=nether|end (demo/dimension.js): the workers' exact generator runs that dimension (jobs carry `dim`); switching reloads
// it can change in place (switchDim): the workers rebuild their world when a job's `dim` changes
let DIMENSION = dimensionFromParams(params), DIM = DIMENSION_INFO[DIMENSION];
// the nether is cut at this Y (#cut): its bedrock roof would hide everything from above
let netherCut = Math.max(32, Math.min(127, Math.round(Number(params.get('cut')) || 100)));
// x-ray (#134, world.js xrayMask): #xray=ores | caves | custom (&xrayblocks=diamond_ore,spawner,…). Each mesh job carries it; the
// chunks' own blocks, light and cache keys don't change. Switching it remeshes the loaded chunks (scheduler: xk, a chunk's mesh's mode)
const XRAY_MODES = ['ores', 'caves', 'custom'];
const xrayOf = (mode, blocks) => {
    if (!XRAY_MODES.includes(mode)) return null;
    const list = mode === 'custom' ? [...new Set(String(blocks ?? '').toLowerCase().split(/[\s,]+/).map(b => b.replace(/^minecraft:/, '').replace(/[^a-z0-9_*]/g, '')).filter(Boolean))] : [];
    return {mode, blocks: list, key: mode + (list.length ? ':' + list.join(',') : '')};
};
// never on a live server's world (world.js xrayAllowedOn: the Server map): locked here and in every worker (setup noXray), the
// link's x-ray settings dropped, no controls (ui.js)
const XRAY_ALLOWED = xrayAllowedOn(document);
if (!XRAY_ALLOWED) {
    lockXray();
    if (['xray', 'xrayblocks', 'xrayy'].some(k => params.has(k))) {
        for (const k of ['xray', 'xrayblocks', 'xrayy']) params.delete(k);
        try { history.replaceState(null, '', '#' + params.toString().replace(/%2C/g, ',')); } catch { /* sandbox */ }
    }
}
let xray = XRAY_ALLOWED ? xrayOf(params.get('xray'), params.get('xrayblocks')) : null;
// what x-ray leaves out, drawn faintly (each mesh's ghost faces, world.js) at this opacity: enough to tell where you are
const XRAY_GHOST = 0.05;   // (5 %: change here to make them fainter or stronger)
if (params.has('xrayghost')) {   // (the opacity was a setting once: older links carry it; dropped)
    params.delete('xrayghost');
    try { history.replaceState(null, '', '#' + params.toString().replace(/%2C/g, ',')); } catch { /* sandbox */ }
}
const xrayRun = {t0: 0, total: 0, ms: 0};
// x-ray on the 2D map (xray-map.js): with x-ray on, the map zoomed in shows the chunks cut at these heights (&xrayy=y0..y1),
// seen from above. Made by the workers from the final chunks ('slice' jobs), nearest the middle first, within SLICE_R blocks.
let xraySlice = parseSlice(params.get('xrayy'), DIMENSION);
const xrayMap = new XrayMap(), pendingSlice = new Set();
const SLICE_ZOOM = 0.25, SLICE_R = Number(params.get('slicer')) || 640;   // (CSS px a block; blocks from the middle; #slicer=N: tests)
// Automatic 3D stays off while x-ray is on in 2D (#134): zooming in on the slice keeps the slice, never the 3D view. The 3D
// button still opens 3D (ask3d), with the 3D x-ray (#135); x-ray off, zooming in opens 3D again. A link shared from the 3D x-ray
// view (a distance inside the hand-off) still opens in 3D: xrayLink3d, until the view first goes 3D or zooms out past it.
let xrayLink3d = !!xray && !params.has('fly') && params.has('dist') && Number(params.get('dist')) < 500;
const auto3dOn = () => opts.auto3d && (!xray || xrayLink3d);
const sliceKey = () => xray ? `${xray.key}|${mapEpoch}|${netherCut}` : '';   // (not the heights: the columns serve any slice)
/** Whether the map shows the x-ray slice: x-ray on (never on a live server's world), the exact world with its block assets. */
const sliceOn = () => !!xray && XRAY_ALLOWED && exact && !!assets;   // the last switch: when, how many chunks, how long until every one was remeshed
let world = new World(seed);
const cam = {x: Number(params.get('x')) || 0, z: Number(params.get('z')) || 0, dist: Number(params.get('dist')) || 3200, yaw: Number(params.get('yaw')) || 0, tiltBias: Number(params.get('tilt')) || 0};
const clampB = v => Math.max(-BORDER, Math.min(BORDER, v));
let entryWant = null;   // the distance a zoom or link asked for while the 3D view wasn't ready yet
let outFrom = Infinity;   // the zoom distance last frame (zooming out of 3D turns the camera north-up, top-down)
// camLift: blocks the orbit camera's eye is raised by to stay clear of the ground under it (orbitLift; 0 in 2D and fly)
let ground = 70, camLift = 0, mode = '2d', fade = 0, enterAskedAt = 0, ask3d = false, epoch = 0, fly = null, underground = false, underwater = false;
const opts = {exact: true, surface: true, cover: true, tint: params.has('tint'), budget: true, nearest: true, radius: 10, sun: 1, mips: true, ssaa: false, clouds: store.get('seedx-clouds') !== '0', auto3d: store.get('seedx-auto3d') !== '0'};
// Far view (View > Far view, #far=chunks): the voxel LOD's radius in chunks, 0 = off. Default: 256 chunks, 128 on phones and
// small devices (fewer workers and less memory there)
const FAR_STEPS = [0, 32, 64, 128, 256, 512];
const phoneLike = (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820) || (navigator.deviceMemory ?? 8) <= 4;
opts.far = (v => FAR_STEPS.includes(v) ? v : phoneLike ? 128 : 256)(params.has('far') ? Number(params.get('far')) : store.get('seedx-far') !== null ? Number(store.get('seedx-far')) : NaN);
let staleMap = new Map();   // map tiles of replaced game data, drawn until new tiles cover the view
let assets = null, assetLabel = 'procedural stand-ins', structuresOn = false, startedAtVillage = false;
// exact: the workers run Minecraft's own world generation, 26.3 or 26.4 as the game data says (exact.js + demo/vanilla) - needs the game's worldgen
// data (genPack) and workers (the main thread never generates). #approx keeps the approximate generator.
let genPack = null, exact = false, mapOnly = false;   // mapOnly: genPack holds only the world generator's data (2D map), the rest is loading
generatorFingerprint().then(() => mark('codefp'));   // starts fetching the generator's sources now (part of every cache key), in parallel with the game data
const IDENT_PAL = Int32Array.from({length: 16}, (_, i) => i);
// exact-mode map icons: structure sets placed by demo/vanilla/structures (random_spread sets seen from the surface)
const EXACT_SETS = {villages: '#f5c542', pillager_outposts: '#e74c3c', ruined_portals: '#9b59b6', igloos: '#d6eaf8', shipwrecks: '#a0522d', ocean_ruins: '#48c9b0',
    desert_pyramids: '#e6c07b', jungle_temples: '#3fbf5f', swamp_huts: '#7d8a4a', woodland_mansions: '#8e5b3a', ocean_monuments: '#1abc9c', trail_ruins: '#c0874f'};
let exactSets = [], worldJson = null;   // worldJson: the game data's JSON reader (the structure sets of another dimension)
const exactStarts = new Map(), pendingStarts = new Set(), STARTS_BLOCK = 8;   // one job = 8x8 grid cells of one set
/** The game version the exact world is generated for ('26.3' | '26.4'). */
const genVersion = () => genPack?.version ?? '26.3';
function updateExact() {
    exact = !!genPack && !!pool && !pool.inline;
    document.body.classList.toggle('exact', exact);
    const el = $('genStatus');
    if (el) el.textContent = exact ? `Exact Minecraft ${genVersion()}${typeName(genPack)} world generation (biomes, noise, surface, carvers${FEATURES ? ', features' + (STRUCTURES ? ', structures' : '') : ''}) in the workers; finished chunks are kept in this browser (IndexedDB). Map icons: structure placement + biome checks.`
        : genPack ? 'Approximate generator (workers unavailable here)'
        : standInFor ? `Stand-in world: exact generation covers every release from 1.20 to 26.4, not ${standInFor}`
        : 'Approximate generator (load the game data for the real world)';
}
let standInFor = null;   // the game version whose data is loaded but isn't generated exactly (install)

// ---- one generator per world, never a mix ------------------------------------------------------------
// Every worker answer names the generator that made it (world.js runJob: the exact world's chunk-cache key prefix, or
// 'approx|seed'). An answer from any other generator than the page's current one is dropped (treated as failed); a worker
// that can't build the exact generator answers `exactUnavailable`, and then the whole page switches to the approximate
// world, says so, and never paints approximate chunks among exact ones.
function checkGenerator(data) {
    if (data.exactUnavailable) { if (exact) exactUnavailable(data.exactUnavailable, data.worker); data.failed = true; return; }
    if (data.failed || !data.gen) return;
    const want = exact ? generatorId(genPack, seed, FEATURES, STRUCTURES, dimKey(DIMENSION, netherCut)) : 'approx|' + seed;
    if (data.gen === want) return;
    // the finder's answers depend on the world generator only, not on how much of the rest of the game data was in (structure
    // templates arriving, then the block assets): the same version, code, seed and dimension is enough
    const w0 = want.split('|'), g0 = data.gen.split('|');
    if (data.type === 'find' && g0.length === w0.length && [0, 1, 3, 5].every(i => g0[i] === w0[i])) return;
    // the exact pipeline's records (conductor.js) made before the block assets came: the same generator code, seed, flags and
    // dimension; clearAll resets the conductor whenever the world generator's data itself changed
    if (LENT_TYPES.has(data.type) && g0.length === w0.length && [0, 1, 3, 4, 5].every(i => g0[i] === w0[i])) return;
    data.failed = true;
    // answers still in flight from before a seed / data / mode switch are expected and dropped silently; the same seed, data and
    // mode from a worker running other generator code would be a real mix
    const w = want.split('|'), g = data.gen.split('|');
    if (exact && g.length === w.length && g[2] === w[2] && g[3] === w[3] && g[4] === w[4]) {
        if (g[0] !== w[0] || g[1] !== w[1]) return mixedVersions(data.worker, data.gen, want);
        console.error('exact: worker', data.worker, 'runs generator', data.gen, 'but the page expects', want);
    }
}
/** The page and its workers loaded different deploys of the generator (an update landed mid-load, through a cache). Nothing
 *  they make can be used, so: say so once, clear the site's cached files and reload once from the network. */
let mixedSeen = false;
function mixedVersions(worker, got, want) {
    if (mixedSeen) return; mixedSeen = true;
    console.warn('exact: worker', worker, 'runs generator', got, 'but the page expects', want, '(two versions of the site mixed: reloading)');
    let tried = false;
    try { tried = sessionStorage.getItem('seedx-mixed-reload') === '1'; sessionStorage.setItem('seedx-mixed-reload', '1'); } catch { /* no storage: reload anyway, once per page */ }
    if (tried) { say('Part of the site is out of date in this browser. Please reload the page (Ctrl+Shift+R).'); return; }
    say('The site was updated while it loaded. Reloading…');
    const reload = () => location.reload();
    const sw = navigator.serviceWorker?.controller;
    if (!sw) return void setTimeout(reload, 300);
    navigator.serviceWorker.addEventListener('message', e => { if (e.data?.type === 'shell-reset') reload(); });
    sw.postMessage({type: 'reset-shell'});
    setTimeout(reload, 2000);   // in case the service worker doesn't answer
}
// Plausible: each view this page load reaches (map, 3D, fly), once; checked twice a second rather than at every place mode changes
setInterval(() => trackOnce('Explorer view', {view: fly ? 'fly' : mode === '3d' ? '3d' : 'map'}), 500);
function exactUnavailable(reason, worker) {
    trackOnce('Explorer problem', {what: 'exact generator unavailable'});
    console.error(`exact generator unavailable in worker ${worker}:`, reason);
    genPack = null; exactSets = [];
    if (assets) pool.broadcast({type: 'setup', payload: assets.payload, gen: null, noXray: !XRAY_ALLOWED});
    updateExact(); clearAll();
    const el = $('dataStatus');
    if (el) el.textContent = `The exact Minecraft ${genVersion()} generator couldn't run in this browser (${reason}), so the whole world is now the approximate stand-in generator. Reload to try again.`;
}

// ---- worker pool ---------------------------------------------------------------------------------
// Cancelling a job a worker has already started (one that has gone stale: its chunk left the render radius, or the world was
// cleared): long jobs check between their stages (worker.js / world.js). Cross-origin isolated pages share an Int32Array with
// every worker: slot 0 holds the page's epoch, slot 1 + (id & CANCEL_MASK) the id of a cancelled job, read with Atomics while
// the job runs. Elsewhere a 'cancel' / 'epoch' message does the same, seen at the job's asynchronous stage boundaries.
const CANCEL_MASK = 4095, CANCELLABLE = new Set(['chunk', 'gen', 'terrain', 'lod', 'biome']);   // biome: map tiles (a coarse one runs for a second or more)
class Pool {
    /** defer: the workers start with start(): their ~70 module requests each would compete with the page's own start-up */
    // mapOnly: the extra workers for 2D map tiles alone (mapPool): the world generator's data only, never the block assets
    constructor(n, defer = false, {mapOnly = false, reg = null} = {}) {
        this.cbs = new Map(); this.types = new Map(); this.next = 1; this.inline = false; this.answered = false;
        this.running = new Map();   // id -> {type, cx, cz, worker} of the cancellable chunk jobs in flight
        this.ctl = typeof SharedArrayBuffer === 'function' && globalThis.crossOriginIsolated ? new Int32Array(new SharedArrayBuffer(4 * (CANCEL_MASK + 2))) : null;
        // one block-state registry for every worker (vanilla/surface.js STATES.share): chunk records mean the same in any of them
        this.reg = this.ctl ? reg ?? sharedRegistry() : null;
        this.cancelled = 0; this.mapOnly = mapOnly; this.idleSince = performance.now();
        this.respawns = 0; this.startFails = new Set(); this.broken = false; this.n = n; this.workers = [];
        if (!defer) this.start();
    }
    start() {
        if (this.workers.length || this.inline) return;
        try { this.workers = Array.from({length: this.n}, (_, idx) => this.spawn(idx)); }
        catch (e) {
            console.warn('workers unavailable', e);
            // the map-only workers are extras: without them the main pool makes every tile (never the main thread for them)
            if (this.mapOnly) { this.close(); return; }
            this.goInline();
        }
        if (assets && !this.mapOnly) this.broadcast({type: 'setup', payload: assets.payload, gen: genPack, noXray: !XRAY_ALLOWED});
        else if (genPack) this.broadcast({type: 'worldgen', gen: genPack});
        if (!this.mapOnly) askTree(genPack?.version ?? '26.3', this.workers[0]);   // the biome tree, built once (sharedTrees)
    }
    spawn(idx) {
        const w = new Worker(new URL('./worker.js', import.meta.url), {type: 'module'});
        w.busy = 0; w.lent = 0; w.jobs = new Set();
        w.postMessage(this.ctl ? {type: 'ctl', ctl: this.ctl, reg: this.reg, mapOnly: this.mapOnly} : {type: 'epoch', epoch, mapOnly: this.mapOnly});
        for (const data of sharedTrees.values()) w.postMessage({type: 'tree', data});
        w.onmessage = ({data}) => {
            if (data.tree) { shareTree(data.tree); return; }   // not a job's answer: the biome tree a worker built for the others
            this.answered = true; w.busy--; w.jobs.delete(data.id); data.worker = idx; data.type = this.types.get(data.id); this.types.delete(data.id); this.running.delete(data.id);
            if (LENT_TYPES.has(data.type)) w.lent--;
            if (data.wms !== undefined) { const t = stats.jobMs[data.type] ??= [0, 0, 0]; t[0]++; t[1] += data.wms; t[2] = Math.max(t[2], data.wms); }   // per job type: count, total, longest (ms)
            if (data.finds) globalThis.__finder?.addFinds?.(data.finds, DIMENSION);   // wells, fossils, geodes, dungeons met while decorating
            if (data.cancelled) this.cancelled++;
            else if (data.failed) console.error('worker job failed', data.error ?? data.exactUnavailable);
            checkGenerator(data);
            const cb = this.cbs.get(data.id); this.cbs.delete(data.id); cb?.(data); pump(); };
        w.onerror = e => {
            console.error('worker error', e.message, e.filename, e.lineno);
            if (this.workers[idx] !== w || this.inline || this.broken) return;
            // before any answer: only when every worker of the pool has failed (module workers don't run on this page) do its
            // jobs go to the main thread (the map-only workers' to the main pool). One failing to start (a module request
            // failed) is one worker lost, replaced below: going inline for it put the whole page on the approximate generator
            // and, for the map-only pool, map tiles on the main thread (#110)
            if (!this.answered && this.startFails.add(idx).size >= this.workers.length) { if (this.mapOnly) this.close(); else this.goInline(); return; }
            // one worker lost (e.g. a module fetch failed while 12 start at once): replace it, hand its jobs back as failed
            if (++this.respawns > 8) return;
            w.terminate();
            const nw = this.workers[idx] = this.spawn(idx);
            if (assets && !this.mapOnly) nw.postMessage({type: 'setup', payload: assets.payload, gen: genPack, noXray: !XRAY_ALLOWED});
            else if (genPack) nw.postMessage({type: 'worldgen', gen: genPack});
            for (const id of w.jobs) { const cb = this.cbs.get(id); this.cbs.delete(id); this.running.delete(id); cb?.({id, failed: true, worker: idx}); }
            pump();
        };
        return w;
    }
    /** The map-only pool when its workers can't start: none at all (run() finds no worker), and it isn't started again. */
    close() {
        const cbs = [...this.cbs];
        this.broken = true; this.terminate(); this.workers = []; this.running.clear();
        for (const [id, cb] of cbs) cb({id, failed: true});   // its jobs handed back (the tiles go to the main pool)
        pump();
    }
    /** Fallback when this page can't start module workers (some sandboxes): the same jobs, on the main thread. */
    goInline() {
        if (this.inline) return;
        this.workers?.forEach(w => w.terminate?.());
        this.inline = true; this.cbs.clear(); this.workers = [{busy: 0}];
        try { clearAll(); updateExact(); } catch { /* start-up */ }
    }
    broadcast(msg) {
        if (this === pool && mapPool) mapPool.broadcast(msg);   // the map-only workers: the same messages, but the world generator's data only
        if (this.mapOnly && msg.type === 'setup') msg = {type: 'worldgen', gen: msg.gen};
        if (this.inline) { if (msg.type === 'setup') setAssets(msg.payload); return; }
        if (msg.type !== 'setup') { this.workers.forEach(w => w.postMessage(msg)); return; }
        // the game data (block states, models, templates…) is copied once per worker, ~20-30 ms each: one worker per task, so
        // the copies don't add up to one long frame; a worker takes no job until its copy is on its way
        const gen = this.setupGen = (this.setupGen ?? 0) + 1, list = [...this.workers];
        list.forEach(w => { w.setupWait = true; });
        let i = 0;
        const next = () => {
            if (gen !== this.setupGen) return;
            const w = list[i++]; if (!w) return;
            if (this.workers.includes(w)) w.postMessage(msg);
            w.setupWait = false; if (pool === this) pump(); setTimeout(next, 0);
        };
        next();
    }
    get size() { return this.workers.length || this.n; }
    get inflight() { return this.workers.reduce((s, w) => s + w.busy, 0); }
    /** Whether run() would find a worker now. */
    canRun() { return !this.inline && this.workers.some(w => !w.setupWait && w.busy < 2); }
    /** A worker for a conductor job: idle, or busy with one conductor job only (a lent job never waits behind a long one: the
     *  records it holds would stall every job around them). -1 if none. */
    lentWorker(n = this.workers.length) {
        let wi = -1;
        this.workers.forEach((w, i) => { if (i < n && !w.setupWait && (w.busy === 0 || (w.busy === 1 && w.lent === 1)) && (wi < 0 || w.busy < this.workers[wi].busy)) wi = i; });
        return wi;
    }
    run(msg, cb, transfer = []) {
        if (this.inline) {
            const w = this.workers[0];
            if (w.busy >= 1) return false;
            w.busy++;
            const m = {...msg, id: this.next++, seed};
            setTimeout(async () => {
                if (!inlineWorld || inlineWorld.seedKey !== m.seed) inlineWorld = new World(m.seed);
                const {msg: out} = await runJob(inlineWorld, m);
                w.busy--; cb(out); pump();
            }, 0);
            return {w, id: m.id, pool: this};   // the same record as a worker's (mapSent cancels through r.pool; inline, a no-op)
        }
        // finder searches can run for seconds: they never get the last two workers, so map tiles (and everything else) always
        // have a worker that isn't stuck behind one
        let w = null;
        const n = msg.type === 'find' && this.workers.length > 2 ? this.workers.length - 2 : this.workers.length;
        for (let i = 0; i < n; i++) { const x = this.workers[i]; if (!x.setupWait && (!w || x.busy < w.busy)) w = x; }
        const pref = this.workers[msg.prefer];   // a relight goes back to the worker that has the chunk's volume cached
        if (pref && pref.busy < 2 && !pref.setupWait) w = pref;
        if (!w || w.busy >= 2) return false;
        w.busy++; const id = this.next++; this.cbs.set(id, cb); this.types.set(id, msg.type); w.jobs.add(id); if (LENT_TYPES.has(msg.type)) w.lent++;
        if (CANCELLABLE.has(msg.type)) this.running.set(id, {type: msg.type, cx: msg.cx, cz: msg.cz, worker: w});
        w.postMessage({...msg, id, ep: epoch, seed, exact, features: exact && FEATURES, structures: STRUCTURES, persist: PERSIST, dim: DIMENSION, cut: netherCut}, transfer);
        return {w, id, pool: this};
    }
    /** A job not wanted any more ({w, id} from run(), or a cancellable job's id): if it hasn't started, its worker answers it at
     *  once (failed, cancelled) without doing it; a started chunk job stops at its next stage boundary. */
    cancel(r) {
        if (this.inline) return;
        const id = typeof r === 'number' ? r : r?.id, j = this.running.get(id), w = j?.worker ?? r?.w;
        if (!w || !this.workers.includes(w) || j?.cancel) return;
        if (j) j.cancel = true;
        if (this.ctl && j) Atomics.store(this.ctl, 1 + (id & CANCEL_MASK), id);
        w.postMessage({type: 'cancel', id});
    }
    /** The page's epoch changed (clearAll): every cancellable job started before it stops. */
    setEpoch(e) {
        if (this.inline) return;
        if (this.ctl) Atomics.store(this.ctl, 0, e); else this.workers.forEach(w => w.postMessage({type: 'epoch', epoch: e}));
    }
    terminate() { this.workers.forEach(w => w.terminate?.()); this.cbs.clear(); }
}
let inlineWorld = null;
// The overworld biome tree (vanilla/biomes.js sharedFlatTree), per game version: one worker builds it, the page hands it to every
// worker (a SharedArrayBuffer: no copies), which skip building their own (~60 ms each) when it arrives before their world.
const sharedTrees = new Map();
function shareTree(d) {
    if (sharedTrees.has(d.version)) return;
    sharedTrees.set(d.version, d);
    for (const p of [pool, mapPool]) p?.workers.forEach(w => w.postMessage?.({type: 'tree', data: d}));
}
/** Ask one worker to build a version's tree (at the workers' start, for the version the page expects; then the game data's). */
function askTree(version, w = pool?.workers[0]) {
    if (!version || sharedTrees.has(version) || askedTrees.has(version) || !w?.postMessage) return;
    askedTrees.add(version); w.postMessage({type: 'tree', version});
}
const askedTrees = new Set();
// Extra workers for the 2D map alone (cores − 1 in all, at most 16; none on phones or with 4 GB or less): while only the map
// is on screen its tiles also go to them; once the 3D view takes over they get none and are closed after 5 s idle, which
// frees their memory (~35 MB each: the generator's noises and caches).
const hc = navigator.hardwareConcurrency || 4;
const MAP_EXTRA = Math.max(0, Number(params.get('mapworkers') ?? (phoneLike ? 0 : Math.min(hc - 1, (navigator.deviceMemory ?? 8) >= 8 ? 16 : 8))) - (Number(params.get('workers')) || Math.min(8, Math.max(2, hc >> 1))));
let mapPool = null;
function manageMapPool(mapView) {
    if (mapPool?.broken) return;   // its workers couldn't start: the main pool makes the tiles from now on
    // (only once the first screen of map is drawn and the block assets are in: started earlier, their module loading and set-up
    // held up the first tiles and, by seconds, the assets' compile on this thread)
    if (mapView && MAP_EXTRA > 0 && exact && genPack && pool?.workers.length && !pool.inline && (mapPool || (stats.mapCovered && assets))) {
        if (!mapPool) { mapPool = new Pool(MAP_EXTRA, false, {mapOnly: true, reg: pool.reg}); mark('mapworkers'); }
        mapPool.idleSince = performance.now();
    } else if (mapPool && mapPool.inflight === 0 && performance.now() - mapPool.idleSince > 5000) { mapPool.terminate(); mapPool = null; }
}
/** Send a map tile job: to an idle worker (the main pool's first: they are warm), else one with room, main pool first. */
// A tile goes to the worker of its 2x2 block of tiles when that worker is idle: neighbours then share their height-grid
// columns (exact.js gridHeights caches them per worker). Never to a busy one: parallelism first.
function routeMap(msg) {
    if (pool.inline || !pool.workers.length || msg.tx === undefined) return msg;
    const h = (Math.imul(msg.tx >> 1, 73856093) ^ Math.imul(msg.tz >> 1, 19349663) ^ Math.imul(msg.bpp, 83492791)) >>> 0, i = h % pool.workers.length, w = pool.workers[i];
    return w.busy === 0 && !w.setupWait ? {...msg, prefer: i} : msg;
}
function runMapJob(msg, cb) {
    const mp = mapPool && mapView ? mapPool : null, idle = p => p.workers.some(w => w.busy === 0 && !w.setupWait);
    const routed = routeMap(msg);   // (its worker index is the main pool's)
    if (!mp) return pool.run(routed, cb);
    if (idle(pool)) return pool.run(routed, cb);
    if (idle(mp)) return mp.run(msg, cb);
    return pool.run(routed, cb) || mp.run(msg, cb);
}
let mapView = false;   // only the 2D map is on screen (schedule): the map-only workers take tiles
const pan = {x: 0, z: 0, t: 0, vx: 0, vz: 0};   // the map camera's recent speed (blocks a ms), for the prefetch ahead of a pan

// ---- #showcase: a debugging aid — a floating test bench of block entities, rotated (uvlock) blocks and fluids ----
const showcase = params.has('showcase') ? (params.get('showcase').split(',').map(Number).length === 3 ? params.get('showcase').split(',').map(Number) : [136, 100, 96]) : null;
const SHOWCASE = [], showcaseAt = [];
if (showcase) {
    const put = (x, y, z, key) => { SHOWCASE.push(key); showcaseAt.push([showcase[0] + x, showcase[1] + y, showcase[2] + z, key]); };
    for (let x = -1; x <= 26; x++) for (let z = -2; z <= 13; z++) put(x, -1, z, 'minecraft:stone');
    const row = (z, keys) => keys.forEach((k, i) => k && put(i * 2, 0, z, k));
    const W = ',waterlogged=false';
    row(0, ['chest[facing=south,type=single' + W + ']', 'chest[facing=north,type=single' + W + ']', 'chest[facing=east,type=single' + W + ']', 'trapped_chest[facing=south,type=single' + W + ']',
        'ender_chest[facing=south' + W + ']', 'copper_chest[facing=south,type=single' + W + ']', 'weathered_copper_chest[facing=south,type=single' + W + ']', 'oxidized_copper_chest[facing=west,type=single' + W + ']',
        'shulker_box[facing=up]', 'red_shulker_box[facing=north]', 'decorated_pot[cracked=false,facing=south' + W + ']', 'conduit[waterlogged=false]', 'bell[attachment=floor,facing=north,powered=false]']);
    put(20, 0, 2, 'chest[facing=south,type=right' + W + ']'); put(21, 0, 2, 'chest[facing=south,type=left' + W + ']');
    row(4, ['skeleton_skull[powered=false,rotation=0]', 'wither_skeleton_skull[powered=false,rotation=8]', 'zombie_head[powered=false,rotation=2]', 'creeper_head[powered=false,rotation=0]',
        'player_head[powered=false,rotation=0]', 'piglin_head[powered=false,rotation=0]', 'white_banner[rotation=0]', 'red_banner[rotation=4]', 'black_banner[rotation=8]', 'lime_banner[rotation=0]']);
    put(22, 1, 3, 'minecraft:stone'); put(22, 1, 4, 'skeleton_wall_skull[facing=south,powered=false]'); put(24, 1, 3, 'minecraft:stone'); put(24, 1, 4, 'blue_wall_banner[facing=south]');
    row(7, ['oak_stairs[facing=east,half=bottom,shape=straight' + W + ']', 'oak_stairs[facing=north,half=bottom,shape=straight' + W + ']', 'oak_stairs[facing=south,half=top,shape=straight' + W + ']',
        'oak_stairs[facing=west,half=bottom,shape=outer_left' + W + ']', 'red_bed[facing=south,occupied=false,part=head]', 'oak_sign[rotation=0' + W + ']', 'torch']);
    put(8, 0, 6, 'red_bed[facing=south,occupied=false,part=foot]');
    for (let i = 0; i < 8; i++) put(i, 0, 10, `water[level=${i}]`);        // a slope of flowing water: source, then levels 1..7
    put(9, 0, 10, 'water[level=0]'); put(9, 1, 10, 'water[level=8]'); put(9, 2, 10, 'water[level=8]'); put(10, 0, 10, 'water[level=0]');   // a little waterfall
    for (let i = 0; i < 4; i++) put(12 + i, 0, 10, `lava[level=${i * 2}]`);
    put(17, 0, 10, 'oak_fence[east=true,north=false,south=false,waterlogged=false,west=false]'); put(18, 0, 10, 'oak_fence[east=false,north=false,south=false,waterlogged=false,west=true]');
    // water and lava against blocks that don't hide a fluid's face (#72): the fluid's faces sit just inside its cell, never in the block's plane
    ['glass', 'white_stained_glass', 'ice', 'slime_block', 'honey_block', 'oak_leaves[distance=7,persistent=true,waterlogged=false]', 'tinted_glass',
        'oak_stairs[facing=east,half=bottom,shape=straight' + W + ']'].forEach((k, i) => { put(i * 2, 0, 12, 'water[level=0]'); put(i * 2 + 1, 0, 12, k); });
    put(16, 0, 12, 'water[level=0]'); put(5, 1, 12, 'water[level=0]'); put(1, 1, 12, 'water[level=0]');   // and water on ice and on glass
    put(18, 0, 12, 'lava[level=0]'); put(19, 0, 12, 'glass'); put(20, 0, 12, 'lava[level=0]'); put(21, 0, 12, 'ice'); put(22, 0, 12, 'water[level=0]');
}
let showcaseIds = null;
const showcaseMsg = () => showcaseIds ? {showcase: showcaseIds} : {};
const EXACT_SHA1 = 'e877b6a07acd633fb3bb475002175cec036e7b87';   // Minecraft 26.3 client jar (the version demo/vanilla ports)
// exact world pipeline: features (decorate.js) and structure pieces are on unless #nofeatures / #nostructures
const FEATURES = !params.has('nofeatures'), STRUCTURES = !params.has('nostructures');
const PERSIST = !params.has('nochunkcache');   // finished exact chunks kept in IndexedDB (chunk-cache.js)
let pool = null;

// ---- a revisited map before the game data: the map tiles an earlier visit saved, drawn straight from IndexedDB -------------
// The workers save every exact map tile under mapKeyOf(pack, seed, dim): generator version + the generator's code fingerprint +
// the fingerprint of the world generator's data + seed + dimension. The data's fingerprint is remembered per saved game data
// (localStorage, by its IndexedDB key), so a repeat visit can name its tiles from the code fingerprint alone, while the data is
// still being read and the workers are still starting. Once the data is in, the key is recomputed from the data itself, and a
// different key drops every tile drawn this way: never a map of other data or other code.
const versionsP = cachedVersions();
/** The saved game data the page reads: Minecraft 26.3 (the version the exact generator ports) first, then any other. */
const pickCached = versions => { const v = versions.filter(k => String(k).startsWith('mojang:') || String(k).startsWith('file:')); return v.find(k => String(k).startsWith('mojang:' + EXACT_SHA1)) ?? v[0]; };
const mapFpKey = dataKey => 'seedx-mapfp:' + dataKey;
let bootMap = null, dataKey = null;   // bootMap: {code, mapFp} of the saved data; dataKey: the IndexedDB key of the game data in use
const savedTried = new Set();         // map tile keys (with their prefix) already looked up in IndexedDB
// Map tiles kept in memory, least recently drawn first out: ~21 KB each (64x64 RGBA bitmap + biome ids + height grid), within a
// budget from the device's memory (navigator.deviceMemory, GB, at most 8): 24 MB a GB, 48-192 MB, i.e. ~2,300-9,400 tiles.
// An evicted tile goes to a compressed tier in memory (~0.6 KB each, 4 MB a GB: 8-32 MB) and, past that, is looked up in
// IndexedDB again: either way it is drawn again from its bytes (map-tile-worker.js), never made again.
const MAP_TILE_CAP = Number(params.get('maptiles')) || Math.round(Math.min(192, Math.max(48, (navigator.deviceMemory ?? 4) * 24)) * 1024 / 21);   // #maptiles=N: another cap (tests)
const MAP_PACKED_CAP = params.has('mappacked') ? Number(params.get('mappacked')) << 10 : Math.min(32, Math.max(8, (navigator.deviceMemory ?? 4) * 4)) << 20;   // #mappacked=KB (tests)
const mapPacked = new Map();   // prefix + tile key → deflated tile bytes (map-pixels.js encodeMapTile), least recently used first
let mapPackedBytes = 0;
function trimMapTiles() {
    if (mapTiles.size <= MAP_TILE_CAP) return;
    const prefix = savedMapPrefix(), pack = [];
    for (const [k, b] of mapTiles) {
        if (mapTiles.size <= MAP_TILE_CAP) break;
        const info = mapInfo.get(k);
        b.close(); mapTiles.delete(k); mapInfo.delete(k);
        if (!prefix) continue;
        savedTried.delete(prefix + k);
        if (info?.ids && !mapPacked.has(prefix + k)) pack.push([prefix + k, info.ids, info.heights]);
    }
    if (pack.length) tileWorkerCall({type: 'pack', list: pack}).then(out => { for (const [key, bytes] of out ?? []) keepPacked(key, bytes); });
}
function keepPacked(key, bytes) {
    const old = mapPacked.get(key); if (old) { mapPackedBytes -= old.length; mapPacked.delete(key); }
    mapPacked.set(key, bytes); mapPackedBytes += bytes.length;
    for (const [k, b] of mapPacked) { if (mapPackedBytes <= MAP_PACKED_CAP) break; mapPacked.delete(k); mapPackedBytes -= b.length; }
}
// the saved-tile worker (map-tile-worker.js): inflates, decodes and makes the bitmaps of saved tiles a batch at a time
let tileWorker, tileCallId = 0;
const tileCalls = new Map();
function tileWorkerCall(msg, transfer = []) {
    if (tileWorker === undefined) {
        try {
            tileWorker = new Worker(new URL('./map-tile-worker.js', import.meta.url), {type: 'module'});
            tileWorker.postMessage({type: 'palette', palette: MAP_PALETTE});
            tileWorker.onmessage = ({data}) => { const cb = tileCalls.get(data.id); tileCalls.delete(data.id); cb?.(data.out); };
            tileWorker.onerror = e => { console.warn('saved-tile worker', e.message); tileWorker = null; tileCalls.forEach(cb => cb(null)); tileCalls.clear(); };
        } catch { tileWorker = null; }
    }
    if (!tileWorker) return Promise.resolve(null);
    return new Promise(r => { const id = ++tileCallId; tileCalls.set(id, r); tileWorker.postMessage({...msg, id}, transfer); });
}
/** Resolves true when this visit's map is probably saved (saved game data whose map fingerprint is remembered). */
const bootMapP = (async () => {
    if (params.has('approx') || params.has('procedural') || params.has('version') || params.has('data') || WORLD_TYPE !== 'normal' || !PERSIST) return false;
    const [code, versions] = await Promise.all([generatorFingerprint(), versionsP]);
    const key = pickCached(versions), mapFp = key && Number(store.get(mapFpKey(key)));
    if (!code || !key || !Number.isFinite(mapFp)) return false;
    if (!genPack && !assets) { bootMap = {code, mapFp}; mark('bootmap'); }
    return true;
})().catch(() => false);
let savedMissed;   // a map tile the page looked for in IndexedDB wasn't there: the workers have to make it
const savedMiss = new Promise(r => { savedMissed = r; });
/** The IndexedDB key prefix of this seed's exact map tiles: from the installed data, else from the saved data's remembered
 *  fingerprint (bootMap); null when the map isn't the exact generator's. */
function savedMapPrefix() {
    if (genPack) return pool?.inline ? null : mapKeyOf(genPack, seed, DIMENSION);
    if (assets || !bootMap) return null;
    return mapKeyFrom(bootMap.code, bootMap.mapFp, seed, DIMENSION);
}
/** Look the view's missing map tiles up (the compressed tier in memory, then IndexedDB in one transaction): found ones are drawn
 *  from their bytes off this thread, in batches (map-tile-worker.js), and go straight onto the map; the rest go to the workers. */
function readSavedTiles(prefix, keys) {
    const me = mapEpoch, water = genPack?.worldType === 'single_biome' && DIMENSION === 'overworld';
    keys.forEach(k => { pendingMap.add(k); savedTried.add(prefix + k); });
    const live = () => me === mapEpoch && savedMapPrefix() === prefix;
    const put = (k, bitmap, t) => {
        if (!live()) { bitmap.close(); return; }
        mapTiles.get(k)?.close(); mapTiles.delete(k); mapTiles.set(k, bitmap); mapInfo.set(k, {ids: t.ids, heights: t.heights, hg: t.hg});
        if (!stats.savedTiles++) mark('saved1');
    };
    const done = list => { if (me === mapEpoch) list.forEach(k => pendingMap.delete(k)); };
    (async () => {
        const got = new Map(), rest = [];
        for (const k of keys) { const b = mapPacked.get(prefix + k); if (b) { got.set(k, b); stats.packedTiles = (stats.packedTiles ?? 0) + 1; } else rest.push(k); }
        if (rest.length) { const r = await cacheGetRaw(rest.map(k => prefix + k)); for (const k of rest) { const v = r.get(prefix + k); if (v) got.set(k, v); } }
        const missing = keys.filter(k => !got.has(k));
        if (missing.length) { savedMissed(); done(missing); stats.savedMisses = (stats.savedMisses ?? 0) + missing.length; }
        const found = [...got.keys()];
        // batches of 32: the first tiles show while the rest decode; the worker gets copies (the tier keeps its bytes)
        await Promise.all(Array.from({length: Math.ceil(found.length / 32)}, async (_, b) => {
            const part = found.slice(b * 32, b * 32 + 32);
            const out = await tileWorkerCall({type: 'decode', S: MAP_TILE, dim: mapDim(), water, list: part.map(k => [k, got.get(k).slice()])});
            if (out) for (const {key, bitmap, ids, heights, hg} of out) { if (bitmap) put(key, bitmap, {ids, heights, hg}); else savedMissed(); }
            else await Promise.all(part.map(async k => {   // no worker: on this thread, as before
                try {
                    const t = decodeMapTile(await inflateEntry(got.get(k)), MAP_TILE, mapDim(), Number(k.split(',')[0]), water);
                    if (!t) { savedMissed(); return; }
                    if (live()) put(k, await createImageBitmap(new ImageData(t.px, MAP_TILE, MAP_TILE)), t);
                } catch { /* unreadable: the workers make it */ }
            }));
            trimMapTiles(); done(part);
        }));
    })();
}
// the block models, textures and structures compile on this thread: they wait until the view's map is drawn (every tile in
// view at some level), or 3 s, so the first map isn't queued behind them
let firstMapDrawn;
const firstMap = new Promise(r => { firstMapDrawn = r; });
const mapFirst = () => (genPack || bootMap) && !fly && fade < 1 ? Promise.race([firstMap, new Promise(r => setTimeout(r, 3000))]) : null;
/** Remember the installed data's map fingerprint for the next visit (see bootMap), and drop the tiles drawn from a remembered
 *  one that turns out to differ (it shouldn't: the same saved data, the same code). */
function checkSavedMap() {
    if (!genPack) return;
    const prefix = mapKeyOf(genPack, seed, DIMENSION);
    if (dataKey && genPack.code) store.set(mapFpKey(dataKey), String(genPack.mapFp));
    if (bootMap && mapKeyFrom(bootMap.code, bootMap.mapFp, seed, DIMENSION) !== prefix) {
        console.warn('saved map tiles: the game data or generator differs from the remembered one; redrawing the map');
        mapEpoch++; mapTiles.forEach(b => b.close()); mapTiles.clear(); mapInfo.clear(); pendingMap.clear();
    }
    bootMap = null;
}

// ---- WebGL --------------------------------------------------------------------------------------
// Programs compile in the background where the GPU process can (KHR_parallel_shader_compile): their status is only asked for
// once the compile is done (asking earlier blocks until it is), when the warm-up (warmStep) or the first draw needs them.
const parallelCompile = gl.getExtension('KHR_parallel_shader_compile'), programs = [];
function program(vs, fs) {
    const p = gl.createProgram(), sh = [];
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        gl.attachShader(p, s); sh.push(s);
    }
    gl.linkProgram(p);
    const prog = {p, u: {}, done: false};
    prog.finish = () => {   // the link status and the uniforms (blocks until the compile is done)
        if (prog.done) return; prog.done = true;
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(sh.map(s => gl.getShaderInfoLog(s)).join(' ') + gl.getProgramInfoLog(p));
        const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, ''); prog.u[name] = gl.getUniformLocation(p, name); }
    };
    prog.ready = () => prog.done || ((!parallelCompile || gl.getProgramParameter(p, parallelCompile.COMPLETION_STATUS_KHR)) && (prog.finish(), true));
    programs.push(prog);
    if (!parallelCompile) prog.finish();
    return prog;
}
const programsReady = () => { for (const p of programs) if (!p.done) p.finish(); };   // before drawing: whatever is still compiling
// Each face is one quad of a block model: 12 bytes in the chunk's face texture (RGB32UI, FACE_W texels a row), drawn as 4
// indexed vertices (vertex id = face * 4 + corner, from a shared index buffer). The vertex shader looks the quad up in a float
// texture (corners, UVs, texture, tint, shade, flags), picks the animation frame, shapes fluids (corner heights, flow
// direction) and passes the corner's smooth light on; the fragment shader applies Minecraft's light curve per pixel, as the
// game's lightmap lookup does. A chunk's faces are sorted by group and section (world.js), so a few ranges of one index
// buffer draw just the visible sections' faces that can face the camera (one multi-draw per chunk).
const FACE_W = 1024;
const FACE_VS = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp usampler2D;
uniform highp usampler2D uFaces;
uniform mat4 uVP; uniform vec3 uOrigin; uniform vec2 uTarget; uniform vec2 uFog; uniform float uTick, uLamp, uSkyMin;
uniform sampler2D uQuads, uTexInfo, uTints; uniform int uPal[16];   // the chunk's biome palette: tint-table columns
uniform int uSolidOnly;   // 1: only the faces of full opaque cubes (the fly camera's caps); the others collapse
const float AO[4] = float[4](0.5, 0.68, 0.84, 1.0);
${QUAD_GLSL}
out vec3 vUV; out vec3 vTint; out vec3 vLamp; out vec2 vSL; out float vShade; out float vFog; out float vY; flat out int vHi;
void main() {
  int fi = gl_VertexID >> 2, c = gl_VertexID & 3;
  uvec3 face = texelFetch(uFaces, ivec2(fi & ${FACE_W - 1}, fi >> ${Math.log2(FACE_W)}), 0).xyz;
  uint a = face.x, b = face.y, l2 = face.z;
  int q = quadOf(b), biome = uPal[int((b >> 16u) & 15u)];
  ivec2 qb = ivec2((q & 255) * 5, q >> 8);
  vec4 k = texelFetch(uQuads, qb + ivec2(c, 0), 0), info = texelFetch(uQuads, qb + ivec2(4, 0), 0);
  int fl = int(info.w + 0.5);
  if (uSolidOnly == 1 && (fl & 256) == 0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec3 cp = k.xyz;
  float u = floor(k.w / 1024.0), v = k.w - u * 1024.0;   // 1/32 texture units (16 units = the whole layer)
  bool fluid = (fl & 16) != 0;
  if (fluid) {
    // corner heights: 4 bits each, for the block's (x0,z0) (x1,z0) (x0,z1) (x1,z1) corners
    uint hb = ((a >> 16u) & 255u) | (((b >> 20u) & 255u) << 8u);
    int hi = (cp.x > 0.5 ? 1 : 0) + (cp.z > 0.5 ? 2 : 0);
    float h = float((hb >> uint(hi * 4)) & 15u) / 15.0;
    if (cp.y > 0.5) {
      if ((fl & 32) != 0) { v += (1.0 - h) * 4.0 * 32.0; cp.y = h; }   // side: the flow sprite slides with the height
      else cp.y = h - 0.001;
    }
    if ((fl & 64) != 0) {   // sloped top: the flow sprite, turned to the flow (LiquidBlockRenderer)
      float ang = float((b >> 28u) & 15u) * (6.2831853 / 16.0), s = sin(ang) * 0.25, co = cos(ang) * 0.25;
      vec2 d = cp.x < 0.5 ? (cp.z < 0.5 ? vec2(-co - s, -co + s) : vec2(-co + s, co + s)) : (cp.z > 0.5 ? vec2(co + s, co - s) : vec2(co - s, -co - s));
      u = (4.0 + 8.0 * d.x) * 32.0; v = (4.0 + 8.0 * d.y) * 32.0;
    }
  }
  vec3 pos = uOrigin + vec3(float(a & 15u), float(((a >> 8u) & 255u) | ((b >> 15u) & 1u) << 8u), float((a >> 4u) & 15u)) + cp;
  int offType = (fl >> 1) & 3;
  if (offType > 0) pos += vec3((float((b >> 20u) & 15u) / 15.0 - 0.5) * 0.5, (float((b >> 24u) & 15u) / 15.0 - 1.0) * 0.2, (float((b >> 28u) & 15u) / 15.0 - 0.5) * 0.5);
  vec4 ti = texelFetch(uTexInfo, ivec2(int(info.x + 0.5), 0), 0);
  float layer = ti.x;
  if (ti.y > 0.5) layer = texelFetch(uTexInfo, ivec2(int(mod(floor(uTick / ti.w), ti.z)), int(ti.y + 0.5)), 0).x;
  vUV = vec3(u / 512.0, v / 512.0, layer);
  vHi = ((fl & 8) != 0 ? 1 : 0) | (fluid ? 2 : 0) | ((fl & 128) != 0 ? 4 : 0);   // 1: the hi-res texture array; 2: a fluid face (both sides drawn); 4: a sheet
  int tint = int(info.y + 0.5);
  vTint = tint == 0 ? vec3(1.0) : texelFetch(uTints, ivec2(biome, tint), 0).rgb;
  // smooth light: sky 5 bits per corner, block light 3 + 2 bits; half-level units
  uint sky = (l2 >> uint(c * 5)) & 31u, blk = ((l2 >> uint(20 + c * 3)) & 7u) | (((a >> uint(24 + c * 2)) & 3u) << 3u);
  vSL = (fl & 1) != 0 ? vec2(-1.0) : min(vec2(max(float(sky) * 0.5, uSkyMin), float(blk) * 0.5), vec2(15.0));   // uSkyMin: the nether's slice view
  float dl = length(pos) / 26.0;
  vLamp = vec3(min(uLamp * 1.3 / (1.0 + dl * dl), 1.0)) * vec3(1.0, 0.93, 0.82);
  vShade = info.z * (fluid ? 1.0 : AO[(a >> (16u + uint(c) * 2u)) & 3u]);
  vFog = smoothstep(uFog.x, uFog.y, length(pos.xz - uTarget));
  vY = pos.y;
  gl_Position = uVP * vec4(pos, 1.0);
}`;
const FACE_FS = `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray;
uniform sampler2DArray uTex, uHi; uniform vec3 uFogColor; uniform vec4 uTint; uniform int uPass, uBack, uSolidOnly; uniform float uDay, uLamp, uCutY, uHide, uGhost;
in vec3 vUV; in vec3 vTint; in vec3 vLamp; in vec2 vSL; in float vShade; in float vFog; in float vY; flat in int vHi; out vec4 o;
float curve(float l) {   // Minecraft's light curve, then its brightness setting at the default (gamma 0.5)
  float f = l / 15.0, b = f / (4.0 - 3.0 * f), g = 1.0 - b;
  return mix(b, 1.0 - g * g * g * g, 0.5);
}
void main() {
  vec4 t = (vHi & 1) == 1 ? texture(uHi, vUV) : texture(uTex, vUV);
  if (uPass == 1 && uBack == 0 && !gl_FrontFacing && (vHi & 2) == 0) discard;   // translucent: a block face's back isn't drawn (as the game culls it)
  if (vY > uCutY) discard;   // the nether's slice view: nothing above the cut (uCutY: camera-relative; far away otherwise)
  // caps: only a solid's back faces. A sheet (a flat element: plant crosses, fire, vines) has no inside: its back is the other
  // face of the same plane (that one drawn already) or nothing (one-sided), so a cap there fought it or darkened it (#73)
  if (uPass == 2 && (vHi & 4) != 0) discard;
  // a chunk coming in dissolves in over the far view, which dissolves out with the same pattern and timing (lod-view.js): every
  // pixel shows one of the two, so there is never a gap and nothing pops
  if (uHide > 0.0 && fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= 1.0 - uHide) discard;   // uHide: how much is still to come
  if (uBack == 0 && (uPass == 0 || uPass >= 2 ? t.a < 0.5 : t.a < 0.02)) discard;
  if (uBack == 2) { o = vec4(1.0, 0.0, 1.0, 1.0); return; }   // (__demo.holes: a back face, cut-outs drawn whole)
  // a back face: seen through the Nether's cut, the solid's cap; seen from inside rock (the fly camera's caps, uSolidOnly), the rock
  // around the eye, as dark as the game draws the block a player is stuck in, and flat (no fog), so no cave shows its shape
  if (uPass == 2) { o = vec4(uSolidOnly == 1 ? t.rgb * vTint * 0.12 : mix(t.rgb * vTint * 0.42, uFogColor, vFog), 1.0); return; }
  vec3 light;
  if (vSL.x < 0.0) light = vec3(1.0);   // emissive
  else {
    vec3 sky = vec3(curve(vSL.x)) * mix(vec3(0.16, 0.2, 0.34), vec3(1.0), uDay);
    vec3 blk = vec3(curve(vSL.y)) * vec3(1.0, 0.85, 0.62);
    light = max(max(max(sky, blk), vLamp), vec3(0.09 + 0.08 * uLamp));   // unlit places read as deep shadow, not void
  }
  vec3 c = mix(t.rgb * vTint * light * vShade, uTint.rgb, uTint.a);
  o = vec4(mix(c, uFogColor, vFog), uPass == 3 ? uGhost : uPass == 1 ? max(t.a, 0.6) : 1.0);   // 3: x-ray's ghost faces
}`;
const SURF_VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec3 aPos; layout(location=1) in vec4 aColor; layout(location=2) in vec4 aNormal;
uniform mat4 uVP; uniform vec3 uOrigin; uniform vec2 uTarget; uniform vec2 uFog; uniform float uDay;
out vec3 vColor; out float vFog; out vec2 vLocal;
void main() {
  vec3 pos = uOrigin + aPos, n = normalize(aNormal.xyz);
  vColor = aColor.rgb * (n.x * n.x * 0.6 + n.z * n.z * 0.8 + n.y * n.y * (n.y > 0.0 ? 1.0 : 0.5)) * mix(vec3(0.16, 0.2, 0.34), vec3(1.0), uDay);
  vLocal = aPos.xz;
  vFog = smoothstep(uFog.x, uFog.y, length(pos.xz - uTarget));
  gl_Position = uVP * vec4(pos, 1.0);
}`;
const SURF_FS = `#version 300 es
precision highp float; precision highp int;
uniform sampler2D uCov; uniform ivec2 uTileChunk; uniform int uCover; uniform vec3 uFogColor; uniform vec4 uTint;
in vec3 vColor; in float vFog; in vec2 vLocal; out vec4 o;
void main() {
  if (uCover == 1) { ivec2 ch = uTileChunk + ivec2(floor(vLocal / 16.0)); if (texelFetch(uCov, ch & ${COV - 1}, 0).r > 0.5) discard; }
  o = vec4(mix(mix(vColor, uTint.rgb, uTint.a), uFogColor, vFog), 1.0);
}`;
const faceProg = program(FACE_VS, FACE_FS), surfProg = program(SURF_VS, SURF_FS);
// far terrain: the voxel LOD (lod-view.js: quadtree, jobs, draw; lod-voxel.js in the workers); its cache keys carry its code's fingerprint
const lod = createLodView(gl, program, 1, {px: phoneLike ? 16 : 12, faceUnit: 7});   // a node splits while its voxels would cover more than px pixels (phones: fewer nodes)
let lodFp; lodFingerprint().then(f => { lodFp = f ?? 'nofp'; });
/** Whether the far terrain is the voxel LOD (exact world, game data in, workers): else the heightfield tiles (approximate world). */
const lodOn = () => exact && !!assets && opts.surface && opts.far > 0 && lodFp !== undefined;
const farBlocks = () => opts.far * 16;
const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
const tex = {array: gl.createTexture(), hi: gl.createTexture(), quads: gl.createTexture(), info: gl.createTexture(), tint: gl.createTexture(), cov: gl.createTexture()};
function nearest(target) { gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST); }
gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex.cov);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, COV, COV, 0, gl.RED, gl.FLOAT, new Float32Array(COV * COV)); nearest(gl.TEXTURE_2D);
const covByte = new Float32Array(1);
/** Chunk coverage: 0 where no exact chunk is drawn, else the time (s + 1) it first was: the far view fades out under it. */
function setCoverage(cx, cz, on, since = performance.now()) {
    covByte[0] = on ? since / 1000 + 1 : 0; gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex.cov);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, cx & (COV - 1), cz & (COV - 1), 1, 1, gl.RED, gl.FLOAT, covByte);
}
/** Nearest-neighbour magnification always; minification is nearest too unless 'Smooth distant textures' is on (mipmaps). */
function applyFiltering() {
    for (const [unit, t] of [[gl.TEXTURE0, tex.array], [gl.TEXTURE5, tex.hi]]) {
        gl.activeTexture(unit); gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, opts.mips ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST);
        // no anisotropic filtering: many drivers (ANGLE/D3D11 among them) then filter magnified texels linearly, blurring the pixels
        if (aniso) gl.texParameterf(gl.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 1);
    }
    lod.setMips(opts.mips);   // the far terrain: blended mip levels (its own sampler)
}
/** One texture array with hand-built mips, colour weighted by alpha, so cutout textures (leaves, grass) keep their colour at a
 *  distance. Cutout layers (alpha all 0 or 255) keep their coverage too: averaging alpha down the levels would leave fewer and
 *  fewer texels over the 0.5 cutout threshold, and canopies would thin out and turn see-through with distance. Each of their mip
 *  levels' alpha is scaled so the share of texels over the threshold matches level 0 ("alpha to coverage" mip scaling; stained
 *  glass, water and other translucent layers are left as they are). Leaves go further, as the game's fast leaves: from mip level 2
 *  on (a block a few pixels across) they are solid, so distant canopies never turn see-through. solid: per layer, 1 = leaves. */
async function uploadArray(unit, old, size, count, data, solid = null) {
    let tick = performance.now();   // the mips are made in slices of ~30 ms, a task each (no long frame while the map draws)
    const levels = [data];
    const px0 = size * size, cover = new Float32Array(count).fill(-1);   // cutout layers: the share of texels over the threshold
    for (let l = 0; l < count; l++) {
        let over = 0, mid = 0;
        for (let p = 0; p < px0; p++) { const a = data[(l * px0 + p) * 4 + 3]; if (a >= 128) over++; if (a > 8 && a < 247) mid++; }
        if (over > 0 && over < px0 && mid <= px0 * 0.04) cover[l] = over / px0;
    }
    let w = size, src = data, lvl = 0;
    while (w > 1 && lvl < 4) {
        const nw = w >> 1, out = new Uint8Array(nw * nw * 4 * count); lvl++;
        for (let l = 0; l < count; l++) {
          if (performance.now() - tick > 30) { await new Promise(r => setTimeout(r, 0)); tick = performance.now(); }
          for (let y = 0; y < nw; y++) for (let x = 0; x < nw; x++) {
            let r = 0, gg = 0, b = 0, a = 0;
            for (let k = 0; k < 4; k++) { const i = ((l * w + y * 2 + (k >> 1)) * w + x * 2 + (k & 1)) * 4, al = src[i + 3]; r += src[i] * al; gg += src[i + 1] * al; b += src[i + 2] * al; a += al; }
            const o = ((l * nw + y) * nw + x) * 4;
            if (a) { out[o] = r / a; out[o + 1] = gg / a; out[o + 2] = b / a; }
            out[o + 3] = a / 4;
          }
        }
        // the uploaded level: cutout layers' alpha scaled to level 0's coverage (the next level is averaged from the unscaled one)
        const up = out.slice(), n = nw * nw, al = new Uint8Array(n);
        for (let l = 0; l < count; l++) {
            if (cover[l] < 0) continue;
            const o = l * n * 4;
            for (let p = 0; p < n; p++) al[p] = out[o + p * 4 + 3];
            al.sort();
            const keep = Math.max(1, Math.round(cover[l] * n)), ref = al[n - keep];   // the alpha the keep-th most opaque texel has
            if (!ref) continue;
            const k = 128 / ref;
            for (let p = 0; p < n; p++) up[o + p * 4 + 3] = solid?.[l] && lvl >= 2 && out[o + p * 4 + 3] ? 255 : Math.min(255, Math.round(out[o + p * 4 + 3] * k));
        }
        levels.push(up); src = out; w = nw;
    }
    // into a new texture (the old one stays bound until the new one is complete): its storage at once (every level, immutable),
    // then ~1 MB of layers per task, so no task makes the GPU process copy more than that (ANGLE uploads an array layer by layer)
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE7 + 1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels.length, gl.RGBA8, size, size, count);
    for (let k = 0, lw = size; k < levels.length; k++, lw >>= 1) {
        const per = Math.max(1, Math.min(count, Math.floor(1048576 / (lw * lw * 4))));
        for (let l0 = 0; l0 < count; l0 += per) {
            const n = Math.min(per, count - l0);
            gl.activeTexture(gl.TEXTURE7 + 1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
            gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, k, 0, 0, l0, lw, lw, n, gl.RGBA, gl.UNSIGNED_BYTE, levels[k], l0 * lw * lw * 4);
            gl.flush(); await new Promise(r => setTimeout(r, 0));
        }
    }
    gl.activeTexture(gl.TEXTURE7 + 1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.activeTexture(unit); gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, levels.length - 1);
    if (old) gl.deleteTexture(old);
    return t;
}
/** The quad table's flag 256 (FACE_VS uSolidOnly): the quads of full opaque cubes (payload stateFlags bit 1), every variant of
 *  every slot. Set here rather than in assets.js, whose code is part of the generator's cache fingerprint. */
function markSolidQuads(g, p) {
    if (!p?.stateFlags || !p.stateSlot0) return;
    for (let s = 1; s < p.N; s++) {
        if (!(p.stateFlags[s] & 1)) continue;
        for (let sl = p.stateSlot0[s], se = sl + p.stateSlotN[s]; sl < se; sl++)
            for (let o = p.slotOpt0[sl], oe = o + p.slotOptN[sl]; o < oe; o++)
                for (let q = p.optQ0[o], qe = q + p.optQN[o]; q < qe; q++) { const i = q * 20 + 19; if (!(g.quadTex[i] & 256)) g.quadTex[i] += 256; }
    }
}
/** Upload compiled assets: texture array (every frame of every animation), quad table, animation table, biome tints. */
async function uploadAssets(g, p) {
    markSolidQuads(g, p);
    tex.array = await uploadArray(gl.TEXTURE0, tex.array, 16, g.layers, g.texData, g.leafLayers);
    tex.hi = await uploadArray(gl.TEXTURE5, tex.hi, 64, g.hiLayers, g.hiData);
    applyFiltering();
    lod.setFaces(g.stateFace);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, tex.quads);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256 * 5, g.quadTex.length / (256 * 5 * 4), 0, gl.RGBA, gl.FLOAT, g.quadTex); nearest(gl.TEXTURE_2D);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, tex.info);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, g.animW, g.animRows, 0, gl.RGBA, gl.FLOAT, g.texInfo); nearest(gl.TEXTURE_2D);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, tex.tint);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, g.tintW ?? 16, g.tintRows, 0, gl.RGBA, gl.UNSIGNED_BYTE, g.tintTable); nearest(gl.TEXTURE_2D);
}

// ---- game data: procedural first, then the real jar (cache, Mojang or the visitor's file) -----------
async function decodePng(bytes) {
    const bmp = await createImageBitmap(new Blob([bytes], {type: 'image/png'}), {premultiplyAlpha: 'none', colorSpaceConversion: 'none'});
    const c = new OffscreenCanvas(bmp.width, bmp.height), x = c.getContext('2d', {willReadFrequently: true});
    x.drawImage(bmp, 0, 0);
    return {w: bmp.width, h: bmp.height, data: new Uint8Array(x.getImageData(0, 0, bmp.width, bmp.height).data.buffer)};
}
/** The world generator's data, ahead of the rest of the game data: the workers start drawing the exact 2D map right away
 *  (the same tiles the full data gives: they stay when it arrives). files: Map name -> bytes (at least data/minecraft/worldgen). */
async function installWorldgen(files, version, stage) {
    dispatchEvent(new CustomEvent('app-early-icons', {detail: {files}}));   // ui.js: the map's icons, before the rest
    // called again as the structure templates arrive (jar.js: those structure starts need, then all): each stage that brings
    // more of them replaces the map-only generator (the map stays: the same world), so the map's structure icons start early
    const level = templateLevel(files, stage), upgrade = () => !!genPack && mapOnly && level > (genPack.templates ?? 0);
    if (assets || (genPack && !upgrade()) || params.has('approx') || params.has('procedural') || !hasWorldgen(files)) return;
    const dec = new TextDecoder(), json = n => { const b = files.get(n); try { return b ? JSON.parse(dec.decode(b)) : null; } catch { return null; } };
    if (unsupportedWorldgen(files, json, {legacy: true})) return;
    const pack = typed({...packWorldgen(files), code: await generatorFingerprint(), templates: level, version: worldgenVersionOf(json, files)}, files);
    if (assets || (genPack && !upgrade())) return;   // the full data (or more of the templates) won the race
    genPack = pack; mapOnly = true; exactSets = setsOf(json); worldJson = json;
    mark('worldgen');
    pool.broadcast({type: 'worldgen', gen: genPack}); askTree(genPack.version);
    updateExact(); checkSavedMap();
}
/** How much of the structure templates game files hold: 0 none, 1 those structure starts need (jar.js stage 'starts'), 2 all. */
const templateLevel = (files, stage) => stage === 'starts' ? 1 : stage === 'worldgen' ? 0 : [...files.keys()].some(n => n.startsWith('data/minecraft/structure/')) ? 2 : 0;
const setsOf = json => Object.entries(DIM.sets ?? EXACT_SETS).map(([n, color]) => {
    const p = json(`data/minecraft/worldgen/structure_set/${n}.json`)?.placement;
    return p?.type === 'minecraft:random_spread' ? {id: 'minecraft:' + n, color, spacing: p.spacing} : null;
}).filter(Boolean);
// The compiled assets' IndexedDB key: the game data in use (its key and size), the compiler's code and its options; null when
// there's nothing worth keeping (the procedural stand-ins, data not saved in this browser)
const ASSET_CACHE_VERSION = 1;   // bump when main.js changes what it hands compileAssets (decodePng, the options)
async function compiledKey(src, {maxLayers, wg}) {
    if (!src.files || !dataKey) return null;
    try {
        let bytes = 0; for (const b of src.files.values()) bytes += b.length;
        const code = await sourceFingerprint(new URL('./assets.js', import.meta.url).href) + await sourceFingerprint(new URL('./legacy-assets.js', import.meta.url).href);
        return [ASSET_CACHE_VERSION, dataKey, src.files.size, bytes, code, maxLayers, showcase ? 1 : 0, wg ? 1 : 0, VBIOMES.length].join('|');
    } catch { return null; }
}
/** The loading line while the block assets compile: the step and how far the whole compile is (the 3D banner shows it). */
const compileProgress = (step, f) => { $('dataStatus').textContent = `Preparing blocks and textures: ${step}… ${Math.round(100 * f)}%`; };
/** A modern jar's block assets compiled in a worker (asset-worker.js), off this thread: here the compile shared the thread
 *  with the frames and the conductor (3.7-4.6 s on a first visit for ~1.3 s of work). null: not possible here (another kind
 *  of source, no module workers, an error), and the page compiles them itself. */
/** wg: the exact generator's block states join the registry (exact.js worldgenStateKeys, worked out in the worker too).
 *  → {result: Promise<compiled | null>, cancel()} | null */
function compileOffThread(src, opts, wg) {
    if (!src.files || isLegacyJar(src.files) || params.has('compilehere')) return null;
    let w, done;
    try { w = new Worker(new URL('./asset-worker.js', import.meta.url), {type: 'module'}); } catch { return null; }
    const result = new Promise(res => {
        done = c => { w.terminate(); res(c); };
        w.onmessage = ({data}) => { if (data.progress) compileProgress(...data.progress); else { if (data.error) console.warn('asset worker', data.error); done(data.compiled ?? null); } };
        w.onerror = e => { console.warn('asset worker', e.message); done(null); };
        w.postMessage({files: src.files, opts, wg});
    });
    return {result, cancel: () => done(null)};
}
async function install(src, label, {fresh = false} = {}) {
    // the real game data carries the worldgen JSON too: every block state the exact generator can place joins the registry
    // the exact generator ports 26.3 and 26.4, and the older releases back to 1.20 (legacy/): other versions' data (unknown density function or feature types) get the approximate one
    const unsupported = src.files && hasWorldgen(src.files) ? unsupportedWorldgen(src.files, src.json, {legacy: true}) : null;
    if (unsupported) console.info('exact generator: unsupported', unsupported, '- approximate world for', label);
    const wg = !!src.files && hasWorldgen(src.files) && !params.has('approx') && !unsupported;
    mark('compile0');
    // a repeat visit with the same game data and compiler reads the compiled assets back instead (asset-cache.js)
    const maxLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS), base = {maxLayers, extraKeys: showcase ? SHOWCASE : [], biomes: src.files ? VBIOMES : []};
    // game data just read from Mojang (a first visit: nothing compiled is saved for it): the compile starts in its worker at
    // once, alongside the saved-copy lookup (its key fingerprints the compiler's source: a fetch, slow on a phone network)
    const off = fresh ? compileOffThread(src, base, wg) : null;
    const saveKey = await compiledKey(src, {maxLayers, wg});
    let compiled = saveKey && !params.has('nocompiledcache') ? await loadCompiled(saveKey) : null;
    if (compiled) { off?.cancel(); mark('compiledSaved'); }
    else {
        compiled = await (off ?? compileOffThread(src, base, wg))?.result
            ?? await compileAssets(src, {...base, worldgenKeys: wg ? worldgenStateKeys(src.files, src.json) : [], onProgress: compileProgress});
        mark('compileDone');
        if (saveKey) saveCompiled(saveKey, compiled);   // (cloned now, before anything hands its buffers on)
    }
    // code: fingerprint of the generator's source, part of the chunk-cache keys (exact.js)
    const pack = wg ? typed({...packWorldgen(src.files), code: await generatorFingerprint(), templates: templateLevel(src.files), version: worldgenVersionOf(src.json, src.files)}, src.files) : null;
    // the map drawn from the early world generator data is this world's map too: keep it (no flash, no redraw)
    const keepMap = !!pack && mapOnly && !!genPack && mapKeyOf(pack, seed) === mapKeyOf(genPack, seed);
    if (pack && genPack) mark(generatorId(pack, seed, true, true) === generatorId(genPack, seed, true, true) ? 'sameGen' : 'newGen');   // (the workers keep their worlds when the same)
    genPack = pack; mapOnly = false;
    exactSets = !wg ? [] : setsOf(src.json); worldJson = wg ? src.json : null;
    checkSavedMap(); bootMap = null;
    mark('compiled');
    await uploadAssets(compiled.gpu, compiled.payload);
    warmUp();
    await loadClouds(src.files);
    mark('assets');
    assets = compiled; assetLabel = label; structuresOn = compiled.stats.templates > 0;
    if (showcase) { const ix = new Map(compiled.payload.keys.map((k, i) => [k, i])); showcaseIds = showcaseAt.map(([x, y, z, k]) => [x, y, z, ix.get(canonical(k)) ?? 0]); }
    setAssets(compiled.payload);
    pool.broadcast({type: 'setup', payload: compiled.payload, gen: genPack, noXray: !XRAY_ALLOWED}); askTree(genPack?.version);
    updateExact();
    clearAll(keepMap); mapStarts.clear();
    $('dataStatus').textContent = `${label}: ${compiled.stats.states} block states, ${compiled.stats.quads} quads, ${compiled.stats.layers} texture layers (${compiled.stats.animated} animated)` +
        (structuresOn ? `, ${compiled.stats.templates} structure templates` : '') + ` · compiled in ${compiled.stats.ms} ms`;
    if (src.files && !wg && !params.has('approx')) { standInFor = label.replace(/^Minecraft /, '').replace(/ \(.*$/, ''); updateExact(); $('dataStatus').textContent = `Exact world generation covers every Minecraft release from 1.20 to 26.4: this is a stand-in world, built from ${standInFor}'s own blocks. ` + $('dataStatus').textContent; }
    else standInFor = null;
    document.body.classList.toggle('has-structures', structuresOn);
    // the UI (ui.js) takes its GUI sprites and font from the same files, and redraws its structure list
    dispatchEvent(new CustomEvent('app-gamedata', {detail: {files: src.files ?? null, label, exact, structures: structuresOn}}));
    // no position in the link: open on the nearest village, so there is something built to look at
    if (structuresOn && !exact && !params.has('x') && !params.has('fly') && !startedAtVillage) {
        startedAtVillage = true; const v = findNearest(world, 'village', cam.x, cam.z, 20);
        if (v) { cam.x = v.x; cam.z = v.z; say(`Starting at the nearest village (${v.x}, ${v.z}). Fly in to see it.`); }
    }
}
/** A message for the player: ui.js shows it in the chat area. */
function say(text) { dispatchEvent(new CustomEvent('app-say', {detail: text})); }
async function loadJar(file, want = $('gameVersion').value) {
    const btns = [$('loadMojang'), $('jarFile')]; btns.forEach(b => b.disabled = true);
    try {
        const r = await loadGameFiles({file, wantVersion: want, onProgress: m => { $('dataStatus').textContent = m; }, onEarly: (files, version, key, stage) => { dataKey = key; installWorldgen(files, version, stage); }});
        dataKey = r.key ?? null;
        dispatchEvent(new CustomEvent('app-early-icons', {detail: {files: r.files}}));
        const label = `Minecraft ${r.version} (${r.source === 'cache' ? 'from this browser\'s cache' : r.source === 'file' ? 'your jar' : `read ${(r.stats.readBytes / 1e6).toFixed(1)} of ${(r.stats.jarBytes / 1e6).toFixed(0)} MB from Mojang in ${r.stats.requests} range requests`})`;
        $('dataStatus').textContent = 'Compiling block models, textures and structures…';
        await mapFirst();
        await install(versionedSource(jarSource(r.files, decodePng), r.files, decodePng, r.version), label, {fresh: r.source === 'mojang'});
        trackOnce('Explorer game data', {version: r.source === 'file' ? 'own jar' : r.version, world: genPack ? 'exact' : 'stand-in', from: r.source});
        trackOnce('Explorer ready', {seconds: secondsBucket(performance.now() / 1000), from: r.source});
    } catch (e) {
        trackOnce('Explorer problem', {what: file ? 'jar unreadable' : 'Mojang unreachable'});
        console.error(e);
        $('dataStatus').textContent = (file ? 'Couldn\'t read that file: ' : 'This page can\'t reach Mojang (' + e.message + '), so it\'s showing stand-in textures. Pick or drop your own Minecraft .jar to use the real ones: ') + (file ? e.message : '.minecraft/versions/<version>/<version>.jar');
        if (!file) document.body.classList.add('needs-jar');
    } finally { btns.forEach(b => b.disabled = false); }
}

// ---- caches ------------------------------------------------------------------------------------
const edgeStore = new Map(), mapInfo = new Map(), pendingGen = new Set();   // exact: chunks' edge strips for their neighbours' jobs; map tiles' biome ids + heights
// chunks: what's on the GPU, final chunks and (progressive 3D) terrain-stage stand-ins ({terrain: true}); light across edges
// (relightSeeds) only ever looks at final chunks
const chunks = new Map(), chunkAt = (cx, cz) => { const c = chunks.get(cx + ',' + cz); return c?.terrain ? undefined : c; }, hasFinal = k => { const c = chunks.get(k); return !!c && !c.terrain; };
const pendingTerrain = new Set(), terrainSkip = new Set();
let saveBlocks = null, saveGen = 0;   // the visitor's save whose blocks are shown (setSaveBlocks)
const pendingSaved = new Set();
const pendingRelight = new Set(), relightWanted = new Set(), pendingChunks = new Set(), exportJobs = new Set(), tiles = new Map(), pendingTiles = new Set(), mapTiles = new Map(), pendingMap = new Set(), uploads = [];
let gpuBytes = 0, mapEpoch = 0;   // mapEpoch: the 2D map's own epoch (it can outlive a change of game data)
const stats = {jobMs: {}, conducted: 0, condFinals: 0, savedTiles: 0, exactCounters: [], genMs: [], relit: 0, relitCached: 0, relitMs: [], chunksBuilt: 0, recent: [], done: [], tilesBuilt: 0, mapBuilt: 0, bench: null, benchResult: ''};
// one vertex array for every chunk: no attributes, only the shared index buffer (faces come from each chunk's texture)
const faceVao = gl.createVertexArray(), faceIdx = gl.createBuffer(), multiDraw = gl.getExtension('WEBGL_multi_draw');
let faceIdxCap = 0;
function ensureFaceIndices(n) {
    if (n <= faceIdxCap) return;
    faceIdxCap = Math.max(n, faceIdxCap * 2, 32768);
    const idx = new Uint32Array(faceIdxCap * 6);
    for (let k = 0, o = 0; k < faceIdxCap; k++) { const v = k * 4; idx[o++] = v; idx[o++] = v + 1; idx[o++] = v + 2; idx[o++] = v; idx[o++] = v + 2; idx[o++] = v + 3; }
    gl.bindVertexArray(faceVao); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, faceIdx); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW); gl.bindVertexArray(null);
}
/** A chunk's faces (3 x u32 each) as an RGB32UI texture, FACE_W faces a row. */
function faceBuffer(data) {
    const n = data.length / 3;
    if (!n) return null;
    const rows = Math.ceil(n / FACE_W), t = gl.createTexture(), full = Math.floor(n / FACE_W), rest = n - full * FACE_W;
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGB32UI, FACE_W, rows); nearest(gl.TEXTURE_2D);
    if (full) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, FACE_W, full, gl.RGB_INTEGER, gl.UNSIGNED_INT, data, 0);
    if (rest) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, full, rest, 1, gl.RGB_INTEGER, gl.UNSIGNED_INT, data, full * FACE_W * 3);
    ensureFaceIndices(n);
    const bytes = rows * FACE_W * 12; gpuBytes += bytes;
    return {tex: t, count: n, bytes};
}
/** A chunk's translucent faces (water, ice, stained glass…): on the GPU, and kept here too so they can be drawn back to front
 *  (sortTranslucent). Blended in the mesher's order, a face further away that happened to be drawn later covered a nearer
 *  one: on sea ice the water and ice bottoms of the next row showed over each block's top, a stripe along every row (#15). */
function translucentFaces(data) {
    const m = faceBuffer(data);
    if (m) { m.data = data; m.out = null; m.cen = null; m.sortKey = ''; }
    return m;
}
const QUAD_SPAN = 32768 - QUAD_LOW;
/** Each face's centre in its chunk (x, y above MINY, z): its block plus the middle of its quad's corners (the quad table). */
function faceCentres(m) {
    const d = m.data, n = m.count, cen = new Float32Array(n * 3), qt = assets?.gpu?.quadTex;
    for (let k = 0; k < n; k++) {
        const a = d[k * 3], b = d[k * 3 + 1], ql = b & 0x7fff, q = ql < QUAD_LOW ? ql : ql + ((b >>> 20) & 4095) * QUAD_SPAN, o = q * 20;
        let x = 0.5, y = 0.5, z = 0.5;
        if (qt && o + 16 <= qt.length) { x = (qt[o] + qt[o + 4] + qt[o + 8] + qt[o + 12]) / 4; y = (qt[o + 1] + qt[o + 5] + qt[o + 9] + qt[o + 13]) / 4; z = (qt[o + 2] + qt[o + 6] + qt[o + 10] + qt[o + 14]) / 4; }
        cen[k * 3] = (a & 15) + x; cen[k * 3 + 1] = (((a >>> 8) & 255) | ((b >>> 15) & 1) << 8) + y; cen[k * 3 + 2] = ((a >>> 4) & 15) + z;
    }
    return cen;
}
let sortKeys = new Float64Array(0);
/** Order a chunk's translucent faces back to front from the camera (chunk-local x, y above MINY, z), as the game sorts its
 *  translucent layer, and upload them again. Returns how many faces it sorted (0 when the last order still holds). */
function sortTranslucent(m, lx, ly, lz) {
    // the order only changes as the camera crosses face centres: sort again when it moves a block (further away, a few)
    const dist = Math.hypot(lx - 8, lz - 8), step = dist < 48 ? 1 : dist < 160 ? 4 : 16;
    const key = Math.floor(lx / step) + ',' + Math.floor(ly / step) + ',' + Math.floor(lz / step);
    if (key === m.sortKey) return 0;
    m.sortKey = key;
    const n = m.count, d = m.data, cen = m.cen ??= faceCentres(m);
    if (sortKeys.length < n) sortKeys = new Float64Array(Math.max(n, sortKeys.length * 2));
    const keys = sortKeys.subarray(0, n);
    for (let k = 0; k < n; k++) {   // squared distance (in 1/16ths) and the face's index in one number: a plain numeric sort
        const dx = cen[k * 3] - lx, dy = cen[k * 3 + 1] - ly, dz = cen[k * 3 + 2] - lz;
        keys[k] = Math.min(Math.round((dx * dx + dy * dy + dz * dz) * 16), 2 ** 32) * 1048576 + k;
    }
    keys.sort();
    const out = m.out ??= new Uint32Array(n * 3);
    for (let r = 0; r < n; r++) { const s = (keys[n - 1 - r] % 1048576) * 3, o = r * 3; out[o] = d[s]; out[o + 1] = d[s + 1]; out[o + 2] = d[s + 2]; }
    const full = Math.floor(n / FACE_W), rest = n - full * FACE_W;
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, m.tex);
    if (full) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, FACE_W, full, gl.RGB_INTEGER, gl.UNSIGNED_INT, out, 0);
    if (rest) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, full, rest, 1, gl.RGB_INTEGER, gl.UNSIGNED_INT, out, full * FACE_W * 3);
    return n;
}
function freeFaces(m) { if (!m) return; gl.deleteTexture(m.tex); gpuBytes -= m.bytes; }
function dropChunk(key) { const c = chunks.get(key); if (!c) return; freeFaces(c.opaque); freeFaces(c.water); freeFaces(c.ghost); setCoverage(c.cx, c.cz, false); chunks.delete(key); }
function dropTile(key) { const t = tiles.get(key); if (!t) return; gl.deleteVertexArray(t.vao); t.bufs.forEach(b => gl.deleteBuffer(b)); gpuBytes -= t.bytes; tiles.delete(key); }
/** Forget everything generated. keepMap: the 2D map (tiles, structure icons) stays, made by the same world generator. */
function clearAll(keepMap = false) {
    epoch++; pool?.setEpoch(epoch);
    [...chunks.keys()].forEach(dropChunk); [...tiles.keys()].forEach(dropTile); lod.clear();
    if (!keepMap) {
        mapEpoch++;
        // map tiles of the previous data stay drawable (under the new ones) until the replacements cover the view: no black flash
        staleMap.forEach(b => b.close()); staleMap = new Map(mapTiles); mapTiles.clear(); mapInfo.clear(); exactStarts.clear(); pendingStarts.clear(); pendingMap.clear();
        xrayMap.clear(); pendingSlice.clear();
    }
    // the conductor's records stay when only the block assets arrived over the same world generator data (keepMap)
    edgeStore.clear(); if (!keepMap) { conductor.reset(); conductorGen++; } idbPrefix = null; idbKnown = null;
    pendingChunks.clear(); pendingGen.clear(); pendingRelight.clear(); relightWanted.clear(); pendingTiles.clear(); pendingTerrain.clear(); terrainSkip.clear(); pendingSaved.clear(); uploads.length = 0;
}
function upload(job) {
    if (job.kind === 'lod') { if (job.epoch === epoch) lod.upload(job.L, job.nx, job.nz, job.d); return; }
    if (job.kind === 'chunk') {
        const {cx, cz, d} = job, key = cx + ',' + cz;
        if (job.terrain) { if (chunks.has(key)) return; }   // a terrain stand-in never replaces anything
        else if (job.relit) { pendingRelight.delete(key); if (!hasFinal(key)) return; stats.relit++; }
        else pendingChunks.delete(key);   // pending until it is on the GPU, so it's never requested twice
        const born = job.relit ? chunks.get(key).born : performance.now(), covSince = chunks.get(key)?.covSince ?? performance.now(), standIn = job.relit ? chunks.get(key)?.standIn ?? null : job.standIn ?? null;
        dropChunk(key);
        const pal = d.pal ? Int32Array.from(IDENT_PAL, i => d.pal[i] ?? d.pal[0]) : IDENT_PAL;
        chunks.set(key, {cx, cz, maxY: d.maxY, opaque: faceBuffer(d.opaque), groups: d.groups, conn: d.conn, vis: 0, water: translucentFaces(d.water), ghost: d.ghost ? faceBuffer(d.ghost) : null, solids: d.solids, ring: d.ring, worker: d.worker, born, pal, terrain: !!job.terrain, xk: d.xk ?? ''});
        chunks.get(key).covSince = covSince; chunks.get(key).standIn = standIn; setCoverage(cx, cz, true, covSince);
        if (job.terrain) return;
        // light across chunk edges: this chunk, or a neighbour, may now see brighter light at the shared edge than its own solve had
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
            const k = (cx + dx) + ',' + (cz + dz);
            if (hasFinal(k) && !relightWanted.has(k) && !params.has('norelight') && relightSeeds(cx + dx, cz + dz, chunkAt)) relightWanted.add(k);
        }
    } else {
        const {tx, tz, stride, d} = job, key = tx + ',' + tz;
        pendingTiles.delete(job.pkey);
        const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
        const bufs = [[d.pos, 0, 3, gl.FLOAT, false], [d.col, 1, 4, gl.UNSIGNED_BYTE, true], [d.nrm, 2, 4, gl.BYTE, true]].map(([arr, loc, size, type, norm]) => {
            const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, type, norm, 0, 0); return b; });
        const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, d.idx, gl.STATIC_DRAW);
        gl.bindVertexArray(null); bufs.push(ib);
        dropTile(key);
        const bytes = d.pos.byteLength + d.col.byteLength + d.nrm.byteLength + d.idx.byteLength; gpuBytes += bytes;
        tiles.set(key, {tx, tz, stride, vao, bufs, bytes, count: d.idx.length, tris: d.idx.length / 3, hgrid: d.hgrid, bgrid: d.bgrid, n: d.n});
    }
}

// ---- cameras: the map-matched orbit, and a free fly camera ---------------------------------------
function mat(pos, r, u, d, aspect, near, far, tan) {
    const P = new Float32Array(16), t = 1 / tan;
    P[0] = t / aspect; P[5] = t; P[10] = (far + near) / (near - far); P[11] = -1; P[14] = 2 * far * near / (near - far);
    const V = [r[0], u[0], -d[0], 0, r[1], u[1], -d[1], 0, r[2], u[2], -d[2], 0, 0, 0, 0, 1], VP = new Float32Array(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += P[k * 4 + j] * V[i * 4 + k]; VP[i * 4 + j] = s; }
    return VP;
}
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function camera(w, h, lift = camLift) {
    const aspect = w / h;
    if (fly) {
        const cp = Math.cos(fly.pitch), d = [Math.sin(fly.yaw) * cp, Math.sin(fly.pitch), -Math.cos(fly.yaw) * cp], r = [Math.cos(fly.yaw), 0, Math.sin(fly.yaw)], u = cross3(r, d);
        const radius = 1000, pos = [fly.x, fly.y, fly.z], far = lodOn() ? Math.max(radius, farBlocks()) : radius, zfar = lodOn() ? far * 1.15 + 300 : radius * 1.6;
        return {pos, r, u, d, tilt: 1, aspect, radius, far, tan: TAN3, near: 0.05, zfar, VP: mat(pos, r, u, d, aspect, 0.05, zfar, TAN3), fly: true};
    }
    const auto = cam.dist >= TILT_START ? 0 : cam.dist <= TILT_FULL ? MAX_TILT : MAX_TILT * (TILT_START - cam.dist) / (TILT_START - TILT_FULL);
    const tilt = Math.min(1.3, auto + cam.tiltBias), sy = Math.sin(cam.yaw), cy = Math.cos(cam.yaw), st = Math.sin(tilt), ct = Math.cos(tilt);
    const f = [sy, 0, -cy], r = [cy, 0, sy], back = [-f[0] * st, ct, -f[2] * st];
    const pos = [cam.x + back[0] * cam.dist, ground + back[1] * cam.dist + lift, cam.z + back[2] * cam.dist];
    // raised over high ground (orbitLift): the eye still looks at the target, from a little more overhead
    let d = back.map(v => -v);
    if (lift > 0) { const t = [cam.x - pos[0], ground - pos[1], cam.z - pos[2]], n = Math.hypot(...t); d = t.map(v => v / n); }
    const u = cross3(r, d);
    const tan = TAN3;   // the 2D map uses the 3D view's field of view too: the same framing in both, no jump at the hand-off
    const halfDiag = cam.dist * tan * Math.hypot(1, aspect);
    const radius = Math.min(2800, Math.max(320, halfDiag * 1.35 + Math.sin(tilt) * cam.dist * 3));
    // with the far view the fog and the far plane move out to its radius (the LOD fills everything up to there)
    const far = lodOn() ? Math.max(radius, farBlocks()) : radius, near = Math.max(0.1, cam.dist * 0.02), zfar = cam.dist + (lodOn() ? far * 1.15 : radius * 1.6) + 400;
    return {pos, r, u, d, tilt, aspect, radius, far, tan, near, zfar, VP: mat(pos, r, u, d, aspect, near, zfar, tan)};
}
/** How far the orbit camera's eye must rise (blocks, 0 if none) to stay clear of the ground under it and around it (#76).
 *  The eye sits back from the target along the view, only cos(tilt) × distance above the target's own height, so at a low
 *  tilt with higher ground behind the target (a hillside) it would be inside the hill, looking out through the backs of its
 *  faces at the unlit caves within. The samples reach past the near plane's corners. */
function orbitLift(W, H) {
    const c = camera(W, H, 0), [ex, ey, ez] = c.pos, R = 2 + cam.dist * 0.03, margin = 3 + cam.dist * 0.04, k = R * 0.7;
    let top = -Infinity;
    for (const [dx, dz] of [[0, 0], [R, 0], [-R, 0], [0, R], [0, -R], [k, k], [-k, k], [k, -k], [-k, -k]]) {
        const h = exact ? exactInfo(ex + dx, ez + dz)?.h : world.sample(ex + dx, ez + dz);
        if (h != null && h > top) top = h;
    }
    return Math.max(0, top + margin - ey);
}
function groundAt(c, px, py, w, h) {
    const nx = (px / w) * 2 - 1, ny = 1 - (py / h) * 2;
    const dir = [0, 1, 2].map(i => c.d[i] + c.r[i] * nx * c.tan * c.aspect + c.u[i] * ny * c.tan);
    if (dir[1] > -1e-4) return null;
    const t = (ground - c.pos[1]) / dir[1];
    return [c.pos[0] + dir[0] * t, c.pos[2] + dir[2] * t];
}
function frustumPlanes(m) { const pl = []; for (const [s, k] of [[1, 0], [-1, 0], [1, 1], [-1, 1], [1, 2], [-1, 2]]) pl.push([m[3] + s * m[k], m[7] + s * m[4 + k], m[11] + s * m[8 + k], m[15] + s * m[12 + k]]); return pl; }
const boxVisible = (pl, x0, y0, z0, x1, y1, z1) => pl.every(p => p[0] * (p[0] > 0 ? x1 : x0) + p[1] * (p[1] > 0 ? y1 : y0) + p[2] * (p[2] > 0 ? z1 : z0) + p[3] >= 0);
function enterFly() {
    wheelZoom = null;
    const [W, H] = sizeOf(), c = camera(W, H);
    fly = {x: c.pos[0], y: c.pos[1], z: c.pos[2], yaw: cam.yaw, pitch: Math.asin(Math.max(-1, Math.min(1, c.d[1]))), speed: 14};
    if (fly.y > ground + 120) { fly.y = ground + 40; fly.pitch = -0.5; }
    mode = '3d'; document.body.classList.add('flying');
}
function exitFly() {
    if (!fly) return;
    cam.x = fly.x; cam.z = fly.z; cam.yaw = fly.yaw; cam.dist = Math.max(40, Math.min(400, fly.y - ground + 60)); cam.tiltBias = 0;
    fly = null; document.body.classList.remove('flying');
    if (document.pointerLockElement) document.exitPointerLock?.();
}

// ---- scheduling --------------------------------------------------------------------------------
const strideFor = d => d < 260 ? 2 : d < 640 ? 4 : d < 1400 ? 8 : 16;
let desiredChunkKeys = [], desiredTileCount = 0, nearTilesReady = false, jobQueue = [], jobEpoch = 0;
/** The far terrain's node picks for camera c (lod-view.js schedule: with a job list every ~60 ms, alone every other frame). */
function lodPick(c, H) {
    const pl = frustumPlanes(c.VP), me = epoch;
    return {c, far: c.far, pxScale: H / (2 * c.tan), target: fly ? [fly.x, fly.z] : [cam.x, cam.z], viewR: fly ? 200 : cam.dist * c.tan * c.aspect, coverR: (opts.radius + 4) * 16, fp: lodFp, epoch: () => epoch,
        covered: (cx, cz) => opts.cover && chunks.has(cx + ',' + cz), visible: (...b) => boxVisible(pl, ...b),
        onDone: (L, nx, nz, d) => { const S = 64 << L; uploads.push({kind: 'lod', L, nx, nz, d, epoch: me, pri: Math.hypot(nx * S + S / 2 - cam.x, nz * S + S / 2 - cam.z) * 0.5}); }};
}
function schedule(c, W, H) {
    // waiting to go into 3D: the far view's jobs (and the exact chunks), not more map — unless the map in view isn't drawn at all
    // yet (a first visit: the hold can last a while, never over a black map)
    const mapBlank = !stats.mapWant || (stats.mapHave ?? 0) + (stats.mapFallback ?? 0) < stats.mapWant;
    // (a link straight into 3D holds from the moment the world generator's data is in, before the block assets: the workers make
    // its chunks, not map detail and structure icons nobody will look at)
    const holding = mode === '2d' && enterAskedAt > 0 && (lodOn() || (!assets && useConductor() && opts.exact));
    const jobs = [], mapOn = fade < 1 && !fly && (!holding || mapBlank);
    // the x-ray slice covers the view (drawMap): none of the map's own tiles for it, no far view for a 3D hand-off and no extra
    // map-only workers, so every worker makes the slice's chunks (the minimap still gets its tiles)
    const slicing = mapOn && !holding && mode === '2d' && sliceOn() && zoomOf(H) >= SLICE_ZOOM;
    mapView = mapOn && !holding && mode === '2d' && !slicing; manageMapPool(mapView);
    if (!slicing) conductor.maxRecs = CONDUCTOR_RECS;
    if (mapOn || (mapLayers.minimap && !holding)) {   // the 2D map's tiles; in 3D and fly only the minimap's
        // the view's level, after two coarser ones (16× and 4× the blocks per pixel): a tile costs the same at any level, so
        // one round of the workers covers the whole view in a few coarse tiles while the detailed ones fill in on top of them
        const fine = mapBpp(W, H), levels = [...new Set([Math.min(MAX_BPP, fine * 16), Math.min(MAX_BPP, fine * 4), fine])];
        // tiles saved by an earlier visit come straight from IndexedDB (no worker, no generator); only the rest become jobs,
        // and only once the game data is in (before it, the workers have no generator to make the exact map with)
        const prefix = savedMapPrefix(), saved = new Map();   // bpp → tile keys to look up in IndexedDB
        const wanted = new Set();
        const want = (bpp, tiles, pri) => { for (const [tx, tz] of tiles) {
            const key = bpp + ',' + tx + ',' + tz;
            wanted.add(key);
            if (mapTiles.has(key) || pendingMap.has(key)) continue;
            if (prefix && !savedTried.has(prefix + key)) { if (!saved.has(bpp)) saved.set(bpp, []); saved.get(bpp).push(key); continue; }
            if (!assets && !genPack) continue;
            const cx = (tx + 0.5) * MAP_TILE * bpp, cz = (tz + 0.5) * MAP_TILE * bpp;
            const me = mapEpoch;
            jobs.push({pri: pri + Math.hypot(cx - cam.x, cz - cam.z) / bpp, key, set: pendingMap, msg: {type: 'biome', tx, tz, bpp, tried: !!prefix},
                done: d => { if (me !== mapEpoch) return d.bitmap.close(); pendingMap.delete(key); if (!stats.mapBuilt) mark('tile1'); mapTiles.set(key, d.bitmap); stats.mapBuilt++; stats.mapMs = (stats.mapMs ?? 0) + (d.ms ?? 0);
                    if (d.ids) mapInfo.set(key, {ids: d.ids, heights: d.heights, hg: d.hg});
                    trimMapTiles(); }});
        } };
        // holding (the map is only the backdrop of "Loading 3D"): the coarse levels only, a few tiles
        if (mapOn && !slicing) (holding ? levels.slice(0, -1) : levels).forEach((bpp, i) => want(bpp, visibleMapTiles(W, H, bpp), -1e7 * (levels.length - i)));
        // after the view: the view's level ahead of a pan (where the view will be in ~0.6 s at the pan's speed), so tiles a pan
        // brings in are mostly made before they show
        if (mapOn && !holding && !slicing) {
            const now = performance.now(), dt = now - pan.t;
            if (dt > 0 && dt < 400) { const k = Math.min(1, dt / 120); pan.vx += ((cam.x - pan.x) / dt - pan.vx) * k; pan.vz += ((cam.z - pan.z) / dt - pan.vz) * k; }
            else pan.vx = pan.vz = 0;
            pan.x = cam.x; pan.z = cam.z; pan.t = now;
            const ax = pan.vx * 600, az = pan.vz * 600;
            if (Math.hypot(ax, az) > MAP_TILE * fine * 0.5) want(fine, visibleMapTiles(W, H, fine, 1, cam.x + ax, cam.z + az), -0.6e7);
        }
        // the minimap: the area around the camera, at the level its pixels need
        if (mapLayers.minimap) { const f = miniFrame(W, H); want(f.bpp, miniTiles(f), -1.6e7); }
        // then, when nothing else is left to do: every coarser level over the view (a tile or two each), so a zoom-out of any
        // depth finds a map already made, and a thin margin around the view at 4x, for panning
        if (mapOn && !holding && !slicing) for (let b = fine * 64; b <= MAX_BPP; b *= 4) want(b, visibleMapTiles(W, H, b), 1e9);
        if (mapOn && !holding && !slicing) want(levels[levels.length - 2] ?? fine, visibleMapTiles(W, H, levels[levels.length - 2] ?? fine, 1.25), 1e9);
        // tiles sent to the workers that have left the view (a pan, a zoom) are called off: nothing offscreen holds up what's on it
        for (const [key, r] of mapSent) if (!wanted.has(key)) { r.pool.cancel(r); mapSent.delete(key); }
        for (const keys of saved.values()) readSavedTiles(prefix, keys);   // a level at a time, the coarsest (fewest tiles) first
    }
    if (fade < 1 && !fly && !holding && exact && !globalThis.__finder) {   // structure starts for the map icons, a block of grid cells per job (finder.js does this when loaded)
        const zc = zoomOf(H), R = Math.hypot(W, H) / 2 / zc;
        for (const st of exactSets) {
            const span = st.spacing * 16, bs = span * STARTS_BLOCK;
            if (span * zc < 46) continue;
            for (let bz = Math.floor((cam.z - R) / bs); bz <= Math.floor((cam.z + R) / bs); bz++) for (let bx = Math.floor((cam.x - R) / bs); bx <= Math.floor((cam.x + R) / bs); bx++) {
                const key = st.id + ',' + bx + ',' + bz;
                if (exactStarts.has(key) || pendingStarts.has(key)) continue;
                const me = mapEpoch;
                jobs.push({pri: -0.9e7 + Math.hypot((bx + 0.5) * bs - cam.x, (bz + 0.5) * bs - cam.z) * zc, key, set: pendingStarts,
                    msg: {type: 'starts', set: st.id, gx: bx * STARTS_BLOCK, gz: bz * STARTS_BLOCK, n: STARTS_BLOCK},
                    done: d => { if (me !== mapEpoch) return; pendingStarts.delete(key); exactStarts.set(key, d.starts);
                        while (exactStarts.size > 4000) exactStarts.delete(exactStarts.keys().next().value); }});
            }
        }
    }
    // finder.js (structures, /locate, biomes): its worker jobs join the ranked list ({pri, key, set, msg, done} like the ones above)
    // (not while the x-ray slice is still being made: its searches hold a worker for seconds each; the icons come after)
    // (from before the block assets are in, when the slice will be made: a search started then would still hold its worker)
    const sliceSoon = mapOn && !holding && mode === '2d' && !!xray && XRAY_ALLOWED && zoomOf(H) >= SLICE_ZOOM;
    if (exact && !holding && !(sliceSoon && (!slicing || (stats.slice?.left ?? 1) > 0))) globalThis.__finder?.jobs(jobs, {cam, fly, epoch, mapOn: fade < 1 && !fly, zc: zoomOf(H), W, H});
    nearTilesReady = !lodOn() || slicing; desiredTileCount = 0;   // with the far view: ready only once its picks for this camera say so (slicing: no far view, no workers kept for it)
    if (lodOn() && !slicing) {   // far terrain: the voxel LOD (lod-view.js)
        if (cam.dist < exitDist() * 1.25 || fly) {
            const t0 = performance.now();
            lod.schedule(jobs, {...lodPick(c, H), low: underground});   // in a cave the far view isn't drawn: its jobs wait for the chunks'
            nearTilesReady = lod.nearReady;
            stats.lodPickMs = (stats.lodPickMs ?? 0) * 0.95 + (performance.now() - t0) * 0.05;
        }
    } else if (exact && !assets && genPack && opts.surface && opts.far > 0 && lodFp !== undefined && (cam.dist < enterDist() * 1.25 || fly)) {
        lod.schedule(jobs, {...lodPick(c, H), far: Math.max(c.radius, farBlocks()), prefetch: Math.max(2, pool.size >> 2)});   // a view opening in 3D: the far terrain's voxels while the game data loads
    } else if (!exact && (cam.dist < ARM || fly) && opts.surface && assets) {   // the approximate world's heightfield tiles
        const R = c.radius, t0x = Math.floor((cam.x - R) / SURF_TILE), t1x = Math.floor((cam.x + R) / SURF_TILE), t0z = Math.floor((cam.z - R) / SURF_TILE), t1z = Math.floor((cam.z + R) / SURF_TILE);
        const nearR = fly ? 200 : cam.dist * c.tan * c.aspect, want = new Set();
        for (let tz = t0z; tz <= t1z; tz++) for (let tx = t0x; tx <= t1x; tx++) {
            const mx = (tx + 0.5) * SURF_TILE, mz = (tz + 0.5) * SURF_TILE, d = Math.max(0, Math.hypot(mx - cam.x, mz - cam.z) - SURF_TILE * 0.7);
            if (d > R) continue;
            const key = tx + ',' + tz, stride = strideFor(d), have = tiles.get(key);
            want.add(key); desiredTileCount++;
            if (d < nearR && !have) nearTilesReady = false;
            if (have?.stride === stride) continue;
            const pkey = key + '@' + stride;
            if (pendingTiles.has(pkey)) continue;
            jobs.push({pri: d * 0.35 - 2e5, key: pkey, set: pendingTiles, msg: {type: 'surface', tx, tz, size: SURF_TILE, stride},
                done: (dd, e) => { stats.tilesBuilt++; if (e !== epoch) return pendingTiles.delete(pkey); uploads.push({kind: 'tile', tx, tz, stride, pkey, d: dd, pri: d * 0.35}); }});
        }
        for (const key of tiles.keys()) if (!want.has(key)) { const t = tiles.get(key); if (Math.hypot((t.tx + 0.5) * SURF_TILE - cam.x, (t.tz + 0.5) * SURF_TILE - cam.z) > R * 1.4 + SURF_TILE) dropTile(key); }
    }
    desiredChunkKeys = []; nearExact = {have: 0, want: 0};
    const conducting = useConductor(), targets = [], targetSeen = new Set();
    // zooming in on the 2D map: the 3D view's chunks around the target are made (and meshed) ahead of the hand-off
    // (not while the map shows the x-ray slice: its chunks go through the store instead, and the 3D view's would trim them away;
    // unless the 3D button was pressed, or the view is waiting to go into 3D: then the slice waits, and 3D opens on its chunks)
    const pregen = conducting && mode === '2d' && !fly && cam.dist < PREGEN_DIST && (auto3dOn() || ask3d) && !(sliceOn() && zoomOf(H) >= SLICE_ZOOM && !holding && !ask3d);
    // the records (proto chunks, decorations) need only the world generator's data with every structure template; the final
    // chunks (the renderer's block ids) wait for the block assets
    const early = conducting && !assets && (genPack?.templates ?? 0) >= 2;
    conductor.allowFinal = !!assets;
    if (((mode === '3d' && (cam.dist < EXACT_DIST || fly)) || pregen) && opts.exact && (assets || early)) {
        const R = opts.radius, cpl = frustumPlanes(c.VP), ccx = Math.floor(cam.x / 16), ccz = Math.floor(cam.z / 16);
        // exact, features: the page's proto-chunk store (conductor.js) makes the final chunks; chunks saved by an earlier visit
        // (IndexedDB) are read back by 'gen' jobs.
        const sv = savedOn();
        const wantFinal = (cx, cz, pri) => {
            const key = cx + ',' + cz;
            if (edgeStore.has(key)) return true;
            // the visitor's save (save-blocks.js): its finished chunks instead of generated ones, decoded by a worker
            if (sv) {
                const st = sv.state(DIMENSION, cx, cz);
                if (st === sv.WAIT) return false;
                if (st === sv.SAVED) { if (assets) wantSaved(jobs, sv, cx, cz, pri - 6e5, true); return false; }
            }
            if (!conducting) { wantGen(jobs, cx, cz, pri); return false; }
            if (!assets) { if (!idbHas(key) && conductor.owns(key) && !targetSeen.has(key)) { targetSeen.add(key); targets.push({cx, cz, pri, key}); } return false; }   // (saved chunks: once the assets are in)
            const saved = idbHas(key);   // null: the saved keys aren't read yet (then made here: never waiting on IndexedDB)
            if (saved || !conductor.owns(key)) wantGen(jobs, cx, cz, pri);
            else if (!targetSeen.has(key)) { targetSeen.add(key); targets.push({cx, cz, pri, key}); }
            return false;
        };
        for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
            if (dx * dx + dz * dz > R * R) continue;
            const cx = ccx + dx, cz = ccz + dz, key = cx + ',' + cz;
            desiredChunkKeys.push(key);
            const cur = chunks.get(key);
            if (Math.hypot(cx * 16 + 8 - cam.x, cz * 16 + 8 - cam.z) < NEAR_BLOCKS) { nearExact.want++; if (cur && !cur.terrain) nearExact.have++; }
            // a chunk meshed with stand-ins for neighbours outside the view (their own edge): again once those are made
            if ((cur && !cur.terrain && !(cur.standIn && cur.standIn.every(k => edgeStore.has(k)))) || pendingChunks.has(key)) continue;
            // nearest first; in fly mode, what's in front of the camera before what's behind it; then what's in the view
            let d = Math.hypot(cx * 16 + 8 - cam.x, cz * 16 + 8 - cam.z);
            if (fly) { const ahead = ((cx * 16 + 8 - fly.x) * c.d[0] + (cz * 16 + 8 - fly.z) * c.d[2]) / Math.max(1, d); d *= ahead < -0.2 ? 1.6 : 1; }
            else if (!boxVisible(cpl, cx * 16 - c.pos[0], -64 - c.pos[1], cz * 16 - c.pos[2], cx * 16 + 16 - c.pos[0], 200 - c.pos[1], cz * 16 + 16 - c.pos[2])) d = d * 1.5 + 48;
            // progressive 3D: the chunk's terrain stage first (noise, surface, caves: ~1/8 of the work of a decorated chunk),
            // shown until the final chunk (features, structures) replaces it
            if (exact && FEATURES && !conducting && !cur && !pendingTerrain.has(key) && !terrainSkip.has(key) && !edgeStore.has(key)) {
                // spread over every worker by 2x2-chunk blocks (no shared state to reuse: the regions of the feature stage would
                // leave workers idle), neighbours mostly on the same worker (its terrain chunks pad the mesh)
                const owner = ((Math.imul(cx >> 1, 73856093) ^ Math.imul(cz >> 1, 19349663)) >>> 0) % pool.size;
                jobs.push({pri: d - 1e5, key, set: pendingTerrain, prefer: () => owner, msg: {type: 'terrain', cx, cz, prefer: owner},
                    done: (dd, e) => { pendingTerrain.delete(key); if (e !== epoch) return; if (dd.skip) { terrainSkip.add(key); return; }
                        stats.terrainBuilt = (stats.terrainBuilt ?? 0) + 1; (stats.terrainMs ??= []).push([dd.genMs, dd.meshMs]); uploads.push({kind: 'chunk', terrain: true, cx, cz, d: dd, pri: d}); }});
            }
            // exact, two phases: 'gen' jobs make chunks (each once, by region owner) and report their edge strips; the
            // mesh job waits until the chunk and its 8 neighbours are made, then runs on the worker holding the chunk
            // with the conductor, neighbours outside the view aren't made for the mesh's border: the chunk's own edge stands in
            // there (a sixth less work for a view: two fewer rings of proto chunks and one of decorations)
            const standIn = [];
            if (exact) {
                let ready = wantFinal(cx, cz, d);
                for (const [dx, dz] of NB_OFFSETS) {
                    const nk = (cx + dx) + ',' + (cz + dz);
                    if (conducting && (dx + cx - ccx) ** 2 + (dz + cz - ccz) ** 2 > R * R) { if (!edgeStore.has(nk)) standIn.push(nk); continue; }
                    if (!wantFinal(cx + dx, cz + dz, d + 8)) ready = false;
                }
                if (!ready) continue;
            }
            const owner = exact ? edgeStore.get(key).worker : -1;
            // the meshes of finished chunks before anything else (they are what the view and its hand-off wait for)
            jobs.push({pri: conducting ? d - 6e5 : d, key, set: pendingChunks, prefer: exact ? () => owner : null, strict: conducting, msg: {type: 'chunk', cx, cz, prefer: owner, ownEdges: conducting, ...showcaseMsg()},
                done: (dd, e) => { if (e !== epoch) return pendingChunks.delete(key);
                    storeEdges(dd); if (dd.counters) stats.exactCounters[dd.worker] = dd.counters;
                    stats.chunksBuilt++; stats.recent.push([dd.genMs, dd.meshMs]); if (stats.recent.length > 60) stats.recent.shift(); stats.done.push(performance.now());
                    uploads.push({kind: 'chunk', cx, cz, d: dd, pri: d, standIn: standIn.length ? standIn : null}); }});
        }
        // second light pass: chunks whose edges see brighter light from a neighbour, rebuilt with that light seeded in
        const desiredSet = new Set(desiredChunkKeys);
        // a strict order over chunks (distance from the camera, then x, then z): which of two wanted neighbours goes first
        const relightRank = (x, z) => Math.hypot(x * 16 + 8 - cam.x, z * 16 + 8 - cam.z) + (x & 1023) * 1e-7 + (z & 1023) * 1e-10;
        for (const key of relightWanted) {
            if (!hasFinal(key)) { relightWanted.delete(key); continue; }
            if (pendingRelight.has(key)) continue;
            // coalesce: wait until every wanted neighbour is on the GPU, then relight once with all their edge light
            // and while a neighbour's own relight is running, or wanted and nearer the camera (it goes first): its new light would
            // only ask for this one again. Nearest first, a ring at a time, most chunks are lit again once. (The nearest wanted
            // chunk never waits for another wanted one, so it always goes.)
            { const [kx, kz] = key.split(',').map(Number), rank = relightRank(kx, kz); let waiting = false;
              for (const [dx, dz] of NB_OFFSETS) { const nk = (kx + dx) + ',' + (kz + dz);
                  if ((!hasFinal(nk) && desiredSet.has(nk)) || pendingRelight.has(nk) || (relightWanted.has(nk) && relightRank(kx + dx, kz + dz) < rank)) { waiting = true; break; } }
              if (waiting) continue; }
            const ch = chunks.get(key), cx = ch.cx, cz = ch.cz, d = Math.hypot(cx * 16 + 8 - cam.x, cz * 16 + 8 - cam.z) + 24;
            jobs.push({pri: d, key, set: pendingRelight, prefer: () => chunks.get(key)?.worker ?? -1, msg: () => {
                relightWanted.delete(key);
                const sd = relightSeeds(cx, cz, chunkAt);
                return sd && {type: 'chunk', cx, cz, prefer: chunks.get(key)?.worker ?? -1, ownEdges: useConductor(), ...sd, ...showcaseMsg()};
            }, done: (dd, e) => { if (e !== epoch) return pendingRelight.delete(key); storeEdges(dd); stats.relitCached += dd.cached ? 1 : 0; stats.relitMs.push(dd.genMs + dd.meshMs); if (stats.relitMs.length > 60) stats.relitMs.shift(); uploads.push({kind: 'chunk', relit: true, cx, cz, d: dd, pri: d}); }});
        }
        // x-ray switched: every final chunk meshed again in the new mode (its seeds as its last build, so the same light), kept
        // on screen until its new mesh replaces it; nearest first, ahead of new chunks
        const xk = xray?.key ?? '';
        let xrayLeft = 0;
        for (const [key, ch] of chunks) {
            if (ch.terrain || ch.xk === xk) continue;
            xrayLeft++;
            if (pendingRelight.has(key) || pendingChunks.has(key)) continue;
            const cx = ch.cx, cz = ch.cz, d = Math.hypot(cx * 16 + 8 - cam.x, cz * 16 + 8 - cam.z);
            jobs.push({pri: d - 7e5, key, set: pendingRelight, prefer: () => chunks.get(key)?.worker ?? -1, msg: () => {
                const c2 = chunks.get(key); if (!c2 || c2.terrain || c2.xk === (xray?.key ?? '')) return null;
                return {type: 'chunk', cx, cz, prefer: c2.worker ?? -1, ownEdges: useConductor(), ...relightSeeds(cx, cz, chunkAt, true), ...showcaseMsg()};
            }, done: (dd, e) => { if (e !== epoch) return pendingRelight.delete(key); storeEdges(dd); uploads.push({kind: 'chunk', relit: true, cx, cz, d: dd, pri: d - 7e5}); }});
        }
        stats.xrayLeft = xrayLeft;
        if (xrayRun.t0 && !xrayLeft) { xrayRun.ms = performance.now() - xrayRun.t0; xrayRun.t0 = 0; console.info(`x-ray: ${xrayRun.total} chunks remeshed in ${Math.round(xrayRun.ms)} ms`); }
        if (conducting) {
            targets.sort((a, b) => a.pri - b.pri); conductor.want(targets, k => edgeStore.has(k)); conductor.trim(ccx, ccz, R + 6);
            // the chunks within NEAR_BLOCKS (what the hand-off into 3D waits for) and the ring their meshes need go first
            const nk = new Set(), nr = Math.ceil(NEAR_BLOCKS / 16) + 1;
            for (let dz = -nr; dz <= nr; dz++) for (let dx = -nr; dx <= nr; dx++) {
                const cx = ccx + dx, cz = ccz + dz;
                if (Math.hypot(cx * 16 + 8 - cam.x, cz * 16 + 8 - cam.z) < NEAR_BLOCKS + 24) nk.add(cx + ',' + cz);
            }
            conductor.nearKeys = nk;
        }
        const ccx2 = cam.x / 16, ccz2 = cam.z / 16, keep = (R + 3) * (R + 3);
        for (const [key, ch] of chunks) if ((ch.cx + 0.5 - ccx2) ** 2 + (ch.cz + 0.5 - ccz2) ** 2 > keep) dropChunk(key);
        // far edge strips are dropped, and the conductor forgets it finished those chunks (one it still counted as finished,
        // with nothing left to draw it from, was never made again: a view panned back over it stopped loading)
        if (edgeStore.size > 1.3 * Math.PI * (R + 3) ** 2) for (const [key, ed] of edgeStore) if ((ed.cx + 0.5 - ccx2) ** 2 + (ed.cz + 0.5 - ccz2) ** 2 > (R + 4) ** 2) { edgeStore.delete(key); conductor.finalised.delete(key); }
    }
    // the save's chunks on the 2D map: the ones in view decoded (their top blocks), nearest the middle first, zoomed in enough
    // to see them (64 blocks a sample or finer)
    const svm = savedOn();
    if (svm && assets && mapOn && !holding && mapBpp(W, H) <= 64) {
        const R = Math.hypot(W, H) / 2 / zoomOf(H);
        for (const [cx, cz, d] of svm.mapWants(DIMENSION, cam.x - R, cam.z - R, cam.x + R, cam.z + R, 160))
            if (svm.state(DIMENSION, cx, cz) === svm.SAVED && !svm.full(DIMENSION, cx, cz)) wantSaved(jobs, svm, cx, cz, -1e6 + d, false);
    }
    // x-ray on the 2D map: the chunks in view cut at the slice's heights (xray-map.js), zoomed in far enough
    stats.slice = null;
    if (sliceOn() && mapOn && !holding && mode === '2d') {
        xrayMap.setKey(sliceKey(), xray.mode === 'caves');
        const zc = zoomOf(H), R = Math.min(SLICE_R, Math.hypot(W, H) / 2 / zc);
        if (zc >= SLICE_ZOOM) {
            const list = xrayMap.wants(cam.x, cam.z, R, 2500, pendingSlice);
            // the final chunks: through the page's proto-chunk store (conductor.js), as the 3D view makes them: every proto chunk
            // and decoration once, on whichever worker is free, nearest the middle first; then a 'slice' job on the worker that
            // finished the chunk (it still has it). Chunks saved by an earlier visit are read back by the 'slice' job itself.
            // (a centre-out circle keeps ~3 rows of records along its edge: ~1,000 for a big view, 200 MB, so only with the memory
            // for it; else each chunk is made on its region's worker, as before)
            const cond = useConductor() && !!assets && SLICE_RECS > 0;
            if (cond) conductor.maxRecs = SLICE_RECS;
            for (const [cx, cz, d] of list) {
                const key = cx + ',' + cz, e = cond ? edgeStore.get(key) : null;
                if (e) wantSlice(jobs, cx, cz, -1e6 + d, e.worker);
                else if (cond && !idbHas(key) && conductor.owns(key)) targets.push({cx, cz, pri: d, key});
                else wantSlice(jobs, cx, cz, -1e6 + d);
            }
            if (cond && targets.length) {
                conductor.allowFinal = true; conductor.nearKeys = null;
                // the jigsaw starts every proto chunk of the circle will read, asked for up front (nearest first), so idle
                // workers make them ahead of the proto chunks instead of one block at a time at the front
                jstartsSync();
                if ((genPack?.templates ?? 0) >= 2) for (const t of targets) jstartsReady(t.cx, t.cz);
                conductor.want(targets, k => edgeStore.has(k) || xrayMap.cols.has(k));
                conductor.trim(Math.floor(cam.x / 16), Math.floor(cam.z / 16), Math.ceil(R / 16) + 6);
                if (conductor.recs.size > conductor.maxRecs / 2) conductor.trimUnneeded();   // (the circle's outside edge)
            } else if (cond && conductor.recs.size) { conductor.want([], () => false); conductor.trimUnneeded(); }   // all cut: the records go
            stats.slice = {want: list.total, left: list.missing, cut: R < Math.hypot(W, H) / 2 / zc};
        } else stats.slice = {want: 0, left: 0, zoomIn: true};
        xrayMap.trim(cam.x, cam.z); xrayMap.trimCols(cam.x, cam.z, R);
    }
    if (!targets.length) conductor.want([], () => false);   // nothing wanted: no new conductor jobs (its records stay until trimmed)
    // waiting to open the 3D view: map tiles still queued in the workers are called off (they'd hold up the conductor's jobs)
    if (holding && !mapBlank && targets.length) for (const [key, r] of mapSent) { r.pool.cancel(r); mapSent.delete(key); pendingMap.delete(key); }
    cancelStale();
    if (opts.nearest) jobs.sort((a, b) => a.pri - b.pri);
    else for (let i = jobs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [jobs[i], jobs[j]] = [jobs[j], jobs[i]]; }
    stats.queued = jobs.length; jobQueue = jobs; jobEpoch = epoch;
    pump();
}
/** Started chunk jobs (gen, mesh, terrain stage) whose chunk is no longer wanted: beyond the render radius (plus the ring of
 *  neighbours a mesh job needs), or no chunks wanted at all (the 2D map). They stop at their next stage. */
function cancelStale() {
    if (!pool || pool.inline || !pool.running.size) return;
    const want = desiredChunkKeys.length > 0, ccx = Math.floor(cam.x / 16), ccz = Math.floor(cam.z / 16), R = opts.radius + 2;
    for (const [id, j] of pool.running) {
        if (j.type === 'lod' || j.type === 'biome' || j.cancel || exportJobs.has(id)) continue;   // the far view's nodes: only the epoch stops them (lod-view.js picks them); map tiles: the map's own calls; exportJobs: active .glb export
        if (!want || (j.cx - ccx) ** 2 + (j.cz - ccz) ** 2 > R * R) pool.cancel(id);
    }
}
// exact with features: the shared proto-chunk store and its jobs (conductor.js), on any free worker
const CONDUCTOR_RECS = phoneLike ? 300 : 480, SLICE_RECS = !phoneLike && !params.has('slicegen') && (navigator.deviceMemory ?? 4) >= 8 ? 1200 : 0;   // (#slicegen: the old way, for comparisons)
const conductor = new Conductor({maxRecs: CONDUCTOR_RECS});   // ~200 KB each; a view keeps ~260 once made (the x-ray map: up to SLICE_RECS)
// #fixedorder: decorations in a fixed order for the view (conductor.js fixedOrder), so a link's blocks come out the same on
// every load where neighbouring chunks' features overlap (tools/readme-shots.mjs: the README's lush cave)
conductor.fixedOrder = params.has('fixedorder');
let conductorGen = 0;
const PREGEN_DIST = 1800;      // the map zoomed in closer than this: the 3D view's chunks are made ahead of the hand-off
// the hand-off into 3D waits for every final chunk this close to the target (centres): the ones the view centres on; the rest
// come in nearest first, each dissolving in over the far view (draw3D chunkHide)
const NEAR_BLOCKS = 3.5 * 16;
let nearExact = {have: 0, want: 0}, exactInAt = 0, lodReserve = 0;
const LENT_TYPES = new Set(['proto', 'deco', 'final']);
// (not waiting for the workers to have started: the entry gate and the hand-off distance must not change when they do)
const useConductor = () => exact && FEATURES && !!pool && !pool.inline && !!pool.reg;
// finished chunks an earlier visit saved (IndexedDB): read back by 'gen' jobs instead of being made again
let idbPrefix = null, idbKnown = null;
let idbPack = null, idbSeed = null, idbDim = null, idbId = null;
/** A chunk the workers just finished (and saved): known as saved from now on, so a view that comes back to it reads it back
 *  (the saved keys are read once per world; without this, chunks made since were made again). */
function savedNow(cx, cz) { if (PERSIST && idbKnown && idbPrefix) idbKnown.add(idbPrefix + cx + ',' + cz); }
function idbHas(key) {
    if (!PERSIST) return false;
    if (idbPack !== genPack || idbSeed !== seed || idbDim !== DIMENSION + netherCut) { idbPack = genPack; idbSeed = seed; idbDim = DIMENSION + netherCut; idbId = generatorId(genPack, seed, FEATURES, STRUCTURES, dimKey(DIMENSION, netherCut)); }
    const p = idbId;
    if (p !== idbPrefix) { idbPrefix = p; idbKnown = null; cacheKeys(p).then(s => { if (idbPrefix === p) idbKnown = s; }); }
    return idbKnown ? idbKnown.has(p + key) : null;
}
// jigsaw structure starts (villages, outposts, ancient cities, trail ruins, trial chambers, camps): every proto chunk reads
// the starts within 8 chunks, and laying out a village (its pieces fitted to the terrain) was half of what the workers did
// while the 3D view opened, made again by every worker its chunks reached. Now one worker makes each 8x8-chunk block's
// starts and every worker is handed them (exact.js addSharedStarts) before a proto chunk that reads them is sent.
const JSTARTS_N = 8;
const jstarts = {key: null, done: new Set(), asked: new Set(), want: new Map(), gen: 0};
const jstartsKeyNow = () => `${seed}|${DIMENSION}|${netherCut}|${genPack?.templates ?? 0}`;
function jstartsSync() {
    const key = jstartsKeyNow();
    if (jstarts.key === key && jstarts.pool === pool && jstarts.pack === genPack) return;
    jstarts.key = key; jstarts.pool = pool; jstarts.pack = genPack; jstarts.gen++; jstarts.done.clear(); jstarts.asked.clear(); jstarts.want.clear();
    pool.broadcast({type: 'sstarts', key: startsKeyOf(seed, DIMENSION), list: null});   // (a new world: the old lists are dropped)
}
/** Whether the jigsaw starts a proto chunk at (cx, cz) reads are handed round; if not, they're asked for (nearest first). */
function jstartsReady(cx, cz) {
    let ok = true;
    for (let bz = (cz - 8) >> 3; bz <= (cz + 8) >> 3; bz++) for (let bx = (cx - 8) >> 3; bx <= (cx + 8) >> 3; bx++) {
        const k = bx + ',' + bz;
        if (jstarts.done.has(k)) continue;
        ok = false;
        if (!jstarts.asked.has(k) && !jstarts.want.has(k)) jstarts.want.set(k, [bx, bz]);
    }
    return ok;
}
function jstartsSend(reserve) {
    for (const [k, [bx, bz]] of jstarts.want) {
        const wi = pool.lentWorker(pool.size - reserve); if (wi < 0) return;
        const g = jstarts.gen, key = startsKeyOf(seed, DIMENSION);
        const sent = pool.run({type: 'jstarts', x0: bx * JSTARTS_N, z0: bz * JSTARTS_N, n: JSTARTS_N, prefer: wi}, d => {
            if (g !== jstarts.gen) return;
            jstarts.asked.delete(k);
            if (d.failed && d.cancelled) return;   // (asked again)
            if (d.list?.length) pool.broadcast({type: 'sstarts', key, list: d.list});   // before any job that reads them
            jstarts.done.add(k);   // (a failed block too: then each worker makes those starts itself, as before)
        });
        if (!sent) return;
        jstarts.want.delete(k); jstarts.asked.add(k);
    }
}
/** Hand the conductor's next jobs to free workers (their records transferred, not copied). */
function conduct() {
    if (!useConductor()) return;
    jstartsSync();
    conductor.protoReady = (genPack?.templates ?? 0) >= 2 ? jstartsReady : null;
    const spare = mode === '3d' && jobQueue.length && pool.size > 2 ? 2 : 0;
    // the far view around the target is part of what the 3D view opens on: while it's missing it has workers of its own
    // (the last ones), so it comes in alongside the exact chunks instead of after them
    // (half the pool once the exact chunks the view opens on are in: then the far view is all it waits for)
    const reserve = lodReserve = lodOn() && !nearTilesReady && !fly && pool.size >= 4
        ? (nearExact.want > 0 && nearExact.have >= nearExact.want ? pool.size >> 1 : pool.size >= 8 ? 2 : 1) : 0;
    jstartsSend(reserve);
    while (pool.inflight < pool.size * 2 - spare) {
        // an idle worker takes it (the conductor prefers a job of that worker's own regions)
        const wi = pool.lentWorker(pool.size - reserve); if (wi < 0) return;
        const j = conductor.next(wi, pool.size); if (!j) return;
        const g = conductorGen, transfer = j.recs.flatMap(r => [r.blocks.buffer, r.hm.buffer]);
        if (!stats.conducted++) mark('cond1');
        const sent = pool.run({type: j.type, cx: j.cx, cz: j.cz, recs: j.recs, bio: j.bio, prefer: wi}, d => {
            if (g !== conductorGen) return;
            conductor.done(j, d);
            if (d.counters) stats.exactCounters[d.worker] = d.counters;
            if (j.type === 'final' && !d.failed && !d.lentError) { if (!stats.condFinals++) mark('condFinal1'); savedNow(j.cx, j.cz); storeEdges(d); stats.genMs.push(d.genMs); if (stats.genMs.length > 60) stats.genMs.shift(); }
        }, transfer);
        if (!sent) { conductor.unlend(j); return; }   // (canRun said yes: not expected)
    }
}
// exact: 'gen' jobs go to the worker owning their 4x4-chunk region; mesh jobs to the worker that made the chunk (its
// cache holds it) and carry the neighbours' edge strips, so every chunk is generated once (the border costs no extra).
function wantGen(jobs, cx, cz, pri) {
    const key = cx + ',' + cz;
    if (pendingGen.has(key) || jobs.genSeen?.has(key)) return;
    (jobs.genSeen ??= new Set()).add(key);
    const owner = ownerOf(cx, cz);
    jobs.push({pri, key, set: pendingGen, prefer: () => owner, msg: {type: 'gen', cx, cz, prefer: owner},
        done: (dd, e) => { pendingGen.delete(key); if (e !== epoch) return; if (!dd.failed) savedNow(cx, cz); storeEdges(dd); if (dd.counters) stats.exactCounters[dd.worker] = dd.counters;
            stats.genMs.push(dd.genMs); if (stats.genMs.length > 60) stats.genMs.shift(); }});
}
// regions of 4x4 chunks (8x8 with features: a decorated chunk needs its 5x5 neighbourhood of proto chunks, so bigger
// regions share more of them on one worker — 2.25 instead of 4 proto chunks generated per final chunk)
const REGION_SHIFT = FEATURES ? 3 : 2;
function ownerOf(cx, cz) { return ((Math.imul(cx >> REGION_SHIFT, 73856093) ^ Math.imul(cz >> REGION_SHIFT, 19349663)) >>> 0) % pool.size; }
/** A 'slice' job (x-ray on the 2D map): a worker makes the final chunk (or reads it back) and sends its columns (any height
 *  cuts from them). Only on the worker owning the chunk's region (strict), like 'gen' jobs: neighbours share their proto
 *  chunks and decorations there (sent to any idle worker instead, each would make the 5 x 5 chunks round it on its own). */
function wantSlice(jobs, cx, cz, pri, worker = -1) {
    const k = xrayMap.key, key = k + '|' + cx + ',' + cz, ck = cx + ',' + cz;
    if (pendingSlice.has(key)) return;
    const fin = worker >= 0, owner = fin ? worker : ownerOf(cx, cz);   // fin: the conductor finished it on that worker
    jobs.push({pri, key, set: pendingSlice, prefer: () => owner, strict: true, msg: {type: 'slice', cx, cz, xray, prefer: owner, fin},
        done: d => {
            pendingSlice.delete(key); if (d.made) savedNow(cx, cz); xrayMap.put(k, cx, cz, d.cols);
            stats.sliceMs = (stats.sliceMs ?? 0) + (d.genMs ?? 0); stats.slices = (stats.slices ?? 0) + 1;
            // its edge strips aren't kept for the map (~50 KB a chunk); the conductor forgets it finished it, so a 3D view
            // later reads it back from IndexedDB ('gen') instead of waiting on a chunk the store thinks it has
            if (fin && mode === '2d' && d.cols) { edgeStore.delete(ck); conductor.finalised.delete(ck); }
        }});
}
function storeEdges(dd) {
    if (!dd.edges) return;
    const sv = savedOn();
    for (const e of dd.edges) {
        const key = e.cx + ',' + e.cz;
        // a generated chunk where the save has one (or may: its region's header isn't read yet) isn't kept; the conductor
        // forgets it made it, so it's made again if the save's turns out unfinished
        if (sv && !e.saved && sv.state(DIMENSION, e.cx, e.cz) !== sv.NONE) { conductor.finalised.delete(key); continue; }
        e.worker = dd.worker; edgeStore.set(key, e);
    }
}
// ---- the visitor's own save (save-blocks.js via save-open.js, "Show my world's blocks") -------------------------------------
/** The save whose blocks are shown over this world (its seed, the exact generator, a dimension it has), or null. */
const savedOn = () => saveBlocks && exact && saveBlocks.seed === seed && saveBlocks.has(DIMENSION) ? saveBlocks : null;
/** A 'saved' job: a worker decodes one of the save's chunks; adopt (3D): it becomes that worker's final chunk, its edges come
 *  back like a generated one's. Else (the map) only its top blocks' colours. */
function wantSaved(jobs, sv, cx, cz, pri, adopt) {
    const key = (adopt ? 'a' : 'm') + cx + ',' + cz;
    if (pendingSaved.has(key) || (jobs.savedSeen ??= new Set()).has(key)) return;
    const chunk = sv.payload(DIMENSION, cx, cz); if (!chunk) return;
    jobs.savedSeen.add(key);
    const dim = DIMENSION, g = saveGen;
    jobs.push({pri, key, set: pendingSaved, msg: {type: 'saved', cx, cz, chunk, adopt},
        done: (dd, e) => {
            pendingSaved.delete(key);
            if (g !== saveGen || sv !== saveBlocks) return;
            sv.result(dim, cx, cz, dd.full, dd.rgba);
            if (adopt && dd.full && e === epoch && dim === DIMENSION) storeEdges(dd);
        }});
}
/** The save's blocks on (a SaveBlocks) or off (null): the 3D chunks are made again (the map's tiles stay; the save's chunks
 *  are drawn over them). */
function setSaveBlocks(sb) {
    if (sb === saveBlocks) return;
    saveBlocks = sb; saveGen++;
    [...chunks.keys()].forEach(dropChunk); pendingChunks.clear(); pendingRelight.clear(); relightWanted.clear(); pendingSaved.clear();
    for (let i = uploads.length; i--;) if (uploads[i].kind === 'chunk') uploads.splice(i, 1);
    epoch++; pool?.setEpoch(epoch);
    if (exact) { for (const k of edgeStore.keys()) conductor.finalised.delete(k); edgeStore.clear(); pool?.broadcast({type: 'saved-clear'}); }
}
function neighbourEdges(cx, cz) {
    return NB_OFFSETS.map(([dx, dz], k) => { const e = edgeStore.get((cx + dx) + ',' + (cz + dz)); return e ? {L: e.L, s: e.sides[NB_SIDE[k]]} : null; });
}
/** Exact mode, main thread: biome id and surface height at a block column, from what the workers already made (the finest
 *  far-terrain node there, then the finest 2D map tile). null if none covers it. */
function exactInfo(x, z) {
    const li = lod.info(x, z);
    if (li) return li;
    const t = tiles.get(Math.floor(x / SURF_TILE) + ',' + Math.floor(z / SURF_TILE));
    if (t?.hgrid) {
        const i = Math.min(t.n - 1, Math.max(0, Math.round((x - t.tx * SURF_TILE) / t.stride))), j = Math.min(t.n - 1, Math.max(0, Math.round((z - t.tz * SURF_TILE) / t.stride)));
        return {b: t.bgrid[j * t.n + i], h: t.hgrid[j * t.n + i]};
    }
    for (let bpp = 4; bpp <= MAX_BPP; bpp *= 4) {
        const span = MAP_TILE * bpp, tx = Math.floor(x / span), tz = Math.floor(z / span), m = mapInfo.get(bpp + ',' + tx + ',' + tz);
        if (!m) continue;
        const i = Math.min(MAP_TILE - 1, Math.floor((x - tx * span) / bpp)), j = Math.min(MAP_TILE - 1, Math.floor((z - tz * span) / bpp));
        const fx = Math.min(m.hg - 1.001, i / 8), fz = Math.min(m.hg - 1.001, j / 8), a = Math.floor(fx), b = Math.floor(fz), u = fx - a, w = fz - b, H = m.heights, g = m.hg;
        return {b: m.ids[j * MAP_TILE + i], h: (H[b * g + a] * (1 - u) + H[b * g + a + 1] * u) * (1 - w) + (H[(b + 1) * g + a] * (1 - u) + H[(b + 1) * g + a + 1] * u) * w};
    }
    return null;
}
const mapSent = new Map();   // map tile key → the job sent for it ({w, id, pool} from Pool.run), until it's answered
/** Refill the pool from this frame's ranked list; also called the moment any worker finishes. */
function pump() {
    const e = jobEpoch;
    // the conductor's jobs come after the 2D map's tiles and the meshes (pri < -5e5), before everything else (the far view's
    // nodes: once in 3D they keep one worker of their own, so the distance fills in alongside)
    let conducted = false;
    // while the conductor has chunks to make, everything after it (the far view's nodes) gets at most two idle workers: a long
    // job ahead of a conductor job would hold its records, and the far view still comes up around the exact chunks
    const busyConductor = useConductor() && conductor.targets.length > 0, others = busyConductor ? Math.max(2, lodReserve) : Infinity;
    for (let k = 0; k < jobQueue.length;) {
        if (pool.inflight >= pool.size * 2 && !(jobQueue[k].set === pendingMap && mapView && mapPool?.canRun())) break;   // map tiles: the map-only workers too
        const job = jobQueue[k];
        if (!conducted && job.pri > -5e5) { conducted = true; conduct(); continue; }
        let idle = -1;
        if (conducted && job.pri > -5e5 && busyConductor) {
            if (pool.inflight - pool.workers.reduce((s, w) => s + w.lent, 0) >= others) break;
            idle = pool.workers.findIndex(w => w.busy === 0 && !w.setupWait);   // and only on an idle worker
            if (idle < 0) break;
        }
        if (e !== epoch || job.set.has(job.key)) { jobQueue.splice(k, 1); continue; }
        // a relight waits for the worker that has the chunk's volume cached (it skips regenerating it), unless nothing else is left
        if (job.prefer && !pool.inline && idle < 0) { const w = pool.workers[job.prefer()]; if (w && (w.busy >= 2 || w.setupWait) && (job.strict || k < jobQueue.length - 1)) { k++; continue; } }
        let msg = typeof job.msg === 'function' ? job.msg() : job.msg;
        if (!msg) { jobQueue.splice(k, 1); continue; }
        if (exact && msg.type === 'chunk') {
            msg = {...msg, nb: neighbourEdges(msg.cx, msg.cz)};
            // one of the save's chunks: the worker meshes the save's (its bytes go along, in case that worker no longer has it)
            const sv = savedOn();
            if (sv?.full(DIMENSION, msg.cx, msg.cz)) { msg.savedKey = true; msg.saved = sv.payload(DIMENSION, msg.cx, msg.cz) ?? (sv.state(DIMENSION, msg.cx, msg.cz), null); }
        }
        // a first build takes the light its loaded neighbours already give its edges (world.js firstSeeds): no relight for them
        if (msg.type === 'chunk' && !msg.seeds && !params.has('norelight') && !params.has('nofirstseeds')) { const sd = firstSeeds(msg.cx, msg.cz, chunkAt); if (sd) msg = {...msg, ...sd, first: true}; }
        if ((msg.type === 'chunk' || msg.type === 'terrain') && DIMENSION === 'overworld' && !params.has('nocaves')) msg = {...msg, caves: true};   // cave faces apart (draw3D caveView)
        if ((msg.type === 'chunk' || msg.type === 'terrain') && xray) msg = {...msg, xray};
        if (idle >= 0) msg = {...msg, prefer: idle};
        // (an answer forgets its own record only: after clearAll the same tile may have been sent again)
        let sent = null;
        sent = (job.set === pendingMap ? runMapJob : (m, cb) => pool.run(m, cb))(msg, d => { if (job.set === pendingMap && mapSent.get(job.key) === sent) mapSent.delete(job.key); return d.failed ? (job.set.delete(job.key), job.failed?.()) : job.done(d, e); });
        if (sent && job.set === pendingMap) mapSent.set(job.key, sent);
        if (!sent) {
            if (msg.type === 'find') { k++; continue; }   // its workers are full; the two kept free can take what follows
            if (typeof job.msg === 'function') relightWanted.add(job.key); break;
        }
        job.set.add(job.key); jobQueue.splice(k, 1); job.sent?.();
    }
    conduct();
}

// ---- 2D map (with structure icons) -----------------------------------------------------------------
const zoomOf = H => H / (2 * cam.dist * TAN3);
// The map's levels are 4, 16, 64… blocks a sample (4: one sample per quart, the biomes' own resolution). The view's level is
// the coarsest whose samples are at most ~3 CSS pixels across (the device's pixel ratio doesn't matter: a sample is a point
// sample either way, drawn crisp as a block of pixels), so a sample covers 0.75-3 CSS pixels; coarser only if the view
// would need more than ~900 tiles (very large screens). Zoomed right in, 4 blocks a sample are drawn larger.
const SAMPLE_PX = 3;
function mapBpp(W, H) {
    const z = zoomOf(H);
    let b = 4; while (b * 4 <= MAX_BPP && b * 4 * z <= SAMPLE_PX) b *= 4;
    while (b < MAX_BPP && (W / (z * b * MAP_TILE) + 1) * (H / (z * b * MAP_TILE) + 1) > 900) b *= 4;
    return Math.min(MAX_BPP, b);
}
/** The map tiles under the screen: the screen rectangle turned by the view's yaw, its bounding box in the world (not the circle
 *  around it: at yaw 0 that is a third of the tiles, and they are what a first map waits for). */
function visibleMapTiles(W, H, bpp, grow = 1, cx = cam.x, cz = cam.z) {   // cx, cz: another centre (the pan prefetch)
    const zc = zoomOf(H) / grow, c = Math.abs(Math.cos(cam.yaw)), s = Math.abs(Math.sin(cam.yaw));
    const RX = (W * c + H * s) / 2 / zc, RZ = (W * s + H * c) / 2 / zc, span = MAP_TILE * bpp, out = [];
    for (let tz = Math.floor((cz - RZ) / span); tz <= Math.floor((cz + RZ) / span); tz++)
        for (let tx = Math.floor((cx - RX) / span); tx <= Math.floor((cx + RX) / span); tx++) out.push([tx, tz]);
    return out;
}
const mapStarts = new Map();
/** Map layers the interface toggles: structure icons, their labels, and structure types hidden from the map (by id). */
const mapLayers = {structures: true, labels: true, outlines: false, grid: true, minimap: true, slime: false, chunks: false, hidden: new Set()};
// the height layer (#139, ui.js 'Height map'; &height= in the link): each map tile drawn again from its own biome ids and
// height grid (height-map.js), on this thread, a few dozen tiles a frame; nothing generated. Tiles without a height grid
// (the approximate generator's) stay as they are.
let heightMode = HEIGHT_MODES.includes(params.get('height')) ? params.get('height') : '';
const heightTiles = new Map();   // tile key → {info, mode, img, nb}: least recently drawn first
let heightBudget = 0;
const HEIGHT_CAP = 1200;
/** What the map draws for a tile: its height-layer picture when the layer is on (made now, within this frame's budget), else
 *  the tile's own bitmap. */
function shownTile(key, bmp) {
    if (!heightMode) return bmp;
    const info = mapInfo.get(key); if (!info?.heights) return bmp;
    const [bpp, tx, tz] = partsOf(key), keys = [[-1, 0], [1, 0], [0, -1], [0, 1]].map(([dx, dz]) => bpp + ',' + (tx + dx) + ',' + (tz + dz));
    let nb = 0; keys.forEach((k, i) => { if (mapInfo.get(k)?.heights) nb |= 1 << i; });
    const e = heightTiles.get(key), ok = e && e.info === info && e.mode === heightMode;
    if (ok && (e.nb | nb) === e.nb) { heightTiles.delete(key); heightTiles.set(key, e); return e.img; }   // (else a neighbour since made: the light at that edge again)
    if (heightBudget <= 0) return ok ? e.img : bmp;
    heightBudget--;
    const dim = mapDim(), sea = dim === 'overworld' ? MAP_SEA : -1000, water = genPack?.worldType === 'single_biome' && DIMENSION === 'overworld';
    const base = mapPixelsWith(MAP_PALETTE, info.ids, info.heights, info.hg, MAP_TILE, dim, sea, water);
    const px = heightPixels(heightMode, base, info.heights, info.hg, MAP_TILE, bpp, dim, sea, keys.map(k => mapInfo.get(k)?.heights ?? null), MAP_PALETTE.endVoid);
    const img = ok ? e.img : new OffscreenCanvas(MAP_TILE, MAP_TILE);
    img.getContext('2d').putImageData(new ImageData(px, MAP_TILE, MAP_TILE), 0, 0);
    heightTiles.delete(key); heightTiles.set(key, {info, mode: heightMode, img, nb});
    if (heightTiles.size > HEIGHT_CAP) for (const k of heightTiles.keys()) { heightTiles.delete(k); if (heightTiles.size <= HEIGHT_CAP * 0.9) break; }
    return img;
}
// the interface's boxes over the map (top bar, panel, readout, minimap, buttons) in map canvas pixels, so the chunk border
// labels stay clear of them; measured at most twice a second (a layout read every frame would cost more than the labels)
let chromeRects = [], chromeAt = -1e9;
function chromeBoxes(now, dpr) {
    if (now - chromeAt < 500) return chromeRects;
    chromeAt = now; chromeRects = [];
    const base = mapCanvas.getBoundingClientRect();
    for (const el of document.querySelectorAll('.chrome')) {
        if (el.id === 'tooltip' || el.id === 'toasts' || el.hidden) continue;
        const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1 || r.width * r.height > base.width * base.height / 2) continue;   // not the markers' full-view layer
        chromeRects.push([(r.left - base.left) * dpr, (r.top - base.top) * dpr, (r.right - base.left) * dpr, (r.bottom - base.top) * dpr]);
    }
    return chromeRects;
}
// slime chunks (ui.js 'Slime chunks' layer; overworld only): the game's test for the seed (slime.js), remembered per seed
let slimeFor = {seed: null, test: null};
/** 1, 2 or 5 times a power of ten, at least v. */
const niceStep = v => { const p = 10 ** Math.floor(Math.log10(v)), m = v / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };
// (not toLocaleString: a few dozen labels a frame made it one of the map's costliest calls)
const fmtCoord = v => Math.abs(v) >= 1e6 ? `${v / 1e6}M`.replace('-', '−') : (v < 0 ? '−' : '') + String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const tileKeyParts = new Map();   // map tile key 'bpp,tx,tz' → [bpp, tx, tz]
const partsOf = k => { let p = tileKeyParts.get(k); if (!p) { p = k.split(',').map(Number); if (tileKeyParts.size > 20000) tileKeyParts.clear(); tileKeyParts.set(k, p); } return p; };
function drawMap(W, H, dpr) {
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#0d1117'; ctx.fillRect(0, 0, mapCanvas.width, mapCanvas.height);
    const zc = zoomOf(H), z = zc * dpr, c = Math.cos(cam.yaw), s = Math.sin(cam.yaw), cxp = mapCanvas.width / 2, cyp = mapCanvas.height / 2;
    ctx.setTransform(c * z, -s * z, s * z, c * z, cxp, cyp); ctx.imageSmoothingEnabled = false;
    const bpp = mapBpp(W, H), span = MAP_TILE * bpp, pad = 0.6 / z;
    heightBudget = 48;   // height-layer tiles made a frame (shownTile)
    let fallback = 0, mapHave = 0, mapWant = 0;
    const missing = new Map();   // tiles of the view's level not made yet: 'tx,tz' → {x, y, covered}
    // zoomed far out a pixel stands for kilometres and the biomes turn to speckle: the map steps back a little so the grid,
    // the border and the size of the world read first
    ctx.globalAlpha = Math.max(0.4, Math.min(1, 1 - Math.log2(bpp / 256) * 0.1));
    for (const [tx, tz] of visibleMapTiles(W, H, bpp)) {
        const x = tx * span - cam.x, y = tz * span - cam.z;
        const key = bpp + ',' + tx + ',' + tz;
        let bmp = mapTiles.get(key);
        mapWant++;
        if (bmp) { mapHave++; mapTiles.delete(key); mapTiles.set(key, bmp); ctx.drawImage(shownTile(key, bmp), x, y, span + pad, span + pad); continue; }   // most recently drawn last (trimMapTiles)
        const old = staleMap.get(bpp + ',' + tx + ',' + tz);
        if (old) { ctx.drawImage(old, x, y, span + pad, span + pad); continue; }
        const m = {covered: false, n: new Map()};
        missing.set(tx + ',' + tz, m);
        for (let pb = bpp * 4; pb <= MAX_BPP; pb *= 4) {   // finest ready ancestor stands in
            const pspan = MAP_TILE * pb, ptx = Math.floor(tx * span / pspan), ptz = Math.floor(tz * span / pspan);
            const pk = pb + ',' + ptx + ',' + ptz;
            bmp = mapTiles.get(pk); if (!bmp) continue;
            mapTiles.delete(pk); mapTiles.set(pk, bmp);
            ctx.drawImage(shownTile(pk, bmp), (tx * span - ptx * pspan) / pb, (tz * span - ptz * pspan) / pb, span / pb, span / pb, x, y, span + pad, span + pad);
            if (opts.tint) { ctx.strokeStyle = 'rgba(255,80,80,.8)'; ctx.lineWidth = 2 / z; ctx.strokeRect(x, y, span, span); }
            m.covered = true; break;
        }
    }
    // ... and finer tiles already made (the view before a zoom-out) over that, coarser first: after zooming out, the map that
    // was on screen stays on screen, smaller, while the new level is made; nothing in view goes blank that was drawn before
    if (missing.size) {
        const finer = [];
        for (const [k, b] of mapTiles) {
            const [tb, tx, tz] = partsOf(k);
            if (tb >= bpp || tb * 16 < bpp) continue;
            const r = bpp / tb, m = missing.get(Math.floor(tx / r) + ',' + Math.floor(tz / r));
            if (!m) continue;
            finer.push([tb, tx, tz, b]); m.n.set(tb, (m.n.get(tb) ?? 0) + 1);
            if (m.n.get(tb) === r * r) m.covered = true;
        }
        finer.sort((a, b) => b[0] - a[0]);
        for (const [tb, tx, tz, b] of finer) { const ts = MAP_TILE * tb; ctx.drawImage(shownTile(tb + ',' + tx + ',' + tz, b),tx * ts - cam.x, tz * ts - cam.z, ts + pad, ts + pad); }
        for (const m of missing.values()) if (m.covered) fallback++;
    }
    // the visitor's save: its decoded chunks' top blocks over the generated map (save-blocks.js)
    const sv = savedOn();
    if (sv) { const R = Math.hypot(W, H) / 2 / zc; sv.drawMap(ctx, DIMENSION, cam.x, cam.z, cam.x - R, cam.z - R, cam.x + R, cam.z + R); }
    // x-ray (xray-map.js): the slice instead of the map, point-sampled like the tiles; chunks not cut yet a plain placeholder
    // (opaque: the biome map never shows through, even for a frame while a pan brings new chunks in)
    const sliceShown = sliceOn() && !!xrayMap.key && zc >= SLICE_ZOOM;
    if (sliceShown) {
        mapWant = mapHave = fallback = 0;   // (the map's own tiles aren't made under the slice: no "Map %" for them)
        firstMapDrawn();
        const R = Math.hypot(W, H) / 2 / zc + span, a = ctx.globalAlpha;
        xrayMap.setSlice(xraySlice[0], xraySlice[1]);
        stats.sliceQueue = xrayMap.render(cam.x, cam.z, 6);   // (re-cut for new heights: a few ms a frame, nearest first)
        ctx.globalAlpha = 1; ctx.fillStyle = `rgb(${SLICE_WAIT})`; ctx.fillRect(-R, -R, 2 * R, 2 * R);
        xrayMap.draw(ctx, cam.x, cam.z, cam.x - R, cam.z - R, cam.x + R, cam.z + R, !!stats.slice && !stats.slice.left && !stats.sliceQueue);
        ctx.globalAlpha = a;
    }
    stats.mapFallback = fallback; stats.bpp = bpp; stats.mapHave = mapHave; stats.mapWant = mapWant;
    if (mapWant && mapHave + fallback === mapWant && (genPack || bootMap)) { if (!stats.mapCovered) { stats.mapCovered = true; mark('mapcovered'); } firstMapDrawn(); }
    ctx.globalAlpha = 1;
    if (staleMap.size && mapHave === mapWant) { staleMap.forEach(b => b.close()); staleMap.clear(); }
    // finder.js draws over the map: in world units here (biome highlight), in screen pixels below (structures, results)
    const fv = globalThis.__finder && exact ? {cam, zc, dpr, z, c, s, cxp, cyp, W, H, bpp, span, tiles: visibleMapTiles(W, H, bpp), mapInfo, MAP_TILE, MAX_BPP, epoch} : null;
    if (fv) globalThis.__finder.drawMap(ctx, fv, 'world');
    // the world border: nothing beyond it (dimmed), and its line
    const R = Math.hypot(W, H) / 2 / zc + span, x0 = Math.max(-BORDER, cam.x - R), x1 = Math.min(BORDER, cam.x + R), z0 = Math.max(-BORDER, cam.z - R), z1 = Math.min(BORDER, cam.z + R);
    // coordinate grid (1-2-5 steps about 160 px apart; the 0 lines a little stronger), inside the border
    const gstep = niceStep(160 / zc), grid = mapLayers.grid && gstep >= 50 && x1 > x0 && z1 > z0;
    // chunk borders (ui.js 'Chunk borders'): a line every 16 blocks once a chunk is 6 px across, and the region files' borders
    // (every 512 blocks, 32 chunks: the game's r.X.Z.mca) stronger, still drawn further out while a region is 6 px across.
    // Warm colours under the white grid, so both read when both are on.
    const chunkLines = mapLayers.chunks && 16 * zc >= 6 && x1 > x0 && z1 > z0, regionLines = mapLayers.chunks && 512 * zc >= 6 && x1 > x0 && z1 > z0;
    if (regionLines) {
        const lines = (step, skip) => {   // the lines on multiples of step (not of skip) inside the border, in view
            ctx.beginPath();
            const a0 = Math.max(x0, cam.x - R), a1 = Math.min(x1, cam.x + R), b0 = Math.max(z0, cam.z - R), b1 = Math.min(z1, cam.z + R);
            for (let gx = Math.ceil(a0 / step) * step; gx <= a1; gx += step) if (!skip || gx % skip !== 0) { ctx.moveTo(gx - cam.x, b0 - cam.z); ctx.lineTo(gx - cam.x, b1 - cam.z); }
            for (let gz = Math.ceil(b0 / step) * step; gz <= b1; gz += step) if (!skip || gz % skip !== 0) { ctx.moveTo(a0 - cam.x, gz - cam.z); ctx.lineTo(a1 - cam.x, gz - cam.z); }
        };
        if (chunkLines) {   // faded in from 6 to 24 px a chunk, so the map doesn't turn to graph paper all at once
            const f = Math.min(1, (16 * zc - 6) / 18 + 0.25);
            lines(16, 512);
            ctx.lineWidth = 3 * dpr / z; ctx.strokeStyle = `rgba(13,17,23,${(0.28 * f).toFixed(3)})`; ctx.stroke();
            ctx.lineWidth = dpr / z; ctx.strokeStyle = `rgba(255,226,140,${(0.55 * f).toFixed(3)})`; ctx.stroke();
        }
        const f = Math.min(1, (512 * zc - 6) / 30 + 0.25);   // faded in as well, from 6 to ~28 px a region
        lines(512, 0);
        ctx.lineWidth = 4 * dpr / z; ctx.strokeStyle = `rgba(13,17,23,${(0.45 * f).toFixed(3)})`; ctx.stroke();
        ctx.lineWidth = 2 * dpr / z; ctx.strokeStyle = `rgba(255,164,60,${(0.85 * f).toFixed(3)})`; ctx.stroke();
    }
    if (grid) {
        for (const axis of [false, true]) {
            ctx.beginPath();
            for (let gx = Math.ceil(x0 / gstep) * gstep; gx <= x1; gx += gstep) if ((gx === 0) === axis) { ctx.moveTo(gx - cam.x, z0 - cam.z); ctx.lineTo(gx - cam.x, z1 - cam.z); }
            for (let gz = Math.ceil(z0 / gstep) * gstep; gz <= z1; gz += gstep) if ((gz === 0) === axis) { ctx.moveTo(x0 - cam.x, gz - cam.z); ctx.lineTo(x1 - cam.x, gz - cam.z); }
            ctx.lineWidth = 3 * dpr / z; ctx.strokeStyle = 'rgba(13,17,23,0.35)'; ctx.stroke();   // a dark edge: legible over any biome
            ctx.lineWidth = dpr / z; ctx.strokeStyle = axis ? 'rgba(255,255,255,0.6)' : 'rgba(255,255,255,0.32)'; ctx.stroke();
        }
    }
    // slime chunks: a green square per slime chunk, once a chunk is at least 2 px across
    if (mapLayers.slime && DIMENSION === 'overworld' && 16 * zc >= 2) {
        if (slimeFor.seed !== seed) slimeFor = {seed, test: slimeChecker(seed)};
        const c0 = Math.floor(Math.max(x0, cam.x - R) / 16), c1 = Math.floor(Math.min(x1, cam.x + R) / 16), r0 = Math.floor(Math.max(z0, cam.z - R) / 16), r1 = Math.floor(Math.min(z1, cam.z + R) / 16);
        ctx.fillStyle = 'rgba(111,207,90,0.55)';
        for (let cz = r0; cz <= r1; cz++) for (let cx = c0; cx <= c1; cx++) if (slimeFor.test(cx, cz)) ctx.fillRect(cx * 16 - cam.x, cz * 16 - cam.z, 16, 16);
    }
    ctx.fillStyle = 'rgba(8,10,14,0.88)';
    const box = (ax, az, bx, bz) => { if (bx > ax && bz > az) ctx.fillRect(ax - cam.x, az - cam.z, bx - ax, bz - az); };
    box(cam.x - R, cam.z - R, cam.x + R, Math.min(cam.z + R, -BORDER)); box(cam.x - R, Math.max(cam.z - R, BORDER), cam.x + R, cam.z + R);
    box(cam.x - R, z0, Math.min(cam.x + R, -BORDER), z1); box(Math.max(cam.x - R, BORDER), z0, cam.x + R, z1);
    ctx.strokeStyle = '#ff5a4f'; ctx.lineWidth = 2 / z; ctx.beginPath();
    for (const bx of [-BORDER, BORDER]) if (Math.abs(bx - cam.x) < R && z1 > z0) { ctx.moveTo(bx - cam.x, z0 - cam.z); ctx.lineTo(bx - cam.x, z1 - cam.z); }
    for (const bz of [-BORDER, BORDER]) if (Math.abs(bz - cam.z) < R && x1 > x0) { ctx.moveTo(x0 - cam.x, bz - cam.z); ctx.lineTo(x1 - cam.x, bz - cam.z); }
    ctx.stroke();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // labels: the grid's coordinates where its lines pass nearest the top (X) and the right (Z) of the view (clear of the
    // panel and the bars), and the border's
    const toScreen = (x, zz) => { const dx = x - cam.x, dz = zz - cam.z; return [cxp + (c * dx + s * dz) * z, cyp + (-s * dx + c * dz) * z]; };
    const toWorld = (sx, sy) => { const u = (sx - cxp) / z, v = (sy - cyp) / z; return [cam.x + c * u - s * v, cam.z + s * u + c * v]; };
    const label = (t, sx, sy, color) => { ctx.strokeText(t, sx, sy); ctx.fillStyle = color; ctx.fillText(t, sx, sy); };
    const inside = (sx, sy, m) => sx > m && sy > m && sx < mapCanvas.width - m && sy < mapCanvas.height - m;
    ctx.font = `${12 * dpr}px system-ui, sans-serif`; ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.lineWidth = 3 * dpr; ctx.strokeStyle = 'rgba(13,17,23,0.85)';
    // chunk border labels: block coordinates where the lines pass nearest the top (X) and the left (Z) of the view, every nth
    // line as the zoom needs (a power of two, so region lines, every 32 chunks, are always among them), clear of the
    // interface. With them on, the coordinate grid keeps its lines but not its labels: one set of numbers, not two.
    if (regionLines) {
        const unit = chunkLines ? 16 : 512, boxes = chromeBoxes(performance.now(), dpr);
        let lstep = unit; while (lstep * z < 72 * dpr) lstep *= 2;
        let topY = 72 * dpr, leftX = 56 * dpr;
        const clear = (t, sx, sy) => {
            if (!inside(sx, sy, 24 * dpr)) return false;
            if (t[0] === 'X' ? sx < leftX + 70 * dpr : sy < topY + 22 * dpr) return false;   // the row and the column don't cross
            const hw = ctx.measureText(t).width / 2 + 4 * dpr, hh = 9 * dpr;
            return !boxes.some(b => sx + hw > b[0] && sx - hw < b[2] && sy + hh > b[1] && sy - hh < b[3]);
        };
        const put = (t, v, sx, sy) => { if (clear(t, sx, sy)) label(t, sx, sy, v % 512 === 0 ? '#ffc078' : 'rgba(255,236,176,0.95)'); };
        // the top row a little below the top bar (and below the readout and the minimap where narrow screens put them); the left
        // column just right of the panel when it's open
        const MW = mapCanvas.width, MH = mapCanvas.height;
        for (const b of boxes) if (b[1] < MH * 0.25 && b[3] < MH * 0.3 && b[2] > MW * 0.2 && b[0] < MW * 0.8) topY = Math.max(topY, b[3] + 20 * dpr);
        for (const b of boxes) if (b[0] < 40 * dpr && b[1] < MH * 0.3 && b[3] > MH * 0.6 && b[2] < MW * 0.6) leftX = Math.max(leftX, b[2] + 48 * dpr);
        const top = toWorld(cxp, topY), left = toWorld(leftX, cyp);
        for (let gx = Math.ceil(x0 / lstep) * lstep; gx <= x1; gx += lstep) { const [sx, sy] = toScreen(gx, Math.max(z0, Math.min(z1, top[1]))); put('X ' + fmtCoord(gx), gx, sx, sy); }
        for (let gz = Math.ceil(z0 / lstep) * lstep; gz <= z1; gz += lstep) { const [sx, sy] = toScreen(Math.max(x0, Math.min(x1, left[0])), gz); put('Z ' + fmtCoord(gz), gz, sx, sy); }
    }
    if (grid && !regionLines) {
        const top = toWorld(cxp, 72 * dpr), right = toWorld(mapCanvas.width - 72 * dpr, cyp);
        for (let gx = Math.ceil(x0 / gstep) * gstep; gx <= x1; gx += gstep) { const [sx, sy] = toScreen(gx, Math.max(z0, Math.min(z1, top[1]))); if (inside(sx, sy, 24 * dpr)) label('X ' + fmtCoord(gx), sx, sy, 'rgba(240,246,252,0.92)'); }
        for (let gz = Math.ceil(z0 / gstep) * gstep; gz <= z1; gz += gstep) { const [sx, sy] = toScreen(Math.max(x0, Math.min(x1, right[0])), gz); if (inside(sx, sy, 24 * dpr)) label('Z ' + fmtCoord(gz), sx, sy, 'rgba(240,246,252,0.92)'); }
    }
    for (const [bx, bz] of [[-BORDER, null], [BORDER, null], [null, -BORDER], [null, BORDER]]) {
        const p = bx !== null ? [bx, Math.max(-BORDER, Math.min(BORDER, cam.z))] : [Math.max(-BORDER, Math.min(BORDER, cam.x)), bz];
        const [sx, sy] = toScreen(...p);
        if (inside(sx, sy, 40 * dpr)) label(`World border · ${bx !== null ? 'X' : 'Z'} ${(bx ?? bz).toLocaleString('en-US').replace('-', '−')}`, sx, sy - 14 * dpr, '#ff8a80');
    }
    ctx.textAlign = 'start';
    // structure icons: starts are pure functions of the seed, computed a few hundred per frame and cached
    if (structuresOn && !exact && mapLayers.structures) {   // the approximate generator's structures; hidden over the exact world (not placed there yet)
        const R = Math.hypot(W, H) / 2 / zc;
        let budget = 300; const labels = [];
        for (const def of DEFS) {
            const span2 = def.spacing * 16;
            if (span2 * zc < 46 || def.underground || mapLayers.hidden.has(def.id)) continue;
            for (let rz = Math.floor((cam.z - R) / span2); rz <= Math.floor((cam.z + R) / span2); rz++) for (let rx = Math.floor((cam.x - R) / span2); rx <= Math.floor((cam.x + R) / span2); rx++) {
                const k = def.id + rx + ',' + rz;
                if (!mapStarts.has(k)) { if (budget-- <= 0) continue; mapStarts.set(k, startOf(def, world, rx, rz)); }
                const st = mapStarts.get(k); if (!st || Math.abs(st.x) > BORDER || Math.abs(st.z) > BORDER) continue;
                const dx = st.x - cam.x, dz = st.z - cam.z, sx = cxp + (c * dx + s * dz) * z, sy = cyp + (-s * dx + c * dz) * z;
                if (sx < -20 || sy < -20 || sx > mapCanvas.width + 20 || sy > mapCanvas.height + 20) continue;
                ctx.beginPath(); ctx.arc(sx, sy, 5.5 * dpr, 0, Math.PI * 2); ctx.fillStyle = ICON[def.id]; ctx.fill();
                ctx.lineWidth = 2 * dpr; ctx.strokeStyle = '#11161b'; ctx.stroke();
                if (zc > 0.5 && mapLayers.labels) labels.push([def.label, sx, sy]);
            }
        }
        ctx.font = `${12 * dpr}px system-ui, sans-serif`; ctx.textBaseline = 'middle';
        const placed = [];
        for (const [t, sx, sy] of labels) {
            if (placed.some(([x, y]) => Math.abs(x - sx) < 130 * dpr && Math.abs(y - sy) < 16 * dpr)) continue; placed.push([sx, sy]); ctx.lineWidth = 3 * dpr; ctx.strokeStyle = '#11161b'; ctx.strokeText(t, sx + 9 * dpr, sy); ctx.fillStyle = '#fff'; ctx.fillText(t, sx + 9 * dpr, sy); }
    }
    if (fv) globalThis.__finder.drawMap(ctx, fv, 'screen');
    else if (exact && exactSets.length && mapLayers.structures) {   // the exact world's structure starts (placement + biome checks by demo/vanilla/structures)
        const R = Math.hypot(W, H) / 2 / zc, labels = [], s_ = s;
        for (const st of exactSets) {
            const span = st.spacing * 16, bs = span * STARTS_BLOCK;
            if (span * zc < 46 || mapLayers.hidden.has(st.id)) continue;
            for (let bz = Math.floor((cam.z - R) / bs); bz <= Math.floor((cam.z + R) / bs); bz++) for (let bx = Math.floor((cam.x - R) / bs); bx <= Math.floor((cam.x + R) / bs); bx++) {
                for (const s of exactStarts.get(st.id + ',' + bx + ',' + bz) ?? []) {
                    const dx = s.x - cam.x, dz = s.z - cam.z, sx = cxp + (c * dx + s_ * dz) * z, sy = cyp + (-s_ * dx + c * dz) * z;
                    if (sx < -20 || sy < -20 || sx > mapCanvas.width + 20 || sy > mapCanvas.height + 20) continue;
                    ctx.beginPath(); ctx.arc(sx, sy, 5.5 * dpr, 0, Math.PI * 2); ctx.fillStyle = st.color; ctx.fill();
                    ctx.lineWidth = 2 * dpr; ctx.strokeStyle = '#11161b'; ctx.stroke();
                    if (zc > 0.25 && mapLayers.labels) labels.push([biomeLabel(s.id), sx, sy]);
                }
            }
        }
        ctx.font = `${12 * dpr}px system-ui, sans-serif`; ctx.textBaseline = 'middle';
        const placed = [];
        for (const [t, sx, sy] of labels) {
            if (placed.some(([x, y]) => Math.abs(x - sx) < 130 * dpr && Math.abs(y - sy) < 16 * dpr)) continue; placed.push([sx, sy]); ctx.lineWidth = 3 * dpr; ctx.strokeStyle = '#11161b'; ctx.strokeText(t, sx + 9 * dpr, sy); ctx.fillStyle = '#fff'; ctx.fillText(t, sx + 9 * dpr, sy); }
    }
    // map-export.js: interactive selection box overlay, handles and size badge (works on both exact and stand-in worlds)
    globalThis.__mapExport?.drawMap?.(ctx, {cam, zc, dpr, z, c, s, cxp, cyp, W, H});
}

// ---- minimap: the area around you (not the whole world: at 160 px a pixel would be ~375,000 blocks), north up, drawn every
// frame from the map's own tiles (a coarser tile stands in until the right one is made); your view marked: the map's footprint
// in 2D, a view cone in 3D and fly. Click to go there.
const mini = $('minimap'), mctx = mini?.getContext('2d');
const MINI_3D = 1536;   // blocks across the minimap in 3D and fly: the exact chunks plus a good stretch of the far view
let miniLast = null;
function miniFrame(W, H) {
    const S = Math.max(1, Math.round((mini?.offsetWidth || 160) * (devicePixelRatio || 1)));
    const across = mode === '2d' && !fly ? Math.min(2 * BORDER, Math.max(512, 5 * Math.max(W, H) / zoomOf(H))) : MINI_3D;
    let bpp = 4; while (bpp < MAX_BPP && bpp * S < across) bpp *= 4;   // the first level whose samples cover at least a minimap pixel
    const p = fly ?? cam;
    return {S, across, bpp, x0: p.x - across / 2, z0: p.z - across / 2};
}
function miniTiles(f) {
    const span = MAP_TILE * f.bpp, out = [];
    for (let tz = Math.floor(f.z0 / span); tz <= Math.floor((f.z0 + f.across) / span); tz++)
        for (let tx = Math.floor(f.x0 / span); tx <= Math.floor((f.x0 + f.across) / span); tx++) out.push([tx, tz]);
    return out;
}
function drawMinimap(now, W, H, dpr) {
    if (!mctx || !mapLayers.minimap || !mini.offsetWidth) return;
    const f = miniLast = miniFrame(W, H), S = f.S;
    if (mini.width !== S) { mini.width = S; mini.height = S; }
    const k = S / f.across, span = MAP_TILE * f.bpp;
    mctx.setTransform(1, 0, 0, 1, 0, 0); mctx.globalAlpha = 1; mctx.fillStyle = '#0b0d11'; mctx.fillRect(0, 0, S, S);
    mctx.imageSmoothingEnabled = false;
    for (const [tx, tz] of miniTiles(f)) {
        const dx = (tx * span - f.x0) * k, dz = (tz * span - f.z0) * k, dw = span * k + 0.5;
        for (let pb = f.bpp; pb <= MAX_BPP; pb *= 4) {   // the tile, else its finest ready ancestor, cropped
            const ps = MAP_TILE * pb, ptx = Math.floor(tx * span / ps), ptz = Math.floor(tz * span / ps), bmp = mapTiles.get(pb + ',' + ptx + ',' + ptz);
            if (!bmp) continue;
            mctx.drawImage(bmp, (tx * span - ptx * ps) / pb, (tz * span - ptz * ps) / pb, span / pb, span / pb, dx, dz, dw, dw);
            break;
        }
    }
    // the world border, where it's in reach
    mctx.strokeStyle = '#ff5a4f'; mctx.lineWidth = Math.max(1, dpr);
    mctx.strokeRect((-BORDER - f.x0) * k, (-BORDER - f.z0) * k, 2 * BORDER * k, 2 * BORDER * k);
    const p = fly ?? cam, cx = (p.x - f.x0) * k, cz = (p.z - f.z0) * k;
    if (mode === '2d' && !fly) {   // the map's footprint, turned with it
        const zc = zoomOf(H), c = Math.cos(cam.yaw), s = Math.sin(cam.yaw);
        const quad = [[-W / 2, -H / 2], [W / 2, -H / 2], [W / 2, H / 2], [-W / 2, H / 2]].map(([u, v]) => [(cam.x + (c * u - s * v) / zc - f.x0) * k, (cam.z + (s * u + c * v) / zc - f.z0) * k]);
        mctx.beginPath(); quad.forEach(([x, y], i) => i ? mctx.lineTo(x, y) : mctx.moveTo(x, y)); mctx.closePath();
        mctx.fillStyle = 'rgba(255,255,255,0.14)'; mctx.fill(); mctx.strokeStyle = '#ffffff'; mctx.lineWidth = Math.max(1, dpr); mctx.stroke();
    } else {   // where the 3D camera looks: a cone the width of the field of view
        const yaw = fly ? fly.yaw : cam.yaw, half = Math.min(1.2, (fovDeg * Math.PI / 180) * 0.75), r = S * 0.22;
        mctx.beginPath(); mctx.moveTo(cx, cz);
        mctx.arc(cx, cz, r, yaw - Math.PI / 2 - half, yaw - Math.PI / 2 + half); mctx.closePath();
        mctx.fillStyle = 'rgba(255,255,255,0.22)'; mctx.fill();
    }
    mctx.beginPath(); mctx.arc(cx, cz, 3.5 * dpr, 0, Math.PI * 2); mctx.fillStyle = '#ffffff'; mctx.fill();
    mctx.strokeStyle = '#11161b'; mctx.lineWidth = Math.max(1, dpr); mctx.stroke();
    // north
    mctx.fillStyle = 'rgba(255,255,255,0.75)'; mctx.font = `600 ${Math.round(10 * dpr)}px system-ui, sans-serif`; mctx.textAlign = 'center'; mctx.textBaseline = 'top';
    mctx.fillText('N', S / 2, 3 * dpr); mctx.textAlign = 'start';
}
if (mini) {
    let down = null;
    mini.addEventListener('pointerdown', e => { down = {x: e.offsetX, y: e.offsetY}; e.stopPropagation(); });
    mini.addEventListener('pointerup', e => {
        if (!down || !miniLast || Math.hypot(e.offsetX - down.x, e.offsetY - down.y) > 6) { down = null; return; }
        down = null;
        const k = miniLast.across / mini.offsetWidth, x = Math.round(miniLast.x0 + e.offsetX * k), z = Math.round(miniLast.z0 + e.offsetY * k);
        globalThis.__app.goto(x, z); say(`Going to X ${fmtCoord(x)}, Z ${fmtCoord(z)}`);
    });
}

// ---- clouds ------------------------------------------------------------------------------------------------
// The game's cloud layer: textures/environment/clouds.png (256 x 256, repeating) seen from above, each pixel a 12 x 12-block
// cell, the layer 4 blocks thick at the dimension's cloud height (overworld: minecraft:visual/cloud_height 192.33, colour
// #ccffffff = white at 80 %), drifting 0.03 blocks a tick (0.6 a second) — the pattern slides towards -X (checked against the
// 26.3 client's CloudRenderer: the texture is read at camera x + ticks × 0.03, z + 3.96, 12-block cells). Faces are shaded
// like blocks (top 1, sides 0.9 / 0.8, bottom 0.7). Drawn as instanced cell faces (faces between two cloud cells left out)
// in two passes, depth then colour, so only the nearest cloud surface blends over the world; faded out with distance, and
// near an orbit camera so they never hide what it looks at.
const CLOUD_Y = 192.33, CLOUD_H = 4, CELL = 12, CLOUD_ALPHA = 0.8, CLOUD_SPEED = 0.03 * 20, CLOUD_DZ = 3.96, CLOUD_RANGE = 768;
const CLOUD_VS = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in ivec3 aCell;   // cell x, z (from uCell0), face 0..5 (+X -X +Y -Y +Z -Z)
uniform mat4 uVP; uniform vec3 uOrigin;
const int TRI[6] = int[6](0, 1, 2, 0, 2, 3);
const vec3 C[24] = vec3[24](
  vec3(1,0,0), vec3(1,1,0), vec3(1,1,1), vec3(1,0,1),   vec3(0,0,0), vec3(0,0,1), vec3(0,1,1), vec3(0,1,0),
  vec3(0,1,0), vec3(0,1,1), vec3(1,1,1), vec3(1,1,0),   vec3(0,0,0), vec3(1,0,0), vec3(1,0,1), vec3(0,0,1),
  vec3(0,0,1), vec3(1,0,1), vec3(1,1,1), vec3(0,1,1),   vec3(0,0,0), vec3(0,1,0), vec3(1,1,0), vec3(1,0,0));
const float SHADE[6] = float[6](0.9, 0.9, 1.0, 0.7, 0.8, 0.8);
out float vShade; out vec3 vPos;
void main() {
  vec3 p = C[aCell.z * 4 + TRI[gl_VertexID]];
  vPos = uOrigin + vec3(float(aCell.x) * ${CELL}.0, 0.0, float(aCell.y) * ${CELL}.0) + p * vec3(${CELL}.0, ${CLOUD_H}.0, ${CELL}.0);
  vShade = SHADE[aCell.z];
  gl_Position = uVP * vec4(vPos, 1.0);
}`;
const CLOUD_FS = `#version 300 es
precision highp float;
uniform vec3 uLight; uniform vec4 uFade; uniform int uPass;   // uFade: far fade start, end; near fade start, end (0 = none)
in float vShade; in vec3 vPos; out vec4 o;
void main() {
  float d = length(vPos.xz), a = ${CLOUD_ALPHA} * (1.0 - smoothstep(uFade.x, uFade.y, d));
  if (uFade.w > 0.0) a *= smoothstep(uFade.z, uFade.w, length(vPos));
  if (a < 0.03) discard;
  o = vec4(uLight * vShade, a);
}`;
const cloudProg = program(CLOUD_VS, CLOUD_FS), cloudVao = gl.createVertexArray(), cloudBuf = gl.createBuffer();
/** Every 3D program drawn once, into one scissored pixel of the (still hidden) 3D canvas, as soon as the game data is in: the GPU
 *  process compiles a program's shaders at its first draw (ANGLE: per vertex layout and output), 100-200 ms that would
 *  otherwise stall the first 3D frame of the hand-off from the map. Drawn with the same vertex arrays, textures and states
 *  as the real passes. */
let warmTex = null, warmQueue = [() => faceProg.ready() && (warmFaces(), true), () => cloudProg.ready() && (warmClouds(), true)];
/** One program per frame (each compile is one GPU-process task of 50-100 ms: queued, they don't add up to one long frame). The
 *  chunks' and the clouds' right from the start (the game data is still loading); the far terrain's once its face table is in. */
function warmUp() { warmQueue.push(() => lod.prog.ready() && (lod.warm(), true)); }
function warmStep() {   // the queue's head, once its program has compiled (else next frame)
    const f = warmQueue[0]; if (!f) return;
    gl.viewport(0, 0, 1, 1); gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 1, 1);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    if (f()) warmQueue.shift();
    gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST);
}
function warmFaces() {   // the chunks' faces: opaque (culled) and translucent (blended) passes over a one-face texture
    if (!warmTex) { warmTex = gl.createTexture(); gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, warmTex); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGB32UI, 1, 1); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGB_INTEGER, gl.UNSIGNED_INT, new Uint32Array(3)); nearest(gl.TEXTURE_2D); }
    ensureFaceIndices(1);
    const U = faceProg.u;
    gl.useProgram(faceProg.p); gl.bindVertexArray(faceVao); gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, warmTex);
    gl.uniform1i(U.uFaces, 6); gl.uniform1i(U.uTex, 0); gl.uniform1i(U.uQuads, 2); gl.uniform1i(U.uTexInfo, 3); gl.uniform1i(U.uTints, 4); gl.uniform1i(U.uHi, 5);
    gl.enable(gl.CULL_FACE); gl.uniform1i(U.uPass, 0); gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0); gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.uniform1i(U.uPass, 1); gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_INT, 0);
    gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null);
}
function warmClouds() {   // depth, then blended colour
    gl.useProgram(cloudProg.p); gl.bindVertexArray(cloudVao); gl.bindBuffer(gl.ARRAY_BUFFER, cloudBuf); gl.bufferData(gl.ARRAY_BUFFER, new Int16Array(3), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribIPointer(0, 3, gl.SHORT, 6, 0); gl.vertexAttribDivisor(0, 1);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.colorMask(false, false, false, false); gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 1);
    gl.colorMask(true, true, true, true); gl.depthMask(false); gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 1);
    gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null); cloudKey = '';
}
let cloudMask = null, cloudKey = '', cloudCount = 0, cloudCell0 = [0, 0];
/** clouds.png → which of its 256 x 256 cells hold cloud (alpha), or null without game data. */
async function loadClouds(files) {
    const b = files?.get('assets/minecraft/textures/environment/clouds.png');
    cloudMask = null; cloudKey = '';
    if (!b) return;
    try {
        const img = await decodePng(b), m = new Uint8Array(img.w * img.h);
        for (let i = 0; i < m.length; i++) m[i] = img.data[i * 4 + 3] > 10 ? 1 : 0;
        cloudMask = {m, w: img.w, h: img.h};
    } catch (e) { console.warn('clouds', e); }
}
function drawClouds(c, day, skyCol) {
    if (!cloudMask) return;
    const drift = (performance.now() / 1000 * CLOUD_SPEED) % (cloudMask.w * CELL);
    // world x of cell i's west edge: i * 12 - drift (the texture is read at x + drift); z: j * 12 - 3.96 (the game's z offset)
    const ccx = Math.floor((c.pos[0] + drift) / CELL), ccz = Math.floor((c.pos[2] + CLOUD_DZ) / CELL), N = Math.ceil(CLOUD_RANGE / CELL);
    const key = ccx + ',' + ccz;
    if (key !== cloudKey) {   // the cells around the camera: rebuilt when it (or the drift) crosses a cell
        cloudKey = key; cloudCell0 = [ccx - N, ccz - N];
        const {m, w, h} = cloudMask, at = (i, j) => m[(((j % h) + h) % h) * w + (((i % w) + w) % w)];
        const out = new Int16Array((2 * N + 1) ** 2 * 12); let n = 0;
        for (let dj = -N; dj <= N; dj++) for (let di = -N; di <= N; di++) {
            if (di * di + dj * dj > N * N) continue;
            const i = ccx + di, j = ccz + dj;
            if (!at(i, j)) continue;
            const push = f => { if (n * 3 + 3 > out.length) return; out[n * 3] = di + N; out[n * 3 + 1] = dj + N; out[n * 3 + 2] = f; n++; };
            push(2); push(3);
            if (!at(i + 1, j)) push(0); if (!at(i - 1, j)) push(1); if (!at(i, j + 1)) push(4); if (!at(i, j - 1)) push(5);
        }
        gl.bindVertexArray(cloudVao); gl.bindBuffer(gl.ARRAY_BUFFER, cloudBuf); gl.bufferData(gl.ARRAY_BUFFER, out.subarray(0, n * 3), gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribIPointer(0, 3, gl.SHORT, 6, 0); gl.vertexAttribDivisor(0, 1); gl.bindVertexArray(null);
        cloudCount = n;
    }
    if (!cloudCount) return;
    const U = cloudProg.u, far = Math.min(CLOUD_RANGE, Math.max(320, c.radius * 1.8));
    gl.useProgram(cloudProg.p); gl.bindVertexArray(cloudVao);
    gl.uniformMatrix4fv(U.uVP, false, c.VP);
    gl.uniform3f(U.uOrigin, cloudCell0[0] * CELL - drift - c.pos[0], CLOUD_Y - c.pos[1], cloudCell0[1] * CELL - CLOUD_DZ - c.pos[2]);
    gl.uniform4f(U.uFade, far * 0.55, far, c.fly ? 0 : cam.dist * 0.3, c.fly ? 0 : cam.dist * 0.85);
    const lit = 0.16 + 0.84 * day;
    gl.uniform3f(U.uLight, Math.min(1, lit + skyCol[0] * 0.05), Math.min(1, lit + skyCol[1] * 0.05), Math.min(1, lit * 1.02));
    gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.colorMask(false, false, false, false); gl.depthMask(true);      // 1: depth of the nearest cloud surface
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, cloudCount);
    gl.colorMask(true, true, true, true); gl.depthMask(false);         // 2: that surface blended over the world
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, cloudCount);
    gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null);
    stats.calls += 2; stats.clouds = cloudCount;
}

// ---- section visibility (as the game's section occlusion graph) -----------------------------------------
// A breadth-first walk over 16-block sections from the camera's: into a neighbouring section through a face, out of it only
// through faces its cells connect to the face it was entered by (world.js sectionConnectivity), never back towards the camera,
// and only through sections in the view frustum. Sections it never reaches are hidden behind solid ground (caves under an
// orbit camera, the surface seen from inside a cave) and aren't drawn. Chunks not made yet count as open.
const OPEN_CONN = new Uint16Array(SECTIONS).fill(ALL_PAIRS);
// EXITS[f << 15 | m]: the faces d (bits) a section with connection mask m can be left by when entered through face f
// (d !== f, m's pair bit for f and d set): a section's ways out are then the OR over the faces it was entered by
let EXITS = null;
function exitTable() {   // (made at the first walk, ~200 KB)
    EXITS = new Uint8Array(6 << 15);
    for (let f = 0; f < 6; f++) for (let m = 0; m <= ALL_PAIRS; m++) { let x = 0; for (let d = 0; d < 6; d++) if (d !== f && m >> PAIR[f * 6 + d] & 1) x |= 1 << d; EXITS[f << 15 | m] = x; }
}
let vg = null;
function sectionVisibility(c, pl) {
    const R = opts.radius + 3, G = 2 * R + 1, N = G * G * SECTIONS, gx0 = Math.floor(cam.x / 16) - R, gz0 = Math.floor(cam.z / 16) - R;
    if (!vg || vg.G !== G) vg = {G, conn: new Array(G * G), ch: new Array(G * G), entry: new Uint8Array(N), dirs: new Uint8Array(N), state: new Uint8Array(N), queue: new Int32Array(N * 7)};   // each section: queued once, plus at most once more per face it is entered by
    const {conn, ch, entry, dirs, state, queue} = vg;
    if (!EXITS) exitTable();
    state.fill(0);
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
        const k = (gx0 + i) + ',' + (gz0 + j), h = chunks.get(k), cell = j * G + i;
        ch[cell] = h ?? null;
        if (h) h.vis = 0;
        // a column with no chunk is open, inside the render radius or not: an orbit camera far out (tilted, zoomed out, or swung
        // past the disc of loaded chunks) sees them across columns that have none, so the walk must cross those too
        conn[cell] = h ? h.conn ?? OPEN_CONN : OPEN_CONN;
    }
    let qt = 0;
    const np = pl.length, P = vg.planes?.length >= np * 4 ? vg.planes : (vg.planes = new Float64Array(np * 4));
    for (let k = 0; k < np; k++) for (let q = 0; q < 4; q++) P[k * 4 + q] = pl[k][q];
    // boxVisible for a section, its three products worked out once per column / layer (the same products, summed in the same
    // order: the same answers): AX[k * G + i], BY[k * SECTIONS + sy], EZ[k * G + j]
    if (!vg.AX || vg.AX.length < np * G) { vg.AX = new Float64Array(np * G); vg.EZ = new Float64Array(np * G); vg.BY = new Float64Array(np * SECTIONS); }
    const {AX, BY, EZ} = vg;
    for (let k = 0; k < np; k++) {
        const a = P[k * 4], b = P[k * 4 + 1], e = P[k * 4 + 2];
        for (let i = 0; i < G; i++) { const o = (gx0 + i) * 16 - c.pos[0]; AX[k * G + i] = a * (a > 0 ? o + 16 : o); }
        for (let j = 0; j < G; j++) { const o = (gz0 + j) * 16 - c.pos[2]; EZ[k * G + j] = e * (e > 0 ? o + 16 : o); }
        for (let sy = 0; sy < SECTIONS; sy++) { const o = MINY + sy * 16 - c.pos[1]; BY[k * SECTIONS + sy] = b * (b > 0 ? o + 16 : o); }
    }
    // which sections are in view (0 not yet known, 1 out, 2 in): worked out as the walk asks, or for every section at once
    // (fillView) when a walk is to be kept or compared with a kept one; the walk depends only on these, the chunks and where it starts
    if (!vg.view || vg.view.length !== N) vg.view = new Uint8Array(N);
    const view = vg.view;
    view.fill(0);
    const sectionIn = (i, j, sy) => { for (let k = 0; k < np; k++) if (AX[k * G + i] + BY[k * SECTIONS + sy] + EZ[k * G + j] + P[k * 4 + 3] < 0) return 1; return 2; };
    const inView = n => { let v = view[n]; if (!v) { const sy = n % SECTIONS, cell = (n - sy) / SECTIONS, i = cell % G; v = view[n] = sectionIn(i, (cell - i) / G, sy); } return v === 2; };
    let full = false;
    const fillView = () => {
        if (full) return; full = true;
        const y0 = MINY - c.pos[1], y1 = y0 + SECTIONS * 16;
        for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
            const base = (j * G + i) * SECTIONS;
            // the whole column first: clearly outside a plane (all its sections out) or clearly inside every plane (all in), with
            // room for rounding, so a section's own sum can't come out on the other side; otherwise section by section
            const x0 = (gx0 + i) * 16 - c.pos[0], z0 = (gz0 + j) * 16 - c.pos[2], x1 = x0 + 16, z1 = z0 + 16;
            let out = false, all = true;
            for (let k = 0; k < np && !out; k++) {
                const a = P[k * 4], b = P[k * 4 + 1], e = P[k * 4 + 2], d = P[k * 4 + 3];
                const room = 1e-9 * (Math.abs(a) * (Math.abs(x0) + Math.abs(x1)) + Math.abs(b) * (Math.abs(y0) + Math.abs(y1)) + Math.abs(e) * (Math.abs(z0) + Math.abs(z1)) + Math.abs(d)) + 1e-12;
                if (a * (a > 0 ? x1 : x0) + b * (b > 0 ? y1 : y0) + e * (e > 0 ? z1 : z0) + d < -room) out = true;
                else if (!(a * (a > 0 ? x0 : x1) + b * (b > 0 ? y0 : y1) + e * (e > 0 ? z0 : z1) + d > room)) all = false;
            }
            if (out || all) { view.fill(out ? 1 : 2, base, base + SECTIONS); continue; }
            for (let sy = 0; sy < SECTIONS; sy++) if (!view[base + sy]) view[base + sy] = sectionIn(i, j, sy);
        }
    };
    // each section's connection mask in one array, and the visible sections of each column (bits) until the end
    if (!vg.cf || vg.cf.length !== N) { vg.cf = new Uint16Array(N); vg.vis = new Int32Array(G * G); }
    const {cf, vis} = vg;
    for (let cell = 0; cell < G * G; cell++) { const m = conn[cell]; for (let sy = 0; sy < SECTIONS; sy++) cf[cell * SECTIONS + sy] = m[sy]; }
    vis.fill(0);
    const seed = (cell, sy, e, d) => { const n = cell * SECTIONS + sy; if (state[n] || !conn[cell] || !inView(n)) return; state[n] = 1; entry[n] = e; dirs[n] = d; queue[qt++] = n; };
    const ex = Math.floor(c.pos[0] / 16) - gx0, ez = Math.floor(c.pos[2] / 16) - gz0, ey = Math.floor((c.pos[1] - MINY) / 16);
    const inside = ex >= 0 && ex < G && ez >= 0 && ez < G && ey >= 0 && ey < SECTIONS;
    // Orbiting, the camera turns every frame, but which sections are in view changes only every few frames, and zoomed out
    // (the whole box in view) not at all: a long walk (~5 ms zoomed out) is kept and reused while its start, the chunks and the
    // sections in view are the same as its.
    const key = inside ? `${G},${gx0},${gz0},${ex},${ey},${ez}` : `${G},${gx0},${gz0},${ey >= SECTIONS}`;
    const memo = vg.memo;
    if (memo && memo.key === key) {
        let same = true;
        for (let cell = 0; cell < G * G && same; cell++) if (memo.ch[cell] !== ch[cell] || memo.conn[cell] !== conn[cell]) same = false;
        if (same) fillView();
        for (let n = 0; n < N && same; n++) if (memo.view[n] !== view[n]) same = false;
        if (same) {
            for (let cell = 0; cell < G * G; cell++) if (ch[cell]) ch[cell].vis = memo.vis[cell];
            if (memo.sections !== null) stats.sections = memo.sections;
            return memo.ret;
        }
    }
    const remember = ret => {   // (a short walk isn't kept: comparing would cost about as much)
        if (!ret || qt < 8192) { vg.memo = null; return ret; }
        fillView();
        const m = vg.memo ??= {ch: new Array(G * G), conn: new Array(G * G), vis: new Int32Array(G * G), view: new Uint8Array(N)};
        m.key = key; m.ret = ret; m.sections = ret ? qt : null; m.view.set(view);
        for (let cell = 0; cell < G * G; cell++) { m.ch[cell] = ch[cell]; m.conn[cell] = conn[cell]; m.vis[cell] = ch[cell] ? ch[cell].vis : 0; }
        return ret;
    };
    if (inside) {
        if (!conn[ez * G + ex][ey]) return remember(false);   // the camera's section is solid (or sealed): it is inside rock
        const n = (ez * G + ex) * SECTIONS + ey; state[n] = 1; entry[n] = 64; dirs[n] = 0; queue[qt++] = n;   // entry 64: the start, any way out
    } else {   // camera outside the walkable box (high above the world, or beyond the loaded area): enter from every side it can see
        for (let cell = 0; cell < G * G; cell++) {
            if (ey >= SECTIONS) seed(cell, SECTIONS - 1, 4, 8);
            const i = cell % G, j = Math.floor(cell / G);
            if (i === 0 || j === 0 || i === G - 1 || j === G - 1) for (let sy = 0; sy < SECTIONS; sy++) seed(cell, sy, 64, 0);
        }
    }
    for (let qh = 0, qn = queue.length; qh < qt && qh < qn; qh++) {   // the queue is bounded: a re-entry past its end is dropped (that section stays as already seen)
        const n = queue[qh], sy = n % SECTIONS, cell = (n - sy) / SECTIONS, m = cf[n], e = entry[n], dd = dirs[n];
        vis[cell] |= 1 << sy;
        const i = cell % G, j = (cell - i) / G;
        let exits = 63;   // out only through a face connected to one it was entered by (entry 64: the start, any way out)
        if (!(e & 64)) { exits = 0; for (let f = 0; f < 6; f++) if (e & 1 << f) exits |= EXITS[f << 15 | (m & ALL_PAIRS)]; }
        for (let d = 0; d < 6; d++) {
            if (dd & 1 << (d ^ 1)) continue;   // never back towards the camera
            if (!(exits & 1 << d)) continue;
            let ni = i, nj = j, ns = sy;
            if (d === 0) ni++; else if (d === 1) ni--; else if (d === 2) ns++; else if (d === 3) ns--; else if (d === 4) nj++; else nj--;
            if (ni < 0 || nj < 0 || ni >= G || nj >= G || ns < 0 || ns >= SECTIONS) continue;
            const nc = nj * G + ni, nn = nc * SECTIONS + ns, ef = 1 << (d ^ 1);
            if (state[nn]) {   // reached again from another side: one more way in (looked at again if it is new)
                if (!(entry[nn] & ef) && !(entry[nn] & 64)) { entry[nn] |= ef; dirs[nn] &= dd | 1 << d; if (qt < queue.length) queue[qt++] = nn; }
                continue;
            }
            if (!conn[nc] || !inView(nn)) continue;
            state[nn] = 1; entry[nn] = ef; dirs[nn] = dd | 1 << d; if (qt < queue.length) queue[qt++] = nn; else vis[nc] |= 1 << ns;
        }
    }
    for (let cell = 0; cell < G * G; cell++) if (ch[cell]) ch[cell].vis = vis[cell];
    stats.sections = qt;
    return remember(true);
}
const runCounts = new Int32Array(2 * GROUPS * SECTIONS), runOffsets = new Int32Array(2 * GROUPS * SECTIONS);
const EDGE_NB = [[1, 0], [-1, 0], [0, 1], [0, -1]];
/** The index ranges of a chunk's visible faces (visible sections; groups that can face the camera; edge faces where the
 *  neighbour isn't drawn), merged where they touch. ox, oz: the chunk's corner relative to the camera. Returns the run count.
 *  back: the opposite, the groups whose faces can face away from the camera (their back sides: the fly camera's caps). */
function chunkRuns(ch, ox, oz, cy, caves = true, back = false) {
    const off = ch.groups, vis = ch.vis, ng = caves && off.length > CAVE_KEY + 1 ? GROUPS + EDGE_GROUP : GROUPS;   // groups past GROUPS: the cave faces' 0-6
    let n = 0, a0 = -1, a1 = -1, faces = 0;
    for (let gg = 0; gg < ng; gg++) {
        const g = gg < GROUPS ? gg : gg - GROUPS;
        if (back ? g === 6 || (g === 0 && ox + 16 <= 0) || (g === 1 && ox >= 0) || (g === 4 && oz + 16 <= 0) || (g === 5 && oz >= 0)   // (6: no full cube faces)
            : !holeTest && ((g === 0 && ox >= 0) || (g === 1 && ox + 16 <= 0) || (g === 4 && oz >= 0) || (g === 5 && oz + 16 <= 0))) continue;   // all facing away (holes: their back sides)
        if (gg >= EDGE_GROUP && gg < GROUPS) { const [dx, dz] = EDGE_NB[g - EDGE_GROUP]; if (chunks.has((ch.cx + dx) + ',' + (ch.cz + dz))) continue; }
        const base = gg * SECTIONS;
        for (let sy = 0; sy < SECTIONS; sy++) {
            if (!(vis >> sy & 1)) continue;
            const s0 = off[base + sy], s1 = off[base + sy + 1];
            if (s1 <= s0) continue;
            const y0 = MINY + sy * 16 - cy;
            if (back ? (g === 2 && y0 + 16 <= 0) || (g === 3 && y0 >= 0) : !holeTest && ((g === 2 && y0 >= 0) || (g === 3 && y0 + 16 <= 0))) continue;
            if (s0 === a1) { a1 = s1; continue; }
            if (a1 > a0) { runCounts[n] = (a1 - a0) * 6; runOffsets[n] = a0 * 24; faces += a1 - a0; n++; }
            a0 = s0; a1 = s1;
        }
    }
    if (a1 > a0) { runCounts[n] = (a1 - a0) * 6; runOffsets[n] = a0 * 24; faces += a1 - a0; n++; }
    runCounts.faces = faces;
    return n;
}

// ---- GPU time per pass (#gputime: EXT_disjoint_timer_query_webgl2, read back a few frames later; __demo.gpuMs) -----------
const timerExt = params.has('gputime') ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null, gpuQ = [], gpuMs = {};
function gpuBegin(name) { if (!timerExt) return; const q = gl.createQuery(); gl.beginQuery(timerExt.TIME_ELAPSED_EXT, q); gpuQ.push([name, q]); }
function gpuEnd() { if (timerExt) gl.endQuery(timerExt.TIME_ELAPSED_EXT); }
function gpuPoll() {
    while (gpuQ.length && gl.getQueryParameter(gpuQ[0][1], gl.QUERY_RESULT_AVAILABLE)) {
        const [n, q] = gpuQ.shift();
        if (!gl.getParameter(timerExt.GPU_DISJOINT_EXT)) { const l = gpuMs[n] ??= []; l.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6); if (l.length > 120) l.shift(); }
        gl.deleteQuery(q);
    }
}

// ---- 3D frame -------------------------------------------------------------------------------------
/** Whether the chunks' cave faces (world.js CAVE_KEY: open only to air the sky can't reach) are drawn: with the camera
 *  underground, or within a few blocks of the ground there (a cave mouth just ahead shows its inside before you enter). */
/** How much of a chunk that just came in is still dissolving in (1 .. 0 over DISSOLVE_MS), over the far view dissolving out
 *  beneath it (lod-view.js, same pattern and timing). None without the far view (nothing under it) or with reduced motion. */
const DISSOLVE_MS = 350, reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)');
function chunkHide(ch, now, lodDraw) {
    if (!lodDraw || reduceMotion?.matches) return 0;
    return Math.max(0, 1 - (now - (ch.covSince ?? 0)) / DISSOLVE_MS);
}
let caveForce = null;   // (caveDiff: the frame drawn both ways)
let noCull = false;   // (cullDiff: every chunk section drawn, as #nocull)
let holeTest = false;   // (holes: the chunk faces' back sides drawn magenta where nothing nearer hides them)
function caveView(c) {
    if (caveForce !== null) return caveForce;
    // flying (noclip through rock): always, or caves pop in and out as the camera crosses the ground
    if (params.has('allcaves') || underground || c.fly) return true;
    const h = exact ? exactInfo(c.pos[0], c.pos[2])?.h : world.sample(c.pos[0], c.pos[2]);
    return h === undefined || h === null || c.pos[1] < h + 10;
}
function draw3D(c) {
    programsReady();
    if (timerExt) gpuPoll();
    gpuBegin('clear');
    // x-ray: the sky and fog of the open air underground too (the dark cave fog hid what x-ray uncovers)
    const ug = underground && !xray, day = opts.sun, skyCol = DIM.sky && exact && !ug ? DIM.sky : underwater ? [0.07 * day + 0.02, 0.2 * day + 0.04, 0.42 * day + 0.08] : ug ? [0.03, 0.035, 0.045] : [0.62 * day + 0.03, 0.76 * day + 0.04, 0.96 * day + 0.08];
    gl.viewport(0, 0, glCanvas.width, glCanvas.height);
    gl.clearColor(...holeTest ? [1, 0, 1] : skyCol, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);   // stencil: drawChunkBorders3D
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    if (!holeTest && !DIM.sky && !ug && !underwater) lod.drawSky(c, skyCol);   // the fog's colour at the horizon, deeper blue overhead
    const fog = underwater ? [6, 64] : ug ? [60, 180] : [c.far * (lodOn() ? 0.55 : 0.72), c.far * 0.98], tgt = c.fly ? [0, 0] : [cam.x - c.pos[0], cam.z - c.pos[2]];
    const now = performance.now(), lamp = params.has('nolamp') ? 0 : c.fly ? (underground ? 1 : 0.35 * (1 - day)) : 0;
    let calls = 0, faces = 0, tris = 0, solids = 0;
    // far terrain (voxel LOD). A deep depth range (the fly camera's near plane is 0.05 blocks, the far view thousands) is split
    // in two partitions: the LOD beyond SPLIT_D with a depth range of its own first, then, after a depth clear, everything nearer
    // x-ray: the far view hidden (its surface would cover the see-through chunks at their edges; #xraylod keeps it)
    const lodDraw = lodOn() && !underground && (!xray || params.has('xraylod')), [yBase, fluidY] = LOD_FRAME[DIMENSION];
    const sliced = DIMENSION === 'nether' && exact;   // the nether's slice view: clipped at netherCut in the shaders, caps drawn
    let exactBox = null;   // the exact chunks' bounds (blocks): far-view nodes clear of them draw with the plain shader
    for (const ch of chunks.values()) { const x = ch.cx * 16, z = ch.cz * 16; if (!exactBox) exactBox = [x, z, x + 16, z + 16]; else { if (x < exactBox[0]) exactBox[0] = x; if (z < exactBox[1]) exactBox[1] = z; if (x + 16 > exactBox[2]) exactBox[2] = x + 16; if (z + 16 > exactBox[3]) exactBox[3] = z + 16; } }
    const lodArgs = (cc, range, pass = 0) => { const p = frustumPlanes(cc.VP); return {c: cc, range, pass, tick: now / 50, fog, tgt, day, skyCol, cover: opts.exact && opts.cover, tint: opts.tint, fluidY, yBase, clampY: DIMENSION === 'nether' ? netherCut + 1 : 1e9, visible: (...b) => boxVisible(p, ...b), exactBox}; };
    if (lodDraw && c.zfar / c.near > 4000 && c.zfar > SPLIT_D * 1.3) {
        gpuEnd(); gpuBegin('lodFar');
        const fc = {...c, VP: mat(c.pos, c.r, c.u, c.d, c.aspect, SPLIT_D, c.zfar, c.tan)};
        for (const pass of [0, 1]) { const r = lod.draw(lodArgs(fc, [SPLIT_D, Infinity], pass)); calls += r.calls; tris += r.tris; }
        gl.clear(gl.DEPTH_BUFFER_BIT);
        c = {...c, VP: mat(c.pos, c.r, c.u, c.d, c.aspect, c.near, SPLIT_D, c.tan), zfar: SPLIT_D, split: true};
    }
    const pl = frustumPlanes(c.VP);
    const visible = [], caves = caveView(c);
    stats.caves = caves;
    if (opts.exact) for (const ch of chunks.values()) {
        const ox = ch.cx * 16 - c.pos[0], oz = ch.cz * 16 - c.pos[2];
        if (boxVisible(pl, ox, MINY - c.pos[1], oz, ox + 16, ch.maxY + 1 - c.pos[1], oz + 16)) visible.push([ch, ox, oz]);
    }
    gpuEnd(); gpuBegin('opaque');
    const U = faceProg.u;
    if (visible.length) {
        // no culling with #nocull, or when the camera sits in solid ground (fly camera in rock: it sees out through it)
        // the nether's slice view looks in through the cut: the roof (generated in full) mustn't hide the sections under it
        // (no section culling while flying: from inside rock the walk can't see past it, so chunks blinked out as you clipped through)
        if (params.has('nocull') || noCull || sliced || c.fly || !sectionVisibility(c, pl)) for (const [ch] of visible) ch.vis = 0xffffff;
    }
    visible.sort((a, b) => (a[1] + 8) ** 2 + (a[2] + 8) ** 2 - (b[1] + 8) ** 2 - (b[2] + 8) ** 2);   // near first: hidden fragments fail the depth test early
    gl.useProgram(faceProg.p); gl.enable(gl.CULL_FACE); gl.bindVertexArray(faceVao); gl.activeTexture(gl.TEXTURE6); gl.uniform1i(U.uFaces, 6);
    gl.uniformMatrix4fv(U.uVP, false, c.VP); gl.uniform2f(U.uTarget, ...tgt); gl.uniform2f(U.uFog, ...fog);
    gl.uniform3f(U.uFogColor, ...skyCol); gl.uniform1i(U.uTex, 0); gl.uniform1i(U.uQuads, 2); gl.uniform1i(U.uTexInfo, 3); gl.uniform1i(U.uTints, 4); gl.uniform1i(U.uHi, 5);
    gl.uniform1f(U.uTick, now / 50); gl.uniform1f(U.uDay, day); gl.uniform1f(U.uLamp, lamp); gl.uniform1i(U.uPass, 0); gl.uniform1i(U.uBack, holeTest ? 1 : 0);
    gl.uniform1f(U.uCutY, sliced ? netherCut + 1 - c.pos[1] : 1e9); gl.uniform1f(U.uSkyMin, xray ? 15 : sliced ? 12 : 0);   // x-ray: full bright, nothing underground is black
    for (const [ch, ox, oz] of visible) {
        if (!ch.opaque || !ch.vis) continue;
        const runs = chunkRuns(ch, ox, oz, c.pos[1], caves);
        if (!runs) continue;
        const age = (now - ch.born) / 700;
        gl.uniform4f(U.uTint, 0.2, 1, 0.35, opts.tint ? Math.max(0.18, 0.75 * (1 - age)) : 0);
        gl.uniform1f(U.uHide, holeTest ? 0 : chunkHide(ch, now, lodDraw));
        gl.uniform3f(U.uOrigin, ox, MINY - c.pos[1], oz); gl.uniform1iv(U.uPal, ch.pal);
        gl.bindTexture(gl.TEXTURE_2D, ch.opaque.tex);
        if (multiDraw) multiDraw.multiDrawElementsWEBGL(gl.TRIANGLES, runCounts, 0, gl.UNSIGNED_INT, runOffsets, 0, runs);
        else for (let r = 0; r < runs; r++) gl.drawElements(gl.TRIANGLES, runCounts[r], gl.UNSIGNED_INT, runOffsets[r]);
        calls++; faces += runCounts.faces; solids += ch.solids;
    }
    if (sliced && visible.length) {   // the cut's caps: where it slices through rock the inside of the solid (its back faces) shows, flat and dark
        gl.cullFace(gl.FRONT); gl.uniform1i(U.uPass, 2); gl.uniform4f(U.uTint, 0, 0, 0, 0); gl.uniform1f(U.uHide, 0);
        for (const [ch, ox, oz] of visible) {
            if (!ch.opaque || ch.maxY <= netherCut) continue;
            gl.uniform3f(U.uOrigin, ox, MINY - c.pos[1], oz); gl.uniform1iv(U.uPal, ch.pal);
            gl.bindTexture(gl.TEXTURE_2D, ch.opaque.tex); gl.drawElements(gl.TRIANGLES, ch.opaque.count * 6, gl.UNSIGNED_INT, 0); calls++;
        }
        gl.cullFace(gl.BACK); gl.uniform1i(U.uPass, 0);
    }
    if (c.fly && rockProbe.near && !sliced && !holeTest && !xray && visible.length && !params.has('nocaps')) {   // (x-ray: the rock is see-through)
        // the fly camera goes through rock: with its eye in it (or the near plane cutting into it, pressed against a hillside),
        // the first thing each view ray meets is the back of a face of the solid around it, and with only front faces drawn it
        // looked straight through to the caves inside (#80). The back sides of the full opaque cubes' faces, nearer than any
        // front face, are drawn as the solid's dark cap instead (seen from the open air there are none: their surface is closed).
        // Only while the eye or a corner of the near plane is in rock (rockProbe): the pass costs about as much as the opaque one
        gl.enable(gl.CULL_FACE); gl.cullFace(gl.FRONT); gl.depthFunc(gl.LESS);
        gl.uniform1i(U.uPass, 2); gl.uniform1i(U.uSolidOnly, 1); gl.uniform4f(U.uTint, 0, 0, 0, 0);
        for (const [ch, ox, oz] of visible) {
            if (!ch.opaque || !ch.vis) continue;
            const runs = chunkRuns(ch, ox, oz, c.pos[1], caves, true);
            if (!runs) continue;
            gl.uniform1f(U.uHide, chunkHide(ch, now, lodDraw));
            gl.uniform3f(U.uOrigin, ox, MINY - c.pos[1], oz); gl.uniform1iv(U.uPal, ch.pal);
            gl.bindTexture(gl.TEXTURE_2D, ch.opaque.tex);
            if (multiDraw) multiDraw.multiDrawElementsWEBGL(gl.TRIANGLES, runCounts, 0, gl.UNSIGNED_INT, runOffsets, 0, runs);
            else for (let r = 0; r < runs; r++) gl.drawElements(gl.TRIANGLES, runCounts[r], gl.UNSIGNED_INT, runOffsets[r]);
            calls++;
        }
        gl.cullFace(gl.BACK); gl.depthFunc(gl.LEQUAL); gl.uniform1i(U.uPass, 0); gl.uniform1i(U.uSolidOnly, 0);
    }
    gl.disable(gl.CULL_FACE);
    gpuEnd(); gpuBegin('surface');
    if (lodDraw) {   // opaque, then its water over it (before the exact chunks' water: both blend over what is behind)
        const t0 = performance.now();
        for (const pass of [0, 1]) { const r = lod.draw(lodArgs(c, c.split ? [0, SPLIT_D] : null, pass)); calls += r.calls; tris += r.tris; }
        stats.lodDrawMs = (stats.lodDrawMs ?? 0) * 0.95 + (performance.now() - t0) * 0.05;
    }
    else if (opts.surface && tiles.size && !underground && !xray) {
        gl.useProgram(surfProg.p); const S = surfProg.u;
        gl.uniformMatrix4fv(S.uVP, false, c.VP); gl.uniform2f(S.uTarget, ...tgt); gl.uniform2f(S.uFog, ...fog); gl.uniform1f(S.uDay, day);
        gl.uniform3f(S.uFogColor, ...skyCol); gl.uniform1i(S.uCov, 1); gl.uniform1i(S.uCover, opts.exact && opts.cover ? 1 : 0);
        const tint = {2: [1, 0.55, 0.1], 4: [0.95, 0.3, 0.6], 8: [0.55, 0.35, 1], 16: [0.2, 0.6, 1]};
        for (const t of tiles.values()) {
            const ox = t.tx * SURF_TILE - c.pos[0], oz = t.tz * SURF_TILE - c.pos[2];
            if (!boxVisible(pl, ox, -40 - c.pos[1], oz, ox + SURF_TILE, 240 - c.pos[1], oz + SURF_TILE)) continue;
            gl.uniform3f(S.uOrigin, ox, -c.pos[1], oz); gl.uniform2i(S.uTileChunk, t.tx * SURF_TILE / 16, t.tz * SURF_TILE / 16);
            gl.uniform4f(S.uTint, ...(tint[t.stride] || [1, 1, 1]), opts.tint ? 0.45 : 0);
            gl.bindVertexArray(t.vao); gl.drawElements(gl.TRIANGLES, t.count, gl.UNSIGNED_SHORT, 0);
            calls++; tris += t.tris;
        }
    }
    if (xray && visible.length && !holeTest) {   // x-ray: what it leaves out, faint (blended, no depth written)
        gpuEnd(); gpuBegin('ghost');
        gl.useProgram(faceProg.p); gl.bindVertexArray(faceVao); gl.activeTexture(gl.TEXTURE6);
        gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.enable(gl.CULL_FACE);
        gl.uniform1i(U.uPass, 3); gl.uniform1f(U.uGhost, XRAY_GHOST); gl.uniform4f(U.uTint, 0, 0, 0, 0); gl.uniform1f(U.uHide, 0);
        for (const [ch, ox, oz] of visible) {
            if (!ch.ghost || !ch.vis) continue;
            gl.uniform3f(U.uOrigin, ox, MINY - c.pos[1], oz); gl.uniform1iv(U.uPal, ch.pal);
            gl.bindTexture(gl.TEXTURE_2D, ch.ghost.tex); gl.drawElements(gl.TRIANGLES, ch.ghost.count * 6, gl.UNSIGNED_INT, 0);
            calls++; faces += ch.ghost.count;
        }
        gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.uniform1i(U.uPass, 0);
    }
    gpuEnd(); gpuBegin('translucent');
    if (visible.length) {
        // translucent: water, stained glass, ice. As the game draws its translucent layer: chunks far to near, each chunk's faces
        // back to front (sortTranslucent; the nearest chunks first while the frame's budget lasts), blended, writing depth, the
        // back of a block's face culled (fluids keep both sides, to be seen from under water). Holes: drawn solid.
        let budget = 60000;
        for (const [ch, ox, oz] of visible) if (ch.water && ch.vis && budget > 0) budget -= sortTranslucent(ch.water, -ox, c.pos[1] - MINY, -oz);
        gl.useProgram(faceProg.p); if (!holeTest) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); }
        gl.uniform1i(U.uPass, 1); gl.uniform4f(U.uTint, 0, 0, 0, 0);
        gl.bindVertexArray(faceVao); gl.activeTexture(gl.TEXTURE6);
        visible.sort((a, b) => (b[1] + 8) ** 2 + (b[2] + 8) ** 2 - (a[1] + 8) ** 2 - (a[2] + 8) ** 2);
        for (const [ch, ox, oz] of visible) {
            if (!ch.water || !ch.vis) continue;
            gl.uniform3f(U.uOrigin, ox, MINY - c.pos[1], oz); gl.uniform1iv(U.uPal, ch.pal); gl.uniform1f(U.uHide, chunkHide(ch, now, lodDraw));
            gl.bindTexture(gl.TEXTURE_2D, ch.water.tex); gl.drawElements(gl.TRIANGLES, ch.water.count * 6, gl.UNSIGNED_INT, 0);
            calls++; faces += ch.water.count;
        }
        gl.depthMask(true); gl.disable(gl.BLEND);
    }
    if (holeTest && visible.length) {   // the chunk faces' back sides, behind every front side: one shows only through a hole into the solid
        gl.useProgram(faceProg.p); gl.bindVertexArray(faceVao); gl.activeTexture(gl.TEXTURE6); gl.enable(gl.CULL_FACE); gl.cullFace(gl.FRONT); gl.depthFunc(gl.LESS); gl.uniform1i(U.uBack, 2); gl.uniform1i(U.uPass, 0);
        for (const [ch, ox, oz] of visible) {
            if (!ch.opaque || !ch.vis) continue;
            const runs = chunkRuns(ch, ox, oz, c.pos[1], caves); if (!runs) continue;
            gl.uniform3f(U.uOrigin, ox, MINY - c.pos[1], oz); gl.bindTexture(gl.TEXTURE_2D, ch.opaque.tex);
            for (let r = 0; r < runs; r++) gl.drawElements(gl.TRIANGLES, runCounts[r], gl.UNSIGNED_INT, runOffsets[r]);
        }
        gl.cullFace(gl.BACK); gl.depthFunc(gl.LEQUAL); gl.uniform1i(U.uBack, 0); gl.disable(gl.CULL_FACE);
    }
    gl.bindVertexArray(null);
    gpuEnd();
    Object.assign(stats, {calls, faces, tris: tris + faces * 2, solids, visibleChunks: visible.length, clouds: 0});
    // chunk borders before the clouds: the clouds write depth, so walls under them would only show in the faint pass
    if (mapLayers.chunks && !holeTest) { gpuBegin('chunk borders'); drawChunkBorders3D(c); gpuEnd(); }
    if (!holeTest && opts.clouds && DIMENSION === 'overworld' && !underground && !underwater) { gpuBegin('clouds'); drawClouds(c, day, skyCol); gpuEnd(); }
    // finder.js: the structure found or picked, as the outlines of its bounding box and pieces; map-export.js: active selection box
    const found = globalThis.__finder?.boxes3D?.();
    const selBoxes = globalThis.__mapExport?.boxes3D?.();
    if (found || selBoxes) drawBoxes3D(c, [...(found ?? []), ...(selBoxes ?? [])]);
}

// ---- outlines in 3D (finder.js boxes3D: [{boxes: [[x0, y0, z0, x1, y1, z1] inclusive block coords…], color: '#rrggbb', bb}]) ----
// Drawn twice: depth-tested (solid where it can be seen) and faint through the terrain, so a buried structure still reads.
const LINE_VS = `#version 300 es
layout(location=0) in vec3 aPos; uniform mat4 uVP; void main() { gl_Position = uVP * vec4(aPos, 1.0); }`;
const LINE_FS = `#version 300 es
precision mediump float; uniform vec4 uColor; out vec4 o; void main() { o = uColor; }`;
let lineProg = null, lineVao = null, lineBuf = null;
const EDGES = [[0, 1], [1, 3], [3, 2], [2, 0], [4, 5], [5, 7], [7, 6], [6, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
function drawBoxes3D(c, list) {
    if (!lineProg) { lineProg = program(LINE_VS, LINE_FS); lineVao = gl.createVertexArray(); lineBuf = gl.createBuffer(); }
    const P = c.VP;   // a deep view is split in two depth ranges (draw3D): this is the near one
    gl.useProgram(lineProg.p); gl.bindVertexArray(lineVao); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.uniformMatrix4fv(lineProg.u.uVP, false, P);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    for (const f of list) {
        const n = f.boxes.length, v = new Float32Array(n * 24 * 3);
        let o = 0;
        for (const b of f.boxes) {   // camera-relative (precision far from the origin); +1: a box covers its last block too
            const xs = [b[0] - c.pos[0], b[3] + 1 - c.pos[0]], ys = [b[1] - c.pos[1], b[4] + 1 - c.pos[1]], zs = [b[2] - c.pos[2], b[5] + 1 - c.pos[2]];
            const corner = k => [xs[k & 1], ys[(k >> 1) & 1], zs[(k >> 2) & 1]];
            for (const [a, b2] of EDGES) { v.set(corner(a), o); v.set(corner(b2), o + 3); o += 6; }
        }
        gl.bufferData(gl.ARRAY_BUFFER, v, gl.STREAM_DRAW);
        const col = parseInt(f.color.slice(1), 16), r = (col >> 16 & 255) / 255, g = (col >> 8 & 255) / 255, b = (col & 255) / 255;
        const pulse = f.pulse ?? 1;
        gl.depthFunc(gl.GREATER); gl.uniform4f(lineProg.u.uColor, r, g, b, 0.35 * pulse); gl.drawArrays(gl.LINES, 0, n * 24);   // behind terrain: faint
        gl.depthFunc(gl.LEQUAL); gl.uniform4f(lineProg.u.uColor, r, g, b, 0.95 * pulse); gl.drawArrays(gl.LINES, 0, n * 24);
        stats.calls += 2;
    }
    gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null);
}

// ---- chunk borders in 3D and fly (ui.js 'Chunk borders'): every chunk within the render distance (at least 8 chunks each
// way) as a faint glass box the full build height of the dimension: each border a flat, translucent wall, with crisp lines on
// its edges (a post at each corner and a line along its top).
// - Light cyan, apart from the terrain and the 2D map's lines; walls on a region border (every 512 blocks, as on the 2D map)
//   gold; the chunk you're in (in fly the camera's; in 3D the one under the view's centre) yellow, as in the game, and a
//   little stronger.
// - Walls fade with their distance from you (the camera in fly, the view's centre in 3D) and out at the edge of the area,
//   and where they're seen at a grazing angle. Depth-tested without writing depth; a stencil keeps at most the two nearest
//   walls on any pixel in 3D, the nearest in fly, so looking through many of them doesn't build up a haze. Walls too faint
//   to see aren't drawn at all.
// - In 3D, walls and lines are strongest by the ground at the view's centre and fainter higher up, and fade out as they come
//   near the camera, so the full height doesn't close in on it as a starburst.
// - The lines are fixed in screen pixels (screen-space quads, as the game's line shader makes them), each with a thin dark
//   edge so they read on snow, sand, water and sky, pulled 1/256 towards the eye and cut at the near plane; also drawn
//   faintly through terrain.
// - A crisp line where each wall meets the terrain or water, in the wall's colour (CONTOUR_FS, from a copy of the depth
//   buffer), drawn only over the band of heights the ground along that wall spans (the map's heights, sampled every 4 blocks).
// - Drawn before the clouds, which write depth.
// Two instanced buffers (walls, lines), rebuilt when the centre chunk, the render distance or the dimension changes (and once
// a second while some ground heights are still unknown); a depth copy and 4 draws a frame. Your chunk's corners are labelled
// with their block coordinates by cornerLabels (markers.js).
const WIDE_VS = `#version 300 es
layout(location=0) in vec3 aA; layout(location=1) in vec3 aB; layout(location=2) in vec4 aColor; layout(location=3) in float aWidth;
layout(location=4) in float aLo;
uniform mat4 uVP; uniform vec3 uShift; uniform vec2 uScreen, uRef; uniform float uPx, uWiden, uAlpha, uFade0, uFade1;
out vec4 vColor; out vec3 vRel; out float vY, vX; flat out float vLo, vW;
vec4 clip(vec3 p) { return uVP * vec4((p + uShift) * (1.0 - 1.0 / 256.0), 1.0); }   // camera-relative, pulled towards the eye
void main() {
  int k = gl_VertexID;   // 2 triangles: (end, side) = (0,-) (1,-) (1,+) (0,-) (1,+) (0,+)
  bool atB = k == 1 || k == 2 || k == 4; float side = (k == 2 || k == 4 || k == 5) ? 1.0 : -1.0;
  vec4 a = clip(aA), b = clip(aB);
  const float W0 = 0.01;   // cut at the near plane, in clip space
  if (a.w < W0 && b.w < W0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vColor = vec4(0.0); return; }
  if (a.w < W0) a = mix(a, b, (W0 - a.w) / (b.w - a.w));
  if (b.w < W0) b = mix(b, a, (W0 - b.w) / (a.w - b.w));
  vec3 na = a.xyz / a.w, nb = b.xyz / b.w;
  vec2 dir = (nb.xy - na.xy) * uScreen; dir = length(dir) > 1e-6 ? normalize(dir) : vec2(1.0, 0.0);
  vec2 off = vec2(-dir.y, dir.x) * (aWidth + uWiden) * uPx / uScreen;   // ± width / screen in NDC: the line is width px across
  vec4 e = atB ? b : a; vec3 n = atB ? nb : na;
  gl_Position = vec4((n + vec3(off * side, 0.0)) * e.w, e.w);
  vY = atB ? aB.y : aA.y; vLo = aLo; vRel = (atB ? aB : aA) + uShift; vX = side * (aWidth + uWiden); vW = uWiden > 0.0 ? aWidth : 1e3;
  // from you: down to 40% by the middle of the area, then out at its edge
  float r = length(0.5 * (aA.xz + aB.xz) - uRef), fade = mix(1.0, 0.4, smoothstep(24.0, uFade0, r)) * (1.0 - smoothstep(uFade0, uFade1, r));
  vColor = vec4(aColor.rgb, aColor.a * uAlpha * fade);
}`;
const WIDE_FS = `#version 300 es
precision highp float; uniform vec4 uEdge; uniform vec2 uNear; uniform vec3 uHigh; in vec4 vColor; in vec3 vRel; in float vY, vX; flat in float vLo, vW; out vec4 o;
void main() {
  float a = vColor.a * smoothstep(vLo, vLo + 4.0, vY) * smoothstep(uNear.x, uNear.y, length(vRel)) * mix(1.0, uHigh.z, smoothstep(uHigh.x, uHigh.y, vY));   // fade in from the foot, out near the camera and high up
  if (a <= 0.0) discard;
  float e = smoothstep(vW - 0.5, vW + 0.5, abs(vX));   // the line's core (vW px across), then its thin dark edge
  o = vec4(mix(vColor.rgb, uEdge.rgb, e), a * mix(1.0, uEdge.a, e));
}`;
// the walls: one quad each, (ax, az) → (bx, bz) from lo to hi
const PLANE_VS = `#version 300 es
layout(location=0) in vec4 aEnds; layout(location=1) in vec2 aBand; layout(location=2) in vec4 aColor; layout(location=3) in vec2 aGround;
uniform mat4 uVP; uniform vec3 uShift; uniform vec2 uRef; uniform float uFall, uAlpha, uFade0, uFade1, uCull, uGround;
out vec4 vColor; out vec3 vRel; out float vY, vFade; flat out float vLo; flat out vec3 vN;
void main() {
  int k = gl_VertexID;   // (end, top) = (a,lo) (b,lo) (b,hi) (a,lo) (b,hi) (a,hi)
  bool atB = k == 1 || k == 2 || k == 4, top = k == 2 || k == 4 || k == 5;
  vec2 band = uGround > 0.0 ? aGround : aBand;   // the ground lines' pass: only the heights the ground along the wall spans
  vec2 xz = atB ? aEnds.zw : aEnds.xy; float y = top ? band.y : band.x;
  vRel = vec3(xz.x, y, xz.y) + uShift; vN = normalize(vec3(aEnds.w - aEnds.y, 0.0, aEnds.x - aEnds.z));
  gl_Position = uVP * vec4(vRel, 1.0);
  float r = length(0.5 * (aEnds.xy + aEnds.zw) - uRef);
  vColor = vec4(aColor.rgb, aColor.a * uAlpha * exp(-r / uFall) * (1.0 - smoothstep(uFade0, uFade1, r)));
  if (vColor.a < uCull) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);   // too faint to see: not drawn at all (fill is the cost here)
  vFade = mix(1.0, 0.4, smoothstep(24.0, uFade0, r)) * (1.0 - smoothstep(uFade0, uFade1, r));   // the ground lines' fade, as the edges'
  vY = y; vLo = aBand.x;
}`;
const PLANE_FS = `#version 300 es
precision highp float; uniform vec2 uNear; uniform vec3 uHigh; in vec4 vColor; in vec3 vRel; in float vY; flat in float vLo; flat in vec3 vN; out vec4 o;
void main() {
  // seen at a grazing angle (from above in 3D, or along it in fly) a wall would only tint everything behind it: fade it
  float face = smoothstep(0.03, 0.3, abs(dot(normalize(vRel), vN)));
  float a = vColor.a * face * smoothstep(vLo, vLo + 4.0, vY) * smoothstep(uNear.x, uNear.y, length(vRel)) * mix(1.0, uHigh.z, smoothstep(uHigh.x, uHigh.y, vY));
  if (a < 0.004) discard;   // nor take a stencil layer (drawChunkBorders3D)
  o = vec4(vColor.rgb, a);
}`;
// the line where each wall meets the terrain (or water): drawn from the walls themselves, where the scene's depth (a copy of
// the depth buffer, borderDepth) is within about a pixel of the wall's, measured in screen pixels from the two depths'
// gradients, so it's the same width everywhere and only ever lies on the wall's plane (no block face along a border lights
// up). Without a depth test: a wall behind a hill has the hill's depth in front of it, far from its own, so it draws nothing
const CONTOUR_FS = `#version 300 es
precision highp float; uniform highp sampler2D uDepth; uniform vec2 uNF, uNear; uniform float uPx, uFoot; uniform vec4 uEdge;
in vec4 vColor; in vec3 vRel; in float vY, vFade; flat in float vLo; flat in vec3 vN; out vec4 o;
float lin(float z) { float n = uNF.x, f = uNF.y; return 2.0 * n * f / (f + n - (2.0 * z - 1.0) * (f - n)); }
float at(ivec2 p) { return lin(texelFetch(uDepth, p, 0).r); }
float slope(float a, float s, float b) { return abs(b - s) < abs(s - a) ? b - s : s - a; }   // the gentler side: not across an edge
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float s = at(p), f = lin(gl_FragCoord.z), d = s - f;
  if (abs(d) > 40.0 * f * uFoot) discard;   // far from the ground here (40 pixels' worth): the cheap test first
  vec2 gf = vec2(dFdx(f), dFdy(f));
  float l = at(p - ivec2(1, 0)), r = at(p + ivec2(1, 0)), b = at(p - ivec2(0, 1)), t = at(p + ivec2(0, 1));
  vec2 g = vec2(slope(l, s, r), slope(b, s, t)) - gf;
  // at a jump in the scene's depth (a leaf's cut-out holes, the edge of a block in front) the two sides disagree wildly: the
  // speckle there isn't a line anyone can read
  vec2 jump = abs(vec2(r - s, t - s) - vec2(s - l, s - b));
  if (max(jump.x, jump.y) > 8.0 * f * uFoot + 4.0 * length(gf)) discard;
  // a block face lying in the wall's own plane has the wall's depth here and at every neighbour (to within the depth buffer's
  // steps, which are far finer than half a pixel's width): no line on it, only where the two cross. Its slope alone is no test:
  // the depth buffer's steps make it noise there, which drew shimmering stripes on such faces
  float tol = 0.5 * f * uFoot;
  vec4 off = abs(vec4(l - (f - gf.x), r - (f + gf.x), b - (f - gf.y), t - (f + gf.y)));
  if (abs(d) < tol && max(max(off.x, off.y), max(off.z, off.w)) < tol) discard;
  float w = abs(d) / length(g) / uPx;   // CSS px from where the two meet
  float edge = 1.0 - smoothstep(1.6, 2.2, w), core = 1.0 - smoothstep(0.8, 1.3, w);
  float a = vFade * edge * smoothstep(uNear.x, uNear.y, length(vRel));
  if (a <= 0.004) discard;
  o = vec4(mix(uEdge.rgb, vColor.rgb, core), a * mix(uEdge.a, 0.95, core));
}`;
let contourProg = null, borderDepth = null;   // borderDepth: {tex, fbo, w, h, ok}
/** Copy this frame's depth buffer into borderDepth.tex (a resolve of the multisampled one); false if the browser can't. */
function copyDepth() {
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    if (borderDepth?.ok === false) return false;
    if (!borderDepth || borderDepth.w !== w || borderDepth.h !== h) {
        if (borderDepth) { gl.deleteTexture(borderDepth.tex); gl.deleteFramebuffer(borderDepth.fbo); }
        const tex = gl.createTexture(), fbo = gl.createFramebuffer();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH24_STENCIL8, w, h);
        for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, tex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        borderDepth = {tex, fbo, w, h, ok: null};
    }
    if (borderDepth.ok === null) gl.getError();   // the first copy is checked: clear older errors
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, borderDepth.fbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (borderDepth.ok === null) { borderDepth.ok = gl.getError() === gl.NO_ERROR; if (!borderDepth.ok) console.warn('chunk borders: no depth copy, so no ground lines'); }
    return borderDepth.ok;
}
let wideProg = null, wideVao = null, wideBuf = null, planeProg = null, planeVao = null, planeBuf = null, borderGeo = null;
const WALL_CYAN = [0.35, 0.9, 1, 0.14], WALL_GOLD = [1, 0.72, 0.15, 0.18], WALL_YELLOW = [1, 0.92, 0.2, 0.2];
const EDGE_CYAN = [0.45, 0.95, 1, 0.75], EDGE_GOLD = [1, 0.75, 0.2, 0.95], EDGE_YELLOW = [1, 0.95, 0.25, 1];
const LINE_FLOATS = 12, PLANE_FLOATS = 12;
// The walls and their edge lines around (x0, z0) ± R chunks, relative to (x0, 0, z0), from yMin to yMax
function chunkWalls(x0, z0, R, yMin, yMax) {
    const planes = [], lines = [], mine = [];
    // the ground's heights every 4 blocks over the area (the map's height; at least the sea in the Overworld), for the band the
    // ground lines need: drawing them over the full height would cost a full-height wall's worth of fill for each
    const N = (2 * R + 2) * 4 + 1, gx0 = x0 - R * 16, gz0 = z0 - R * 16, hs = new Float32Array(N * N);
    let missing = 0;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const h = exact ? exactInfo(gx0 + i * 4, gz0 + j * 4)?.h : null;
        if (h == null) { missing++; hs[j * N + i] = NaN; } else hs[j * N + i] = DIMENSION === 'overworld' ? Math.max(h, PAGE_SEA) : h;
    }
    const groundBand = (i0, j0, di, dj) => {
        let lo = Infinity, hi = -Infinity;
        for (let s = 0; s <= 4; s++) { const h = hs[(j0 + dj * s) * N + i0 + di * s]; if (!(h >= -1e9)) return [yMin, yMax]; lo = Math.min(lo, h); hi = Math.max(hi, h); }
        return [Math.max(yMin, lo - 12), Math.min(yMax, hi + 16)];   // a margin for trees, overhangs and the map's coarser heights
    };
    const line = (out, ax, ay, az, bx, by, bz, col, w) => out.push(ax, ay, az, bx, by, bz, col[0], col[1], col[2], col[3], w, yMin);
    for (let ci = -R; ci <= R + 1; ci++) for (let cj = -R; cj <= R + 1; cj++) {
        const x = x0 + ci * 16, z = z0 + cj * 16;
        if (Math.abs(x) > BORDER || Math.abs(z) > BORDER) continue;
        for (const [di, dj] of [[1, 0], [0, 1]]) {   // the wall from corner (ci, cj) east (di) or south (dj)
            if (ci + di > R + 1 || cj + dj > R + 1 || Math.abs(x + di * 16) > BORDER || Math.abs(z + dj * 16) > BORDER) continue;
            const own = di ? ci === 0 && (cj === 0 || cj === 1) : cj === 0 && (ci === 0 || ci === 1);   // a wall of the chunk you're in
            const region = di ? z % 512 === 0 : x % 512 === 0;
            const ax = ci * 16, az = cj * 16, bx = ax + di * 16, bz = az + dj * 16;
            const [wall, edge] = own ? [WALL_YELLOW, EDGE_YELLOW] : region ? [WALL_GOLD, EDGE_GOLD] : [WALL_CYAN, EDGE_CYAN];
            planes.push([own, ax, az, bx, bz, yMin, yMax, ...wall, ...groundBand((ci + R) * 4, (cj + R) * 4, di, dj)]);
            line(own ? mine : lines, ax, yMax, az, bx, yMax, bz, edge, own ? 2 : 1.5);   // the top line
        }
        // the post at this corner
        const own = (ci === 0 || ci === 1) && (cj === 0 || cj === 1), reg = x % 512 === 0 && z % 512 === 0;
        line(own ? mine : lines, ci * 16, yMin, cj * 16, ci * 16, yMax, cj * 16, own ? EDGE_YELLOW : reg ? EDGE_GOLD : EDGE_CYAN, own ? 3 : reg ? 2 : 1.5);
    }
    // your chunk's walls first, then the nearest: the stencil (drawChunkBorders3D) keeps the first walls drawn on each pixel
    const d = p => p[0] ? -1 : Math.hypot((p[1] + p[3]) / 2 - 8, (p[2] + p[4]) / 2 - 8);
    planes.sort((a, b) => d(a) - d(b));
    return {lines: new Float32Array([...lines, ...mine]), planes: new Float32Array(planes.flatMap(p => p.slice(1))), missing};
}
function drawChunkBorders3D(c) {
    if (!wideProg) {
        const attrs = (vao, buf, layout, floats) => {
            gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            for (const [loc, size, at] of layout) {
                gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, floats * 4, at * 4); gl.vertexAttribDivisor(loc, 1);
            }
        };
        wideProg = program(WIDE_VS, WIDE_FS); wideVao = gl.createVertexArray(); wideBuf = gl.createBuffer();
        attrs(wideVao, wideBuf, [[0, 3, 0], [1, 3, 3], [2, 4, 6], [3, 1, 10], [4, 1, 11]], LINE_FLOATS);
        planeProg = program(PLANE_VS, PLANE_FS); contourProg = program(PLANE_VS, CONTOUR_FS); planeVao = gl.createVertexArray(); planeBuf = gl.createBuffer();
        attrs(planeVao, planeBuf, [[0, 4, 0], [1, 2, 4], [2, 4, 6], [3, 2, 10]], PLANE_FLOATS);
        gl.bindVertexArray(null);
    }
    const px = fly ? c.pos[0] : cam.x, pz = fly ? c.pos[2] : cam.z, x0 = Math.floor(px / 16) * 16, z0 = Math.floor(pz / 16) * 16;
    // the full build height: the Overworld's (Superflat's too) -64 to 320, the Nether's 0 to 128 (its roof), the End's 0 to 256
    const R = Math.max(8, opts.radius), yMin = DIMENSION === 'overworld' ? MINY : 0, yMax = DIMENSION === 'overworld' ? MINY + SECTIONS * 16 : DIMENSION === 'nether' ? 128 : 256;
    const key = x0 + ',' + z0 + ',' + R + ',' + yMin + ',' + yMax;
    const now = performance.now();
    if (borderGeo?.key !== key || (borderGeo.missing && now - borderGeo.at > 1000)) {   // (again while ground heights are missing)
        const {lines, planes, missing} = chunkWalls(x0, z0, R, yMin, yMax);
        gl.bindBuffer(gl.ARRAY_BUFFER, wideBuf); gl.bufferData(gl.ARRAY_BUFFER, lines, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, planeBuf); gl.bufferData(gl.ARRAY_BUFFER, planes, gl.STATIC_DRAW);
        borderGeo = {key, x0, z0, R, lines: lines.length / LINE_FLOATS, planes: planes.length / PLANE_FLOATS, missing, at: now};
    }
    const far = borderGeo.R * 16, refX = px - borderGeo.x0, refZ = pz - borderGeo.z0;
    // in 3D the walls rise past the camera (full height): fade them out as they come near it, or they'd close in on it as a
    // starburst; fly has no fade (uNear below zero)
    const near = fly ? [-2, -1] : [cam.dist * 0.3, cam.dist * 0.7];
    // in 3D the walls are strongest by the ground at the view's centre and fainter higher up, so where they meet the terrain
    // stands out (and the posts don't read as a starburst); in fly they're even all the way up. Full strength for `lo` blocks
    // over the ground, then easing to `f` at the top of the world (#137: by ground + 120 they had looked cut short)
    const high = (lo, f) => fly ? [1e5, 2e5, 1] : [ground + lo, Math.max(yMax, ground + 120), f];
    const shift = [borderGeo.x0 - c.pos[0], -c.pos[1], borderGeo.z0 - c.pos[2]];
    const hasDepth = copyDepth();   // before anything of ours is drawn
    gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.depthFunc(gl.LEQUAL);
    // the walls: depth-tested, fading with distance (more quickly in fly, where you look through many of them)
    let U = planeProg.u;
    gl.useProgram(planeProg.p); gl.bindVertexArray(planeVao);
    gl.uniformMatrix4fv(U.uVP, false, c.VP); gl.uniform3f(U.uShift, ...shift); gl.uniform2f(U.uRef, refX, refZ);
    gl.uniform1f(U.uFall, fly ? 64 : 120); gl.uniform1f(U.uFade0, far * 0.6); gl.uniform1f(U.uFade1, far + 8);
    gl.uniform1f(U.uAlpha, 1); gl.uniform1f(U.uCull, 0.015); gl.uniform1f(U.uGround, 0); gl.uniform2f(U.uNear, ...near); gl.uniform3f(U.uHigh, ...high(40, 0.4));
    // at most two walls on any pixel in 3D, one in fly (the nearest, as they're sorted): looking through many of them would
    // build up a haze
    gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.GREATER, fly ? 1 : 2, 0xff); gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
    // a block face lying on the border is in the wall's own plane: pulled a few depth steps towards the eye (in the depth
    // buffer's own units, so it holds at any distance and angle) the wall always wins there, without showing through anything
    // really in front of it
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -4);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, borderGeo.planes); stats.calls++;
    gl.disable(gl.POLYGON_OFFSET_FILL); gl.disable(gl.STENCIL_TEST);   // (cleared with the frame)
    if (hasDepth) {   // where the walls meet the ground
        U = contourProg.u;
        gl.useProgram(contourProg.p);
        gl.uniformMatrix4fv(U.uVP, false, c.VP); gl.uniform3f(U.uShift, ...shift); gl.uniform2f(U.uRef, refX, refZ);
        gl.uniform1f(U.uFall, 1e9); gl.uniform1f(U.uFade0, far * 0.6); gl.uniform1f(U.uFade1, far + 8); gl.uniform1f(U.uAlpha, 1); gl.uniform1f(U.uCull, -1); gl.uniform1f(U.uGround, 1);
        gl.uniform2f(U.uNear, ...near); gl.uniform2f(U.uNF, c.near, c.zfar); gl.uniform1f(U.uPx, devicePixelRatio || 1); gl.uniform4f(U.uEdge, 0.04, 0.05, 0.08, 0.6);
        gl.uniform1f(U.uFoot, 2 * c.tan / gl.drawingBufferHeight);   // a pixel's size per unit of distance
        const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
        gl.activeTexture(gl.TEXTURE15); gl.bindTexture(gl.TEXTURE_2D, borderDepth.tex); gl.uniform1i(U.uDepth, 15); gl.activeTexture(unit);
        gl.disable(gl.DEPTH_TEST); gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, borderGeo.planes); gl.enable(gl.DEPTH_TEST); stats.calls++;
    }
    // the edges
    U = wideProg.u;
    gl.useProgram(wideProg.p); gl.bindVertexArray(wideVao);
    gl.uniformMatrix4fv(U.uVP, false, c.VP); gl.uniform3f(U.uShift, ...shift); gl.uniform2f(U.uRef, refX, refZ);
    gl.uniform2f(U.uScreen, gl.drawingBufferWidth, gl.drawingBufferHeight); gl.uniform1f(U.uPx, devicePixelRatio || 1);
    gl.uniform1f(U.uFade0, far * 0.6); gl.uniform1f(U.uFade1, far + 8); gl.uniform2f(U.uNear, ...near); gl.uniform3f(U.uHigh, ...high(48, 0.45));
    const pass = (widen, edge, alpha) => { gl.uniform1f(U.uWiden, widen); gl.uniform4f(U.uEdge, ...edge); gl.uniform1f(U.uAlpha, alpha); gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, borderGeo.lines); stats.calls++; };
    gl.disable(gl.DEPTH_TEST); pass(0, [0, 0, 0, 0], 0.2); gl.enable(gl.DEPTH_TEST);   // faint, through terrain
    pass(1.5, [0.04, 0.05, 0.08, 0.5], 1);   // each with a thin dark edge (0.75 px a side) so they read on snow, water and sky
    gl.depthMask(true); gl.disable(gl.BLEND); gl.bindVertexArray(null);
}

// ---- input ----------------------------------------------------------------------------------------
const view = $('view');
let drag = null, keys = new Set(), lastCam = null, flight = null;
// a wheel zoom in 3D still to go: {left (log of the factor), px, py}, eased out over ~0.3 s by the frame loop (instant in 2D
// and with reduced motion)
let wheelZoom = null;
// read once per layout change, not every frame: clientWidth after the interface has touched the DOM forces a layout
let viewSize = null;
try { new ResizeObserver(() => { viewSize = null; }).observe(view); } catch { /* no ResizeObserver: measured every time */ }
const sizeOf = () => viewSize ?? (typeof ResizeObserver === 'function' ? (viewSize = [view.clientWidth, view.clientHeight]) : [view.clientWidth, view.clientHeight]);
view.addEventListener('contextmenu', e => e.preventDefault());
// Mouse: drag pans, right/Shift-drag turns and tilts. Touch: one finger pans; two fingers pinch to zoom, twist to
// turn, and slide together up or down to tilt. A two-finger gesture picks tilt or pinch/twist from its first ~12 px of
// movement and keeps it, so a pinch never tilts by accident. In fly mode one finger looks around (the pad moves).
const touches = new Map();   // pointerId -> {x, y}
let gesture = null;
const TWIST = -1;            // yaw per radian of finger twist: the world turns with the fingers
const twoPts = () => { const [a, b] = [...touches.values()]; return {a: {...a}, b: {...b}, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, d: Math.hypot(b.x - a.x, b.y - a.y), ang: Math.atan2(b.y - a.y, b.x - a.x)}; };
function startDrag(x, y, rotate) { const [W, H] = sizeOf(); drag = {x, y, rotate, anchor: groundAt(lastCam ?? camera(W, H), x, y, W, H)}; }
function startGesture() {
    const [W, H] = sizeOf(), g = twoPts();
    gesture = {...g, start: g, mode: null, anchor: groundAt(camera(W, H), g.mx, g.my, W, H)};
}
// A tap or click on the map, the 3D view or in fly (pointerup within ~6 px of its pointerdown, one finger, no gesture): finder.js
// picks the structure icon under it and opens its details in the Structures panel, as picking it from the list does. A pan, a
// turn or a look around moves further than that, so it never counts. In fly with the mouse captured (no cursor), a click picks
// the icon in the middle of the view (within AIM_PX: there's no cursor to aim with), which is ringed while it's there; the mouse
// is then let go, for the panel.
let tap = null, mouseAt = null;   // mouseAt: the cursor over the view (CSS px), for the hover ring and cursor
const TAP_PX = 6, PICK_PX = 14, AIM_PX = 24;
const locked = () => document.pointerLockElement === view;
view.addEventListener('pointerdown', e => {
    flight = null; wheelZoom = null;
    const touch = e.pointerType === 'touch', lock = !!fly && !touch && locked(), [W, H] = sizeOf();
    tap = (e.button === 0 || touch) && (!touch || (fly ? !drag : touches.size === 0))
        ? {id: e.pointerId, x: lock ? W / 2 : e.offsetX, y: lock ? H / 2 : e.offsetY, lock, moved: 0} : null;
    view.style.cursor = '';   // a drag shows its own cursor (ui.css), even from an icon
    if (fly) {
        // the first click captures the mouse to look around, unless it's on a structure icon: that one opens instead
        if (!touch && !lock && !globalThis.__finder?.hit?.(e.offsetX, e.offsetY, true)) { try { view.requestPointerLock?.()?.catch?.(() => {}); } catch { /* drag to look instead */ } }
        if (touch && drag) return;   // one finger looks; extra fingers are ignored
        drag = {x: e.offsetX, y: e.offsetY, look: true, id: e.pointerId}; return;
    }
    try { view.setPointerCapture(e.pointerId); } catch { /* already released */ }
    if (touch) {
        touches.set(e.pointerId, {x: e.offsetX, y: e.offsetY});
        if (touches.size === 2) { globalThis.__mapExport?.pointerCancel?.(); drag = null; tap = null; startGesture(); return; }
        if (touches.size > 2) return;
    }
    if (globalThis.__mapExport?.pointerDown?.(e, pickIn3D())) { tap = null; drag = null; return; }
    startDrag(e.offsetX, e.offsetY, e.button === 2 || e.shiftKey);
});
view.addEventListener('pointermove', e => {
    const [W, H] = sizeOf();
    if (e.pointerType !== 'touch') mouseAt = [e.offsetX, e.offsetY];
    if (fly) {
        const locked = document.pointerLockElement === view;
        if (tap && tap.id === e.pointerId) {   // a look around, not a tap
            tap.moved += Math.abs(e.movementX) + Math.abs(e.movementY);
            if (tap.lock ? tap.moved > TAP_PX : Math.hypot(e.offsetX - tap.x, e.offsetY - tap.y) > TAP_PX) tap = null;
        }
        if (!locked && !drag) pointerCursor(e);
        if (locked || (drag?.look && (drag.id === undefined || drag.id === e.pointerId))) {
            const dx = locked ? e.movementX : e.offsetX - drag.x, dy = locked ? e.movementY : e.offsetY - drag.y, k = e.pointerType === 'touch' ? 0.005 : 0.003;
            fly.yaw += dx * k; fly.pitch = Math.max(-1.55, Math.min(1.55, fly.pitch - dy * k));
            if (drag) { drag.x = e.offsetX; drag.y = e.offsetY; }
        }
        return;
    }
    if (tap && (tap.id !== e.pointerId || Math.hypot(e.offsetX - tap.x, e.offsetY - tap.y) > TAP_PX)) tap = null;
    if (globalThis.__mapExport?.pointerMove?.(e, pickIn3D())) {
        const cur = globalThis.__mapExport?.cursor?.(e.offsetX, e.offsetY, pickIn3D());
        if (cur) view.style.cursor = cur;
        return;
    }
    if (e.pointerType === 'touch' && touches.has(e.pointerId)) {
        touches.set(e.pointerId, {x: e.offsetX, y: e.offsetY});
        if (touches.size >= 2 && gesture) { twoFinger(W, H); return; }
    } else { hover(e.offsetX, e.offsetY, W, H); if (!drag) pointerCursor(e); }
    if (!drag) return;
    if (drag.rotate) { cam.yaw += (e.offsetX - drag.x) * 0.006; cam.tiltBias = Math.max(0, Math.min(0.9, cam.tiltBias - (e.offsetY - drag.y) * 0.004)); }
    else if (drag.anchor) { const p = groundAt(camera(W, H), e.offsetX, e.offsetY, W, H); if (p) { cam.x += drag.anchor[0] - p[0]; cam.z += drag.anchor[1] - p[1]; } }
    drag.x = e.offsetX; drag.y = e.offsetY;
});
function twoFinger(W, H) {
    const n = twoPts(), g = gesture;
    if (!g.mode) {
        const s = g.start, da = [n.a.x - s.a.x, n.a.y - s.a.y], db = [n.b.x - s.b.x, n.b.y - s.b.y];
        if (Math.max(Math.hypot(...da), Math.hypot(...db)) < 12) return;
        // both fingers mostly vertical, same direction, spacing about unchanged: a tilt; anything else: pinch/twist/pan
        const vertical = v => Math.abs(v[1]) > 1.5 * Math.abs(v[0]);
        const tilt = vertical(da) && vertical(db) && Math.sign(da[1]) === Math.sign(db[1]) && Math.abs(n.d - s.d) < 0.5 * Math.min(Math.abs(da[1]), Math.abs(db[1])) + 6;
        g.mode = tilt ? 'tilt' : 'pinch';
        Object.assign(g, {a: s.a, b: s.b, mx: s.mx, my: s.my, d: s.d, ang: s.ang});   // apply the movement so far too
    }
    if (g.mode === 'tilt') cam.tiltBias = Math.max(0, Math.min(0.9, cam.tiltBias - (n.my - g.my) * 0.005));
    else {
        let dAng = n.ang - g.ang; if (dAng > Math.PI) dAng -= 2 * Math.PI; else if (dAng < -Math.PI) dAng += 2 * Math.PI;
        cam.yaw += TWIST * dAng;
        if (n.d > 4 && g.d > 4) cam.dist = Math.max(MIN_DIST, Math.min(maxDist(), cam.dist * g.d / n.d));
        if (g.anchor) { const q = groundAt(camera(W, H), n.mx, n.my, W, H); if (q) { cam.x += g.anchor[0] - q[0]; cam.z += g.anchor[1] - q[1]; } }
    }
    Object.assign(g, {a: n.a, b: n.b, mx: n.mx, my: n.my, d: n.d, ang: n.ang});
}
/** Over a structure icon the cursor is a pointer; over a selection handle show its resize cursor. */
function pointerCursor(e) {
    if (e.pointerType !== 'touch') {
        const selCur = globalThis.__mapExport?.cursor?.(e.offsetX, e.offsetY, pickIn3D());
        if (selCur) { if (view.style.cursor !== selCur) view.style.cursor = selCur; return; }
    }
    const on = e.pointerType !== 'touch' && !!globalThis.__finder?.hit?.(e.offsetX, e.offsetY, pickIn3D(), PICK_PX);
    const want = on ? 'pointer' : '';
    if (view.style.cursor !== want) view.style.cursor = want;
}
view.addEventListener('pointerleave', () => { mouseAt = null; });
const endPointer = e => {
    if (e.type === 'pointerup' && globalThis.__mapExport?.pointerUp?.(e)) { tap = null; drag = null; touches.delete(e.pointerId); return; }
    if (e.type === 'pointercancel') globalThis.__mapExport?.pointerCancel?.();
    if (e.type === 'pointerup' && tap && tap.id === e.pointerId && (tap.lock || Math.hypot(e.offsetX - tap.x, e.offsetY - tap.y) <= TAP_PX)
        && globalThis.__finder?.tap?.(tap.x, tap.y, pickIn3D(), tap.lock ? AIM_PX : PICK_PX) && tap.lock) { try { document.exitPointerLock?.(); } catch { /* ok */ } }
    if (e.type !== 'pointermove') tap = null;
    if (fly) { if (!drag || drag.id === undefined || drag.id === e.pointerId) drag = null; return; }
    if (e.pointerType !== 'touch') { drag = null; return; }
    touches.delete(e.pointerId);
    if (touches.size >= 2) { startGesture(); return; }
    gesture = null; drag = null;
    if (touches.size === 1) { const [t] = touches.values(); startDrag(t.x, t.y, false); }   // carry on panning with the finger left
};
view.addEventListener('pointerup', endPointer);
view.addEventListener('pointercancel', endPointer);
// on-screen fly pad (touch): holding a button holds its key; "Fast" toggles the speed key
for (const b of document.querySelectorAll('#flypad [data-key]')) {
    const k = b.dataset.key, release = () => { keys.delete(k); b.classList.remove('held'); };
    b.addEventListener('pointerdown', e => { e.preventDefault(); try { b.setPointerCapture(e.pointerId); } catch { /* ok */ } keys.add(k); b.classList.add('held'); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, release);
    b.addEventListener('contextmenu', e => e.preventDefault());
}
for (const b of document.querySelectorAll('#flypad [data-toggle]')) b.addEventListener('click', () => {
    const k = b.dataset.toggle, on = !keys.has(k); on ? keys.add(k) : keys.delete(k); b.setAttribute('aria-pressed', String(on));
});
view.addEventListener('wheel', e => {
    e.preventDefault(); flight = null;
    if (fly) { fly.speed = Math.max(2, Math.min(200, fly.speed * Math.exp(-e.deltaY * 0.002))); return; }
    const f = Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.0016));
    if (mode !== '3d' || reduceMotion?.matches) { wheelZoom = null; zoomAt(f, e.offsetX, e.offsetY); return; }
    wheelZoom = {left: (wheelZoom?.left ?? 0) + Math.log(f), px: e.offsetX, py: e.offsetY};
}, {passive: false});
function zoomAt(factor, px, py) {
    // waiting for 3D (the camera held at the hand-off height): a closer zoom is remembered and flown to once 3D opens; moving
    // the view towards the cursor now would only slide the map, as the height can't follow
    if (mode === '2d' && enterAskedAt > 0 && factor < 1) { entryWant = Math.max(MIN_DIST, Math.min(entryWant ?? cam.dist, cam.dist * factor)); return; }
    const [W, H] = sizeOf(), before = groundAt(camera(W, H), px, py, W, H);
    cam.dist = Math.max(MIN_DIST, Math.min(maxDist(), cam.dist * factor));
    const after = groundAt(camera(W, H), px, py, W, H);
    if (before && after) { cam.x += before[0] - after[0]; cam.z += before[1] - after[1]; }
}
addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    const k = e.key.toLowerCase();
    if (k === 'f') { fly ? exitFly() : enterFly(); return; }
    if (k === 'escape' && fly) { exitFly(); return; }
    if (fly && (k === ' ' || k.startsWith('arrow'))) e.preventDefault();
    keys.add(k);
});
addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => { keys.clear(); document.querySelectorAll('#flypad [data-toggle]').forEach(b => b.setAttribute('aria-pressed', 'false')); });
function hover(px, py, W, H) {
    if (!lastCam || lastCam.fly) return;
    // the 2D map is drawn flat (drawMap), even zoomed in close enough for the 3D camera to tilt (Automatic 3D off): there the
    // point under the cursor comes from the map's own transform, so it matches the chunk lines drawn on it
    let p;
    if (mode === '2d' && fade === 0) { const zc = zoomOf(H), c = Math.cos(cam.yaw), s = Math.sin(cam.yaw), u = (px - W / 2) / zc, v = (py - H / 2) / zc; p = [cam.x + c * u - s * v, cam.z + s * u + c * v]; }
    else p = groundAt(lastCam, px, py, W, H);
    if (!p) return;
    if (exact) {
        const info = exactInfo(p[0], p[1]);
        $('hover').textContent = `${Math.floor(p[0])}, ${Math.floor(p[1])}` + (info ? ` · ${biomeLabel(VBIOMES[info.b])} · surface Y≈${Math.ceil(info.h)}` : ' · …');
        return;
    }
    const h = world.sample(p[0], p[1]);
    $('hover').textContent = `${Math.floor(p[0])}, ${Math.floor(p[1])} · ${BIOMES[world.b].name} · surface Y≈${Math.ceil(h)}`;
}

// ---- UI --------------------------------------------------------------------------------------------
/** Switch dimension in place (no reload): the camera's x/z converted (nether = overworld ÷ 8), the world, map, sky and
 *  structure sets reset; the workers rebuild their generator for the new dimension with the next job. */
function switchDim(to) {
    if (!DIMENSION_INFO[to] || to === DIMENSION) return;
    trackOnce('Explorer dimension', {dimension: to});
    const from = DIMENSION, p = fly ?? cam, px = Math.round(p.x), pz = Math.round(p.z), [x, z] = convertXZ(px, pz, from, to);
    DIMENSION = to; DIM = DIMENSION_INFO[to];
    xraySlice = [...SLICE_DEFAULT[to]];
    if (fly) { fly.x = x; fly.z = z; fly.y = to === 'nether' ? Math.min(fly.y, netherCut - 4) : fly.y; }
    cam.x = x; cam.z = z; flight = null; ground = to === 'overworld' ? 70 : 64;
    exactSets = worldJson ? setsOf(worldJson) : [];
    clearAll(); mapStarts.clear();
    try {
        const q = new URLSearchParams(location.hash.slice(1));
        q.set('x', x); q.set('z', z); q.delete('fly');
        if (to === 'overworld') q.delete('dim'); else q.set('dim', to);
        if (q.has('xrayy')) q.set('xrayy', sliceLink(xraySlice));
        history.replaceState(null, '', '#' + q);
    } catch { /* sandbox */ }
    syncDimUI();
    dispatchEvent(new CustomEvent('app-dimension', {detail: {dimension: to, from}}));
    say(`${DIM.label} · X ${x}, Z ${z}${from !== 'end' && to !== 'end' ? ` (from X ${px}, Z ${pz} in the ${DIMENSION_INFO[from].label})` : ''}`);
}
/** Controls that depend on the dimension: clouds (overworld only). */
function syncDimUI() { const el = $('clouds')?.closest('label, .check, div'); if (el) el.hidden = DIMENSION !== 'overworld'; }
// the view in the link (x, z, dist, yaw, tilt, or fly=x,y,z,yaw,pitch: what the page reads at start), so a refresh or a copied
// link comes back to the same place; written at most every 0.4 s, and only when it changed
let viewLink = '', viewAt = 0;
function linkView(now) {
    if (now - viewAt < 400) return;
    viewAt = now;
    const p = new URLSearchParams(location.hash.slice(1)), set = (k, v, keep) => { if (keep) p.set(k, String(v)); else p.delete(k); };
    if (fly) {
        p.set('fly', [fly.x.toFixed(1), fly.y.toFixed(1), fly.z.toFixed(1), fly.yaw.toFixed(3), fly.pitch.toFixed(3)].map(Number).join(','));
        for (const k of ['x', 'z', 'dist', 'yaw', 'tilt']) p.delete(k);
    } else {
        p.delete('fly');
        // in 3D zoomed out past the switch-over height (it stays 3D until further out), a refresh at that height would open the
        // map: just inside the 3D range instead, so it opens in 3D at almost the same zoom
        const d = mode === '3d' ? Math.min(cam.dist, enterDist() - 2) : cam.dist;
        p.set('x', String(Math.round(cam.x))); p.set('z', String(Math.round(cam.z))); p.set('dist', String(Math.round(d)));
        set('yaw', +cam.yaw.toFixed(3), Math.abs(cam.yaw) > 1e-3); set('tilt', +cam.tiltBias.toFixed(3), cam.tiltBias > 1e-3);
    }
    const s = p.toString().replace(/%2C/g, ',');   // (plain commas in fly=…: easier to read and share)
    if (s === viewLink) return;
    viewLink = s;
    try { history.replaceState(null, '', '#' + s); } catch { /* sandbox */ }
}
const setSeed = s => { seed = canonicalSeed(s); $('seed').value = seed; world = new World(seed); clearAll(); mapStarts.clear(); try { history.replaceState(null, '', '#seed=' + seed + (DIMENSION === 'overworld' ? '' : '&dim=' + DIMENSION) + (params.has('version') ? '&version=' + encodeURIComponent(params.get('version')) : '') + (WORLD_TYPE === 'normal' ? '' : '&type=' + WORLD_TYPE + (WORLD_TYPE === 'single_biome' ? '&biome=' + SINGLE_BIOME.slice(10) : WORLD_TYPE === 'flat' ? flatParams(FLAT_SPEC) : ''))); } catch { /* sandbox */ } };
$('seed').value = seed;
$('seed').onchange = () => { setSeed($('seed').value); track('Explorer seed', {how: 'typed'}); };
$('random').onclick = () => { setSeed(parseSeed('').seed); track('Explorer seed', {how: 'random'}); };   // a random 64-bit seed, as the game picks one
for (const k of ['exact', 'surface', 'cover', 'tint', 'budget', 'nearest']) { $(k).checked = opts[k]; $(k).onchange = () => { opts[k] = $(k).checked; }; }
$('clouds').checked = opts.clouds; syncDimUI();   // only the overworld has clouds
 $('clouds').onchange = () => { opts.clouds = $('clouds').checked; store.set('seedx-clouds', opts.clouds ? '1' : '0'); };
// automatic 3D (on by default): zooming in close on the map opens the 3D view. Off, the map stays 2D at every zoom (down to
// MIN_DIST); the 3D and Fly buttons still open 3D
$('auto3d').checked = opts.auto3d;
$('auto3d').onchange = () => { opts.auto3d = $('auto3d').checked; store.set('seedx-auto3d', opts.auto3d ? '1' : '0'); };
$('radius').value = opts.radius; $('radiusOut').textContent = opts.radius;
$('radius').oninput = () => { opts.radius = Number($('radius').value); $('radiusOut').textContent = opts.radius; };
$('sun').oninput = () => { opts.sun = Number($('sun').value) / 100; };
for (const v of FAR_STEPS) $('farView').add(new Option(v ? `${v} chunks` : 'Off', String(v)));
$('farView').value = String(opts.far);
$('farView').onchange = () => { opts.far = Number($('farView').value); store.set('seedx-far', String(opts.far)); if (!opts.far) lod.clear(); };
const setFov = d => { fovDeg = Math.min(110, Math.max(30, Math.round(d))); TAN3 = Math.tan(fovDeg * Math.PI / 360); cam.dist = Math.min(cam.dist, maxDist()); };
setFov(fovDeg);
$('mips').checked = opts.mips; $('mips').onchange = () => { opts.mips = $('mips').checked; applyFiltering(); };
$('ssaa').checked = opts.ssaa; $('ssaa').onchange = () => { opts.ssaa = $('ssaa').checked; };
$('flyin').onclick = () => { exitFly(); ask3d = true; flight = {from: cam.dist, to: 70, t0: performance.now(), ms: 4500}; cam.tiltBias = 0; };
$('flyout').onclick = () => { exitFly(); ask3d = false; enterAskedAt = 0; flight = {from: cam.dist, to: 4000, t0: performance.now(), ms: 2500}; cam.tiltBias = 0; };
$('flyMode').onclick = () => { fly ? exitFly() : enterFly(); };
$('bench').onclick = () => {
    if (mode !== '3d' || (!fly && cam.dist > EXACT_DIST)) { stats.benchResult = 'Zoom into 3D first (Fly in), then run the benchmark.'; return; }
    [...chunks.keys()].forEach(dropChunk); pendingChunks.clear(); uploads.length = 0; epoch++; pool.setEpoch(epoch);
    if (exact) { edgeStore.clear(); stats.exactCounters = []; pool.broadcast({type: 'flush'}); }   // cold: workers forget their chunks too
    stats.bench = {t0: performance.now(), workers: pool.size}; stats.benchResult = 'running…';
};
$('loadMojang').onclick = () => loadJar(null);
if (/^(release|snapshot|[\w.-]{2,40})$/.test(params.get('version') ?? '')) { const v = params.get('version'); if (![...$('gameVersion').options].some(o => o.value === v)) $('gameVersion').add(new Option(v, v)); $('gameVersion').value = v; }
$('gameVersion').onchange = () => loadJar(null);
// a link to another version opened over this page (only the #hash changes, so the browser doesn't reload): start again with it
addEventListener('hashchange', () => { const h = new URLSearchParams(location.hash.slice(1)); if (['version', 'type', 'biome', 'preset', 'layers', 'structures', 'features', 'lakes'].some(k => h.get(k) !== params.get(k))) location.reload(); });
$('jarFile').onchange = () => { const f = $('jarFile').files[0]; if (f) loadJar(f); };
// or drop the jar anywhere on the page
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dropping'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('dropping'); const f = [...(e.dataTransfer?.files ?? [])].find(f => /.jar$/i.test(f.name)); if (f) loadJar(f); });
// ---- structure finder: the approximate generator's DEFS, or the exact world's random_spread structure sets -------------
/** The structures the finder can locate in the current world: [{id, label, color, spacing}]. */
function structureList() {
    if (exact) return exactSets.map(s => ({id: s.id, label: s.id.replace('minecraft:', ''), color: s.color, spacing: s.spacing}));
    return DEFS.map(d => ({id: d.id, label: d.label, color: ICON[d.id] ?? '#fff', spacing: d.spacing}));
}
/** One block of grid cells of a structure set's starts (cached like the map's), computed in a worker. */
function exactStartsBlock(st, bx, bz) {
    const key = st.id + ',' + bx + ',' + bz;
    if (exactStarts.has(key)) return Promise.resolve(exactStarts.get(key));
    const e = mapEpoch;
    return new Promise(res => {
        let tries = 0;
        const go = () => {
            if (e !== mapEpoch || ++tries > 600) return res([]);
            if (!pool.run({type: 'starts', set: st.id, gx: bx * STARTS_BLOCK, gz: bz * STARTS_BLOCK, n: STARTS_BLOCK}, d => {
                const s = d.failed ? [] : d.starts ?? [];
                if (!d.failed && e === mapEpoch) exactStarts.set(key, s);
                res(s);
            })) setTimeout(go, 25);
        };
        go();
    });
}
/** Find the nearest structure of one kind and move the camera there. Resolves to {x, z, d, id} or null. */
async function locate(id) {
    track('Explorer locate', {structure: String(id).replace(/^minecraft:/, '')});
    const at = fly ? [fly.x, fly.z] : [cam.x, cam.z];
    let f = null;
    if (exact) {
        const st = exactSets.find(s => s.id === id); if (!st) return null;
        const bs = st.spacing * 16 * STARTS_BLOCK, bx0 = Math.floor(at[0] / bs), bz0 = Math.floor(at[1] / bs);
        for (let ring = 0, extra = 1; ring <= 3; ring++) {   // ring by ring, and one more ring after the first hit (a nearer one can sit there)
            const blocks = [];
            for (let dz = -ring; dz <= ring; dz++) for (let dx = -ring; dx <= ring; dx++) if (Math.max(Math.abs(dx), Math.abs(dz)) === ring) blocks.push([bx0 + dx, bz0 + dz]);
            for (const list of await Promise.all(blocks.map(([bx, bz]) => exactStartsBlock(st, bx, bz))))
                for (const s of list) { const d = Math.hypot(s.x - at[0], s.z - at[1]); if (!f || d < f.d) f = {x: s.x, z: s.z, y: s.y ?? PAGE_SEA, d, id: s.id}; }
            if (f && extra-- <= 0) break;
        }
    } else {
        const n = findNearest(world, id, at[0], at[1], 20);
        if (n) f = {...n, id};
    }
    if (!f) return null;
    if (fly) { fly.x = f.x - 30; fly.z = f.z + 30; fly.y = (f.y ?? PAGE_SEA) + 26; fly.yaw = Math.atan2(30, 30) - Math.PI / 2 + Math.PI / 4; fly.pitch = -0.5; }
    else { cam.x = f.x; cam.z = f.z; flight = {from: Math.max(cam.dist, 600), to: 110, t0: performance.now(), ms: 2200}; cam.tiltBias = 0.25; }
    return f;
}
/** Draw-ready copy of the current frame (3D view and 2D map, cross-faded as on screen, with the 3D view's structure icons), taken right after a frame is drawn. */
function screenshot() {
    return new Promise(res => requestAnimationFrame(() => {
        const out = document.createElement('canvas'); out.width = mapCanvas.width; out.height = mapCanvas.height;
        const x = out.getContext('2d');
        if (fade > 0) x.drawImage(glCanvas, 0, 0, out.width, out.height);
        if (fade < 1) { x.globalAlpha = 1 - fade; x.drawImage(mapCanvas, 0, 0); }
        if (iconsDrawn) { x.globalAlpha = fly ? 1 : fade; x.drawImage(iconCanvas, 0, 0); }   // the structure icons in 3D, as on the map
        out.toBlob(res, 'image/png');
    }));
}
// ---- block icons (the x-ray filter's picker, ui.js): every block drawn the same way, from the 3D view's own model quads ------
// The block's first state, its model's quads (every slot's first option, block-entity models included: chests, banners,
// heads), drawn in an isometric view from above the south-east corner, far quads first, each quad's texture mapped onto it
// (an affine map from three of its corners, clipped to the quad), with the quad's own directional shade (as the game's
// inventory) and plains tints. A plant (crossed sheets) reads as its sprite; a slab as a half block; a chest as a chest.
// Fluids (their quads are made in the shader): a cube of their still texture. Nothing is fetched: the visitor's own game data.
const blockIconCache = new Map(), iconTiles = new Map();
let blockIndex = null;
function iconTile(tex, tint, hi, shade) {   // a texture (its first frame) as a canvas, tinted and shaded: 16x16, or 64x64 for block entities
    const key = tex + ',' + tint + ',' + hi + ',' + shade;
    if (iconTiles.has(key)) return iconTiles.get(key);
    const G = assets.gpu, S = hi ? 64 : 16, data = hi ? G.hiData : G.texData, layer = tex * 4 < G.texInfo.length ? G.texInfo[tex * 4] : -1, o0 = layer * S * S * 4;
    let c = null;
    if (layer >= 0 && o0 + S * S * 4 <= data.length) {
        c = document.createElement('canvas'); c.width = c.height = S;
        const x = c.getContext('2d'), img = x.createImageData(S, S), tw = G.tintW;
        const tc = tint ? [0, 1, 2].map(k => G.tintTable[(tint * tw + 3) * 4 + k] / 255) : [1, 1, 1];   // column 3: plains
        for (let p = 0; p < S * S; p++) { for (let k = 0; k < 3; k++) img.data[p * 4 + k] = data[o0 + p * 4 + k] * tc[k] * shade; img.data[p * 4 + 3] = data[o0 + p * 4 + 3]; }
        x.putImageData(img, 0, 0);
    }
    iconTiles.set(key, c);
    return c;
}
function blockIcon(name) {
    if (!assets?.gpu?.texData) return null;
    if (blockIconCache.has(name)) return blockIconCache.get(name);
    const P_ = assets.payload, G = assets.gpu;
    if (!blockIndex || blockIndex.src !== P_) {   // block name → its first state
        const first = new Map();
        for (let s = 1; s < P_.N; s++) { const b = P_.stateBlock[s]; if (!first.has(b)) first.set(b, s); }
        blockIndex = {src: P_, byName: new Map(P_.blockNames.map((n, b) => [n.replace(/^minecraft:/, ''), first.get(b)]))};
    }
    const s = blockIndex.byName.get(name);
    const Z = 32, scr = (x, y, z) => [Z / 2 + (x - z) * Z / 2, Z / 2 - y * Z / 2 + (x + z) * Z / 4];   // a unit cube fills 32 x 32
    const quads = [];
    if (s) {
        // the model's quads: every slot's first option
        for (let sl = P_.stateSlot0[s], se = sl + P_.stateSlotN[s]; sl < se; sl++) {
            const op = P_.slotOpt0[sl];
            for (let q = P_.optQ0[op], qe = q + P_.optQN[op]; q < qe; q++) {
                const o = q * 20, fl = G.quadTex[o + 19];
                if (fl & 16) continue;   // (fluid quads: their shape is made in the shader)
                const c = [0, 1, 2, 3].map(k => [G.quadTex[o + k * 4], G.quadTex[o + k * 4 + 1], G.quadTex[o + k * 4 + 2], G.quadTex[o + k * 4 + 3]]);
                quads.push({c, tex: G.quadTex[o + 16], tint: G.quadTex[o + 17], shade: G.quadTex[o + 18], hi: (fl & 8) !== 0, depth: c.reduce((a, p) => a + p[0] + p[1] + p[2], 0) / 4});
            }
        }
        // no model quads (water, lava): a cube of the faces assets.js noted for the state
        if (!quads.length) for (const [d, sh, cs] of [[2, 1, [[0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1]]], [4, 0.8, [[0, 1, 1], [1, 1, 1], [1, 0, 1], [0, 0, 1]]], [0, 0.6, [[1, 1, 1], [1, 1, 0], [1, 0, 0], [1, 0, 1]]]]) {
            const o = (s * 6 + d) * 4, t = G.stateFace[o];
            if (t) quads.push({c: cs.map((p, k) => [...p, [0, 512 * 1024, 512 * 1024 + 512, 512][k]]), tex: t - 1, tint: G.stateFace[o + 1], shade: sh, hi: false, depth: 0});
        }
    }
    let url = null;
    if (quads.length) {
        const out = document.createElement('canvas'); out.width = out.height = Z;
        const ctx = out.getContext('2d'); ctx.imageSmoothingEnabled = false;
        quads.sort((a, b) => a.depth - b.depth);   // far (low x + y + z) first: the painter's order seen from +x +y +z
        let drawn = 0;
        for (const q of quads) {
            const tile = iconTile(q.tex, q.tint, q.hi, Math.round(q.shade * 100) / 100); if (!tile) continue;
            const S = tile.width, P = q.c.map(p => scr(p[0], p[1], p[2])), T = q.c.map(p => [Math.floor(p[3] / 1024) / 512 * S, (p[3] % 1024) / 512 * S]);
            // the affine map texture → screen through corners 0, 1, 3
            const [u0, v0] = T[0], du1 = T[1][0] - u0, dv1 = T[1][1] - v0, du3 = T[3][0] - u0, dv3 = T[3][1] - v0, det = du1 * dv3 - du3 * dv1;
            const area = (P[1][0] - P[0][0]) * (P[3][1] - P[0][1]) - (P[3][0] - P[0][0]) * (P[1][1] - P[0][1]);
            if (Math.abs(det) < 1e-9 || Math.abs(area) < 0.05) continue;   // edge-on to the view, or no texture area
            const ax = P[1][0] - P[0][0], ay = P[1][1] - P[0][1], bx = P[3][0] - P[0][0], by = P[3][1] - P[0][1];
            const a = (ax * dv3 - bx * dv1) / det, b = (ay * dv3 - by * dv1) / det, c = (bx * du1 - ax * du3) / det, d = (by * du1 - ay * du3) / det;
            ctx.save();
            ctx.beginPath(); P.forEach(([x, y], k) => k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.closePath(); ctx.clip();
            ctx.setTransform(a, b, c, d, P[0][0] - a * u0 - c * v0, P[0][1] - b * u0 - d * v0);
            ctx.drawImage(tile, 0, 0);
            ctx.restore(); drawn++;
        }
        if (drawn) url = out.toDataURL();
    }
    blockIconCache.set(name, url);
    return url;
}
/** Bounds of all final 3D chunks currently loaded on the GPU (inclusive block coords), or null if none. */
function loadedChunkBounds() {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const ch of chunks.values()) {
        if (ch.terrain) continue;
        x0 = Math.min(x0, ch.cx * 16); z0 = Math.min(z0, ch.cz * 16);
        x1 = Math.max(x1, ch.cx * 16 + 15); z1 = Math.max(z1, ch.cz * 16 + 15);
    }
    return Number.isFinite(x0) ? {x0, z0, x1, z1} : null;
}
/** Generate (or read from cache) and mesh the requested [cx, cz] chunks for .glb export, returning raw face arrays + gpu tables. */
async function exportChunks(coords, {signal, onProgress} = {}) {
    if (!assets) throw new Error('Game data or stand-in world is still loading.');
    if (!coords?.length) throw new Error('No chunks selected.');
    if (pool.workers.length === 0 && !pool.inline) pool.start();
    const myEpoch = epoch, mySeed = seed, myDim = DIMENSION, myCut = netherCut, myXray = xray, myExact = exact, mySv = savedOn();
    const myCaves = myDim === 'overworld' && !params.has('nocaves');
    const checkAlive = () => {
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (epoch !== myEpoch || seed !== mySeed || DIMENSION !== myDim || netherCut !== myCut) {
            throw new Error('The world changed during export. Try again.');
        }
    };
    const runQueued = msg => new Promise((resolve, reject) => {
        const step = () => {
            try { checkAlive(); } catch (e) { return reject(e); }
            let sent = null, settled = false;
            const onAbort = () => {
                if (settled) return;
                settled = true;
                if (sent) { pool.cancel(sent); exportJobs.delete(sent.id); }
                reject(new DOMException('Cancelled', 'AbortError'));
            };
            const cb = d => {
                if (sent) exportJobs.delete(sent.id);
                signal?.removeEventListener('abort', onAbort);
                if (settled) return;
                settled = true;
                if (d?.cancelled) return reject(new DOMException('Cancelled', 'AbortError'));
                if (d?.failed) return reject(new Error(d.error ?? d.exactUnavailable ?? 'Chunk worker job failed.'));
                resolve(d);
            };
            sent = pool.run(msg, cb);
            if (!sent) { setTimeout(step, 15); return; }
            exportJobs.add(sent.id);
            if (signal) {
                if (signal.aborted) { onAbort(); return; }
                signal.addEventListener('abort', onAbort, {once: true});
            }
        };
        step();
    });
    const runBatch = async (items, workerFn, concurrency) => {
        let next = 0, done = 0;
        const results = new Array(items.length);
        const runners = Array.from({length: Math.min(concurrency, items.length)}, async () => {
            while (true) {
                checkAlive();
                const i = next++;
                if (i >= items.length) return;
                results[i] = await workerFn(items[i], i);
                done++;
                if (done % 1 === 0) checkAlive();
            }
        });
        await Promise.all(runners);
        return results;
    };
    const conc = pool.inline ? 1 : Math.max(1, Math.min(pool.size * 2, pool.size + 4));
    const localEdges = new Map();
    const savedPayloads = new Map();
    if (myExact) {
        for (const [k, e] of edgeStore) localEdges.set(k, e);
        let genDone = 0;
        await runBatch(coords, async ([cx, cz]) => {
            const key = cx + ',' + cz;
            if (mySv) {
                const st = mySv.state(myDim, cx, cz);
                if (st === mySv.SAVED) {
                    const payload = mySv.payload(myDim, cx, cz);
                    if (payload) {
                        const d = await runQueued({type: 'saved', cx, cz, chunk: payload, adopt: true, prefer: ownerOf(cx, cz)});
                        if (d.full && d.edges?.[0]) {
                            const e = {...d.edges[0], worker: d.worker};
                            localEdges.set(key, e);
                            savedPayloads.set(key, payload);
                            genDone++; onProgress?.('gen', genDone, coords.length);
                            return;
                        }
                    }
                }
            }
            if (!localEdges.has(key)) {
                const owner = ownerOf(cx, cz);
                const d = await runQueued({type: 'gen', cx, cz, prefer: owner});
                savedNow(cx, cz);
                if (d.edges) for (const e of d.edges) localEdges.set(e.cx + ',' + e.cz, {...e, worker: d.worker});
            }
            genDone++; onProgress?.('gen', genDone, coords.length);
        }, conc);
    } else {
        onProgress?.('gen', coords.length, coords.length);
    }
    let meshDone = 0;
    const out = await runBatch(coords, async ([cx, cz]) => {
        const key = cx + ',' + cz;
        const msg = {type: 'chunk', cx, cz, caves: myCaves, ownEdges: myExact, ...showcaseMsg()};
        if (myXray) msg.xray = myXray;
        if (myExact) {
            const own = localEdges.get(key);
            if (own?.worker >= 0) msg.prefer = own.worker;
            msg.nb = NB_OFFSETS.map(([dx, dz], k) => {
                const e = localEdges.get((cx + dx) + ',' + (cz + dz));
                return e ? {L: e.L, s: e.sides[NB_SIDE[k]]} : null;
            });
            const svp = savedPayloads.get(key);
            if (svp) { msg.savedKey = true; msg.saved = svp; }
        }
        const d = await runQueued(msg);
        meshDone++; onProgress?.('mesh', meshDone, coords.length);
        return {
            cx, cz,
            opaque: d.opaque,
            groups: d.groups,
            water: d.water,
            pal: d.pal ? Int32Array.from(IDENT_PAL, i => d.pal[i] ?? d.pal[0]) : IDENT_PAL,
            maxY: d.maxY,
        };
    }, conc);
    checkAlive();
    return {chunks: out, gpu: assets.gpu, seed: mySeed, version: genVersion(), dimension: myDim, xray: !!myXray};
}
/** The interface's view of the explorer (ui.js): camera, modes, and the actions behind the hotbar, menus and chat commands. */
globalThis.__app = {
    cam, opts, params,
    get netherCut() { return netherCut; },
    /** The nether's cut height: regenerates the 3D chunks (the 2D biome map stays). */
    setNetherCut(y, live = false) {   // the renderer clips at the cut (draw3D): instant, nothing regenerated
        y = Math.max(32, Math.min(127, Math.round(y))); if (y === netherCut) return;
        netherCut = y;
        if (live) return;   // while the slider moves: the URL when it's let go
        if (DIMENSION === 'nether') lod.clear();   // the far view's voxels are cut at it: made again (until then they're clamped to it)
        try { const p = new URLSearchParams(location.hash.slice(1)); p.set('cut', y); history.replaceState(null, '', '#' + p); } catch { /* sandbox */ }
    },
    /** X-ray (#134): {mode, blocks, key} or null. setXray(mode | null, blocks): the loaded chunks are meshed again (the
     *  scheduler), nearest first; the link keeps it (&xray=, &xrayblocks= for the custom list). */
    get xray() { return xray; },
    /** Every block name the game data has ('minecraft:stone'…), for the x-ray filter's picker; [] before the data is in. */
    blockNames: () => assets?.payload?.blockNames ?? [],
    /** Icons for blocks (names without minecraft:), drawn here from the textures the 3D view already has: {name: data URL}.
     *  Blocks with nothing to draw from (air, light, barrier, block entities drawn from their 64x64 textures) are left out. */
    blockIcons: names => Object.fromEntries(names.map(n => [n, blockIcon(n)]).filter(([, u]) => u)),
    get xrayProgress() { return {left: stats.xrayLeft ?? 0, total: xrayRun.total, running: !!xrayRun.t0, ms: xrayRun.ms}; },
    get xrayAllowed() { return XRAY_ALLOWED; },
    setXray(mode, blocks = '') {
        if (!XRAY_ALLOWED) return null;   // (a live server's world)
        const next = xrayOf(mode, blocks);
        if ((next?.key ?? '') === (xray?.key ?? '')) return xray;
        xray = next;
        let n = 0; for (const ch of chunks.values()) if (!ch.terrain) n++;
        Object.assign(xrayRun, {t0: n ? performance.now() : 0, total: n, ms: 0});
        trackOnce('Explorer x-ray', {mode: next?.mode ?? 'off'});
        try {
            const p = new URLSearchParams(location.hash.slice(1));
            if (next) p.set('xray', next.mode); else p.delete('xray');
            if (next?.mode === 'custom') p.set('xrayblocks', next.blocks.join(',')); else p.delete('xrayblocks');
            if (next) p.set('xrayy', sliceLink(xraySlice)); else p.delete('xrayy');
            history.replaceState(null, '', '#' + p.toString().replace(/%2C/g, ','));
        } catch { /* sandbox */ }
        if (!next) { xrayMap.clear(); pendingSlice.clear(); }
        lastSchedule = -1e9;   // schedule the remeshes now, not at the next tick
        return xray;
    },
    /** X-ray on the 2D map (xray-map.js): the slice's heights [y0, y1], world Y. The map is cut again from the columns it has
     *  (no new jobs: a drag of the slider re-colours it as it goes). live (dragging): the link is left until the drag ends. */
    get xraySlice() { return [...xraySlice]; },
    setXraySlice(y0, y1 = y0, live = false) {
        if (!XRAY_ALLOWED) return null;   // (a live server's world)
        const next = parseSlice(`${y0}..${y1}`, DIMENSION);
        if (next[0] !== xraySlice[0] || next[1] !== xraySlice[1]) xraySlice = next;
        else if (live) return [...xraySlice];
        if (!live) try {
            const p = new URLSearchParams(location.hash.slice(1));
            if (xray) p.set('xrayy', sliceLink(xraySlice));
            history.replaceState(null, '', '#' + p.toString().replace(/%2C/g, ','));
        } catch { /* sandbox */ }
        return [...xraySlice];
    },
    /** The x-ray map's progress: {on, want, left, zoomIn, cut, needData} (want/left: chunks in reach of the middle). */
    get sliceProgress() {
        const s = stats.slice;
        return {on: !!xray && XRAY_ALLOWED && mode === '2d' && !fly, needData: !!xray && !sliceOn(), want: s?.want ?? 0, left: s?.left ?? 0, zoomIn: !!s?.zoomIn, cut: !!s?.cut,
            recut: stats.sliceQueue ?? 0, kb: Math.round(xrayMap.bytes / 1024), chunks: xrayMap.chunks, jobs: stats.slices ?? 0, jobMs: Math.round(stats.sliceMs ?? 0)};
    },
    /** The 2D map's height layer (#139): '' (off), 'shade', 'contours' or 'elevation'; kept in the link (&height=). */
    get heightMode() { return heightMode; },
    setHeightMode(m) {
        m = HEIGHT_MODES.includes(m) ? m : '';
        if (m === heightMode) return;
        heightMode = m;
        if (m) trackOnce('Explorer height map', {mode: m});
        try {
            const p = new URLSearchParams(location.hash.slice(1));
            if (m) p.set('height', m); else p.delete('height');
            history.replaceState(null, '', '#' + p.toString().replace(/%2C/g, ','));
        } catch { /* sandbox */ }
    },
    /** The contour lines' step at the map's zoom now, in blocks (the height layer's note). */
    get contourStep() { const [W, H] = sizeOf(); return contourStep(mapBpp(W, H)); },
    get dimension() { return DIMENSION; }, switchDimension: to => switchDim(to),
    /** The visitor's save (save-blocks.js SaveBlocks) whose finished chunks replace the generated ones, or null for none. */
    setSaveBlocks, get saveBlocks() { return saveBlocks; },
    /** The biomes a Single Biome world can have: the overworld biomes of the version in use. */
    singleBiomes: () => overworldTable(genVersion()).BIOMES.map(n => [n.slice(10), biomeLabel(n)]),   // #dim (demo/dimension.js), in place
    /** x, z of another dimension ('overworld' | 'nether'), converted to this one (overworld = nether × 8). */
    toHere: (x, z, from) => from && from !== DIMENSION ? convertXZ(x, z, from, DIMENSION) : [x, z],
    /** The matching overworld / nether position of x, z here (null in the End, which has no such mapping):
     *  {label, x, z} for the readouts. */
    otherXZ(x, z) {
        if (DIMENSION === 'end') return null;
        const to = DIMENSION === 'nether' ? 'overworld' : 'nether', [ox, oz] = convertXZ(Math.round(x), Math.round(z), DIMENSION, to);
        return {dim: to, label: DIMENSION_INFO[to].label, x: ox, z: oz};
    },
    get fly() { return fly; }, get mode() { return fly ? 'fly' : mode; }, get seed() { return seed; }, get exact() { return exact; }, get genVersion() { return genVersion(); },
    /** The world generator's data in use (exact.js packWorldgen, with the world type), or null: spawn-layer.js. */
    get genPack() { return genPack; },
    /** The superflat world's settings as the generator reads them (vanilla/flat.js flatSettings), or null: ui.js's Superflat string. */
    flatSettings: () => genPack?.worldType === 'flat' ? packLoader(genPack).flat : null,
    get assetLabel() { return assetLabel; }, get structuresOn() { return structuresOn; }, get ready() { return !!assets; }, get mapReady() { return !!assets || !!genPack; },
    get ground() { return ground; }, get fovDeg() { return fovDeg; }, get epoch() { return epoch; },
    /** The 2D map's epoch: changes only when the world generator does (seed, data, dimension), not with the 3D view. */
    get mapEpoch() { return mapEpoch; },
    /** How much of the structure templates the workers' generator has (finder.js: starts need 1, pieces 2). */
    get templateLevel() { return exact ? genPack?.templates ?? 0 : 0; },
    setSeed, setFov,
    goto(x, z) { x = clampB(x); z = clampB(z); if (fly) { fly.x = x; fly.z = z; } else { cam.x = x; cam.z = z; flight = null; } },
    flyIn: () => $('flyin').click(), flyOut: () => $('flyout').click(), toggleFly: () => { fly ? exitFly() : enterFly(); },
    structureList, locate, screenshot, mapLayers, loadedChunkBounds, exportChunks,
    /** The ground point (x, z) under a view pixel. */
    pick(px, py) { const [W, H] = sizeOf(); return groundAt(camera(W, H), px, py, W, H); },
    /** Zoom about the middle of the view (factor < 1 zooms in). */
    zoomBy(f) { flight = null; wheelZoom = null; if (fly) return; const [W, H] = sizeOf(); zoomAt(f, W / 2, H / 2); },
    /** CSS pixels per block on the 2D map (and the orbit camera's ground plane at the centre). */
    get pxPerBlock() { return zoomOf(sizeOf()[1]); },
    /** 2D map tiles in view: drawn at the view's detail, covered by a coarser stand-in, wanted. */
    /** What is still loading, for the indicator: 3D chunks (terrain + caves first, then trees, plants and buildings), far
     *  terrain tiles, and the map's structure icons. */
    get loadProgress() {
        const want = desiredChunkKeys.length; let terrain = 0, detail = 0;
        for (const k of desiredChunkKeys) { const c = chunks.get(k); if (c) { terrain++; if (!c.terrain) detail++; } }
        const far = lodOn() ? lod.progress : {have: Math.min(tiles.size, desiredTileCount), want: desiredTileCount};
        return {chunks: want, terrain, detail, far, near: useConductor() && opts.exact ? nearExact : null, entering: mode === '2d' && (enterAskedAt > 0 || (flight && flight.to < enterDist())),   // (from the moment a zoom heads for 3D)
            structures: exact ? globalThis.__finder?.loadingCells ?? 0 : 0};
    },
    get mapProgress() { return {have: stats.mapHave ?? 0, covered: (stats.mapHave ?? 0) + (stats.mapFallback ?? 0), want: stats.mapWant ?? 0}; },
    biomeAt(x, z) { if (exact) { const i = exactInfo(x, z); return i ? biomeLabel(VBIOMES[i.b]) : null; } world.sample(x, z); return BIOMES[world.b].name; },
};
function buildWorkerSelect() {
    const sel = $('workers'); sel.innerHTML = '';
    for (const n of [...new Set([1, 2, 4, 6, 8, 12, 16, 24, 32].filter(n => n <= hc).concat([hc, pool.size]))].sort((a, b) => a - b)) sel.add(new Option(n + (n === pool.size ? ' (default)' : ''), n));
    sel.value = pool.size;
    sel.onchange = () => { pool.terminate(); pool = new Pool(Number(sel.value)); stats.exactCounters = []; updateExact(); clearAll(); };
}

// ---- main loop --------------------------------------------------------------------------------------
let lastT = performance.now(), fpsAcc = [], statTimer = 0, lastSchedule = -1e9, lastMode = '';
function resize() {
    const dpr = Math.min(2, devicePixelRatio || 1), [W, H] = sizeOf();
    for (const cv of [glCanvas, mapCanvas, iconCanvas]) {
        if (!cv) continue;
        const k = cv === glCanvas && opts.ssaa ? Math.min(2, 4096 / (W * dpr), 4096 / (H * dpr)) : 1;
        const w = Math.round(W * dpr * k), h = Math.round(H * dpr * k);
        if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    }
    return dpr;
}
/** The fly camera in rock (#80). The main thread keeps meshes, not blocks: whether a block is a full opaque cube is asked of the
 *  worker that made its chunk (a 'column' job of one block), remembered for the blocks around the camera, one question at a
 *  time; a block not answered yet counts as last time's answer. eye: the eye's block (the fly view's ground height, exactInfo,
 *  is the far view's, too coarse on a hillside: in rock above it the view stayed in daylight, and every ray leaving the loaded
 *  chunks or reaching the world's floor without meeting a face showed the sky); near: the eye's block or a near-plane corner's
 *  (a wall within a few hundredths of a block: the near plane cuts into it; draw3D's caps); wall: all four corners' (the whole
 *  view starts inside the wall: as dark as with the eye in it). */
const rockProbe = {known: new Map(), busy: false, solidKeys: null, of: null, epoch: -1, eye: false, near: false, wall: false};
function blockSolid(bx, by, bz) {
    const R = rockProbe, key = bx + ',' + by + ',' + bz, k = R.known.get(key);
    if (k !== undefined || R.busy) return k;
    const cx = Math.floor(bx / 16), cz = Math.floor(bz / 16), ch = chunks.get(cx + ',' + cz);
    if (!ch) return false;   // (asked once the chunk is in)
    const want = epoch;
    R.busy = !!pool.run({type: 'column', cx, cz, x: bx, z: bz, y0: by, y1: by, prefer: ch.worker ?? -1}, d => {
        R.busy = false;
        if (want !== epoch) return;   // (another world: asked again)
        R.known.set(key, !d.failed && !!d.keys && R.solidKeys.has(d.keys[0]));
        if (R.known.size > 256) R.known.delete(R.known.keys().next().value);
    });
    return undefined;
}
function probeRock(c) {
    const R = rockProbe, p = assets?.payload;
    if (!exact || !pool || !p?.stateFlags || !c.fly) { R.eye = R.near = R.wall = false; return; }
    if (R.of !== p || R.epoch !== epoch) { R.of = p; R.epoch = epoch; R.known.clear(); R.solidKeys = new Set(p.keys.filter((k, s) => p.stateFlags[s] & 1)); }
    const at = v => blockSolid(Math.floor(v[0]), Math.floor(v[1]), Math.floor(v[2]));
    const eye = at(c.pos);
    if (eye !== undefined) R.eye = eye;
    let near = eye, open = eye === false, solid = 0, known = 0;
    const w = c.near * c.tan * c.aspect, h = c.near * c.tan;
    for (const [a, b] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        const s = at([0, 1, 2].map(i => c.pos[i] + c.d[i] * c.near + c.r[i] * w * a + c.u[i] * h * b));
        if (s !== undefined) known++;
        if (s) { near = true; solid++; } else if (s === undefined) open = false;
    }
    if (near) R.near = true; else if (open) R.near = false;
    if (known === 4) R.wall = solid === 4;   // the whole near plane in rock: nothing of the open air in view
}
function frame(now) {
    const dt = Math.min(100, now - lastT); lastT = now; fpsAcc.push(dt); if (fpsAcc.length > 60) fpsAcc.shift();
    const dpr = resize(), [W, H] = sizeOf();
    warmStep();
    // game data still loading: a neutral screen (no stand-in world that would be swapped out), or the map an earlier visit saved
    if (!assets && !genPack && bootMap && !fly) schedule(camera(W, H), W, H);
    if (!assets && !genPack && !(bootMap && mapTiles.size && !fly)) {
        mapCanvas.style.opacity = '1';
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#0d1117'; ctx.fillRect(0, 0, mapCanvas.width, mapCanvas.height);
        ctx.fillStyle = '#c9d1d9'; ctx.font = `${Math.round(15 * dpr)}px system-ui, sans-serif`; ctx.textAlign = 'center';
        const want = params.get('version'), named = want && !/^(release|snapshot)$/.test(want);
        ctx.fillText(`Loading Minecraft ${named ? want : 'game'} data…`, mapCanvas.width / 2, mapCanvas.height / 2 - 12 * dpr);
        ctx.fillStyle = '#8b949e'; ctx.font = `${Math.round(12 * dpr)}px system-ui, sans-serif`;
        ctx.fillText($('dataStatus').textContent.slice(0, 120), mapCanvas.width / 2, mapCanvas.height / 2 + 14 * dpr);
        ctx.textAlign = 'start';
        requestAnimationFrame(frame); return;
    }
    if (fly) {
        const sp = fly.speed * (keys.has('r') ? 5 : 1) * dt / 1000, cp = Math.cos(fly.pitch);
        const fwd = [Math.sin(fly.yaw) * cp, Math.sin(fly.pitch), -Math.cos(fly.yaw) * cp], right = [Math.cos(fly.yaw), 0, Math.sin(fly.yaw)];
        const mv = (v, s) => { fly.x += v[0] * s; fly.y += v[1] * s; fly.z += v[2] * s; };
        if (keys.has('w') || keys.has('arrowup')) mv(fwd, sp);
        if (keys.has('s') || keys.has('arrowdown')) mv(fwd, -sp);
        if (keys.has('a') || keys.has('arrowleft')) mv(right, -sp);
        if (keys.has('d') || keys.has('arrowright')) mv(right, sp);
        if (keys.has(' ')) fly.y += sp;
        if (keys.has('shift') || keys.has('c')) fly.y -= sp;
        fly.y = Math.max(MINY + 1.5, Math.min(400, fly.y));
        fly.x = clampB(fly.x); fly.z = clampB(fly.z);
        cam.x = fly.x; cam.z = fly.z; cam.dist = 60; mode = '3d';
        const surf = exact ? exactInfo(fly.x, fly.z)?.h ?? -1e9 : world.sample(fly.x, fly.z);
        probeRock(camera(W, H));
        underground = fly.y < surf - 3 || rockProbe.eye || rockProbe.wall; underwater = !underground && fly.y < PAGE_SEA - 0.1 && surf < fly.y;
    } else {
        underground = false; underwater = false;
        const pan = cam.dist * 0.0012 * dt, fx = Math.sin(cam.yaw), fz = -Math.cos(cam.yaw);
        if (keys.has('w') || keys.has('arrowup')) { cam.x += fx * pan; cam.z += fz * pan; }
        if (keys.has('s') || keys.has('arrowdown')) { cam.x -= fx * pan; cam.z -= fz * pan; }
        if (keys.has('a') || keys.has('arrowleft')) { cam.x += fz * pan; cam.z -= fx * pan; }
        if (keys.has('d') || keys.has('arrowright')) { cam.x -= fz * pan; cam.z += fx * pan; }
        if (keys.has('q')) cam.yaw -= 0.0015 * dt;
        if (keys.has('e')) cam.yaw += 0.0015 * dt;
        if (keys.has('=') || keys.has('+')) cam.dist = Math.max(MIN_DIST, cam.dist * (1 - 0.0015 * dt));
        if (keys.has('-')) cam.dist = Math.min(maxDist(), cam.dist * (1 + 0.0015 * dt));
        if (wheelZoom) {
            const step = Math.abs(wheelZoom.left) < 1e-3 ? wheelZoom.left : wheelZoom.left * (1 - Math.exp(-dt / 90));
            zoomAt(Math.exp(step), wheelZoom.px, wheelZoom.py); wheelZoom.left -= step;
            if (wheelZoom.left === 0) wheelZoom = null;
        }
        if (flight) { const t = Math.min(1, (now - flight.t0) / flight.ms), e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; cam.dist = flight.from * (flight.to / flight.from) ** e; if (t >= 1) flight = null; }
        cam.x = clampB(cam.x); cam.z = clampB(cam.z); if (cam.dist > maxDist()) cam.dist = maxDist();
        // zooming out of 3D: the camera turns north-up and looks straight down on the way, so the map takes over without a jump
        // (both reach zero as the distance reaches the hand-off; a big zoom step holds 3D a moment while they catch up)
        if (mode === '3d' && (cam.dist > outFrom + 1e-6 || cam.dist > exitDist()) && (cam.yaw || cam.tiltBias)) {
            const ex = exitDist(), start = Math.max(TILT_START, ex * 0.3);
            if (cam.dist > start) {
                cam.yaw = Math.atan2(Math.sin(cam.yaw), Math.cos(cam.yaw));   // the short way round to north
                const keep = Math.max(0, Math.min(1, (ex - cam.dist) / Math.max(1, ex - Math.max(start, outFrom)))), step = 0.008 * dt;
                const ease = v => { const t = v * keep; return Math.abs(t - v) > step ? v - Math.sign(v - t) * step : t; };
                cam.yaw = ease(cam.yaw); cam.tiltBias = ease(cam.tiltBias);
                if (Math.abs(cam.yaw) < 1e-3) cam.yaw = 0;
                if (cam.tiltBias < 1e-3) cam.tiltBias = 0;
            }
        }
        outFrom = cam.dist;
        const gh = Math.max(PAGE_SEA, exact ? exactInfo(cam.x, cam.z)?.h ?? ground : world.sample(cam.x, cam.z));
        ground += (gh - ground) * Math.min(1, dt / 250);
        // the eye kept clear of the ground under it: up at once (never a frame inside a hill), down gently as the ground falls away
        if (mode === '3d') { const need = orbitLift(W, H); camLift = need >= camLift ? need : camLift + (need - camLift) * Math.min(1, dt / 400); }
        else camLift = 0;
        // into 3D only once something can be shown there (the far view around the target): until then the camera holds at the
        // hand-off height (a link or a zoom asking for closer is remembered, and flown to once 3D is in); never an empty sky
        if (xrayLink3d && (mode === '3d' || cam.dist >= 500)) xrayLink3d = false;
        if (mode === '2d' && cam.dist < enterDist() && (auto3dOn() || ask3d) && (assets || genPack)) {
            enterAskedAt ||= now; entryWant = Math.min(entryWant ?? cam.dist, cam.dist);
            if (!assets) enterAskedAt = now;   // (the safety timeout below counts from when the block assets are in)
            // exact: every chunk near the target in, so the 3D view never opens on coarse voxels near the camera; the far view's
            // nodes around it get a moment more (0.4 s), then dissolve in where the visitor already is (waiting for them took
            // ~2.3 s on every entry)
            const exactIn = nearExact.want > 0 && nearExact.have >= nearExact.want;
            if (!exactIn) exactInAt = 0; else exactInAt ||= now;
            const ready = useConductor() && opts.exact ? (exactIn && (nearTilesReady || !opts.surface || now - exactInAt > ENTRY_FAR_WAIT)) || now - enterAskedAt > 45000
                : nearTilesReady || !opts.surface || (!lodOn() && now - enterAskedAt > ENTRY_WAIT) || now - enterAskedAt > 20000;
            if (assets && ready) {
                globalThis.__enterWhy = {conductor: useConductor(), exact, reg: !!pool?.reg, exactIn, nearTilesReady, waited: Math.round(now - enterAskedAt), near: {...nearExact}};   // (load-timing / diagnostics)
                mode = '3d'; enterAskedAt = 0; ask3d = false; mark('enter3d');
                if (entryWant < cam.dist - 1) flight = {t0: now, ms: 900, from: cam.dist, to: entryWant};
                entryWant = null;
            } else if (cam.dist < enterDist() - 1) { flight = null; cam.dist = enterDist() - 1; }
        }
        else { enterAskedAt = 0; entryWant = null; if (!flight) ask3d = false; }   // (the 3D button's request lasts its flight)
        if (mode === '3d' && cam.dist > exitDist() && !cam.yaw && !cam.tiltBias) mode = '2d';   // (once north-up and top-down)
    }
    fade = Math.max(0, Math.min(1, fade + (mode === '3d' ? 1 : -1) * dt / FADE_MS));
    mapCanvas.style.opacity = String(1 - fade);
    document.body.dataset.mode = fly ? 'fly' : mode;
    const c = camera(W, H); lastCam = c;
    // the ranked job list (and the far terrain's node picks) every 4th frame or so, not every frame: rebuilding it makes
    // thousands of short-lived job objects a second while the view loads, and their garbage cost 100+ ms collections
    // mid-flight; workers finishing in between refill from the last list (pump)
    if (now - lastSchedule >= 60 || mode !== lastMode) { lastSchedule = now; lastMode = mode; schedule(c, W, H); }
    else if (lodOn() && fade > 0 && (cam.dist < exitDist() * 1.25 || fly)) lod.schedule(null, lodPick(c, H));   // the far picks follow the camera every frame
    uploads.sort((a, b) => a.pri - b.pri);
    const t0 = performance.now(); let up = 0;
    while (uploads.length && (!opts.budget || performance.now() - t0 < 4 || up === 0)) {
        const u = uploads.shift(), t1 = performance.now(); upload(u); up++;
        // per kind: count, total and longest ms on the main thread (debugging and tools/vtest/browser/upload-timing.mjs: __demo.stats.upl)
        const ms = performance.now() - t1, k = u.kind === 'chunk' ? (u.relit ? 'relit' : u.terrain ? 'terrain' : 'chunk') : u.kind, s = (stats.upl ??= {})[k] ??= {n: 0, ms: 0, max: 0, over: 0};
        s.n++; s.ms += ms; s.max = Math.max(s.max, ms); if (ms > 4) s.over++;
    }
    stats.uploadMs = performance.now() - t0;
    if (fade > 0) draw3D(c); else Object.assign(stats, {calls: 0, faces: 0, tris: 0, solids: 0, visibleChunks: 0});
    if (fade < 1) drawMap(W, H, dpr);
    drawIcons3D(c, W, H, dpr);
    drawMinimap(now, W, H, dpr);
    linkView(now);
    cornerLabels(c, now);
    globalThis.__markers?.frame({seed, dimension: DIMENSION, project: markerProjector(c, W, H)});   // markers.js: spawn, players
    if (stats.bench && desiredChunkKeys.length && desiredChunkKeys.every(hasFinal)) {
        const ms = now - stats.bench.t0;
        stats.benchResult = `${desiredChunkKeys.length} chunks in ${ms.toFixed(0)} ms with ${stats.bench.workers} worker${stats.bench.workers > 1 ? 's' : ''} → ${(desiredChunkKeys.length / ms * 1000).toFixed(0)} chunks/s`;
        stats.bench = null;
    }
    if (now - statTimer > 250) { statTimer = now; renderStats(); }
    requestAnimationFrame(frame);
}
// The block coordinates of your chunk's four corner blocks, in 3D and fly with chunk borders on (markers.js labels), each at
// its corner post where it meets the ground (the map's height there, or the sea). Remade when you cross into another chunk,
// and once a second while a height isn't known yet.
let cornersKey = '', cornersAt = 0, cornersMissing = false;
function cornerLabels(c, now) {
    const on = mapLayers.chunks && (fly || fade >= 0.5);
    const px = fly ? c.pos[0] : cam.x, pz = fly ? c.pos[2] : cam.z, x0 = Math.floor(px / 16) * 16, z0 = Math.floor(pz / 16) * 16;
    const key = on ? x0 + ',' + z0 + ',' + DIMENSION + ',' + seed : '';
    if (key === cornersKey && !(on && cornersMissing && now - cornersAt > 1000)) return;
    cornersKey = key; cornersAt = now; cornersMissing = false;
    const num = v => String(v).replace('-', '−');
    const list = !on ? [] : [[0, 0], [15, 0], [0, 15], [15, 15]].map(([i, j]) => {
        const bx = x0 + i, bz = z0 + j, postX = x0 + (i ? 16 : 0), postZ = z0 + (j ? 16 : 0);
        let h = exact ? exactInfo(bx, bz)?.h : null;
        if (h == null) { cornersMissing = true; h = ground; }
        if (DIMENSION === 'overworld') h = Math.max(h, PAGE_SEA);
        const label = `${num(bx)}, ${num(bz)}`;
        return {x: postX, y: h + 1, z: postZ, dim: DIMENSION, kind: 'label', label, tip: label};
    });
    globalThis.__markers?.set?.('corners', list);
}
/** Where a world point is on screen in CSS pixels (markers.js): on the 2D map while it shows, else in the 3D view (null behind
 *  the camera). The 3D view's matrix is camera-relative: the camera's position comes off first. */
function markerProjector(c, W, H) {
    if (fade < 0.5 && !fly) {
        const zc = zoomOf(H), co = Math.cos(cam.yaw), si = Math.sin(cam.yaw);
        return (x, y, z) => { const dx = x - cam.x, dz = z - cam.z; return [W / 2 + (co * dx + si * dz) * zc, H / 2 + (-si * dx + co * dz) * zc]; };
    }
    return projector3D(c, W, H);
}
/** Where a world point is in the 3D view in CSS pixels (null behind the camera). */
function projector3D(c, W, H) {
    const M = c.VP, [px, py, pz] = c.pos;
    return (x, y, z) => {
        x -= px; y -= py; z -= pz;
        const w = M[3] * x + M[7] * y + M[11] * z + M[15];
        return w <= 1e-3 ? null : [(1 + (M[0] * x + M[4] * y + M[8] * z + M[12]) / w) * W / 2, (1 - (M[1] * x + M[5] * y + M[9] * z + M[13]) / w) * H / 2];
    };
}
// The structure icons over the 3D view and fly (finder.js icons3D): the structures within reach of the camera (in 3D a few times
// its distance, in fly a fixed range), each at the surface over it. Cleared once, not every frame, while the 2D map shows.
const ICONS_FLY_R = 1024;
let iconsDrawn = false;
const iconsOn = () => (fly || fade > 0) && exact && !!globalThis.__finder?.icons3D;
/** Whether a click or tap picks from the 3D view's icons, not the map's (the same hand-off as markerProjector). */
const pickIn3D = () => !!fly || fade >= 0.5;
function drawIcons3D(c, W, H, dpr) {
    if (!ictx) return;
    if (!iconsOn()) {
        if (iconsDrawn) { ictx.setTransform(1, 0, 0, 1, 0, 0); ictx.clearRect(0, 0, iconCanvas.width, iconCanvas.height); iconsDrawn = false; globalThis.__finder?.icons3D?.(ictx, null); }
        return;
    }
    iconsDrawn = true;
    iconCanvas.style.opacity = String(fly ? 1 : fade);
    ictx.setTransform(1, 0, 0, 1, 0, 0); ictx.clearRect(0, 0, iconCanvas.width, iconCanvas.height);
    const p = fly ?? cam, R = fly ? ICONS_FLY_R : Math.max(384, Math.min(2048, cam.dist * 3));
    const top = DIMENSION === 'nether' ? netherCut : Infinity;   // the nether's roof is cut away: its icons sit at the cut, not on the roof
    const height = (x, z) => Math.min(top, Math.max(PAGE_SEA, exactInfo(x, z)?.h ?? ground));
    globalThis.__finder.aim = fly && locked() ? [W / 2, H / 2, AIM_PX] : mouseAt && [...mouseAt, PICK_PX];
    globalThis.__finder.icons3D(ictx, {project: projector3D(c, W, H), x: p.x, z: p.z, R, dpr, height});
}
function exactSummary() {
    let gen = 0, nb = 0, main = 0, cache = 0;
    for (const c of stats.exactCounters) if (c) { gen += c.generated; nb += c.neighbourGen; main += c.fromMain; cache += c.fromCache; }
    const borders = nb + main + cache;
    const gm = stats.genMs.length ? stats.genMs.reduce((a, b) => a + b, 0) / stats.genMs.length : 0;
    return gen ? ` · ${gen} chunks generated (${gm.toFixed(0)} ms each, per worker) · borders: ${(100 * main / borders).toFixed(0)}% handed over, ${(100 * cache / borders).toFixed(0)}% cached, ${(100 * nb / borders).toFixed(0)}% generated` : '';
}
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n));
function renderStats() {
    const now = performance.now(); stats.done = stats.done.filter(t => now - t < 2000);
    const fps = 1000 / (fpsAcc.reduce((a, b) => a + b, 0) / fpsAcc.length), ready = desiredChunkKeys.filter(hasFinal).length, naive = stats.solids * 12;
    const rows = [
        ['Mode', fly ? `Fly · Y ${fly.y.toFixed(0)}${underground ? ' · underground' : underwater ? ' · underwater' : ''} · speed ${fly.speed.toFixed(0)}` : mode === '3d' ? `3D (distance ${cam.dist.toFixed(0)})` : `2D map (${stats.bpp ?? '–'} blocks/px)`],
        ['Generator', exact ? `Minecraft ${genVersion()}${typeName(genPack)} (exact)` + exactSummary() : 'approximate'],
        ['Workers', pool.inline ? 'main thread (workers unavailable here)' : `${pool.size} · ${pool.inflight} in flight · ${stats.queued ?? 0} wanted · ${pool.cancelled} cancelled`],
        ...(useConductor() ? [['Exact pipeline', `${conductor.stats.proto} proto chunks · ${conductor.stats.deco} decorations · ${conductor.stats.final} finished · ${conductor.live} records kept · ${conductor.lost.size} lost · ${conductor.stats.failed} failed`]] : []),
        ['Exact chunks', desiredChunkKeys.length ? `${ready}/${desiredChunkKeys.length} · ${(stats.done.length / 2).toFixed(0)}/s` + (stats.terrainBuilt ? ` · ${stats.terrainBuilt} terrain previews` : '') : `${chunks.size} cached`],
        ['Per chunk (worker, last 60)', stats.recent.length ? `gen ${(stats.recent.reduce((s, r) => s + r[0], 0) / stats.recent.length).toFixed(1)} ms · mesh+light ${(stats.recent.reduce((s, r) => s + r[1], 0) / stats.recent.length).toFixed(1)} ms` : '–'],
        ['Relit (light across edges)', `${stats.relit} (${stats.relitCached} from cache) · ${stats.relitMs.length ? (stats.relitMs.reduce((a, b) => a + b, 0) / stats.relitMs.length).toFixed(1) : '–'} ms · ${relightWanted.size + pendingRelight.size} waiting`],
        lodOn() ? ['Far view (voxel LOD)', (l => `${opts.far} chunks · ${l.have}/${l.want} in view · ${l.haveAll}/${l.wantAll} nodes · ${l.drawn} drawn · ${fmt(l.quads)} quads · ${l.MB.toFixed(1)} MB · ${l.made} made (${l.cached} cached) · gen ${l.genMs.toFixed(0)} ms · mesh ${l.meshMs.toFixed(0)} ms`)(lod.stats())]
            : ['Surface LOD tiles', `${tiles.size}/${desiredTileCount}`],
        ['Draw calls', fmt(stats.calls) + (stats.sections ? ` · ${fmt(stats.sections)} sections reached` : '')],
        ['Quad instances', fmt(stats.faces) + ` (${fmt(stats.faces * 12 / 1024)} KB)`],
        ['As naive cubes', stats.solids ? `${fmt(naive)} tris → ${(naive / Math.max(1, stats.faces * 2)).toFixed(1)}× more` : '–'],
        ['GPU buffers', ((gpuBytes + lod.bytes) / 1048576).toFixed(1) + ' MB'],
        ['FPS', fps.toFixed(0)],
    ];
    $('stats').innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
    $('benchOut').textContent = stats.benchResult || '';
    $('distBar').style.width = Math.max(0, Math.min(100, 100 * Math.log(maxDist() / cam.dist) / Math.log(maxDist() / MIN_DIST))) + '%';
}

// debugging/profiling hook (read-only use from the console)
/** Test hooks: this frame drawn two ways (same camera and clock), the pixels that differ. caveDiff: with every chunk face, then
 *  without the cave faces. lodDiff: the far view whole, then only its faces that can face the eye. cullDiff: every chunk
 *  section, then only those the section walk reaches. */
function drawTwice(setA, setB) {
    const c = lastCam; if (!c || fade <= 0) return null;
    const t = performance.now(), realNow = performance.now, W = glCanvas.width, H = glCanvas.height, a = new Uint8Array(W * H * 4), b = new Uint8Array(W * H * 4);
    try {
        performance.now = () => t;
        setA(); draw3D(c); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, a); const A = {faces: stats.faces, tris: stats.tris, calls: stats.calls};
        setB(); draw3D(c); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b); const B = {faces: stats.faces, tris: stats.tris, calls: stats.calls};
        let diff = 0; for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) diff++;
        let mask = null;
        if (diff) {   // where they differ (red, over the second frame dimmed), as a PNG data URL: for a look at what changed
            const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const cx2 = cv.getContext('2d'), im = cx2.createImageData(W, H);
            for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = ((H - 1 - y) * W + x) * 4, o = (y * W + x) * 4, d = a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2];
                im.data[o] = d ? 255 : b[i] >> 2; im.data[o + 1] = d ? 0 : b[i + 1] >> 2; im.data[o + 2] = d ? 0 : b[i + 2] >> 2; im.data[o + 3] = 255; }
            cx2.putImageData(im, 0, 0); mask = cv.toDataURL('image/png');
        }
        return {diff, pixels: W * H, A, B, mask};
    } finally { performance.now = realNow; caveForce = null; noCull = false; lod.faceCull = true; lod.plainWide = true; }
}
function caveDiff() {
    const r = drawTwice(() => { caveForce = true; }, () => { caveForce = false; });
    return r && {diff: r.diff, pixels: r.pixels, facesAll: r.A.faces, facesSurf: r.B.faces, caveNow: caveView(lastCam), mask: r.mask};
}
/** Every chunk section drawn, then only those the section walk reaches: hidden sections only, so (next to) nothing may change. */
const cullDiff = () => drawTwice(() => { noCull = true; }, () => { noCull = false; });
/** Test hook: this frame (far view included; no sky, water or clouds; cut-outs drawn whole) over magenta, with the chunk faces'
 *  back sides drawn magenta: a magenta pixel below the horizon looks into a chunk's solid, or through the terrain, by a hole. Returns the count and a mask. */
function holes() {
    const c = lastCam; if (!c || fade <= 0) return null;
    const t = performance.now(), realNow = performance.now, W = glCanvas.width, H = glCanvas.height, a = new Uint8Array(W * H * 4);
    try { performance.now = () => t; holeTest = true; draw3D(c); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, a); }
    finally { performance.now = realNow; holeTest = false; }
    // magenta reached from the top edge (rows are bottom-up) is the open sky; what is left is holes
    const mag = new Uint8Array(W * H); for (let k = 0; k < W * H; k++) mag[k] = a[k * 4] === 255 && a[k * 4 + 1] === 0 && a[k * 4 + 2] === 255 ? 1 : 0;
    const stack = []; for (let x = 0; x < W; x++) { const k = (H - 1) * W + x; if (mag[k] === 1) { mag[k] = 2; stack.push(k); } }
    while (stack.length) { const k = stack.pop(), x = k % W;
        for (const j of [x > 0 ? k - 1 : -1, x < W - 1 ? k + 1 : -1, k - W, k + W]) if (j >= 0 && j < W * H && mag[j] === 1) { mag[j] = 2; stack.push(j); } }
    const hole = i => mag[i >> 2] === 1;
    let n = 0; for (let k = 0; k < W * H; k++) if (mag[k] === 1) n++;
    let mask = null;
    if (n) {   // the holes (magenta) over the frame dimmed, as a PNG data URL
        const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const cx2 = cv.getContext('2d'), im = cx2.createImageData(W, H);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = ((H - 1 - y) * W + x) * 4, o = (y * W + x) * 4, h = hole(i);
            im.data[o] = h ? 255 : a[i] >> 2; im.data[o + 1] = h ? 0 : a[i + 1] >> 2; im.data[o + 2] = h ? 255 : a[i + 2] >> 2; im.data[o + 3] = 255; }
        cx2.putImageData(im, 0, 0); mask = cv.toDataURL('image/png');
    }
    return {holes: n, pixels: W * H, mask};
}
const lodDiff = () => drawTwice(() => { lod.faceCull = false; lod.plainWide = false; }, () => { lod.faceCull = true; lod.plainWide = true; });
globalThis.__demo = {caveDiff, lodDiff, cullDiff, holes, get xrayMap() { return xrayMap; }, get jstarts() { return {done: jstarts.done.size, asked: jstarts.asked.size, want: jstarts.want.size}; },get mapTileCount() { return mapTiles.size; }, get genPack() { return genPack; }, get mapPacked() { return mapPacked.size; }, get mapWorkers() { return mapPool?.workers.length ?? 0; }, get cam() { return cam; }, get lastCam() { return lastCam; }, get assets() { return assets; }, conductor, get edges() { return edgeStore.size; }, get idb() { return idbKnown ? idbKnown.size : 'loading'; }, gpuMs, get pool() { return pool; }, get exact() { return exact; }, get stats() { return stats; }, get chunks() { return chunks; },
    get desired() { return desiredChunkKeys; }, get uploadsQueued() { return uploads.length; }, get tiles() { return {have: tiles.size, want: desiredTileCount}; }, get gpuBytes() { return gpuBytes + lod.bytes; }, get lod() { return lodOn() ? lod.stats() : null; }, get lodView() { return lod; },
    exactInfo: (x, z) => exactInfo(x, z), get camLift() { return camLift; }, get rockProbe() { return rockProbe; },
    /** Test hook: the block states of column x, z (y0..y1) as this page's workers generate them (exact or approximate). */
    column: (x, z, y0 = -64, y1 = 319) => new Promise(res => {
        const go = () => { if (!pool.run({type: 'column', cx: Math.floor(x / 16), cz: Math.floor(z / 16), x, z, y0, y1}, d => res(d.keys))) setTimeout(go, 20); }; go(); })};

// ---- start: the real game data (this browser's cache, the page's bundle or Mojang); until it is installed the map shows a
// neutral loading screen — the procedural stand-in world (a different world) only if that fails, or with #procedural ----
async function standIn() {
    if (assets) return;
    await install(fallbackSource(), 'Procedural stand-in world');
    $('badge').dataset.standin = '1'; $('badge').title = 'procedural stand-in world (the game data could not be loaded)';
    $('dataStatus').textContent = 'Procedural stand-in world — ' + $('dataStatus').textContent;
}
(async () => {
    // workers: half the logical CPUs, at most 8 (#workers=N overrides). The exact pipeline's throughput stops growing at ~6-8
    // workers here (memory bandwidth; decoration is allocation-heavy) while more workers starve the main thread / GPU process
    // and cost memory (~25-40 MB each with features).
    mark('pool0');
    // the workers start once the generator's fingerprint is in (or after 1.5 s): until then the page's own modules, the
    // fingerprint's fetches and the saved map have the network and the CPU to themselves, and nothing needs a worker before
    // the game data is read
    pool = new Pool(Math.max(1, Math.min(Number(params.get('workers')) || Math.min(8, Math.max(2, hc >> 1)), 32)), true);
    // when this visit's map is saved, they also wait for it to be drawn (or for a tile it lacks): on a phone the page, its
    // saved map and eight workers starting up share a few slow cores
    const later = ms => new Promise(r => setTimeout(r, ms));
    Promise.race([generatorFingerprint(), later(1500)]).then(() => Promise.race([bootMapP, later(500)]))
        .then(saved => saved ? Promise.race([firstMap, savedMiss, later(2000)]) : null)
        .then(() => { if (pool.workers.length === 0) { pool.start(); mark('workers'); } });
    buildWorkerSelect(); updateExact();
    if (params.has('procedural')) await standIn();
    if (params.get('fly')) {   // #fly=x,y,z,yaw,pitch: start in the fly camera (shareable cave views)
        const [x, y, z, yaw = 0, pitch = 0] = params.get('fly').split(',').map(Number);
        fly = {x, y, z, yaw, pitch, speed: 14}; cam.x = x; cam.z = z; mode = '3d'; fade = 1; document.body.classList.add('flying');
    }
    requestAnimationFrame(frame);
    // prefer cached 26.3 data (the version the exact generator ports), then any other cached version
    mark('pool');
    const cached = pickCached(await versionsP);
    // game data attached to the page (the artifact passes its asset id as #data=<id>) comes first
    const dataId = /^[0-9a-f]{32}$/.test(params.get('data') ?? '') ? params.get('data') : null;
    if (dataId) {
        try {
            const b = await loadBundle(dataId, m => { $('dataStatus').textContent = m; });
            await installWorldgen(b.files);
            $('dataStatus').textContent = 'Compiling block models, textures and structures…';
            await install(versionedSource(jarSource(b.files, decodePng), b.files, decodePng, b.version), `Minecraft ${b.version} (attached to this page${b.source === 'cache' ? ', from this browser\x27s cache' : ''})`);
            return;
        } catch (e) { console.warn('attached game data', e); }
    }
    if (params.has('version')) { await loadJar(null); await standIn(); return; }   // a specific version asked for in the link
    // nothing saved: Mojang's latest release, and meanwhile the jar it most likely is (jar.js; index.html started this already
    // on a first visit)
    if (!cached && !['version', 'data', 'procedural', 'approx'].some(k => params.has(k))) prefetchRelease();
    const r = cached ? await loadCachedFiles(cached) : null;
    mark('files');
    if (r) { dataKey = cached; await installWorldgen(r.files).catch(e => console.warn('saved world generator data', e)); }   // the 2D map starts now, from the saved world generator data
    // saved by an older version of this page (no entity textures): top it up from Mojang (only the missing files)
    if (r && !isComplete(r.files) && String(cached).startsWith('mojang:') && !params.has('procedural')) { try { await loadJar(null); if (assets?.stats.hiLayers) return; } catch { /* use what's cached */ } }
    if (r) { $('dataStatus').textContent = 'Reading the game data saved in this browser…'; await mapFirst(); await install(versionedSource(jarSource(r.files, decodePng), r.files, decodePng), `Minecraft (from this browser's cache)`); }
    else if (!params.has('procedural')) await loadJar(null);
    await standIn();   // nothing could be loaded
})();
