// ui.js — the interface: an ordinary map app (collapsible side panel, map controls; the site's top bar is the page's own) drawn with the game's widgets.
// Buttons, sliders, checkboxes, text fields, tooltips and panels use the game's GUI sprites and font when the visitor's game
// data is loaded (gui-assets.js), and CSS look-alikes otherwise. It builds the DOM before main.js starts (main.js looks its
// controls up by id) and talks to the explorer through globalThis.__app and the 'app-gamedata' / 'app-say' events.
import {NAME, VERSION, REPO, COFFEE} from './brand.js';
import {applyGameGui, gameIcons, loadFallbackFont, drawnIcon, cachedIcon, earlyGameFont, keepIcons} from './gui-assets.js';
import {initAttach} from './attach.js';
import {parseSeed} from './seed.js';
import {houseLoader, setHouseFiles} from './house-loader.js';
import {track} from './track.js';
import {parseFlatString, flatString, flatLinkSettings, OTHER_BIOMES} from './flat-string.js';
import {flatParams, flatSpecOf} from './exact.js';
import {xrayAllowedOn} from './world.js';
import {SLICE_RANGE, SLICE_LEVELS, parseSlice, sliceLabel} from './xray-map.js';

const app = () => globalThis.__app;
// x-ray is never offered on a live server's world (world.js xrayAllowedOn: the Server map): no controls, no shortcut
const XRAY_OK = xrayAllowedOn(document);
// Superflat's layer choices (#preset): the world type's own (''), then the game's flat_level_generator_presets the Explorer can
// make (not The Void: its biome isn't one of the overworld's)
const FLAT_PRESETS = [['', 'Default'], ['classic_flat', 'Classic Flat'], ['tunnelers_dream', 'Tunnelers’ Dream'], ['water_world', 'Water World'],
    ['overworld', 'Overworld'], ['snowy_kingdom', 'Snowy Kingdom'], ['bottomless_pit', 'Bottomless Pit'], ['desert', 'Desert'], ['redstone_ready', 'Redstone Ready']];
const $ = id => document.getElementById(id);
let houseView = null;   // the "Loading 3D…" picture (house-loader.js), made the first time it shows
const store = {get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } }};
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
if (!document.title) document.title = NAME;   // (the site page has its own title, written for search: keep it)

// ---- markup ------------------------------------------------------------------------------------------------------------
// One small design system (ui.css): a clean UI font at 12/13/15 px, one control height, one button family. The game's look
// is the accent: item icons, its bitmap font in the F3 overlay, and its tooltip.
const icon = name => `<img alt="" class="icon" data-icon="${name}">`;
const check = (id, label, tip = '') => `<label class="check"${tip ? ` data-tip="${esc(tip)}"` : ''}><input type="checkbox" id="${id}"><span class="box" aria-hidden="true"></span><span class="txt">${label}</span></label>`;
const slider = (id, label, min, max, step, out, value) => `<div class="slider"><div class="srow"><label for="${id}">${label}</label><span class="val">${out}</span></div><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}"></div>`;
const select = (id, label, options = '') => `<label class="sel"><span>${label}</span><select id="${id}">${options}</select></label>`;
// the site's release (src/data/releases.ts, written into the Explorer's page; absent on the engine's own page): its version, and
// the panel sections a recent release changed, tagged "New" until their date
const RELEASE = (() => { try { return JSON.parse(document.getElementById('release')?.textContent ?? 'null'); } catch { return null; } })();
const today = new Date().toISOString().slice(0, 10);
const fresh = id => RELEASE?.sections?.[id] && today <= RELEASE.sections[id] ? ' <span class="tag-new">New</span>' : '';
const section = (id, title, body, open = false) => `<details class="sec" id="sec-${id}"${open ? ' open' : ''}><summary>${title}${fresh(id)}</summary><div class="sec-body">${body}</div></details>`;
const VIEWS = [['flyout', 'map', 'Map', '2D map of the whole world · 1'], ['flyin', 'spyglass', '3D', 'Zoom into the 3D world · 2'], ['flyMode', 'elytra', 'Fly', 'Free-flying camera · 3 or F']];

