# Snow Miku for Orca

Snow Miku shows active delegated CLI workers alongside Orca agents and dispatched workers in the right sidebar and the central Main Stage. Both views pair a live roster with Snow Princess Miku artwork and matching app and terminal palettes. Requires Orca `>= 1.4.291`.

## Changes in v0.3.5

`package.json` defines `scripts.test` as `node --test tests/validate-plugin.test.mjs`. Run `npm test` for the standalone validation suite and `orca plugin test` for the plugin tests.

## Changes in v0.3.4

On macOS, delegated worker scans clear any non-UTF-8 `LC_ALL` override and set `LC_CTYPE=UTF-8` when neither `LC_ALL` nor `LC_CTYPE` specifies UTF-8. The scanner decodes valid UTF-8 sequences from `ps` `VIS_META` escapes, including octal `\240`, so folder names such as `프레젠테이션` display correctly.

## Center Main Stage

1. In the Orca desktop app, choose `New File -> Snow Miku Stage`, or open an existing `.snowmiku` file. The `snow-miku-main-stage` custom editor opens in the central workspace. Browser clients and desktop clients with isolated frames disabled open the JSON in Source.
2. Split the stage tab beside Chat to keep the live agent roster in view. The wide night scene shows Snow Princess Miku and a baby orca at a laptop under the moon. A narrow split switches to a night portrait. Day mode shows the pair in glacial daylight.
3. Use the frosted card to select a scene, adjust snowfall, choose the roster scope or add a stage note. These choices and the collapsed state belong to the open file. Save it to keep the settings. The note is disabled on read-only files.

## Installation

Install directly from GitHub with the Orca CLI:

```sh
orca plugin install conlabx1/snow-miku-orca
```

For local development inside a cloned repository:

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin dev watch . --json
```

A trusted worker (`worker/index.ts`) collects the roster for both the sidebar and the Main Stage. The plugin requests `agent:read`, `workspace:read`, and `storage:own`. Orca's document session handles edits to the open stage file. If Orca returns `approval_required` (exit code 3) when enabling or loading the plugin, review its capabilities in Settings or use the `--approve <fingerprint>` command printed by Orca.

## Screenshots

These screenshots show the sidebar and palettes from an earlier release. The current sidebar shows Miku alone, and the center editor shows Miku with a baby orca.

Dark app and terminal with the earlier night panel:

![Snow Miku Dark theme and stage panel](assets/screenshots/snow-miku-dark.png)

Light app and terminal with the earlier day panel:

![Snow Miku Light theme and stage panel](assets/screenshots/snow-miku-light.png)

## Included Contributions

### App Themes (4)

- Snow Miku Dark (`snow-miku-dark`) pairs glacier sapphire surfaces (`#12283a`) with bright mint focus highlights (`#45e0d4`) and ice-white text.
- Snow Miku Light (`snow-miku-light`): crisp frost sky surfaces (`#ebf5fa`, `#f4fafd`) paired with deep sea-ice navy text and teal accents
- Snow Miku Aurora (`snow-miku-aurora`) pairs midnight indigo surfaces (`#171f42`) with mint focus highlights (`#49e6da`) and a lavender sidebar accent (`#b6a8ff`).
- Snow Miku High Contrast (`snow-miku-high-contrast`): deepened night canvas, distinct borders, and WCAG AAA primary text and syntax contrast

### Terminal Themes (4)

- `Snow Miku Dark` (`terminal/snow-miku-dark.json`)
- `Snow Miku Light` (`terminal/snow-miku-light.json`)
- `Snow Miku Aurora` (`terminal/snow-miku-aurora.json`)
- `Snow Miku High Contrast` (`terminal/snow-miku-high-contrast.json`)

Every terminal palette provides all 16 ANSI colors. The retuned Dark and Aurora palettes match the app's editor surfaces (`#102435` and `#141b3a`) and use their respective mint highlights for the cursor and cyan.

### Icon Theme (1)

- Snow Miku Icons (`snow-miku-icons`): 22 custom 16x16 SVG icons covering core files and folders, special directories (`src`, `assets`, `tests`, `docs`, `config`), TypeScript, JavaScript, React components, JSON, Markdown, CSS, HTML/SVG, Python, Rust, Shell, YAML/TOML, lockfiles, and test files.

### Distinct Sidebar Artwork and Roster (`snow-miku-stage`)

Right-sidebar HTML panel (`whenHidden: "keep"`) with zero external network requests:

