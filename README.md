# Snow Miku for Orca

Snow Miku shows active delegated CLI workers alongside Orca agents and dispatched workers in the right sidebar and the central Main Stage. Both views pair a live roster with Snow Princess Miku artwork and matching app and terminal palettes. Requires Orca `>= 1.4.291`.

## Changes in v0.4.15

The default Light theme (`snow-miku-light`) is now Deep Mist, a low-glare palette whose background has about 65.6% relative luminance. The new `snow-miku-soft-glacier` theme offers a brighter low-glare option at about 74.5%. Both have a matching terminal theme. Dark, Light, Soft Glacier and Aurora use softer structural and top borders, and High Contrast keeps its original strong borders.

All five app themes share a new centered background, `editor/assets/theme-bg-aurora-center.webp`. This 1600x1000 AI-generated illustration shows Snow Princess Miku and the baby orca under a bright pastel aurora and is distributed under the Piapro Character License (PCL). High Contrast shows it at 55% opacity.

To reveal the background, lower `Settings -> Appearance -> Terminal -> Advanced -> Window -> Background opacity`. We recommend `0.75` to `0.8`. Orca clamps the chat surface opacity to `max(value, 0.8)`, so a lower value affects only terminals.

The bottom status bar now summarizes active Claude workflows, for example `wf 3/7 · 2 Active`, and its tooltip adds the workflow count and current phase. The summary stays visible in bot groups, where Orca restricts the right sidebar to `Home`.

## Changes in v0.4.14

Added zero-network local Claude workflow tracking in the trusted worker (`worker/workflows.ts`), right sidebar, and Main Stage. The scanner reads local session workflow journals, script metadata, and tail-only agent logs under `~/.claude/projects/` without making network requests or executing workflow scripts.

Active and recent workflows appear on the matching Claude agent row with a workflow progress pill (`wf completed/started`), a compact one-line summary bar showing the current phase, running/completed agent counts, last tool, and updated age, and an expandable detail drawer listing workflow phases and per-agent status chips. The worker keeps 3-second active polling while a workflow is running or launched and backs off to 10 seconds when idle. Local file reads enforce strict byte caps (512 KiB journals, 64 KiB metadata and scripts, 64 KiB tail-only agent logs), non-blocking opens, a shared timeout budget, and symlink rejection. When Orca supplies optional host `workingMode` or `children` workflow metadata, the worker merges it with local scan results.

## Changes in v0.4.13

For unknown workspaces, local scans check unquoted `run-worker.sh` directory labels containing spaces against disk, including when an inline prompt's final word ends in `.txt`, `.md`, `.prompt`, or `.json`. Scans check only absolute paths and `~` paths, skipping relative paths. Each label tries the full path first when it is at most 4096 characters long, then up to 16 leading prefixes (at most 17 checks total) until it finds a directory.

Directory `stat` checks share a 500ms timeout budget per scan so slow mounts cannot stall directory verification. An `AbortSignal` cancels the wait immediately. Subsequent model configuration reads use `O_NONBLOCK`, accept only regular files up to 256 KiB, and respect scan cancellation.

## Changes in v0.4.12

When unquoted `run-worker.sh` arguments leave the working directory unclear, local scans use the longest directory prefix that exists on disk. This keeps inline prompts out of folder labels and preserves spaces in workspace names across all engines, including `claude -p`, `agy -p` and wrapper-only jobs. If neither the disk check nor a descendant `codex exec` process identifies the directory, the roster omits the ambiguous label.

The sidebar guide no longer recommends shell quoting. Shells strip quotes before `ps` can inspect the arguments on macOS and Linux.

## Changes in v0.4.11

Updated JSDoc in `shared/stage.js` and `tests/support/orca-testing-shim.mjs` for strict type checking with TypeScript 6 and 7.

When `ps` leaves the boundary between an unquoted `run-worker.sh` directory and the prompt unclear, the roster uses the longest matching directory supplied by a descendant `codex exec` process via `-C` or `--cd`. The sidebar section now lists the wrapper arguments and supported engines.

The testing instructions use `npm test` for all four suites. Screenshot captions identify previews from an earlier release. The installation guide explains how `trusted-worker` execution and Orca Host API `capabilities` govern access.