// The site's own top bar (src/components/SiteBar.astro, on the Explorer's page) comes first; this markup goes after it, so the
// keyboard reaches the bar first, as on every other page. (The engine's development page, /demo/, has no bar.)
const bar = document.querySelector('.site-bar');
(bar ? bar.insertAdjacentHTML.bind(bar, 'afterend') : document.body.insertAdjacentHTML.bind(document.body, 'afterbegin'))(`
<div id="view"><canvas id="gl"></canvas><canvas id="map"></canvas><canvas id="icons3d"></canvas></div>
<div id="fatal" hidden><p>${esc(NAME)} needs WebGL 2, which this browser doesn't offer.</p></div>

<p id="seedHelp" hidden>A number from −9223372036854775808 to 9223372036854775807, or any text (turned into a number the way the game does).</p>

<button class="btn chrome" id="panelBtn" type="button" aria-controls="panel" aria-expanded="true" aria-label="Show or hide the panel (P)" data-tip="Panel · P"><span class="burger" aria-hidden="true"></span></button>
<aside id="panel" class="surface chrome" aria-label="Controls">
  <div class="peek">
    <button class="btn ghost grab" id="sheetBtn" type="button" aria-controls="panel" aria-label="Expand the controls"><span class="handle" aria-hidden="true"></span>Seed and controls</button>
  </div>
  <div class="panel-tools" role="group" aria-label="Game data, report and about">
    <button class="btn ghost" id="dataChip" type="button" data-tip="Game data: where textures, structures and terrain come from">${icon('chest_minecart')}<span class="label"><span class="muted">Game data:</span> <span id="dataChipTxt">Loading…</span></span></button>
    <button class="btn ghost square" id="reportBtn" type="button" aria-label="Report a problem" data-tip="Report a problem: a screenshot and the details, ready for a GitHub issue"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><path d="M3 1h1v14H3zM5 2h7l-1.5 3L12 8H5z"/></svg></button>
    <button class="btn ghost square" id="aboutBtn" type="button" aria-label="About" data-tip="About, credits and shortcuts">?</button>
  </div>
  <div class="seedbox" role="group" aria-label="Seed and position">
    <div class="row"><form id="seedForm" class="field" autocomplete="off"><label for="seed">Seed</label><input id="seed" type="text" spellcheck="false" aria-describedby="seedHelp"></form>
      <button class="btn square" id="random" type="button" aria-label="Random seed" data-tip="Random seed\nA random seed, as the game picks one"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="currentColor"><rect x="2" y="2" width="12" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="5.5" cy="5.5" r="1.2"/><circle cx="10.5" cy="5.5" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="5.5" cy="10.5" r="1.2"/><circle cx="10.5" cy="10.5" r="1.2"/></svg></button></div>
    <form id="gotoForm" class="field" autocomplete="off"><label for="pos">Go to</label><input id="pos" type="text" spellcheck="false" placeholder="x, z"></form>
  </div>
  ${section('export', 'Export 3D (.glb)', `<div id="expMount" class="exp-box"></div>`, true)}
  ${section('view', 'View', `
    ${select('dimension', 'Dimension', '<option value="overworld">Overworld</option><option value="nether">Nether</option><option value="end">The End</option>')}
    ${select('worldType', 'World type', '<option value="normal">Default</option><option value="large_biomes">Large Biomes</option><option value="amplified">Amplified</option><option value="single_biome">Single Biome</option><option value="flat">Superflat</option>')}
    <div id="biomeRow" hidden>${select('singleBiome', 'Biome', '<option value="plains">Plains</option>')}</div>
    <div id="flatRow" hidden>${select('flatPreset', 'Layers', FLAT_PRESETS.map(([v, l]) => `<option value="${v}">${l}</option>`).join(''))}
      <form class="field" id="flatStrForm" autocomplete="off" data-tip="The game’s Superflat string, as on its Presets screen: layers from the bottom up (2*minecraft:dirt is two dirt), then ; and the biome. Paste one in, or copy this world’s into the game."><label for="flatStr">String</label><input id="flatStr" type="text" spellcheck="false" autocapitalize="off" placeholder="minecraft:bedrock,2*minecraft:dirt,…"></form>
      <div class="row"><button class="btn" id="flatStrUse" type="submit" form="flatStrForm">Use string</button><button class="btn" id="flatStrCopy" type="button">Copy</button></div>
      <p class="note" id="flatStrNote" aria-live="polite"></p></div>
    <div id="cutRow" hidden>${slider('cut', 'Cut at', 32, 127, 1, 'Y <span id="cutOut">100</span>', 100)}</div>
    <div class="xray"${XRAY_OK ? '' : ' hidden'} data-tip="See underground. In 3D, common filler is left out so what's buried shows through, lit full bright; on the 2D map, the world is cut at the height you pick and seen from above. X turns it on and off">${select('xray', 'X-ray <kbd>X</kbd>', '<option value="">Off</option><option value="ores">Ores and structures</option><option value="caves">Caves</option><option value="custom">Filter</option>')}</div>
    <div id="xrayRow" class="xray-pick" hidden><div id="xrayPick"></div><p class="note">Only these blocks are drawn. Pick them from the list, or type a pattern with * (any letters) and press Enter: diamond* is both diamond ores.</p>
      <form class="field" id="xrayForm" autocomplete="off" hidden><label for="xrayBlocks">Blocks</label><input id="xrayBlocks" type="text" spellcheck="false" autocapitalize="off" placeholder="diamond*, spawner, chest"></form></div>
    <p class="note" id="xrayNote" aria-live="polite" hidden></p>
    <div id="sliceRow" class="slice" hidden>
      ${slider('sliceY', 'Map slice at', -64, 319, 1, '<span id="sliceOut">Y −56</span>', -56)}
      <div data-tip="How far below that height the map looks: the first block x-ray shows, from the top down">${select('sliceDepth', 'Looking down', [1, 4, 8, 16, 32, 64].map(n => `<option value="${n}">${n === 1 ? '1 block' : n + ' blocks'}</option>`).join(''))}</div>
      <div class="slice-levels" id="sliceLevels" role="group" aria-label="Levels"></div>
      <p class="note" id="sliceNote" aria-live="polite"></p></div>
    ${slider('sun', 'Sun', 8, 100, 1, '<span id="sunOut">100%</span>', 100)}
    ${slider('radius', 'Render distance', 3, 18, 1, '<span id="radiusOut"></span> chunks', 10)}
    <div data-tip="Distant terrain as coarse blocks straight from the world generator, out to this many chunks. Off: only the exact chunks">${select('farView', 'Far view')}</div>
    <div data-tip="The 2D map shows how high the ground is, at any zoom: worked out from the heights the map already has, nothing generated again">${select('heightMap', 'Height map', '<option value="">Off</option><option value="shade">Shaded relief</option><option value="contours">Contour lines</option><option value="elevation">Elevation colours</option>')}</div>
    <p class="note" id="heightNote" aria-live="polite" hidden></p>
    <div class="checks">${check('auto3d', 'Automatic 3D', 'Zooming in close turns the map into the 3D view. Off, or while x-ray is on: the map stays 2D however far you zoom in (the 3D button still opens 3D)')}${check('layerStructs', 'Structure icons')}${check('layerLabels', 'Structure labels')}${check('layerOutlines', 'Structure outlines', 'The outline of each structure and its pieces when zoomed in')}${check('layerSpawn', 'World spawn', 'Where new players appear: the seed\'s world spawn, worked out as the server does (Overworld)')}${check('layerGrid', 'Coordinate grid')}${check('layerSlime', 'Slime chunks', 'The chunks where slimes spawn below y 40 (Overworld)')}${check('layerChunks', 'Chunk borders', 'A line every 16 blocks where chunks meet, and a stronger one every 512 where region files meet, with their coordinates. In 3D and fly, every chunk nearby as a faint glass box from the bottom of the world to the top, with the chunk you\'re in in yellow. The readout shows the chunk under the cursor')}${check('layerMini', 'Minimap', 'The whole world in the corner, with your view marked. Tap it to go there')}${check('clouds', 'Clouds', 'The game\'s cloud layer in 3D and fly views')}</div>
    <a class="btn wide" id="findSeeds" href="/seed-finder/" data-tip="The seed finder, set up for this version and dimension">Find seeds like this…</a>`, true)}
  ${section('structs', 'Structures', `<div id="finderStructs" class="finder"></div>`)}
  ${section('biomes', 'Biomes', `<div id="finderBiomes" class="finder"></div>`)}
  ${section('data', 'Game data', `
    <p class="note strong" id="dataStatus" aria-live="polite">Starting…</p>
    ${select('gameVersion', 'Version', '<option value="release">Latest release</option><option value="snapshot">Latest snapshot</option>')}
    <div class="row"><button class="btn primary" id="loadMojang" type="button" data-tip="Reads only the files it needs from Mojang's official jar (HTTP range requests)">Load from Mojang</button>
      <button class="btn" id="jarPick" type="button" data-tip=".minecraft/versions/&lt;version&gt;/&lt;version&gt;.jar — or drop it on the page">Use my .jar…</button></div>
    <input type="file" id="jarFile" accept=".jar,application/java-archive" hidden>
    <p class="note" id="genStatus"></p>
    <p class="note">Textures, models, structures, world-generation data, item icons and the game's font are read from the game's client jar in your browser: from Mojang's servers (about 7 MB of it) or your own copy. Nothing is uploaded; files stay in this browser's storage. Without them you get a procedural stand-in world.</p>
    <div class="save" id="saveBox">
      <p class="note strong">Open your world</p>
      <div class="row"><button class="btn" id="saveOpen" type="button" data-tip="Your world's folder: .minecraft/saves/&lt;world&gt;, or a server's world folder">Open your world…</button>
        <button class="btn" id="saveZipBtn" type="button" data-tip="A zipped world">A .zip…</button></div>
      <input type="file" id="saveDir" webkitdirectory multiple hidden><input type="file" id="saveZip" accept=".zip,application/zip" hidden>
      <p class="note">Shows your save's seed, version, world type, spawn and players on the map. It's read here, in your browser: nothing is uploaded or kept, even if your browser asks to "upload" the folder.</p>
      <p class="note">On Windows your worlds are in <code>%APPDATA%\\.minecraft\\saves</code>: paste that into the folder window's address bar.</p>
      <p class="note strong" id="saveStatus" aria-live="polite" hidden></p>
      <div id="saveBlocksBox" hidden><div class="checks">${check('saveBlocks', 'Show my world\'s blocks', 'Your save\'s own chunks, as you left them, in place of the generated ones: read from its region files here, as the map and 3D view reach them')}</div>
        <p class="note" id="saveBlocksNote" aria-live="polite"></p></div>
      <ul class="save-list" id="saveList" aria-label="Your world's spawn and players"></ul>
    </div>
    <div id="attachBox" class="attach" hidden>
      <p class="note strong">Attach to this page</p>
      <p class="note" id="attachStatus"></p>
      <div class="row"><button class="btn" id="attachPick" type="button" hidden>Attach my .jar…</button><button class="btn" id="attachRemove" type="button" hidden>Remove</button></div>
      <input type="file" id="attachFile" accept=".jar,application/java-archive" hidden>
    </div>`)}
  ${section('adv', 'Advanced', `
    <div class="checks">
      ${check('mips', 'Mipmaps', 'Smooths distant textures; off: sparkle and moiré at a distance')}
      ${check('ssaa', 'Supersampling', 'Smoother block edges at 2× resolution; costs GPU time')}
      ${check('f3on', 'Debug overlay (F3)')}
      ${check('exact', 'Exact chunks', 'Block-exact chunks, generated and meshed in workers')}
      ${check('surface', 'Distant terrain', 'Far terrain: voxels straight from the world generator (the stand-in world: a sampled heightfield). It appears first and fills the distance')}
      ${check('cover', 'Hide LOD under chunks', 'Each exact chunk switches off the overview beneath it')}
      ${check('nearest', 'Nearest first', 'Off = random order: the view stays patchy for longer')}
      ${check('budget', 'Upload budget', '4 ms of GPU uploads per frame; off = everything at once (frame spikes)')}
      ${check('tint', 'Tint LOD levels', 'Green = exact · orange/pink/purple/blue/cyan/yellow = 2/4/8/16/32/64-block voxels · red box = 2D fallback tile')}
    </div>
    ${select('workers', 'Workers')}
    <button class="btn wide" id="bench" type="button" data-tip="Clears every exact chunk and times a rebuild of the visible radius">Cold-load benchmark</button>
    <p class="note strong" id="benchOut" aria-live="polite"></p>`)}
  ${section('about', 'About', `
    <p class="note"><b>${esc(NAME)}</b> ${RELEASE?.version ?? VERSION}${RELEASE ? ` · <a href="/whats-new/">What's new</a>` : ''} · open source (MIT). An unofficial seed explorer for Minecraft: Java Edition, not affiliated with Mojang or Microsoft.</p>
    <button class="btn wide" id="aboutBtn2" type="button">Credits, disclaimer and shortcuts…</button>
    <button class="btn wide" id="reportBtn2" type="button">Report a problem…</button>`)}
</aside>

<div id="toasts" class="chrome" aria-live="polite"></div>
<div id="maploading" class="surface chrome" role="status" aria-live="polite" hidden><canvas id="maploadingHouse" aria-hidden="true" hidden></canvas><span class="spin" aria-hidden="true"></span><span id="maploadingTxt">Drawing the map…</span></div>
<div id="viewbar" class="seg surface chrome" role="group" aria-label="View mode">${VIEWS.map(([id, ic, name, tip]) =>
    `<button class="btn" id="${id}" type="button" data-view="${id}" aria-pressed="false" data-tip="${esc(name)}\n${esc(tip)}">${icon(ic)}${name}</button>`).join('')}</div>
<button class="btn primary chrome" id="exportQuickBtn" type="button" aria-controls="sec-export" data-tip="Select an area and download the map as a 3D .glb file"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="currentColor"><path d="M8 1 2 4.5v7L8 15l6-3.5v-7L8 1zm0 1.4 4.2 2.4L8 7.2 3.8 4.8 8 2.4zM3.2 5.9l4.2 2.4v5L3.2 10.9v-5zm9.6 0v5L8.6 13.3v-5l4.2-2.4z"/></svg><span>Download .glb</span></button>
<div id="minimapBox" class="surface chrome"><canvas id="minimap" role="img" aria-label="Minimap of the whole world, with your view marked. Click to go there"></canvas></div>
<div id="mapctl" class="chrome">
  <button class="btn" id="zoomIn" type="button" aria-label="Zoom in" data-tip="Zoom in · wheel or +">+</button>
  <button class="btn" id="zoomOut" type="button" aria-label="Zoom out" data-tip="Zoom out · wheel or −">−</button>
</div>
<div id="flypad" class="chrome" aria-label="Fly controls">
  <div class="dpad">
    <button class="btn" type="button" data-key="w" style="grid-area: f" aria-label="Forward">▲</button>
    <button class="btn" type="button" data-key="a" style="grid-area: l" aria-label="Left">◀</button>
    <button class="btn" type="button" data-key="d" style="grid-area: r" aria-label="Right">▶</button>
    <button class="btn" type="button" data-key="s" style="grid-area: b" aria-label="Back">▼</button>
  </div>
  <div class="updown">
    <button class="btn" type="button" data-key=" " aria-label="Up">Up</button>
    <button class="btn" type="button" data-key="shift" aria-label="Down">Down</button>
    <button class="btn" type="button" data-toggle="r" aria-pressed="false" aria-label="Fast">Fast</button>
  </div>
</div>
<div id="readout" class="surface chrome" aria-live="off">
  <div id="roPos">–</div><div id="roBiome"></div>
  <div class="scale"><span id="scaleBar"></span><span id="scaleTxt"></span></div>
  <div id="distWrap" hidden><div id="distBar"></div></div><span id="badge" hidden></span>
</div>
<div id="f3" class="chrome" hidden><div id="f3L" class="f3col"></div><div id="stats" class="f3col"></div></div>
<span id="hover" hidden></span>
<div id="tooltip" class="tip chrome" role="tooltip" hidden></div>

<dialog id="about" class="surface dialog" aria-labelledby="aboutH">
  <h2 id="aboutH">About ${esc(NAME)}</h2>
  <div class="prose">
    <p>A free, open-source explorer for Minecraft: Java Edition seeds: a 2D biome map of the whole world with a height map${XRAY_OK ? ' and an x-ray slice at any height' : ''}, a 3D view down to single blocks with ${XRAY_OK ? 'x-ray and ' : ''}chunk borders, a fly camera that goes into caves, and a finder for the nearest structures. Everything runs in your browser; terrain comes from a port of the game's world generator for every version from 1.20 to 26.4, checked block by block against chunks from each version's official server.</p>
    <h3>Credits</h3>
    <p>Built on the game's own data and the Minecraft community's shared research into how worlds are generated.</p>
    <h3>Unofficial</h3>
    <p>Not an official Minecraft product; not approved by or associated with Mojang or Microsoft. Minecraft is a trademark of Mojang. No game files are included: textures, data, item icons and the font are read at runtime from your own copy of the game (or Mojang's official download) and stay in your browser.</p>
    <h3>License</h3>
    <p>MIT${REPO ? ` · <a href="${esc(REPO)}" target="_blank" rel="noopener">source code</a>` : ''}${COFFEE ? ` · <a href="${esc(COFFEE)}" target="_blank" rel="noopener">buy me a coffee</a>` : ''} · version ${RELEASE?.version ?? VERSION}</p>
    <h3>Shortcuts</h3>
    <ul><li>Drag to pan · wheel to zoom · right-drag or Shift-drag to turn and tilt · <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> move · <kbd>Q</kbd>/<kbd>E</kbd> turn · click or tap a structure icon for its details</li>
      <li><kbd>1</kbd> map · <kbd>2</kbd> 3D · <kbd>3</kbd> or <kbd>F</kbd> fly (click to look, then click with a structure icon in the middle for its details, <kbd>Space</kbd>/<kbd>Shift</kbd> up and down, hold <kbd>R</kbd> for speed)</li>
      <li>${XRAY_OK ? '<kbd>X</kbd> x-ray (see underground, in 3D or on the map) · ' : ''}<kbd>B</kbd> select area to export (.glb) · <kbd>P</kbd> panel · <kbd>F1</kbd> hide the interface · <kbd>F2</kbd> screenshot · <kbd>F3</kbd> debug overlay · <kbd>Esc</kbd> close / leave fly</li></ul>
  </div>
  <form method="dialog"><button class="btn primary">Done</button></form>
</dialog>
<dialog id="reportDlg" class="surface dialog" aria-labelledby="reportH">
  <h2 id="reportH">Report a problem</h2>
  <div class="prose">
    <p id="reportStatus" aria-live="polite"></p>
    <p>Reports go to the project's issues on GitHub, so you'll need a GitHub account. Nothing is sent until you submit it there, and you can edit or remove anything first.</p>
  </div>
  <form method="dialog"><a class="btn primary" id="reportGo" target="_blank" rel="noopener" hidden>Open the issue on GitHub</a><button class="btn">Close</button></form>
</dialog>
`);

