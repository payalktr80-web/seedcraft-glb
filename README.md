<div align="center">

<img src="public/favicon.svg" alt="" width="96" height="96">

# Seedcraft

**Free, open-source tools for Minecraft: Java Edition seeds, worlds, players and servers, built on an exact port of the
game's world generator, every version from 1.20 to 26.4, that runs in your browser.**

[![Open Seedcraft](https://img.shields.io/badge/▶_Open_Seedcraft-3b8a3e?style=for-the-badge)](https://seedcraft.app/)

[![MIT licence](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)
![Built with Astro](https://img.shields.io/badge/site-Astro-bc52ee)
![Engine dependencies: 0](https://img.shields.io/badge/engine%20dependencies-0-success)
![WebGL 2](https://img.shields.io/badge/WebGL-2-990000)
![Minecraft 1.20 to 26.4](https://img.shields.io/badge/world%20generation-1.20%20to%2026.4-62b47a)

<a href="https://seedcraft.app/explorer/#seed=20261130&x=150&z=30&dist=150&tilt=1.15&yaw=3.6">
  <img src="docs/hero.webp" alt="The Explorer's 3D view of seed 20261130: a plains village on a river bank under a cliff, marked with its structure icon, with the far view running out to the sea and the horizon" width="100%">
</a>

<sub>The Explorer: seed <code>20261130</code>, the village at 150, 30. <a href="https://seedcraft.app/explorer/#seed=20261130&x=150&z=30&dist=150&tilt=1.15&yaw=3.6">Open this view →</a></sub>

</div>

> [!NOTE]
> **Unofficial.** NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
> Minecraft is a trademark of Mojang. This repository contains **no game files**: see "How it works" below.

## 🧊 3D `.glb` map export & selection system

This fork adds an interactive 2D/3D selection system and Three.js binary **`.glb`** (glTF 2.0) map export to the Explorer.

- **Live demo:** [payalktr80-web.github.io/seedcraft-glb/explorer/](https://payalktr80-web.github.io/seedcraft-glb/explorer/)
- **Where to find the button:**
  - **Desktop:** Click the green **Download .glb** button in the bottom-right corner of the map (next to the `+`/`−` zoom buttons), or use the **Export 3D (.glb)** panel open at the top-left directly under **Seed** / **Go to**.
  - **Mobile:** Tap the green **Download .glb** button right above **Map / 3D / Fly**, or open **Seed and controls** where **Export 3D (.glb)** sits at the top.
- **Real binary `.glb`:** Built with Three.js `GLTFExporter` (`binary: true`), padded pixel-art texture atlases (`OPAQUE` / `MASK` cutout / `BLEND` translucent / emissive), validated `glTF` v2 header + `JSON` and `BIN` chunks, `model/gltf-binary` download MIME type, and an interactive **Preview 3D** dialog powered by `GLTFLoader` + `OrbitControls`.

| Explorer with Download .glb button (Desktop) | Area Selection & Presets (Desktop) |
|---|---|
| ![Desktop Explorer showing the green Download .glb button on the map and Export 3D (.glb) open at the top of the panel](docs/glb-export/desktop-home.png) | ![Desktop Explorer showing an active 3x3 chunk selection box, floating selection toolbar, and Export 3D (.glb) controls](docs/glb-export/desktop-select.png) |

| Interactive Three.js 3D `.glb` Preview |
|---|
| ![Interactive Three.js GLTFLoader preview rendering the exported 2.10 MB binary .glb model with trees, water pond, stone cutaway walls, and cave](docs/glb-export/desktop-preview3d.png) |

| Mobile Map View (`360×740`) | Mobile Selection Mode (`360×740`) |
|---|---|
| ![Mobile Explorer showing the Download .glb button cleanly positioned above Map/3D/Fly](docs/glb-export/mobile-home.png) | ![Mobile Explorer showing the selection toolbar cleanly stacked above the zoom buttons](docs/glb-export/mobile-select.png) |

## 🧰 The tools

Everything is at **[seedcraft.app](https://seedcraft.app/)**. Every tool runs in your browser and every result has its own link.

<a href="https://seedcraft.app/"><img src="docs/tools.webp" alt="The tool grid on seedcraft.app's home page: 19 tools in four groups (seeds and worlds, players, servers, calculators and more), each with its icon from the game" width="100%"></a>

| Tool | What it does |
|---|---|
| **Seeds and worlds** | |
| [Explorer](https://seedcraft.app/explorer/) | The whole world on one map and in 3D, down to single blocks, caves, the Nether and the End. |
| [Seed finder](https://seedcraft.app/seed-finder/) | Search millions of seeds for the structures and biomes you want, or your own seed for places, chests and ores. |
| [Structure finders](https://seedcraft.app/finder/) | The nearest village, stronghold, monument or trial chamber to any spot in a seed. |
| [Slime chunks](https://seedcraft.app/slime-chunks/) | Every slime chunk around you, and seeds with big clusters of them. |
| [Spawn and strongholds](https://seedcraft.app/spawn/) | A seed's exact world spawn, all 128 strongholds, an eye of ender triangulator and the End gateways. |
| [Speedrun seeds](https://seedcraft.app/speedrun/) | Practice seeds for speedruns, filtered for a fast start, with the route to the stronghold. |
| [Seed cracker](https://seedcraft.app/seed-cracker/) | Enter structures, a dungeon or bedrock you have seen in game and get the world seed back. |
| [Seed-aware loot](https://seedcraft.app/loot/) | The exact contents of the chests in a seed, enchanted golden apples and all. |
| **Players** | |
| [Player lookup](https://seedcraft.app/player/) | A player's UUID, skin and cape, and a `/give` command for their head. |
| [3D skin viewer](https://seedcraft.app/skin/) | Turn a skin around in 3D, from a player name or your own file. |
| **Servers** | |
| [Server status](https://seedcraft.app/server/) | Is a Java server online? Its MOTD, version, player count and icon. |
| [Blocked check](https://seedcraft.app/blocked/) | Find out whether Mojang has blocked a server address. |
| [MOTD preview](https://seedcraft.app/motd/) | Write a server MOTD with colours and formatting, and see it as players will. |
| **Calculators and more** | |
| [Nether portal](https://seedcraft.app/nether-portal/) | Where to build a portal in the Nether so it links to the right one in the Overworld. |
| [Enchant order](https://seedcraft.app/enchant-order/) | The cheapest order to combine enchanted books on an anvil. |
| [Circles and spheres](https://seedcraft.app/circles/) | Block-by-block plans for circles, ovals, spheres and domes. |
| [Note block music](https://seedcraft.app/noteblock/) | Write a tune for note blocks, hear it, and get the clicks and blocks to build it. |
| [Versions and notes](https://seedcraft.app/versions/) | Every Java Edition release and snapshot, with its patch notes. |
| [Schematic viewer](https://seedcraft.app/schematic/) | Open a schematic, Litematica or level.dat file in 3D. |

## ⚙️ How it works

- **Exact world generation.** `demo/vanilla/` is a JavaScript port of the game's 26.3 and 26.4 world generator, and
  `demo/vanilla/legacy/` of every release before them back to 1.20: noise, biomes, surface rules, carvers, features and
  structures, in the game's own order and float rounding. Each version is checked block by block against its own official
  server (see [Accuracy](#-accuracy)). The Explorer, seed finder, structure finders, spawn, speedrun seeds, loot (1.21 and
  later) and seed cracker all run on it, in Web Workers.
- **Game data at run time.** Block models, textures, worldgen JSON, loot tables and structure templates are read from the
  official client jar **in your browser**: straight from Mojang's servers with HTTP range requests (a few MB of a ~40 MB jar),
  or from your own `.minecraft/versions/<version>/<version>.jar`. What's read is cached in your browser's IndexedDB.
- **Nothing hosted.** None of Mojang's files are in this repository or stored on the site. The site is static; one small
  Cloudflare Worker answers a few JSON APIs (player lookup and past names, server ping, Mojang's blocklist), passes the note
  block sounds through from Mojang unchanged (their sound server sends no CORS headers; nothing is kept) and never touches
  textures.

```mermaid
flowchart LR
    jar[("Client jar<br/><sub>Mojang or your copy</sub>")] -->|HTTP range reads| assets["Block models, textures,<br/>worldgen JSON, templates"]
    assets --> idb[("IndexedDB")]
    seed(["Seed"]) --> workers
    assets --> workers["Worker pool<br/><sub>exact generator, 1.20 to 26.4</sub>"]
    workers -->|"biomes → noise → surface → carvers<br/>→ structures → features"| chunks["Chunks"]
    chunks --> cache[("Chunk cache")]
    chunks --> mesh["Light + mesh<br/><sub>12-byte instanced faces</sub>"]
    mesh --> gl["WebGL 2 renderer"]
    workers -->|"climate + heights"| map["2D map tiles"]
    workers -->|"density at noise-cell corners"| lod["Far view<br/><sub>voxel LOD, 2–64-block voxels</sub>"]
```

## ✨ The Explorer

Any seed, in any version from 1.20 to 26.4, from the 60-million-block world border down to single blocks: a biome map with
every structure where the game puts it and a height map, a 3D view with x-ray (<kbd>X</kbd>) and chunk borders, and a fly camera (<kbd>F</kbd>)
that goes into caves. On the map, x-ray cuts the world at any height and shows it from above: ores at diamond level, caves,
lava lakes and buildings underground. Open your own world and it switches to that world's seed, version and world type. It works on phones (pinch, twist, two-finger tilt,
an on-screen pad) and every view has its own link.

<table>
<tr>
<td width="62%"><img src="docs/map.webp" alt="The 2D map of seed 20261130: biomes, rivers, structure icons with their names, the world spawn, the coordinate grid and the minimap"></td>
<td width="38%" rowspan="2" align="center"><img src="docs/mobile.webp" alt="The same village in the 3D view on a phone: the site's top bar, the minimap, the Map, 3D and Fly switch and the "Seed and controls" sheet" width="260"></td>
</tr>
<tr>
<td><img src="docs/caves.webp" alt="Fly mode in a lush cave under seed 20261130: glow berry vines and moss over stone steps and a trickle of water, at Y −33, with the icons of a trial chambers and an abandoned camp nearby"></td>
</tr>
</table>

<details>
<summary><b>⌨️ Controls</b></summary>

<br>

| | Mouse / keyboard | Touch |
|---|---|---|
| **Pan** | Drag, or <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> | Drag with one finger |
| **Zoom** | Wheel, or <kbd>+</kbd> <kbd>−</kbd> | Pinch |
| **Turn** | Right-drag or <kbd>Shift</kbd>-drag, or <kbd>Q</kbd> <kbd>E</kbd> | Twist two fingers |
| **Tilt** | Right-drag up and down | Slide two fingers up or down |
| **Map · 3D · Fly** | <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd>, or <kbd>F</kbd> to fly | Buttons at the bottom |
| **Fly** | Mouse looks, <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move, <kbd>Space</kbd> / <kbd>Shift</kbd> up and down, hold <kbd>R</kbd> for speed | Drag to look; pad to move |
| **X-ray** | <kbd>X</kbd> in 3D or on the map (or View → X-ray); on the map, View → Map slice at sets the height | View → X-ray |
| **Interface** | <kbd>P</kbd> panel · <kbd>F1</kbd> hide all · <kbd>F2</kbd> screenshot · <kbd>F3</kbd> debug · <kbd>Esc</kbd> close | "Seed and controls" sheet |

</details>

<details>
<summary><b>🔗 Link parameters</b></summary>

<br>

Everything after `#` in the URL, for example `#seed=123&x=200&z=-40&dist=300`:

| Param | Meaning |
|---|---|
| `seed` | World seed: a signed 64-bit number, or any text (hashed as the game does, with Java's `String.hashCode`) |
| `x`, `z`, `dist`, `yaw`, `tilt` | Camera position, distance, heading and extra tilt |
| `dim` | `overworld` (default), `nether` or `end`. Nether x/z are overworld x/z ÷ 8 |
| `cut` | Nether only: leave out everything above this Y (default 100), so the roof doesn't hide the caverns |
| `fly=x,y,z,yaw,pitch` | Start in the fly camera |
| `fov` | 3D field of view, 30–110 |
| `far` | Far view in chunks: `0` (off), `32`, `64`, `128`, `256` or `512` (default 256; 128 on phones) |
| `version` | `release`, `snapshot` or a version id to read from Mojang (exact for every release from 1.20 to 26.4) |
| `type` | World type: `large_biomes`, `amplified`, `single_biome` (with `biome=`) or `flat` (with `preset=` or `layers=`) |
| `xray` | X-ray: `ores`, `caves` or `custom` (with `xrayblocks=diamond_ore,spawner,…`) |
| `xrayy` | The 2D x-ray's height slice: `y0..y1` (for example `-63..-56`, diamond level) or one Y |
| `height` | The 2D map's height map: `shade` (shaded relief), `contours` or `elevation` (elevation colours) |
| `workers` | Number of worker threads |
| `procedural` | The procedural stand-in world (no game data) |
| `approx` | The approximate generator, even when game data is loaded |
| `tint`, `nofeatures`, `nostructures`, `nochunkcache`, `norelight`, `nocull` | Debugging switches |
| `gputime` | GPU time per render pass, in `__demo.gpuMs` |
| `sw` / `nosw` | Locally: use the service worker / remove it |

</details>

<details>
<summary><b>🏔️ The far view</b></summary>

<br>

Beyond the exact chunks the terrain is drawn as coarse voxels of real block states, out to the **Far view** distance, straight
from the world generator without generating chunks. The final density
is read at the noise-cell corners, every voxel holds a block state (surface, under-layer, stone or deepslate, water, lava, ice,
leaves), six detail levels from 2- to 64-block voxels sit in a quadtree around the camera, and the voxels are drawn with the
blocks' own textures and kept in IndexedDB. Code: `demo/lod-voxel.js`, `demo/lod-view.js`, `demo/lod-trees.js`.

</details>

## 🎯 Accuracy

Checked against the official server and the game's own classes, not by eye (`tools/vtest/`, details in
[`tools/vtest/NOTES.md`](tools/vtest/NOTES.md)):

| Stage | 26.3 | 26.4 (checked on 26.4-pre-2; pre-3's worldgen is identical) |
|---|---|---|
| Random, noise, density functions | bit-exact | same code paths, `upscale` added |
| Stored biomes | 100% | 100% |
| Terrain + surface / + carvers | 99.99995% / 99.99965% of blocks | 99.99995% / 99.99965% of blocks |
| Full pipeline with features | 99.7–99.998% of blocks | 99.78% (spawn), 99.89% (ice caves) |
| Features + structures | 99.64% of blocks | 99.65% of blocks |
| Structure starts and pieces | 100% | unchanged code |
| Nether / End terrain and biomes | 100% | |

What's left is the server's own nondeterminism, not generation: decorations that cross chunk borders depend on which
neighbour the server's threads decorate first (repeated server runs differ the same way), and flowing water, leaf distances and
random-tick ice and snow happen after generation. That shows most where many decorations meet, such as jungle canopies,
dripstone and sculk (99.0–99.9% of blocks there); the port's tree, dripstone and sculk code match the game's own.

Every older release from 1.20 to 26.2 is checked against its own server in the same way, and joins the list only once it
matches at the level 26.3 does (NOTES.md, "Older versions"). The loot tool covers 1.21 and later, checked chest by chest
against each version's server.

## 🛠️ Develop

You need Node.js 22.23 or newer, Python 3 (optional, for `serve.py`) and a browser with WebGL 2.

```sh
git clone https://github.com/mrdarrengriffin/seedcraft.git
cd seedcraft
npm install
npm run dev          # http://localhost:4321/ (the Explorer: /explorer/), reloads as you edit
npm run build        # dist/: the whole static site
npm run preview      # serves dist/
npm test             # unit tests
npm run check        # the Explorer's modulepreload list is up to date
```

- The engine in `demo/` isn't bundled: `integrations/passthrough.mjs` serves it as it is and copies it verbatim into
  `dist/demo/`. For engine-only work, `python serve.py` serves the repository with the right headers; its development page is
  http://localhost:8765/demo/.
- `python serve.py 8765 --prod` serves the built `dist/` with the site's caching and rewrites; `npm run dev:worker` (after a
  build) runs it on Cloudflare's own asset server with the `/api/*` Worker.
- Every page is cross-origin isolated (COOP/COEP), and module workers need `http://`, so opening a page as a `file://` won't work.
- The exactness tests need local reference data that is never committed: see [`tools/vtest/NOTES.md`](tools/vtest/NOTES.md).

[CONTRIBUTING.md](CONTRIBUTING.md) covers adding a tool, engine changes, the Worker and releases. [CLAUDE.md](CLAUDE.md) is the
architecture map and the project's rules, for people and coding agents.

## 🤖 A note on AI

Yes, I use AI to help me build this project. I know a lot about Minecraft: I spent a big part of my life obsessing
over it, making web tools like these and having fun doing it. These days my free time is limited, so it only seems
right to use AI to my advantage and build the tools I otherwise wouldn't have the time for.

## ☕ Support

Seedcraft has no ads and never will. If it's saved you some time and you'd like to say thanks, you can
[buy me a coffee](https://buymeacoffee.com/mrdarrengriffin). Bug reports, ideas and pull requests help just as much.

## 🙏 Credits

Built on the game's own data and the Minecraft community's shared research into how worlds are generated.

## 📄 Licence

[MIT](LICENSE). The licence covers this project's code and artwork only, not Minecraft's assets or data.

NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
