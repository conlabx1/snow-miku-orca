# Snow Miku for Orca

Snow Miku winter glacier themes, terminal palettes, frosted file and folder icons, and an ambient right-sidebar stage panel for Orca (`>= 1.4.291`).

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

Because the `snow-miku-stage` panel runs under `sandboxed-ui`, enabling or dev-loading the plugin returns `approval_required` (exit code 3) until you review its requested capabilities (`agent:read`, `workspace:read`, `storage:own`) and approve explicitly via Settings or the `--approve <fingerprint>` command printed by Orca.

## Screenshots

Dark (`snow-miku-dark` app and terminal themes with night stage panel):

![Snow Miku Dark theme and stage panel](assets/screenshots/snow-miku-dark.png)

Light (`snow-miku-light` app and terminal themes with day stage panel):

![Snow Miku Light theme and stage panel](assets/screenshots/snow-miku-light.png)

## Included Contributions

### App Themes (4)

- Snow Miku Dark (`snow-miku-dark`): winter night glacier navy surfaces (`#0e1b24`) with Miku mint (`#39c5bb`) focus highlights and high-legibility ice-white text
- Snow Miku Light (`snow-miku-light`): crisp frost sky surfaces (`#ebf5fa`, `#f4fafd`) paired with deep sea-ice navy text and teal accents
- Snow Miku Aurora (`snow-miku-aurora`): midnight twilight variation blending Miku mint (`#39c5bb`) and aurora violet (`#7a6fd0`)
- Snow Miku High Contrast (`snow-miku-high-contrast`): deepened night canvas, distinct borders, and WCAG AAA primary text and syntax contrast

### Terminal Themes (4)

- `Snow Miku Dark` (`terminal/snow-miku-dark.json`)
- `Snow Miku Light` (`terminal/snow-miku-light.json`)
- `Snow Miku Aurora` (`terminal/snow-miku-aurora.json`)
- `Snow Miku High Contrast` (`terminal/snow-miku-high-contrast.json`)

Every terminal palette provides full 16-color ANSI definitions tuned for readability against its matching dark or light canvas.

### Icon Theme (1)

- Snow Miku Icons (`snow-miku-icons`): 22 custom 16x16 SVG icons covering core files and folders, special directories (`src`, `assets`, `tests`, `docs`, `config`), TypeScript, JavaScript, React components, JSON, Markdown, CSS, HTML/SVG, Python, Rust, Shell, YAML/TOML, lockfiles, and test files.

### Ambient Stage Panel (`snow-miku-stage`)

Right-sidebar HTML panel (`whenHidden: "keep"`) with zero external network requests:

- Automatically switches between night (`panel/assets/scene-night.webp`) and day (`panel/assets/scene-day.webp`) scenes on Orca `theme` events, with manual `Auto`, `Night`, and `Day` overrides
- Deterministic CSS/SVG snowfall, frost crystals, Miku mint musical notes (`♪` / `♫`), and aurora ribbon overlays with intensity (`Light`, `Normal`, `Heavy`) and On/Off toggles
- Live workspace context and agent status feed (`workspace.readContext`, `agents.list`, `workspace.changed`, `agent.status.changed`) that shifts the stage mood across `Idle`, `Working`, `Waiting`, and `Done`
- Pauses animations and pending refresh timers on `visibilitychange` when `document.visibilityState === "hidden"` and respects `prefers-reduced-motion`
- Persists panel preferences in `orca.storage` under `snow-miku-stage-prefs`

## Artwork Notice

The bundled icon, cover banner, and sidebar stage illustrations in `assets/` and `panel/assets/` are AI-generated visual assets created for this plugin.

이 플러그인의 `assets/` 및 `panel/assets/`에 포함된 아이콘, 커버 배너, 사이드바 패널 일러스트는 AI 이미지 생성으로 제작된 시각 자산입니다.

You can swap any bundled image with artwork generated locally in ComfyUI or your own hand-drawn assets at any time.

로컬 ComfyUI 등으로 직접 생성하거나 그린 이미지로 `assets/`와 `panel/assets/` 파일을 자유롭게 교체해 사용할 수 있습니다.

## Replacing Artwork with ComfyUI or Local Assets

Replace the files below while matching format, dimensions, and file size limits:

1. Plugin icon: `assets/icon.png`
   - Format: static PNG or WEBP (update `icon` in `orca-plugin.json` if you switch to `.webp`)
   - Size: square, at least 128x128 (256x256 or 512x512 recommended), max 256 KB
2. Cover banner: `assets/cover.jpg`
   - Format: static PNG, JPEG, or WEBP (update `cover.path` in `orca-plugin.json` if you change the extension)
   - Size: 16:10 aspect ratio (such as 1600x1000 or 1228x768; enforced by the test suite), at least 800x500, max 1024 KB
   - Framing tip: keep primary subjects clear of tight horizontal edges when exporting from ComfyUI and crop or extend to 16:10
3. Panel backdrops: `panel/assets/scene-night.webp` and `panel/assets/scene-day.webp`
   - Format: static WEBP, PNG, or JPEG (update `<img src>` in `panel/index.html` if you change extensions)
   - Composition: vertical portrait (such as 896x1200) with open sky in the upper 35% to 40% for the compact HUD card and characters anchored in the lower half (`object-position: center bottom`)

After replacing any image, run the validation suite to confirm dimensions, file sizes, and manifest integrity:

```sh
orca plugin validate . --json
orca plugin check . --json
node --test tests/validate-plugin.test.mjs
```

## License

MIT. See [LICENSE](./LICENSE).