// ---- layout class and pixel-art scale -------------------------------------------------------------------------------------
// One layout switch (≤700 px: bottom sheet) and no per-component scaling. Pixel art is drawn at a whole number of device
// pixels per source pixel, so it stays crisp at 125 % / 150 % display scaling: icons are 16 source px × round(dpr) device
// px; the F3 font 2 CSS px per font pixel, rounded to whole device pixels.
const root = document.documentElement;
let dpr = devicePixelRatio || 1;
const narrow = () => innerWidth <= 700;
/** Device pixels per font pixel for the bitmap font: about 2 CSS px, rounded half down (1.25× → 2, 1.5× → 3, 2× → 4). */
const fontScale = () => Math.max(1, Math.ceil(2 * dpr - 0.5));
function applyLayout() {
    dpr = devicePixelRatio || 1;
    root.classList.toggle('narrow', narrow());
    const k = Math.max(1, Math.round(dpr)), f = fontScale();
    root.style.setProperty('--icon', (16 * k / dpr) + 'px');
    root.style.setProperty('--f3-fs', (8 * f / dpr) + 'px');
}
let dprQuery = null;
function watchDpr() { dprQuery?.removeEventListener('change', onDpr); dprQuery = matchMedia(`(resolution: ${devicePixelRatio}dppx)`); dprQuery.addEventListener('change', onDpr); }
function onDpr() { applyLayout(); watchDpr(); }
watchDpr();
addEventListener('resize', applyLayout);
applyLayout();

// ---- icons, font ---------------------------------------------------------------------------------------------------------
let icons = {};
const iconFor = (name, color) => icons[name] ?? cachedIcon(name) ?? drawnIcon(name, color);
// [data-brand]: the mark beside the wordmark is the site's own branding, so it stays the drawn map even with game data in
// (Mojang's brand guidelines: their assets are not to be used as anyone else's branding). [data-game]: the tools menu's
// icons, already swapped to the registry's game textures by game-icons.js.
function paintIcons() {
    const shown = new Set();
    for (const img of document.querySelectorAll('img[data-icon]:not([data-game])')) {
        if (img.hasAttribute('data-brand')) img.src = drawnIcon(img.dataset.icon); else { img.src = iconFor(img.dataset.icon); shown.add(img.dataset.icon); }
    }
    keepIcons(icons, shown);   // the game's, for the next load's first paint
}
/** The site's game icons (the tools menu's, and every other page's through their cache) from the game files just loaded. */
const rememberGameIcons = files => import('./game-icons.js').then(m => m.rememberIcons(files)).catch(err => console.warn('game icons', err));
paintIcons();
loadFallbackFont();   // the F3 overlay's font until the game's is in
earlyGameFont();

// ---- panel: side panel on wide screens, bottom sheet at ≤700 px --------------------------------------------------------
// On narrow screens the sheet has three heights: a peek bar (title + view switch, the map takes the screen), half, full.
const panelBtn = $('panelBtn'), sheetBtn = $('sheetBtn'), SHEETS = ['peek', 'half', 'full'];
const isMobile = narrow;
let sheet = SHEETS.includes(store.get('seedx-sheet')) ? store.get('seedx-sheet') : 'peek';
function setSheet(s) {
    sheet = s; document.body.dataset.sheet = s; store.set('seedx-sheet', s);
    if (isMobile()) { document.body.classList.toggle('panel-open', s !== 'peek'); panelBtn.setAttribute('aria-expanded', String(s !== 'peek')); }
    sheetBtn.setAttribute('aria-label', s === 'full' ? 'Collapse the controls' : 'Expand the controls');
    if (s === 'peek') $('panel').scrollTop = 0;
}
function setPanel(open) {
    if (isMobile()) { setSheet(open ? (sheet === 'peek' ? 'half' : sheet) : 'peek'); return; }
    document.body.classList.toggle('panel-open', open);
    panelBtn.setAttribute('aria-expanded', String(open));
    store.set('seedx-panel', open ? '1' : '0');
}
function syncLayout() { if (isMobile()) setSheet(sheet); else setPanel(store.get('seedx-panel') !== '0'); }
let wasMobile = isMobile();
addEventListener('resize', () => { if (isMobile() !== wasMobile) { wasMobile = isMobile(); syncLayout(); } });
syncLayout();
panelBtn.addEventListener('click', () => setPanel(!document.body.classList.contains('panel-open')));
// tap the peek bar: peek → half → full → peek; drag it: up grows, down shrinks
let drag0 = null, dragged = false;
sheetBtn.addEventListener('pointerdown', e => { drag0 = e.clientY; dragged = false; sheetBtn.setPointerCapture(e.pointerId); });
sheetBtn.addEventListener('pointermove', e => { if (drag0 != null && Math.abs(e.clientY - drag0) > 12) dragged = true; });
sheetBtn.addEventListener('pointerup', e => {
    if (drag0 == null) return;
    const dy = e.clientY - drag0, i = SHEETS.indexOf(sheet); drag0 = null;
    if (dragged) setSheet(SHEETS[Math.max(0, Math.min(2, i + (dy < 0 ? 1 : -1) * (Math.abs(dy) > innerHeight * 0.3 ? 2 : 1)))]);
});
sheetBtn.addEventListener('click', () => { if (dragged) { dragged = false; return; } setSheet(SHEETS[(SHEETS.indexOf(sheet) + 1) % 3]); });
// tabbing into the sheet while it's only the peek bar (the seed is the first field in it): open it, so the field shows
$('panel').addEventListener('focusin', e => { if (isMobile() && sheet === 'peek' && e.target !== sheetBtn) setSheet('half'); });
/** Open the panel on one section (and scroll it into view). */
function showSection(id) {
    setPanel(true);
    const d = $('sec-' + id); d.open = true;
    requestAnimationFrame(() => d.scrollIntoView({block: 'start', behavior: 'smooth'}));
}
$('dataChip').addEventListener('click', () => showSection('data'));
$('jarPick').addEventListener('click', () => $('jarFile').click());
for (const b of [$('aboutBtn'), $('aboutBtn2')]) b.addEventListener('click', () => { hideTip(); $('about').showModal(); });

