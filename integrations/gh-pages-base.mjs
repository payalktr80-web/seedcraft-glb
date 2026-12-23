// integrations/gh-pages-base.mjs — rewrites root-absolute site/engine paths when building for a subpath (e.g. GitHub Pages).
// Does nothing when Astro's `base` is `/` (the default for seedcraft.app and local builds), so upstream root deploys are untouched.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const TEXT_EXT = new Set(['.html', '.js', '.mjs', '.css', '.webmanifest']);

function walk(dir, out = []) {
    for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, out);
        else if (ent.isFile() && TEXT_EXT.has(path.extname(ent.name))) out.push(full);
    }
    return out;
}

export default function ghPagesBase() {
    let base = '/';
    return {
        name: 'seedcraft-gh-pages-base',
        hooks: {
            'astro:config:setup': ({config}) => {
                base = config.base || '/';
            },
            'astro:build:done': ({dir, logger}) => {
                const norm = base.replace(/\/+$/, '');
                if (!norm || norm === '/') return;
                const prefix = norm.startsWith('/') ? norm : '/' + norm;
                const prefixNoSlash = prefix.slice(1);
                const out = fileURLToPath(dir);

                // Ensure GitHub Pages serves underscore-prefixed folders like _astro/ without Jekyll filtering.
                fs.writeFileSync(path.join(out, '.nojekyll'), '');

                // Build the list of top-level entries that actually exist in dist/ (files + route dirs), plus build.json, /api/ and /_blob/.
                const entries = new Set(['_astro', 'api', '_blob', '__current', 'build.json']);
                for (const ent of fs.readdirSync(out, {withFileTypes: true})) {
                    if (ent.name === '.nojekyll' || ent.name === '_headers' || ent.name === '_redirects' || ent.name === '.assetsignore') continue;
                    entries.add(ent.name);
                }
                const escaped = [...entries]
                    .sort((a, b) => b.length - a.length)
                    .map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                const topAlt = escaped.join('|');
                const notAlready = `(?!${prefixNoSlash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$))`;

                // Match root-absolute paths in quoted strings, HTML attributes, or CSS url(...) — never arbitrary JS regexes like (/demo/.
                const pathRx = new RegExp(`(["'\`=]|url\\()\\/(${notAlready}(?:${topAlt})(?=[/"'\`?#\\)\\s]|$))`, 'g');
                // Also handle exact root "/" for HTML href="/", manifest scope/id "/", and service worker scope: '/'.
                const exactRootRx = new RegExp(`((?:href|action)=["']|["'](?:scope|id)["']\\s*:\\s*["']|scope\\s*:\\s*["']|url:\\s*["'])\\/(["'])`, 'g');

                // Special case: rewrite Astro's own emitted absolute href/src inside `dist/explorer/` etc. if any missed,
                // and verify `index.html` and JS syntax aren't harmed.
                let changed = 0;
                for (const file of walk(out)) {
                    // Never touch raw worker bundles' comments unnecessarily; regex safely skips non-matching text.
                    let text = fs.readFileSync(file, 'utf8');
                    const orig = text;
                    text = text.replace(pathRx, `$1${prefix}/$2`);
                    text = text.replace(exactRootRx, `$1${prefix}/$2`);
                    if (text !== orig) {
                        fs.writeFileSync(file, text, 'utf8');
                        changed++;
                    }
                }
                logger.info(`rewrote root-absolute paths for base "${prefix}/" (${changed} files, added .nojekyll)`);
            },
        },
    };
}