## Changes in v0.4.10

All four app themes now declare artwork using Orca's native `background` setting. Dark and Aurora use `editor/assets/main-night-wide.webp`. High Contrast uses the same artwork at lower opacity. Light anchors `editor/assets/main-day-portrait.webp` to the right.

To reveal the artwork behind terminals and agent chat panes in the same split group, lower `Settings -> Terminal -> Window -> Background opacity` below `1.0`. We recommend `0.65` to `0.85`. Orca keeps sidebars, file editors, and chat panes in separate split groups opaque.

## Changes in v0.4.9

The stage and worker share roster status, model labels and elapsed time through `shared/roster.js`. Project model settings are read only from regular files inside the project's own `.claude` directory. The reader rejects a symbolic link at the directory or settings file and skips files larger than 256 KiB. User configuration files may be symbolic links when they resolve to regular files within the same size limit.

`npm test` runs the roster, repository, editor and worker suites together. The sidebar tests check fade timing and day/night luminance across palette changes. `npm run verify` checks JavaScript and TypeScript in strict mode, runs the tests and, when installed locally, runs Orca's plugin checks. GitHub Actions runs the type check and tests on pushes to main and on pull requests.

## Changes in v0.4.8

The right sidebar and the `.snowmiku` Main Stage show the active model in a pill directly below each delegated CLI worker when the model is available. The roster reads CLI model flags, including those on child processes of `agy-opus` and `agy-sonnet` wrappers. For Codex it recognizes `-c model=...` and resolves `--profile` and `config.toml` settings. For Claude it checks project and user `settings*.json` files. Orca agents also show a model pill when the host supplies `model`, `modelId` or `modelName`.

## Changes in v0.4.7

Use the sliders button in the right sidebar header or the Main Stage masthead to hide or show the stage controls. The live agent and worker roster stays visible with its resize handle. The sidebar saves this choice in its preferences. Main Stage saves it in each `.snowmiku` file and disables the button for read-only files.

## Changes in v0.4.6

Use the HUD slider in the right sidebar or the `.snowmiku` Main Stage to set opacity from 0% to 100%. Lowering the slider reduces the glass blur. Below 45%, text turns dark for Day and light for Night. To restore the default, double-click the slider or its percentage, or press Backspace or Delete with the slider focused. The sidebar saves its setting in panel preferences, and each Main Stage document saves its own setting.

## Changes in v0.4.5

The narrow Main Stage portraits now match the updated Snow Princess artwork. At Night, Miku kneels beside her crystal scepter beneath the northern lights. By Day, she holds it in glacial daylight. In both scenes, the baby orca wears headphones at its laptop.

## Changes in v0.4.4

The agent roster in the sidebar and Main Stage stays at the height you choose when you release the handle, even with only a few rows. Losing pointer capture saves the dragged height. Losing window focus cancels the drag and restores the previous height. The handle is now 12px tall and waits for 3px of movement before starting a drag, so you can double-click to restore automatic sizing even if the pointer shifts slightly. The Night sidebar sky now matches the top of the updated portrait.

## Changes in v0.4.3

The right sidebar’s Night and Day portraits show 2019 Snow Princess Miku holding her crystal snow-globe scepter in the same pose. In the wide `.snowmiku` Main Stage night scene, a crescent moon and aurora light the sky, leaving the upper left calm behind the HUD. The plugin cover also features the new Snow Princess artwork.

## Changes in v0.4.2

Drag the resize bar below the agent list in either the sidebar panel or `.snowmiku` Main Stage to adjust its height, double-click (or press Home) to restore the default size, or use Up and Down arrow keys to step it in 16px increments. Custom heights persist in plugin storage and `.snowmiku` documents.

## Changes in v0.4.1

Sidebar scene switches now reveal the incoming portrait immediately while cross-fading over 900ms, and initial startup waits for stored panel preferences before enabling scene transitions so saved Day mode renders without an initial flash.

## Changes in v0.4.0