// ---- report a problem: a screenshot on the clipboard (and saved), then GitHub's issue form filled in with the details.
// GitHub can't take an attachment from another site, so the visitor pastes it; nothing goes anywhere until they submit. ----
function gpuName() {
    try { const gl = document.createElement('canvas').getContext('webgl2'), ext = gl?.getExtension('WEBGL_debug_renderer_info'); return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : ''; }
    catch { return ''; }
}
async function report() {
    hideTip();
    const a = app(), dlg = $('reportDlg'), status = $('reportStatus'), go = $('reportGo');
    go.hidden = true; status.textContent = 'Taking a screenshot…'; dlg.showModal();
    const blob = a?.ready ? await a.screenshot().catch(() => null) : null;
    const p = a?.fly ?? a?.cam ?? {x: 0, z: 0}, view = a?.fly ? 'fly' : (a?.mode ?? 'map');
    let copied = false, saved = '';
    if (blob) {
        try { await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]); copied = true; } catch { /* not allowed here: the download still has it */ }
        saved = `${NAME.toLowerCase().replace(/\s+/g, '-')}_report_${a.seed}_${Math.round(p.x)}_${Math.round(p.z)}.png`;
        const l = document.createElement('a'); l.href = URL.createObjectURL(blob); l.download = saved;
        document.body.append(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(l.href), 5000);
    }
    const where = `${a?.dimension ?? 'overworld'} · x ${Math.round(p.x)}${p.y != null && a?.fly ? `, y ${Math.round(p.y)}` : ''}, z ${Math.round(p.z)} · ${view} view`;
    const q = new URLSearchParams({template: 'explorer-problem.yml', title: '[Explorer] ', link: location.href, seed: String(a?.seed ?? ''), where,
        version: $('dataChipTxt')?.textContent?.trim() ?? '', device: `${navigator.userAgent}\nGPU: ${gpuName() || 'unknown'}\nWindow: ${innerWidth}×${innerHeight} at ${devicePixelRatio}×`});
    go.href = `${REPO}/issues/new?${q}`; go.hidden = false;
    status.textContent = !blob ? "There's nothing on screen to capture yet, so the issue opens without a screenshot."
        : copied ? `The screenshot is on your clipboard, and saved as ${saved}. Open the issue, click in the Screenshot box and paste it (Ctrl+V or Cmd+V).`
        : `The screenshot is saved as ${saved}. Open the issue and drag it into the Screenshot box.`;
    go.focus();
}
for (const b of [$('reportBtn'), $('reportBtn2')]) b?.addEventListener('click', report);
$('reportGo').addEventListener('click', () => setTimeout(() => $('reportDlg').close(), 0));

// ---- tooltips: extra information only, on hover or keyboard focus -------------------------------------------------------
const tip = $('tooltip');
let tipOwner = null;
const hideTip = () => { tip.hidden = true; tipOwner = null; };
function tipFor(el) {
    tipOwner = el;
    tip.replaceChildren(...el.dataset.tip.split('\n').map((l, i) => { const d = document.createElement('div'); d.className = i ? 't-sub' : 't-title'; d.textContent = l; return d; }));
    tip.hidden = false;
    const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect(), gap = 4;
    let top = r.bottom + gap; if (top + t.height > innerHeight - 4) top = r.top - t.height - gap;
    tip.style.left = Math.max(4, Math.min(innerWidth - t.width - 4, r.left + r.width / 2 - t.width / 2)) + 'px';
    tip.style.top = Math.max(4, top) + 'px';
}
let tipTimer = 0;
document.addEventListener('pointerover', e => {
    const el = e.target.closest?.('[data-tip]');
    clearTimeout(tipTimer);
    if (!el || e.pointerType === 'touch') { if (tipOwner && !el) hideTip(); return; }
    if (el !== tipOwner) tipTimer = setTimeout(() => tipFor(el), 450);
});
document.addEventListener('focusin', e => { const el = e.target.closest?.('[data-tip]'); if (el && e.target.matches(':focus-visible')) tipFor(el); });
document.addEventListener('focusout', () => { if (tipOwner) hideTip(); });
document.addEventListener('pointerdown', () => { clearTimeout(tipTimer); if (tipOwner) hideTip(); }, true);

// ---- toasts (messages from the explorer and the structure finder) ---------------------------------------------------------
const toasts = $('toasts');
function say(text, cls = '') {
    const d = document.createElement('div'); d.className = 'toast tip ' + cls; d.textContent = text; toasts.append(d);
    while (toasts.children.length > 3) toasts.firstChild.remove();
    setTimeout(() => d.classList.add('fade'), 5000); setTimeout(() => d.remove(), 6000);
}
addEventListener('app-say', e => say(e.detail));

