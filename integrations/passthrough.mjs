// integrations/passthrough.mjs — folders served and shipped exactly as they are in the repo, outside Astro and Vite.
// The Explorer's engine (demo/) uses module workers and new URL(…, import.meta.url); Vite's transforms and bundling would
// break it, and other work (node tests, the dev page demo/index.html) imports demo/*.js straight from the repo.
//   astro dev:    GET /demo/… is answered from ./demo/ before Vite sees it (no transforms), with the isolation headers;
//   astro build:  ./demo/ is copied verbatim to dist/demo/.
// Phase 2 (later) moves the engine into Astro/Vite properly; until then, add a folder to `dirs` rather than to public/.
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';

const MIME = {'.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json',
    '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.txt': 'text/plain'};

// The engine's module workers, bundled for the build only: each started worker otherwise fetches and evaluates its ~70
// modules one import level at a time (~400 ms before the first map tile). In dist/demo/ each of these files is replaced by
// a bundle of it and everything it imports, with the code its entries share (and their import()s) in chunks beside them
// (wb-*.js: in demo/ itself, so new URL('./…', import.meta.url) inside them still resolves as in the modules they came from).
// The page and every other module stay as they are (demo/ is the source; the generator's code fingerprint reads those).
// SEEDCRAFT_NO_WORKER_BUNDLE=1 (or esbuild missing) ships the workers unbundled, as in development.
export const WORKER_ENTRIES = ['worker.js', 'asset-worker.js', 'map-tile-worker.js', 'finder-worker.js', 'finds-worker.js', 'spawn-worker.js', 'loot-worker.js', 'schematic-worker.js', 'seedfinder/worker.js'];
async function bundleWorkers(root, out, logger) {
    if (process.env.SEEDCRAFT_NO_WORKER_BUNDLE) return logger.info('workers left unbundled (SEEDCRAFT_NO_WORKER_BUNDLE)');
    let esbuild;
    try { esbuild = await import('esbuild'); } catch { return logger.warn('esbuild unavailable: workers left unbundled'); }
    const src = path.join(root, 'demo'), dst = path.join(out, 'demo');
    const r = await esbuild.build({
        entryPoints: WORKER_ENTRIES.map(e => path.join(src, e)), outbase: src, outdir: dst, entryNames: '[dir]/[name]', chunkNames: 'wb-[hash]',
        bundle: true, splitting: true, format: 'esm', target: 'es2022', platform: 'browser', allowOverwrite: true, write: true,
        legalComments: 'none', logLevel: 'warning', metafile: true,
        banner: {js: '// Seedcraft engine worker, bundled at build time from demo/ (integrations/passthrough.mjs); the source is the unbundled demo/.'},
    });
    const outs = Object.entries(r.metafile.outputs), kb = outs.reduce((s, [, o]) => s + o.bytes, 0) / 1024;
    logger.info(`bundled ${WORKER_ENTRIES.length} workers: ${outs.length} files, ${kb.toFixed(0)} KB`);
}

export default function passthrough({dirs = ['demo']} = {}) {
    let root = process.cwd();
    return {
        name: 'seedcraft-passthrough',
        hooks: {
            'astro:config:setup': ({config}) => { root = fileURLToPath(config.root); },
            'astro:server:setup': ({server}) => {
                server.middlewares.use((req, res, next) => {
                    let p;
                    try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return next(); }
                    const top = p.split('/')[1];
                    if (!dirs.includes(top) || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
                    const base = path.join(root, top);
                    let file = path.join(root, p);
                    if (p.endsWith('/')) file = path.join(file, 'index.html');
                    if (file !== base && !file.startsWith(base + path.sep)) return next();
                    fs.stat(file, (err, st) => {
                        if (err || !st.isFile()) return next();
                        res.setHeader('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream');
                        res.setHeader('Content-Length', st.size);
                        res.setHeader('Cache-Control', 'no-store');
                        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
                        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
                        if (req.method === 'HEAD') return res.end();
                        fs.createReadStream(file).pipe(res);
                    });
                });
            },
            'astro:build:done': async ({dir, logger}) => {
                const out = fileURLToPath(dir);
                for (const d of dirs) {
                    fs.cpSync(path.join(root, d), path.join(out, d), {recursive: true, dereference: true});
                    logger.info(`copied ${d}/ verbatim`);
                }
                if (dirs.includes('demo')) await bundleWorkers(root, out, logger);
            },
        },
    };
}
