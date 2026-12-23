// Astro: the site around the Explorer (landing page, tool pages, layout, sitemap), built to dist/ as plain static files.
// The Explorer's engine (demo/) is NOT bundled (only its module workers, at build time): integrations/passthrough.mjs serves it as-is in `astro dev` and copies it
// verbatim into dist/demo/ (the page starts its workers with new URL(…, import.meta.url), which bundling the whole engine would break).
import {defineConfig} from 'astro/config';
import passthrough from './integrations/passthrough.mjs';
import ghPagesBase from './integrations/gh-pages-base.mjs';
import buildId from './integrations/build-id.mjs';

// Cross-origin isolation, as public/_headers gives the live site, so crossOriginIsolated is true in dev and preview too
const isolation = {'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp'};

export default defineConfig({
    site: process.env.SITE_URL || 'https://seedcraft.app',
    base: process.env.BASE_PATH || '/',
    output: 'static',
    outDir: './dist',
    trailingSlash: 'ignore',
    build: {format: 'directory', inlineStylesheets: 'always'},   // one request less per page: the site's CSS is small
    devToolbar: {enabled: false},
    server: {port: 4321, headers: isolation},
    vite: {
        server: {
            headers: isolation,
            // tools/ holds reference worlds and the decompiled game (gigabytes, some of it linked in): never scan or watch it.
            // demo/ is served by the passthrough, fresh on every request, so it needs no watching either.
            watch: {ignored: ['**/tools/**', '**/demo/**', '**/dist/**', '**/docs/**', '**/recon/**']},
        },
        preview: {headers: isolation},
        // only the site's own code: Vite's default would crawl every .html in the repository (tools/, demo/) for imports
        optimizeDeps: {entries: ['src/**/*.{astro,ts}']},
    },
    integrations: [passthrough({dirs: ['demo']}), ghPagesBase(), buildId()],   // build-id last: it hashes what the others wrote
});