// ---- seed and go-to ------------------------------------------------------------------------------------------------------
// Seeds are signed 64-bit, kept as decimal strings (seed.js parses like the game); main.js applies the field on 'change'.
const seedIn = $('seed');
$('seedForm').addEventListener('submit', e => { e.preventDefault(); seedIn.blur(); });
seedIn.addEventListener('change', () => { const {seed, text} = parseSeed(seedIn.value); if (text) say(`Text seed "${seedIn.value.trim()}" → ${seed}`); });
// ---- world type (#type): Default, Large Biomes or Amplified; a new world, so the page starts again with it (main.js reloads
// when #type changes). Overworld only: the Nether and the End are the same in every world type.
{
    const sel = $('worldType'), now = new URLSearchParams(location.hash.slice(1)).get('type') ?? 'normal';
    sel.value = [...sel.options].some(o => o.value === now) ? now : 'normal';
    sel.closest('.sel').dataset.tip = 'The world type picked when the world was made: Large Biomes makes every biome 4 times wider; Amplified makes towering mountains; Single Biome is one biome everywhere; Superflat is flat layers, the same everywhere. The Nether and the End are the same in each.';
    // Single Biome: which biome (the version's overworld biomes, filled once the Explorer has started)
    const bsel = $('singleBiome'), wantBiome = new URLSearchParams(location.hash.slice(1)).get('biome') ?? 'plains';
    bsel.closest('.sel').dataset.tip = 'The one biome a Single Biome world is made of. The terrain is the normal shape; the surface, plants, trees and structures are the biome’s own.';
    const fillBiomes = () => { const list = app()?.singleBiomes?.(); if (!list?.length) return setTimeout(fillBiomes, 300); bsel.innerHTML = list.map(([v, l]) => `<option value="${v}">${l}</option>`).join(''); bsel.value = list.some(([v]) => v === wantBiome) ? wantBiome : 'plains'; };
    const showBiome = () => { $('biomeRow').hidden = sel.value !== 'single_biome'; $('flatRow').hidden = sel.value !== 'flat'; };
    // Superflat: the world type's own layers, one of the game's presets, or a world's own (opened from a save: #layers=…)
    const fsel = $('flatPreset'), hp = new URLSearchParams(location.hash.slice(1));
    fsel.closest('.sel').dataset.tip = 'A Superflat world’s layers, biome and structures: the world type’s own (bedrock, two dirt, grass; villages and strongholds), one of the game’s presets, or your own (a string pasted below, or a world you opened).';
    if (hp.has('layers') && !hp.has('preset')) { fsel.add(new Option('Custom', 'custom')); fsel.value = 'custom'; }
    else fsel.value = FLAT_PRESETS.some(([v]) => v === hp.get('preset')) ? hp.get('preset') : '';
    showBiome(); fillBiomes();
    const FLAT_KEYS = ['preset', 'layers', 'structures', 'features', 'lakes'];
    const go = () => {
        const p = new URLSearchParams(location.hash.slice(1));
        if (sel.value === 'normal') p.delete('type'); else p.set('type', sel.value);
        if (sel.value === 'single_biome') p.set('biome', bsel.value); else if (sel.value !== 'flat' || fsel.value !== 'custom') p.delete('biome');
        if (sel.value !== 'flat') FLAT_KEYS.forEach(k => p.delete(k));
        else if (fsel.value !== 'custom') { FLAT_KEYS.forEach(k => p.delete(k)); if (fsel.value) p.set('preset', fsel.value); }
        location.hash = p.toString();
    };
    sel.addEventListener('change', () => { showBiome(); go(); });
    bsel.addEventListener('change', go);
    fsel.addEventListener('change', go);
    if (sel.value === 'flat') superflatString(FLAT_KEYS);
}
// Superflat string (#48, flat-string.js): paste the game's string (its Presets screen) to make that world here, or copy this
// world's to paste into the game. As in the game, the string sets the layers and biome; structures, features and lakes stay
// as they are. A pasted world is the #layers=…&biome=… link (exact.js flatParams), so it can be shared; the page reloads with
// it, and the pasted text and its notes cross that reload in sessionStorage.
function superflatString(FLAT_KEYS) {
    const input = $('flatStr'), note = $('flatStrNote'), KEY = 'seedcraft-flat-string';
    const hp = new URLSearchParams(location.hash.slice(1)), linkNow = hp.has('layers') ? flatParams(flatSpecOf(hp)) : null;
    let blocks = null, shown = null;   // the game data's blocks (its blockstates files); the string of the world shown
    addEventListener('app-gamedata', e => {
        const b = new Set();
        for (const n of e.detail.files?.keys() ?? []) { const m = /^assets\/minecraft\/blockstates\/(.+)\.json$/.exec(n); if (m && !/^(glow_)?item_frame$/.test(m[1])) b.add('minecraft:' + m[1]); }
        blocks = b.size ? b : null;
    });
    const tell = (problems, ok = '') => {
        note.textContent = [ok, ...problems.map(p => p.text)].filter(Boolean).join(' ');
        note.classList.toggle('bad', problems.some(p => p.level === 'error'));
    };
    const opts = () => {
        const ow = new Set((app()?.singleBiomes?.() ?? []).map(([v]) => 'minecraft:' + v));
        return {blocks, overworld: ow.size ? ow : null, biomes: ow.size ? new Set([...ow, ...OTHER_BIOMES]) : null};
    };
    // the world's own string, once the world generator's data is in (a string pasted before the reload: that text, if it's this world)
    let pasted = null; try { pasted = JSON.parse(sessionStorage.getItem(KEY) ?? 'null'); } catch { /* none */ }
    const fill = () => {
        const s = app()?.flatSettings?.(); if (!s) return setTimeout(fill, 300);
        shown = flatString(s);
        const norm = l => flatParams(flatSpecOf(new URLSearchParams(String(l).slice(1))));
        if (pasted?.link && linkNow && norm(pasted.link) === linkNow) {
            const p = parseFlatString(pasted.text, opts());
            shown = p.layers ? flatString(p) : shown;
            if (document.activeElement !== input) input.value = pasted.text;
            tell(p.problems.filter(q => q.level === 'warn'), pasted.from === 'save' ? 'Your world’s own string.' : 'This is your pasted string’s world.');
        } else if (document.activeElement !== input && !input.value) input.value = shown;
    };
    fill();
    $('flatStrForm').addEventListener('submit', e => {
        e.preventDefault();
        const p = parseFlatString(input.value, opts()), base = app()?.flatSettings?.();
        if (p.gameDefault || !p.show) return tell(p.problems);
        if (!base) return tell([{level: 'error', text: 'The world is still loading: try again in a moment.'}]);
        if (!blocks) return tell([{level: 'error', text: 'The blocks can be checked once the game data has loaded: try again in a moment.'}]);
        const settings = flatLinkSettings(p, base), link = flatParams({settings});
        if (!flatSpecOf(new URLSearchParams(link.slice(1)))?.settings) return tell([{level: 'error', text: 'The Explorer can’t show that string’s blocks.'}]);
        track('Explorer superflat string', {result: p.problems.length ? 'used with notes' : 'used'});
        if (flatString(settings) === flatString(base)) { shown = flatString(p); return tell(p.problems, 'That’s the world shown now.'); }
        try { sessionStorage.setItem(KEY, JSON.stringify({text: input.value, link})); } catch { /* private mode: the notes are lost, the world still opens */ }
        tell(p.problems, 'Making the world…');
        const q = new URLSearchParams(location.hash.slice(1));
        FLAT_KEYS.forEach(k => q.delete(k)); q.delete('biome'); q.set('type', 'flat');
        location.hash = q.toString() + link;   // main.js reloads for new superflat settings
    });
    input.addEventListener('focus', () => input.select());   // so a paste replaces the string shown
    input.addEventListener('paste', () => setTimeout(() => $('flatStrForm').requestSubmit(), 0));
    $('flatStrCopy').addEventListener('click', async () => {
        if (!shown) return tell([{level: 'error', text: 'The world is still loading: try again in a moment.'}]);
        input.value = shown; tell([]);
        try { await navigator.clipboard.writeText(shown); say('Copied this world’s Superflat string: paste it on the game’s Presets screen'); }
        catch { input.select(); say('Copy the selected string (Ctrl+C)'); }
    });
}
// ---- dimension (#dim): reopens the page in the other dimension at the matching x/z (overworld = nether × 8)
{
    const sel = $('dimension');
    sel.value = new URLSearchParams(location.hash.slice(1)).get('dim')?.replace(/^(minecraft:)?(the_)?/, '') || 'overworld';
    if (![...sel.options].some(o => o.value === sel.value)) sel.value = 'overworld';
    sel.closest('.sel').dataset.tip = 'Overworld, Nether or End. Nether x/z are overworld x/z ÷ 8; switching keeps your place.';
    sel.addEventListener('change', () => app()?.switchDimension(sel.value));
    // the nether's cut height: everything above it is left out, so the roof doesn't hide the caverns
    const cut = $('cut'), out = $('cutOut');
    cut.value = Number(new URLSearchParams(location.hash.slice(1)).get('cut')) || 100; out.textContent = cut.value;
    cut.closest('.slider, .field, label, div').dataset.tip = 'Leave out everything above this height. The roof is at Y 127; lower it to look into lower caverns.';
    cut.addEventListener('input', () => { out.textContent = cut.value; app()?.setNetherCut?.(Number(cut.value), true); });
    cut.addEventListener('change', () => app()?.setNetherCut(Number(cut.value)));
    const showCut = d => { $('cutRow').hidden = d !== 'nether'; };
    showCut(sel.value);
    addEventListener('app-dimension', e => { sel.value = e.detail.dimension; showCut(e.detail.dimension); });
}
// ---- x-ray (#134): main.js setXray remeshes the loaded chunks in the chosen mode; X switches between off and the last mode.
// Filter: the blocks to show, picked in the site's searchable dropdown (src/lib/combo.ts, several at once, handed over by the
// Explorer's page as globalThis.__siteUi); on the engine's own page (/demo/, no site scripts) a plain comma-separated field.
const XRAY_LABEL = {ores: 'ores and structures', caves: 'caves', custom: 'your filter'};
let xrayLast = 'ores', xraySeen = null, xrayList = [], xrayCombo = null;
const blocksOfLink = () => (new URLSearchParams(location.hash.slice(1)).get('xrayblocks') ?? '').split(',').map(s => s.trim()).filter(Boolean);
function applyXray(mode) {
    const a = app(); if (!a?.setXray) return;
    if (!xrayCombo) xrayList = $('xrayBlocks').value.split(/[\s,]+/).filter(Boolean);
    if (mode === 'custom' && !xrayList.length) {
        $('xrayRow').hidden = false; (xrayCombo?.querySelector('input') ?? $('xrayBlocks')).focus();
        say(xrayCombo ? 'Pick the blocks to show' : 'Type the blocks to show, then press Enter', 'warn'); return;
    }
    a.setXray(mode || null, xrayList.join(','));
    if (mode) xrayLast = mode;
    syncXray();
    if (mode && a.mode === '2d') say(`X-ray on (${XRAY_LABEL[mode]}): the map cut at ${sliceLabel(a.xraySlice ?? [0, 0])}, seen from above`);
    else say(mode ? `X-ray on: ${XRAY_LABEL[mode]}` : 'X-ray off');
}
function syncXray() {
    if (!XRAY_OK) { for (const id of ['xrayRow', 'xrayNote', 'sliceRow']) $(id).hidden = true; return; }
    const x = app()?.xray;
    $('sliceRow').hidden = !x; if (x) syncSlice();
    if (x || document.activeElement !== $('xray')) $('xray').value = x?.mode ?? ($('xray').value === 'custom' && !xrayList.length ? 'custom' : '');
    if (x) xrayLast = x.mode;
    $('xrayRow').hidden = $('xray').value !== 'custom';
    if (x?.mode === 'custom' && document.activeElement !== $('xrayBlocks')) $('xrayBlocks').value = x.blocks.join(', ');
}
const toggleXray = () => applyXray(app()?.xray ? '' : xrayLast);
// the picker's options: every block the game data has, in groups, and a few patterns
// [pattern, label, the block its icon shows]
const XRAY_PATTERNS = [['*_ore', 'Every ore', 'diamond_ore'], ['diamond*', 'Diamond ores', 'deepslate_diamond_ore'], ['*amethyst*', 'Amethyst (geodes)', 'amethyst_cluster'],
    ['*spawner', 'Spawners', 'spawner'], ['*chest', 'Chests', 'chest'], ['*copper*', 'Copper blocks', 'copper_block'], ['*_bricks', 'Bricks of every kind', 'stone_bricks']];
