// app.js — the entry point: build the interface (ui.js), then start the explorer (main.js), which looks its controls up by id.
import './ui.js';
import './finder.js';   // structure and biome finder (its sections in the panel, map overlays: main.js hooks)
import './map-export.js';   // interactive area selection and binary .glb export (main.js hooks)
import './spawn-layer.js';   // the world spawn on the map (markers.js, moved by main.js's hook)
import './save-open.js';   // Open your world: a save's seed, version, world type and players
import {attachedDataId} from './attach.js';

// Game data attached to this page (claude.ai artifact with db + assets): handed to main.js as #data=<asset id>, as a link would.
if (window.claude?.use && !new URLSearchParams(location.hash.slice(1)).has('data')) {
    const id = await Promise.race([attachedDataId(), new Promise(r => setTimeout(() => r(null), 2500))]);
    if (id) {
        const p = new URLSearchParams(location.hash.slice(1)); p.set('data', id);
        try { history.replaceState(null, '', '#' + p); } catch { location.hash = p.toString(); }
    }
}
await import('./main.js');

// the app shell from Cache Storage on the next visits (../sw.js): on the site, and locally only with #sw (a cached shell would
// hide edits to the code); #nosw removes it
const h = new URLSearchParams(location.hash.slice(1)), local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
if ('serviceWorker' in navigator) {
    if (h.has('nosw')) navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister())).catch(() => {});
    else if (!local || h.has('sw')) navigator.serviceWorker.register(new URL('../sw.js', import.meta.url), {scope: new URL('../', import.meta.url).pathname}).catch(() => {});
}