1. The trusted worker polls for local delegated processes every 3 seconds while any are active and backs off to 10 seconds when idle. Visible frames update elapsed minutes locally every 30 seconds. A minute change alone no longer triggers a roster read across workspaces.
2. Both frames release subscriptions, listeners, timers and pending animation frames through `dispose()` on unload. The roster reuses rows by ID to preserve scroll and keyboard focus. The fallback roster bounds queued events and prunes completed remote entries.
3. Gradient halos and ribbons replace SVG `feGaussianBlur` passes, Day snowflakes use a radial gradient in place of `drop-shadow`, and backdrop images use `decoding="async"`. The HUD glows amber while waiting, a shimmer marks the transition from Working to Done, and subtle cursor parallax moves the sky and snow.
4. The `All | Here | Workers` control filters the roster. Select an Orca agent to focus its terminal or open its workspace. Expand a delegated worker to see its PID, model, mode, source and short folder label when available. Write and readonly modes have distinct colors, and an Open workspace button appears for linked workers.
5. The `snow-miku-status` Status Bar item shows roster activity. Four Settings options control waiting and completion notifications, minimum completion duration, Status Bar visibility and cursor parallax. Four Command Palette commands are available without global shortcuts. Click the title of an editable `.snowmiku` file to rename its stage inline.

## Changes in v0.3.6

[LICENSE](./LICENSE) limits MIT-AIR v1.1 coverage to source code. [LICENSE-ASSETS.md](./LICENSE-ASSETS.md) documents the non-commercial use of the character artwork under the Piapro Character License (PCL).

## Changes in v0.3.5

Added `scripts.test` in `package.json` for `tests/validate-plugin.test.mjs` alongside `orca plugin test`. Starting in v0.4.9, `npm test` runs all four test suites together.

## Changes in v0.3.4

On macOS, delegated worker scans clear any non-UTF-8 `LC_ALL` override and set `LC_CTYPE=UTF-8` when neither `LC_ALL` nor `LC_CTYPE` specifies UTF-8. The scanner decodes valid UTF-8 sequences from `ps` `VIS_META` escapes, including octal `\240`, so folder names such as `프레젠테이션` display correctly.

## Center Main Stage

1. In the Orca desktop app, choose `New File -> Snow Miku Stage`, or open an existing `.snowmiku` file. The `snow-miku-main-stage` custom editor opens in the central workspace. Browser clients and desktop clients with isolated frames disabled open the JSON in Source.
2. Split the stage tab beside Chat to keep the live agent roster in view. The wide night scene shows Snow Princess Miku and a baby orca at a laptop under the moon. A narrow split switches to a night portrait. Day mode shows the pair in glacial daylight.
3. Select All, Here or Workers on the frosted card. Click an Orca agent to focus it, or expand a delegated worker to see details and open its workspace. The Status Bar and desktop notifications can track activity while another tab has focus.
4. Click the stage title or focus it and press Enter or Space to edit it. Enter or leaving the field commits the title, and Escape cancels. The title, note, scene, snowfall, roster scope and collapsed state are saved in the open file. Read-only files disable these edits. Plugin Settings and Command Palette actions are described with the sidebar below.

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

A trusted worker (`worker/index.ts`) collects the roster for both the sidebar and the Main Stage. The plugin requests `agent:read`, `workspace:read`, `workspace:write`, `notifications:show`, `storage:own`, and `settings:own`. Orca's document session handles edits to the open stage file. If Orca returns `approval_required` (exit code 3) when enabling or loading the plugin, review its capabilities in Settings or use the `--approve <fingerprint>` command printed by Orca.

Orca's `capabilities` list governs only access to Orca Host APIs. It defines no separate process or filesystem capability. The manifest's `"execution": "trusted-worker"` setting authorizes the worker to scan local processes with `ps` and read user and project configuration files for model names.

## Screenshots

These screenshots show the sidebar and palettes from an earlier release. Newer releases add redesigned solo portraits in the sidebar, native app theme background artwork, a HUD opacity slider, a toggle for the stage controls and badges showing the running models. The center editor shows Miku with a baby orca.

Dark app and terminal with the earlier night panel:

![Snow Miku Dark theme and stage panel](assets/screenshots/snow-miku-dark.png)

Light app and terminal with the earlier day panel:

![Snow Miku Light theme and stage panel](assets/screenshots/snow-miku-light.png)

## Included Contributions

### App Themes (5)