const PATTERN_ICON = new Map(XRAY_PATTERNS.map(([v, , b]) => [v, b]));
const XRAY_GROUPS = [
    ['Ores and minerals', /_ore$|^ancient_debris$|^raw_\w+_block$|amethyst|^(diamond|gold|iron|emerald|lapis|redstone|coal|netherite|copper)_block$/],
    ['Containers and spawners', /chest$|barrel|shulker_box|spawner|^vault$|furnace|smoker|hopper|dispenser|dropper|brewing_stand|decorated_pot|^suspicious_|lectern|crafter/],
    ['Utility and redstone', /crafting_table|anvil|_bed$|^bell$|enchanting|cartography|fletching|smithing|stonecutter|grindstone|loom|composter|cauldron|beacon|lodestone|respawn|portal|bookshelf|jukebox|note_block|target|lantern|torch|campfire|candle|rail$|lever|button|pressure_plate|redstone|^tnt$|piston|observer|sculk_(sensor|shrieker|catalyst)|reinforced_deepslate|cobweb|^infested_/],
    ['Plants and trees', /leaves|sapling|flower|tulip|grass(?!_block)|fern|bush|vine|kelp|seagrass|mushroom|fungus|roots|moss|dripleaf|azalea|lichen|cactus|cane|bamboo|lily|petal|berry|blossom|wart|chorus|pumpkin|melon|cocoa|_log$|_wood$|_stem$|hyphae|propagule|pickle|coral|eyeblossom|leaf_litter|resin|creaking/],
    ['Building blocks', /planks|brick|polished|^cut_|chiseled|^smooth_(?!basalt)|tiles|cobble|stairs|slab|_wall$|fence|door|glass|wool|carpet|concrete|stripped|quartz|prismarine|purpur|copper|iron_bars|chain$|ladder|scaffolding|glazed|hay_block|bone_block|^gilded/],
    ['Rock, soil and fluids', /./],
];
const prettyBlock = n => n.charAt(0).toUpperCase() + n.slice(1).replace(/_/g, ' ');
let xrayOpts = null;
function xrayOptions() {
    const names = app()?.blockNames?.() ?? [];
    if (xrayOpts && xrayOpts.n === names.length) return xrayOpts.list;
    const byGroup = XRAY_GROUPS.map(() => []);
    for (const full of names) { const n = full.replace(/^minecraft:/, ''); if (/^(air|cave_air|void_air)$/.test(n)) continue; byGroup[XRAY_GROUPS.findIndex(([, re]) => re.test(n))].push(n); }
    const list = XRAY_PATTERNS.map(([v, d]) => ({value: v, label: d, group: 'Patterns', detail: v}));
    byGroup.forEach((ns, g) => ns.sort().forEach(n => list.push({value: n, label: prettyBlock(n), group: XRAY_GROUPS[g][0]})));
    xrayOpts = {n: names.length, list};
    return list;
}
// every option's icon drawn the same way, by main.js from the 3D view's textures (a block, an isometric cube; a plant or
// a torch, its sprite); a pattern shows its first match's; the game's item icon only where the block has no texture of its
// own here (block entities); a plain stand-in where there is nothing at all (air, light, barrier…)
let standIn = null;
function standInIcon() {
    if (standIn) return standIn;
    const c = document.createElement('canvas'); c.width = c.height = 32; const x = c.getContext('2d');
    x.strokeStyle = 'rgba(160, 170, 185, 0.8)'; x.lineWidth = 2; x.setLineDash([4, 3]); x.strokeRect(5, 5, 22, 22);
    return standIn = c.toDataURL();
}
async function xrayIcons(values, some) {
    const a = app(), names = (a?.blockNames?.() ?? []).map(n => n.replace(/^minecraft:/, ''));
    if (!names.length) return {};   // (asked again when the game data is in: refresh)
    const rx = v => new RegExp('^' + v.split('*').map(s => s.replace(/[^a-z0-9_]/g, '')).join('.*') + '$');
    const blockOf = new Map(values.map(v => [v, v.includes('*') ? (names.includes(PATTERN_ICON.get(v)) ? PATTERN_ICON.get(v) : names.find(n => rx(v).test(n)) ?? null) : v]));
    // drawn a few dozen at a time, so a long list (all ~1,300 blocks) never holds the page up
    const want = [...new Set([...blockOf.values()].filter(Boolean))], drawn = {};
    // (the options asked for first, the ones in view, come first; each slice is shown as it's drawn)
    const show = got => { if (!some) return; const o = {}; for (const [v, n] of blockOf) if (n && got[n]) o[v] = got[n]; some(o); };
    for (let i = 0; i < want.length; i += 40) { const got = a.blockIcons(want.slice(i, i + 40)); Object.assign(drawn, got); show(got); if (i + 40 < want.length) await new Promise(r => setTimeout(r, 0)); }
    const missing = [...new Set([...blockOf.values()].filter(n => n && !drawn[n]))];
    const items = missing.length && globalThis.__siteUi?.itemIcons ? await globalThis.__siteUi.itemIcons(missing.map(n => 'minecraft:' + n)).catch(() => ({})) : {};
    const out = {};
    for (const [v, n] of blockOf) out[v] = (n && (drawn[n] ?? items['minecraft:' + n])) || standInIcon();
    return out;
}
// the icons drawn ahead while the page is idle, once the game data is in (the list then opens with all of them)
let warmed = false;
function warmXrayIcons() {
    if (warmed) return; warmed = true;
    const names = (app()?.blockNames?.() ?? []).map(n => n.replace(/^minecraft:/, '')), idle = globalThis.requestIdleCallback ?? (f => setTimeout(() => f({timeRemaining: () => 8}), 50));
    let i = 0;
    const step = d => { while (i < names.length && d.timeRemaining() > 2) app()?.blockIcons?.([names[i++]]); if (i < names.length) idle(step); };
    idle(step);
}
function mountXrayPicker() {
    const ui = globalThis.__siteUi;
    if (xrayCombo || !ui?.combo) return;
    xrayCombo = ui.combo({id: 'xrayPickIn', label: 'Show', multi: true, values: [...xrayList], placeholder: 'Search blocks, or type a pattern with *',
        options: xrayOptions,
        pattern: q => { const v = q.toLowerCase().replace(/^minecraft:/, '').replace(/[^a-z0-9_*]/g, ''); return v.includes('*') ? {value: v, label: `Blocks matching ${v}`, group: 'Your pattern'} : null; },
        icons: xrayIcons,
        onChange: values => { xrayList = values; $('xrayBlocks').value = values.join(', '); if (values.length) applyXray('custom'); else if (app()?.xray?.mode === 'custom') { app().setXray(null); syncXray(); say('Filter empty: pick blocks to show'); } }});
    $('xrayPick').append(xrayCombo); $('xrayForm').hidden = true;
}
{
    const h = new URLSearchParams(location.hash.slice(1));
    $('xray').value = XRAY_OK && ['ores', 'caves', 'custom'].includes(h.get('xray')) ? h.get('xray') : '';
    xrayList = blocksOfLink(); $('xrayBlocks').value = xrayList.join(', ');
    $('xrayRow').hidden = $('xray').value !== 'custom';
    if ($('xray').value) xrayLast = $('xray').value;
    $('xrayForm').hidden = false;
    mountXrayPicker(); addEventListener('site-ui', mountXrayPicker);
    $('xray').addEventListener('change', () => { $('xrayRow').hidden = $('xray').value !== 'custom'; applyXray($('xray').value); });
    $('xrayForm').addEventListener('submit', e => { e.preventDefault(); applyXray('custom'); $('xrayBlocks').blur(); });
}
// ---- x-ray on the 2D map (#134, xray-map.js): the height the map is cut at, and how far down it looks from there. The slider
// moves the top of the slice; the link keeps both (&xrayy=y0..y1).
const DEPTHS = [1, 4, 8, 16, 32, 64];
function syncSlice() {
    const a = app(); if (!a?.xraySlice) return;
    const dim = a.dimension ?? 'overworld', [lo, hi] = SLICE_RANGE[dim] ?? SLICE_RANGE.overworld, [y0, y1] = a.xraySlice, y = $('sliceY'), d = $('sliceDepth');
    y.min = String(lo); y.max = String(hi);
    if (document.activeElement !== y) y.value = String(y1);
    $('sliceOut').textContent = sliceLabel([y0, y1]);
    const depth = y1 - y0 + 1;
    if (![...d.options].some(o => Number(o.value) === depth)) d.add(new Option(`${depth} blocks`, String(depth)));
    d.value = String(depth);
    const levels = SLICE_LEVELS[dim] ?? [], box = $('sliceLevels');
    if (box.dataset.dim !== dim) {
        box.dataset.dim = dim;
        box.innerHTML = levels.map(([l, a0, a1]) => `<button class="btn" type="button" data-y0="${a0}" data-y1="${a1}" data-tip="${esc(sliceLabel([a0, a1]))}">${esc(l)}</button>`).join('');
        box.hidden = !levels.length;
    }
    for (const b of box.children) b.setAttribute('aria-pressed', String(Number(b.dataset.y0) === y0 && Number(b.dataset.y1) === y1));
}
function setSlice(y0, y1) { const a = app(); if (!a?.setXraySlice) return; a.setXraySlice(y0, y1); syncSlice(); }
{
    const y = $('sliceY'), d = $('sliceDepth');
    const wanted = () => { const top = Number(y.value), depth = Number(d.value) || 1; return [top - depth + 1, top]; };
    // live while dragging: the label at once, the map at most once a frame (main.js re-cuts it from the columns it has, nearest
    // the middle first; nothing queues up behind an older height); the link on release
    let frame = 0;
    y.addEventListener('input', () => {
        $('sliceOut').textContent = sliceLabel(wanted());
        frame ||= requestAnimationFrame(() => { frame = 0; app()?.setXraySlice?.(...wanted(), true); });
    });
    y.addEventListener('change', () => setSlice(...wanted()));
    d.addEventListener('change', () => setSlice(...wanted()));
    $('sliceLevels').addEventListener('click', e => { const b = e.target.closest('button[data-y0]'); if (b) setSlice(Number(b.dataset.y0), Number(b.dataset.y1)); });
    addEventListener('app-dimension', () => syncSlice());
    // (before main.js starts: the link's slice, so the controls don't jump)
    const [y0, y1] = parseSlice(new URLSearchParams(location.hash.slice(1)).get('xrayy'));
    y.value = String(y1); $('sliceOut').textContent = sliceLabel([y0, y1]);
}
/** The line under the slice: what the map shows, or why it doesn't yet. */
function sliceText(a) {
    const p = a.sliceProgress; if (!p) return '';
    if (p.needData) return 'The map slice needs the game data (Game data, below).';
    if (!p.on) return 'Open the 2D map (1) to see this slice from above.';
    if (p.zoomIn) return 'Zoom in to see the slice.';
    if (p.left > 0) return `Cutting ${(p.want - p.left).toLocaleString('en-GB')} of ${p.want.toLocaleString('en-GB')} chunks…`;
    const what = a.xray?.mode === 'caves' ? 'Caves bright (their floors), rock dim.' : 'Ores and other blocks bright, rock dim, caves black.';
    return `${what}${p.cut ? ' Only the middle of the view: zoom in for all of it.' : ''}`;
}
// "x, z" (or "x y z") in the dimension shown; "o: x, z" or "n: x, z" an overworld or nether position, converted (× or ÷ 8)
{
    const form = $('gotoForm'), input = $('pos');
    form.addEventListener('submit', e => {
        e.preventDefault();
        const m = /^\s*(o|ow|overworld|n|nether)\s*:?\s*(?=[-\d])/i.exec(input.value), from = m ? (m[1][0].toLowerCase() === 'o' ? 'overworld' : 'nether') : null;
        const n = input.value.slice(m ? m[0].length : 0).split(/[\s,]+/).filter(Boolean).map(Number);
        if (n.length < 2 || n.some(isNaN)) { say('Type two numbers: x, z (o: or n: in front for an overworld or nether position)', 'warn'); return; }
        const [x, z] = n.length >= 3 ? [n[0], n[2]] : n, a = app(); if (!a) return;
        const [hx, hz] = a.toHere(x, z, from);
        if (from && from !== a.dimension) say(a.dimension === 'end' ? 'The End has no matching coordinates: going to the numbers as they are.' : `${from === 'overworld' ? 'Overworld' : 'Nether'} X ${x}, Z ${z} is X ${hx}, Z ${hz} here.`);
        a.goto(hx, hz); input.blur();
    });
    input.title = 'x, z in this dimension; o: x, z for an overworld position, n: x, z for a nether one';
}