- Two 640x1280 (1:2) solo portraits show Snow Princess Miku from crown to boots. In a tall sidebar, the portrait blends into the upper sky below the roster. In a wider panel, the side edges blend into the sky and snow.
- The inline SVG `#celestial-backdrop` fills the upper sky with a frosted moon halo and stars at night, or sunbeams and cirrus clouds by day. Three aurora ribbons cascade toward Miku's crown. `Auto` follows the Orca theme, and `Night` or `Day` selects a scene manually.
- Snowfall includes frost crystals and mint musical notes (`♪` / `♫`). Choose `Light`, `Normal` or `Heavy`, or turn snow off.
- Dispatched Orca workers show a `worker` label and their task title. Local CLI workers show a `delegated` label, elapsed time, and a read or write mode when available. Remote rows include a workspace or folder name.
- On macOS and Linux, the trusted worker checks the local process list every three seconds for `run-worker.sh`, `codex exec`, `claude -p`, and `agy -p`. A wrapper and its CLI subprocess appear as one row. Only roster metadata reaches the frames. Windows shows the Orca roster without local process detection.
- Rows are sorted by urgency (`working`, then `waiting` or `blocked`, then `done`), with current workspace rows and workers first
- `All` includes Orca agents from up to 16 prioritized workspaces and all detected local CLI workers. `Here` shows the current workspace, including CLI workers with no reported working directory.
- Both headers show active and total rows for the selected scope, which also determines the stage mood (`Idle`, `Working`, `Waiting`, or `Done`). The worker badge (`#worker-badge`) shows how many workers are active, for example `3W`. Hover to see how many are delegated. The badge disappears when there are no active workers.
- The worker answers `roster.snapshot` and pushes debounced `roster.updated` snapshots on `workspace.created`, `workspace.removed`, `workspace.changed`, and `agent.status.changed`. It reads at most 16 workspaces with up to 4 concurrent `agents.list` calls and keeps partial results when one read fails.
- When the worker bridge is unavailable, the panel falls back to `workspace.readContext`, `agents.list`, and live `agent.status.changed` events
- Pauses animations and pending refresh timers on `visibilitychange` when `document.visibilityState === "hidden"` and respects `prefers-reduced-motion`
- Persists panel preferences in `orca.storage` under `snow-miku-stage-prefs`

## Testing

```sh
node --test tests/validate-plugin.test.mjs
orca plugin test . --json
```

The Node suite checks the manifest, theme contrast, image dimensions and sizes, frame security, document normalization, and the roster and animation behavior of both views. The Orca test harness also runs `worker/index.test.ts` and `editor/sync.test.ts`, including document saves, conflicts with outside edits, malformed JSON, and session disposal. To inspect the registered contributions, run `orca plugin inspect . --json`.

## Artwork Notice

The icon and cover in `assets/`, the full-body solo sidebar portraits in `panel/assets/`, and the Main Stage scenes in `editor/assets/` use AI-generated artwork created for this plugin. The wide night scene uses the cover illustration.

이 플러그인을 위해 AI로 제작한 그림을 `assets/`의 아이콘과 커버, `panel/assets/`의 사이드바용 미쿠 단독 전신화, `editor/assets/`의 메인 스테이지 장면에 사용합니다. 메인 스테이지의 가로형 야간 장면에는 커버 그림을 사용했습니다.

You can swap any bundled image with artwork generated locally in ComfyUI or your own hand-drawn assets at any time.

로컬 ComfyUI로 생성하거나 직접 그린 그림으로 각 폴더의 이미지를 교체할 수 있습니다.

## Replacing Artwork with ComfyUI or Local Assets

Keep the bundled filenames, dimensions, and formats when replacing images. The combined image budget for the files below is 8 MiB.

1. `assets/icon.png` is a 256x256 PNG, up to 256 KiB.
2. `assets/cover.jpg` is a 1600x1000 JPEG, up to 1024 KiB.
3. The two PNG screenshots in `assets/screenshots/` are 1600x1000, up to 1536 KiB each.
4. `panel/assets/sidebar-night.webp` and `panel/assets/sidebar-day.webp` are 640x1280 (1:2) full-body solo portraits, up to 250 KB each. Leave sky above the crown for the upper-edge blend and keep the hair, scepter and boots inside the frame.
5. `editor/assets/main-night-wide.webp` is a 1600x1000 WebP. Keep the characters on the right so the HUD can occupy the upper left.
6. `editor/assets/main-night-portrait.webp` and `editor/assets/main-day-portrait.webp` are 896x1200 WebP scenes, framed for a split view. Each of the three editor backdrops can be up to 350 KB.

After replacing any image, run the validation suite to confirm dimensions, file sizes, and manifest integrity:

```sh
orca plugin validate . --json
orca plugin check . --json
node --test tests/validate-plugin.test.mjs
```

## License

MIT. See [LICENSE](./LICENSE).