Each theme bundles the same native `background` artwork, `editor/assets/theme-bg-aurora-center.webp`, which becomes visible when `Settings -> Appearance -> Terminal -> Advanced -> Window -> Background opacity` is below `1.0`.

- Snow Miku Dark (`snow-miku-dark`) pairs glacier sapphire surfaces (`#12283a`) with bright mint focus highlights (`#45e0d4`) and ice-white text.
- Snow Miku Light (`snow-miku-light`): low-glare Deep Mist surfaces (`#c7d6e0`, `#cfdce5`) paired with deep sea-ice navy text and teal accents
- Snow Miku Soft Glacier (`snow-miku-soft-glacier`): brighter low-glare glacier surfaces (`#d5e2ea`, `#dce7ee`) with the same navy and teal pairing
- Snow Miku Aurora (`snow-miku-aurora`) pairs midnight indigo surfaces (`#171f42`) with mint focus highlights (`#49e6da`) and a lavender sidebar accent (`#b6a8ff`).
- Snow Miku High Contrast (`snow-miku-high-contrast`): deepened night canvas, distinct borders, and WCAG AAA primary text and syntax contrast

### Terminal Themes (5)

- `Snow Miku Dark` (`terminal/snow-miku-dark.json`)
- `Snow Miku Light` (`terminal/snow-miku-light.json`)
- `Snow Miku Soft Glacier` (`terminal/snow-miku-soft-glacier.json`)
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
- Dispatched Orca workers show a `worker` label and their task title. Click an agent row or activate it with Enter or Space to focus its terminal or workspace. Delegated rows expand to show available process details and a workspace button. Amber marks write access and ice blue marks readonly access. Claude agents running a local workflow show a workflow pill and a toggleable summary bar that opens phase and agent progress details without triggering row focus.
- On macOS and Linux, the trusted worker checks the local process list at the active and idle intervals above. It detects direct headless CLIs (`codex exec`, `claude -p`, `agy -p`) and `run-worker.sh <engine> <write|readonly> <workdir> <prompt_file>` invocations. A wrapper and its CLI subprocesses appear as one row. Only roster metadata reaches the frames. Windows shows the Orca roster without local process detection.
  - Supported wrapper engines are `codex`, `claude`, `mythos`, `carbon`, `agy-opus`, `agy-sonnet`, `gemini`, `opencode`, `aider` and `amp`.
  - Pass a prompt file path (`<prompt_file>`) to keep prompt words out of folder labels. Shells strip quotes before `execve()`, so `ps` on macOS and Linux does not preserve shell quotes. For unknown workspaces, local scans verify unquoted wrapper labels containing spaces only for absolute paths and `~` paths. For each label, scans try the full path first when it is at most 4096 characters long, then up to 16 leading prefixes (at most 17 checks total). Directory checks share a 500ms timeout budget per scan. If the path is relative, no candidate directory exists, or verification times out, the roster omits the label unless a descendant `codex exec` process narrowed the directory via `-C` or `--cd`.
- Rows are sorted by urgency (`working`, then `waiting` or `blocked`, then `done`), with current workspace rows and workers first
- `All` includes Orca agents from up to 16 prioritized workspaces and all detected local CLI workers. `Here` shows the current workspace, including CLI workers with no reported working directory. `Workers` includes dispatched and delegated workers across workspaces.
- Both headers show active and total rows for the selected scope, which also determines the stage mood (`Idle`, `Working`, `Waiting`, or `Done`). The worker badge (`#worker-badge`) shows how many workers are active, for example `3W`. Hover to see how many are delegated. The badge disappears when there are no active workers.
- The worker answers `roster.snapshot` and pushes debounced `roster.updated` snapshots on `workspace.created`, `workspace.removed`, `workspace.changed`, and `agent.status.changed`. It reads at most 16 workspaces with up to 4 concurrent `agents.list` calls and keeps partial results when one read fails.
- When the worker bridge is unavailable, the panel falls back to `workspace.readContext`, `agents.list`, and live `agent.status.changed` events
- Pauses animations and pending refresh timers on `visibilitychange` when `document.visibilityState === "hidden"` and respects `prefers-reduced-motion`
- Persists panel preferences in `orca.storage` under `snow-miku-stage-prefs`