// ---- view mode, map controls ---------------------------------------------------------------------------------------------
document.addEventListener('click', e => { if (e.detail > 0 && e.target.closest('#viewbar, #mapctl')) e.target.closest('button')?.blur(); });
$('zoomIn').addEventListener('click', () => app()?.zoomBy(0.5));
$('zoomOut').addEventListener('click', () => app()?.zoomBy(2));
const layerStructs = $('layerStructs'), layerLabels = $('layerLabels'), layerOutlines = $('layerOutlines'), layerGrid = $('layerGrid');
layerStructs.checked = store.get('seedx-structs') !== '0'; layerLabels.checked = store.get('seedx-labels') !== '0'; layerOutlines.checked = store.get('seedx-outlines-v2') === '1';   // off by default
layerGrid.checked = store.get('seedx-grid') !== '0';
const layerSlime = $('layerSlime');
layerSlime.checked = store.get('seedx-slime') === '1';   // off by default
const layerChunks = $('layerChunks');
layerChunks.checked = store.get('seedx-chunks') === '1';   // off by default
const layerMini = $('layerMini');
layerMini.checked = store.get('seedx-minimap') !== '0';
function applyLayers() {
    document.body.classList.toggle('minimap-on', layerMini.checked);
    const L = app()?.mapLayers; if (!L) return;
    L.structures = layerStructs.checked; L.labels = layerLabels.checked; L.outlines = layerOutlines.checked; L.grid = layerGrid.checked; L.minimap = layerMini.checked; L.slime = layerSlime.checked; L.chunks = layerChunks.checked;
    store.set('seedx-structs', layerStructs.checked ? '1' : '0'); store.set('seedx-labels', layerLabels.checked ? '1' : '0'); store.set('seedx-outlines-v2', layerOutlines.checked ? '1' : '0'); store.set('seedx-grid', layerGrid.checked ? '1' : '0');
    store.set('seedx-minimap', layerMini.checked ? '1' : '0');
    store.set('seedx-slime', layerSlime.checked ? '1' : '0'); store.set('seedx-chunks', layerChunks.checked ? '1' : '0');
}
for (const el of [layerStructs, layerLabels, layerOutlines, layerGrid, layerMini, layerSlime, layerChunks]) el.addEventListener('change', applyLayers);
applyLayers();
// the height map (#139): the link keeps it (&height=, main.js); the note says what the colours or lines mean at this zoom
const HEIGHT_NOTES = {
    shade: () => 'Hills lit from the north-west: slopes facing it are lighter, those facing away darker.',
    contours: s => `A line every ${s} blocks of height, a stronger one every ${s * 4}.`,
    elevation: (s, dim) => `Colours by height alone, in steps of ${s / 2} blocks: ` + (dim === 'nether' ? 'the floor under the cut, lava orange at the lava sea, then dark red to pale tan higher up.'
        : dim === 'end' ? 'the islands’ low edges purple, their tops pale yellow.' : 'blue under the sea, then green, tan, brown and white up the hills.'),
};
$('heightMap').addEventListener('change', () => app()?.setHeightMode($('heightMap').value));
function syncHeight(a) {
    const m = a.heightMode ?? '';
    if (document.activeElement !== $('heightMap') && $('heightMap').value !== m) $('heightMap').value = m;
    const txt = m ? HEIGHT_NOTES[m](a.contourStep, a.dimension) : '';
    if ($('heightNote').textContent !== txt) { $('heightNote').textContent = txt; $('heightNote').hidden = !txt; }
}
$('f3on').addEventListener('change', () => { $('f3').hidden = !$('f3on').checked; });
// ---- Find seeds like this…: the seed finder (/seed-finder/) set up for this version, dimension and world type -------------
const findSeeds = $('findSeeds');
function seedFinderHref() {
    const h = new URLSearchParams(location.hash.slice(1)), q = new URLSearchParams(), dim = app()?.dimension ?? 'overworld';
    if (h.get('version')) q.set('v', h.get('version'));
    if (dim !== 'overworld') q.set('dim', dim);
    if (h.get('type') && h.get('type') !== 'normal') q.set('t', h.get('type'));
    return '/seed-finder/' + (q.size ? '#' + q : '');
}
for (const ev of ['pointerenter', 'focus', 'pointerdown']) findSeeds.addEventListener(ev, () => { findSeeds.href = seedFinderHref(); });
findSeeds.addEventListener('click', () => { findSeeds.href = seedFinderHref(); track('Explorer find seeds', {dimension: app()?.dimension ?? 'overworld'}); });

// ---- the site: the top bar's brand ([data-tools-menu], src/components/SiteBar.astro) opens the tools menu, which the page carries
// (src/components/ToolsMenu.astro). Its "Seed or tool" box (HeaderSearch.astro) asks first before it opens the Explorer: here,
// that's this page, so the seed changes in place (main.js setSeed keeps the dimension, world type and version) without a reload.
addEventListener('seed-box-go', e => {
    const u = new URL(e.detail?.href ?? '', location.href), seed = new URLSearchParams(u.hash.slice(1)).get('seed'), a = app();
    if (u.pathname !== location.pathname || seed == null || !a?.setSeed) return;
    e.preventDefault();
    a.setSeed(seed); track('Explorer seed', {how: 'search box'});
    say(`Seed ${a.seed}`);
});

// ---- structures and biomes: finder.js fills the two sections (#finderStructs, #finderBiomes) ----------------------------

// ---- keyboard extras: 1-3 views, P panel, F1 F2 F3, Esc --------------------------------------------------------------------
async function takeShot() {
    const a = app(); if (!a?.ready) return say('Nothing to capture yet.', 'warn');
    const blob = await a.screenshot(); if (!blob) return;
    const p = a.fly ?? a.cam, name = `${NAME.toLowerCase().replace(/\s+/g, '-')}_${a.seed}_${Math.round(p.x)}_${Math.round(p.z)}.png`;
    const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = name;
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    say(`Saved ${name}`);
}
addEventListener('keydown', e => {
    const k = e.key, typing = e.target.matches?.('input:not([type=range]):not([type=checkbox]), textarea, select');
    if (k === 'F1') { e.preventDefault(); document.body.classList.toggle('hide-gui'); hideTip(); return; }
    if (k === 'F2') { e.preventDefault(); takeShot(); return; }
    if (k === 'F3') { e.preventDefault(); $('f3on').checked = !$('f3on').checked; $('f3').hidden = !$('f3on').checked; return; }
    if (k === 'Escape') {
        if (e.target.closest?.('.site-bar')) return;   // the top bar's search box closes its own list (HeaderSearch.astro)
        if (typing) { e.target.blur(); e.stopPropagation(); return; }
        if (isMobile() && document.body.classList.contains('panel-open') && !app()?.fly) { setPanel(false); e.stopPropagation(); }
        return;   // otherwise main.js: leave the fly camera
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (k === 'p' || k === 'P') { setPanel(!document.body.classList.contains('panel-open')); return; }
    if ((k === 'x' || k === 'X') && XRAY_OK) { toggleXray(); return; }
    if (k === '1' || k === '2' || k === '3') { const id = VIEWS[Number(k) - 1][0]; if (!(k === '3' && app()?.fly)) $(id).click(); }
}, true);

// ---- game data: dress the GUI in the jar's sprites and font -----------------------------------------------------------
// the map's structure icons as soon as any game files are in (the GUI's sprites and font follow with the rest)
addEventListener('app-early-icons', e => {
    if (icons['deco/plains_village'] || icons.campfire) return;   // already in
    const got = gameIcons(e.detail.files);
    if (!Object.keys(got).length) return;
    icons = {...icons, ...got}; paintIcons(); dispatchEvent(new Event('ui-icons'));
    rememberGameIcons(e.detail.files);
});
addEventListener('app-gamedata', async e => {
    const {files, label} = e.detail;
    ({icons} = await applyGameGui(files).catch(err => { console.warn('GUI sprites', err); return {icons: {}}; }));
    paintIcons(); applyLayers(); dispatchEvent(new Event('ui-icons'));
    rememberGameIcons(files);
    setHouseFiles(/procedural/i.test(label) ? null : files);   // the loading banner's house (house-loader.js), from the same files
    // The favicon is never swapped for a game texture (it once became the game's map here): the tab icon is the site's
    // branding, and Mojang's brand guidelines don't allow their assets as anyone's branding. Game icons are content only.
    const stand = /procedural/i.test(label);
    $('dataChipTxt').textContent = stand ? 'Stand-in world' : `${label.replace(/^Minecraft\s*/, '').replace(/\s*\(.*\)$/, '') || (app()?.exact && app()?.genVersion) || 'loaded'}${app()?.exact ? ' · exact' : ''}`;
    $('dataChip').classList.toggle('warn', stand);
});
let needsJarSaid = false;
new MutationObserver(() => {
    if (document.body.classList.contains('needs-jar') && !needsJarSaid) { needsJarSaid = true; $('dataChipTxt').textContent = 'not loaded'; $('dataChip').classList.add('warn'); }
}).observe(document.body, {attributes: true, attributeFilter: ['class']});
initAttach({box: $('attachBox'), status: $('attachStatus'), pick: $('attachPick'), file: $('attachFile'), remove: $('attachRemove')});

// ---- per frame: cursor readout, scale bar, view buttons; F3 and fields a few times a second --------------------------------
const view = $('view'), hoverEl = $('hover');
let mouseIn = false;
view.addEventListener('pointermove', () => { mouseIn = true; });
view.addEventListener('pointerleave', () => { mouseIn = false; });
const FACING = ['north', 'east', 'south', 'west'];
const niceLen = b => { const p = 10 ** Math.floor(Math.log10(b)), m = b / p; return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p; };
// a block is a metre: past 1,000 the scale bar reads in km
const fmtLen = b => b >= 1000 ? `${(b / 1000).toLocaleString('en-US')} km` : `${b} block${b === 1 ? '' : 's'}`;
let slow = 0, lastMode = '';
// With chunk borders on, the readout shows the chunk (block >> 4) under the cursor: at the end of the first line, with its region
// file (chunk >> 5, as the game names them: r.0.-1.mca); on narrow screens, where the first line is already full, compactly at
// the start of the second. Only then: the readout stays short for everyone else.
const readout = (pos, bio, x, z) => {
    const bx = Math.floor(Number(x)), bz = Math.floor(Number(z));
    if (layerChunks.checked && Number.isFinite(bx) && Number.isFinite(bz)) {
        const cx = Math.floor(bx / 16), cz = Math.floor(bz / 16);
        if (narrow()) bio = `Chunk ${cx}, ${cz} · ${bio}`;
        else pos += ` · Chunk ${cx}, ${cz} · r.${Math.floor(cx / 32)}.${Math.floor(cz / 32)}`;
    }
    $('roPos').textContent = pos; $('roBiome').textContent = bio;
};
function tick(now) {
    const a = app();
    if (a && now - slow > 120) {
        slow = now;
        // x-ray: how many loaded chunks are still being remeshed for the mode just picked
        const xp = a.xrayProgress, xn = $('xrayNote');
        if (xrayCombo && (a.blockNames?.().length ?? 0) !== (xrayOpts?.n ?? 0)) xrayCombo.refresh();   // the game data arrived: the chips' names
        if (xrayCombo && $('xray').value === 'custom' && a.blockNames?.().length) warmXrayIcons();   // (only once the Filter is chosen)
        if ((a.xray?.key ?? '') !== xraySeen) { xraySeen = a.xray?.key ?? ''; syncXray(); }   // (also when set from elsewhere: __app.setXray)
        syncHeight(a);
        if (xp) { const busy = xp.left > 0 && xp.total > 0, txt = busy ? `Rebuilding ${xp.total - Math.min(xp.left, xp.total)} of ${xp.total} chunks…` : '';
            if (xn.textContent !== txt) { xn.textContent = txt; xn.hidden = !txt; } }
        if (a.xray && !$('sliceRow').hidden) { const t = sliceText(a), sn = $('sliceNote'); if (sn.textContent !== t) sn.textContent = t; }
        const p = a.fly ?? {x: a.cam.x, y: a.ground, z: a.cam.z}, mode = a.mode;
        if (mode !== lastMode) {
            lastMode = mode;
            const cur = mode === 'fly' ? 'flyMode' : mode === '3d' ? 'flyin' : 'flyout';
            for (const b of document.querySelectorAll('[data-view]')) { const on = b.dataset.view === cur; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
        }
        // cursor readout (main.js writes "x, z · biome · surface Y≈h" into #hover), else the camera centre
        const parts = mouseIn && mode !== 'fly' ? hoverEl.textContent.split(' · ') : [];
        // in the overworld and the nether the matching position in the other one too (overworld = nether × 8)
        const other = (x, z) => { const o = a.otherXZ?.(x, z); return o ? ` · ${o.label} ${o.x}, ${o.z}` : ''; };
        if (parts.length >= 2) {
            const [xz, biome, surf = ''] = parts, [x, z] = xz.split(',').map(s => s.trim());
            readout(`X ${x} Z ${z}${surf ? ' ' + surf.replace('surface Y≈', 'Y ') : ''}`, biome + other(Number(x), Number(z)), x, z);
        } else readout(`X ${Math.floor(p.x)} Y ${Math.floor(p.y)} Z ${Math.floor(p.z)}`, (a.biomeAt(p.x, p.z) ?? '') + other(p.x, p.z), p.x, p.z);
        // what's still loading, stage by stage: map tiles and structure icons in 2D; terrain and caves, then trees, plants and
        // buildings, then far terrain in 3D and fly. One line, the active stages only; gone when everything in view is in.
        let big = false, turn = -1;
        const segs = [], pct = (have, want) => Math.min(99, Math.floor(100 * have / Math.max(1, want))) + '%';
        if (a.ready || a.mapReady) {
            const lp = a.loadProgress ?? {chunks: 0, structures: 0, far: {have: 0, want: 0}};
            if (mode === '2d') {
                const mp = a.mapProgress;
                if (mp.want > 0 && mp.covered < mp.want) segs.push(mp.covered ? `Map ${pct(mp.covered, mp.want)}` : 'Starting the world generator…');
                if (lp.structures > 0 && !lp.entering && $('layerStructs')?.checked !== false) segs.push('Finding structures…');   // no total: the jobs follow the view
            } else {
                // the surface first (no caves), then the exact chunks: trees and plants, buildings and the caves come with them
                // (the exact pipeline in one stage: a chunk comes complete, terrain, caves, plants and buildings at once)
                if (lp.near && lp.chunks && lp.detail < lp.chunks) segs.push(`Chunks ${pct(lp.detail, lp.chunks)}`);
                if (!lp.near && lp.chunks && lp.terrain < lp.chunks) segs.push(`Terrain ${pct(lp.terrain, lp.chunks)}`);
                if (!lp.near && lp.chunks && lp.detail < lp.chunks) segs.push(`${lp.terrain < lp.chunks ? 'then trees & plants, buildings and caves' : 'Trees & plants, buildings and caves'} ${pct(lp.detail, lp.chunks)}`);
                if (lp.far.want && lp.far.have < lp.far.want) segs.push(`Distant land ${pct(lp.far.have, lp.far.want)}`);
            }
            // while the 3D view can't show much yet, say so plainly in the middle of the screen; once its ground is in, the small pill
            // (until the block models and textures are in, no chunk can be finished: say which step the game data is at, with its
            // bytes where there are some, rather than a percentage of chunks that stays at 0% for the whole download)
            if (lp.entering && !a.ready) { const st = $('dataStatus').textContent.trim(); segs.unshift(st ? `Loading 3D · ${st}` : 'Loading 3D… getting the game data'); turn = 0; }
            else if (lp.entering) {
                const [have, want] = lp.near ? [lp.near.have, lp.near.want] : [lp.far.have, lp.far.want];
                segs.unshift(have ? `Loading 3D… ${pct(have, want || 1)}` : 'Loading 3D · making the first chunks…');   // (no frozen 0%)
                turn = Math.min(0.99, have / Math.max(1, want));
            }
            // (with the exact pipeline the 3D view opens once the chunks near the target are in: then the small pill only)
            big = lp.entering || (mode !== '2d' && !lp.near && ((lp.chunks && lp.terrain < lp.chunks * 0.8) || (lp.far.want && lp.far.have < lp.far.want * 0.6)));
            if (big && !lp.entering && mode !== '2d') segs.unshift('Still loading the 3D view:');
        } else segs.push('Loading game data…');
        $('maploading').hidden = !segs.length;
        $('maploading').classList.toggle('big', !!segs.length && big);
        // the "Loading 3D…" banner: a little house that turns from a flat drawing into 3D as the chunks come in (house-loader.js)
        const showHouse = turn >= 0 && !!segs.length && big;
        if ($('maploadingHouse').hidden === showHouse) { $('maploadingHouse').hidden = !showHouse; $('maploading').classList.toggle('house', showHouse); if (!showHouse) houseView?.stop(); }
        if (showHouse) (houseView ??= houseLoader($('maploadingHouse'))).set(turn);
        if (segs.length) { const t = segs.join(' · '); if ($('maploadingTxt').textContent !== t) $('maploadingTxt').textContent = t; }
        if (mode === '2d') { const ppb = a.pxPerBlock, len = niceLen(110 / ppb); $('scaleBar').style.width = Math.round(len * ppb) + 'px'; $('scaleTxt').textContent = fmtLen(len) + (ppb * 6e7 < innerWidth * 3 ? ' · world 60,000 km' : ''); $('readout').classList.remove('noscale'); }
        else $('readout').classList.add('noscale');
        for (const [id, v] of [['pos', `${Math.round(p.x)}, ${Math.round(p.z)}`], ['seed', String(a.seed)]]) if (document.activeElement !== $(id) && $(id).value !== v) $(id).value = v;
        $('sunOut').textContent = $('sun').value + '%';
        if (!$('f3').hidden) {
            const yaw = a.fly ? a.fly.yaw : a.cam.yaw, dir = FACING[((Math.round(yaw / (Math.PI / 2)) % 4) + 4) % 4];
            const lines = [`${NAME} ${VERSION} (${a.exact ? `exact ${a.genVersion ?? '26.3'} terrain` : 'approximate terrain'})`, a.assetLabel, '',
                `XYZ: ${p.x.toFixed(1)} / ${p.y.toFixed(1)} / ${p.z.toFixed(1)}`, `Chunk: ${Math.floor(p.x / 16)} ${Math.floor(p.z / 16)}`,
                `Facing: ${dir} (${(((yaw * 180 / Math.PI) % 360) + 360) % 360 | 0}°)`, `Biome: ${a.biomeAt(p.x, p.z) ?? '…'}`, '',
                `Seed: ${a.seed}`, `Camera: ${mode === 'fly' ? 'flying' : mode === '3d' ? '3D orbit' : '2D map'} · distance ${a.cam.dist.toFixed(0)} · FOV ${a.fovDeg}°`,
                `Window ${innerWidth}×${innerHeight} · device pixel ratio ${+dpr.toFixed(2)}`];
            $('f3L').replaceChildren(...lines.map(t => { const d = document.createElement('div'); d.textContent = t; if (!t) d.className = 'gap'; return d; }));
        }
    }
    requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
// sliders: let the thumb's position show in the label colour on keyboard use, nothing else to sync; main.js fills values
globalThis.__ui = {say, setPanel, showSection, iconFor, gameIcon: name => icons[name]};