The Status Bar item shows roster activity and a summary of active Claude workflows. Click it to focus a waiting agent or toggle the sidebar. Desktop notifications report new waiting or blocked states and completions that meet the configured minimum duration (30 seconds by default).

In Settings, Snow Miku exposes Desktop Notifications, Completion Notification Threshold (seconds), Show Status Bar Item and Subtle Cursor Parallax. In the Command Palette, search for Snow Miku to find Focus Waiting Agent, Focus Waiting Agent or Toggle Sidebar, Toggle Snow and Cycle Scene. The last two update sidebar preferences. The commands have no global shortcuts. To change a Main Stage title, click the heading in its editable file.

## Testing

Use Node.js 24. From the repository root, run:

```sh
npm ci --ignore-scripts
npm run verify
```

Run `npm run typecheck` or `npm test` individually to investigate a failure. `npm test` runs all five test suites (roster, plugin validation, workflows, editor sync, and worker). Both work from a fresh checkout with the committed Host API declarations and Node test adapter. Local verification also runs `orca plugin validate`, `orca plugin check` and `orca plugin test` when the CLI is on PATH. Use `npm run verify -- --skip-orca` to run only the checks used by CI.

## Artwork Notice

The icon, cover, app theme background, sidebar portraits, and Main Stage scenes use AI-generated illustrations of Hatsune Miku (初音ミク) and Snow Miku (雪ミク). These illustrations are an unofficial, non-commercial fan derivative work under the [Piapro Character License (PCL)](https://piapro.jp/license/pcl/summary).

아이콘, 커버, 앱 테마 배경, 사이드바 초상화와 메인 스테이지 장면에는 하츠네 미쿠(初音ミク)와 스노우 미쿠(雪ミク)를 그린 AI 생성 그림을 사용합니다. 이 그림은 [피아프로 캐릭터 라이선스(PCL)](https://piapro.jp/license/pcl/summary)에 따라 제작한 비공식·비상업 팬 2차 창작물입니다.

© Crypton Future Media, INC. www.piapro.net

Hatsune Miku, 初音ミク, and Piapro are registered trademarks of Crypton Future Media, INC.

Hatsune Miku, 初音ミク, Piapro는 Crypton Future Media, INC.의 등록상표입니다.

## Replacing Artwork with ComfyUI or Local Assets

Keep the bundled filenames, dimensions, and formats when replacing images. The combined image budget for the files below is 8 MiB.

1. `assets/icon.png` is a 256x256 PNG, up to 256 KiB.
2. `assets/cover.jpg` is a 1600x1000 JPEG, up to 1024 KiB.
3. The two PNG screenshots in `assets/screenshots/` are 1600x1000, up to 1536 KiB each.
4. `panel/assets/sidebar-night.webp` and `panel/assets/sidebar-day.webp` are 640x1280 (1:2) full-body solo portraits, up to 250 KB each. Leave sky above the crown for the upper-edge blend and keep the hair, scepter and boots inside the frame.
5. `editor/assets/main-night-wide.webp` is a 1600x1000 WebP. Keep the characters on the right so the HUD can occupy the upper left.
6. `editor/assets/main-night-portrait.webp` and `editor/assets/main-day-portrait.webp` are 896x1200 WebP scenes, framed for a split view. Each of the three editor backdrops can be up to 350 KB.
7. `editor/assets/theme-bg-aurora-center.webp` is the 1600x1000 WebP background for all five app themes, up to 350 KB. Keep the characters near the center because Orca crops the edges to cover the window.

After replacing any image, run these checks to confirm dimensions, file sizes, and manifest integrity.

```sh
orca plugin validate . --json
orca plugin check . --json
npm test
```

## License

The [MIT-AIR License v1.1](./LICENSE) covers the source code. Character artwork and names are excluded from MIT-AIR v1.1. See the [character artwork notice](./LICENSE-ASSETS.md).

소스 코드에는 [MIT-AIR v1.1 라이선스](./LICENSE)가 적용됩니다. 캐릭터 그림과 이름은 MIT-AIR v1.1 적용 대상에서 제외되며, 이용 조건은 [캐릭터 그림 이용 안내](./LICENSE-ASSETS.md)에 명시되어 있습니다.
