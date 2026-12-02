# Find The Two That Match

Find The Two That Match is an offline-first matching game for early readers. Players drag an object from one side of the board onto its matching partner. The project is a React, TypeScript, and Vite app, with game content and media kept in language-pack folders.

This README is the practical starting point for running and continuing development. The approved product and behavior requirements live in the [specifications](#specifications).

## Run on your PC

### Play during development

Install [Node.js](https://nodejs.org/) (Node 20.19+ or 22.12+) and npm. From PowerShell, open the repository folder and run:

```powershell
npm ci
npm run dev
```

Vite prints a local URL, usually `http://localhost:5173/`. Open it in a browser. The trial selector appears by default; to open a specific trial directly, add its number, for example `http://localhost:5173/?trial=2`.

The dev server runs on your PC and does not require internet access after dependencies have been installed. It is for development; use the built output below to check the standalone offline game.

### Run the standalone offline build

Build the app, then open `dist/index.html` in a desktop browser. In PowerShell:

```powershell
npm run build
Start-Process (Resolve-Path .\dist\index.html)
```

The built game includes the available language packs and is designed to run from a `file://` URL. For an offline check, disconnect the PC from the network before opening it. Select a trial from the game or add `?cr_lang=english&trial=1` to the file URL to open the sample english trial directly.

Desktop Chrome blocks `XMLHttpRequest` to `file://` by default, so trial data will not load unless you start it with local file access enabled (the Android container WebView grants this itself):

```powershell
$url = 'file:///' + ((Resolve-Path .\dist\index.html).Path -replace '\\', '/') + '?cr_lang=english&cr_user_id=devtest'
Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' -ArgumentList '--allow-file-access-from-files', "--user-data-dir=$env:TEMP\fm-file-test", $url
```

### Build delivery ZIPs

```powershell
npm run package
```

This builds the app and creates `artifacts/findmatch-core.zip` plus one `artifacts/findmatch-lang-<code>.zip` per language folder. The packaging script clears and recreates the `artifacts/` directory first, so move or back up anything there that you need to keep. Packaging uses `tar.exe` to write portable ZIP paths.

### Upload ZIPs to the CMS

`npm run cms:upload` sends the ZIPs straight to the Curious Reader CMS. It acts as a client of the CMS's MCP endpoint, so no MCP server needs to be added to VS Code. Put your personal MCP token (from the CMS admin site's "MCP tokens" tab) in the git-ignored `.env.local` as `CURIOUS_READER_MCP_TOKEN=<token>`.

1. Review the plan. This validates the ZIPs and icon locally, makes only read-only CMS calls, and prints each file's size, SHA-256, current CMS version and a plan ID:

   ```powershell
   npm run cms:upload -- --dir artifacts --notes "What changed in this build"
   ```

2. Upload exactly that plan by rerunning the same command with `--confirm=<planId>`. If a ZIP, the notes or the CMS's latest version changed since step 1, the plan ID no longer matches and nothing is uploaded.

The engine goes first, then each language pack with `find-match-icon.png` attached. Each file is sent in 4 MiB chunks and checksummed by the CMS. Afterwards, the command downloads the new version and checks that it matches the local file byte-for-byte. A failed upload cancels its session, so nothing partial is saved. Use `--only engine` or `--only english` to upload a subset, `--icon <png>` or `--no-icon` to change the icon, and `--help` for all options. Uploads arrive as development versions. Promotion and publishing stay with Curious Learning staff.

## Developer commands

Run these from the repository root:

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start Vite's development server with hot reload |
| `npm run typecheck` | Run the TypeScript project checks |
| `npm test` | Run the engine/data checks and layout checks |
| `npm run lint` | Run ESLint across the project |
| `npm run build` | Typecheck and build the standalone app into `dist/` |
| `npm run preview` | Serve the built app locally for a browser smoke test |
| `npm run package` | Build the engine and one ZIP per language folder |
| `npm run cms:upload` | Dry-run or upload ZIPs to the CMS as development versions (see above) |
| `node scripts/validate-packs.mjs` | Check all language packs before packaging |

Before sharing a change, run `npm run typecheck`, `npm test`, and `npm run build`. The automated tests cover focused engine/data and layout checks; use the manual offline and viewport checks in the [test specification](docs/TESTSPEC.md) for release-level verification.

## Where things live

| Path | What it contains |
| --- | --- |
| `src/App.tsx` | Game screens, board interactions, trial selection, and navigation |
| `src/game.ts` | Trial validation, board/layout helpers, progress storage, and audio helpers |
| `src/App.css`, `src/index.css` | Game and global styles |
| `public/lang/<code>/pack.json` | Language identity and offline speech locale only |
| `public/lang/<code>/trials/index.json` | List of trials shipped in each pack |
| `public/lang/english/trials/trial-<n>.json` | Trial boards and matching relationships |
| `public/lang/english/images/`, `public/lang/english/audios/` | Language-pack media referenced by trial data |
| `scripts/test-engine.mjs`, `scripts/test-layout.mjs`, `scripts/test-cms-upload.mjs` | Automated engine/data, layout, and CMS-upload checks |
| `scripts/package.mjs` | Standalone engine and language ZIP packaging |
| `scripts/cms-upload.mjs` | Validated, chunked CMS upload with plan confirmation |
| `dist/` | Generated standalone build; recreate with `npm run build` |
| `artifacts/` | Generated packaging output; recreate with `npm run package` |

## Working with trial content

Trial content is JSON, separate from the game code. The English pack currently in `public/lang/english/` — its trials, images, and audio — is placeholder content created for development and testing only. It is not approved learning content and must be replaced before release.

To add a language, copy the folder layout under `public/lang/english/` to
`public/lang/<code>/`, keeping only content appropriate to the new language:

1. Use the exact CMS language code for the folder and for `pack.json`'s `code`.
	Set `speechLocale` to its BCP 47 voice locale (for example `fr-FR`). No
	buttons, labels, or other game text need translating: those are shared by
	the engine in English.
2. Set `trials/index.json` to `{ "trials": [1, 2] }` with the numbers you ship.
	Add one `trials/trial-<n>.json` for each number, with the matching
	`trial_num`. Each object's `target`, `pair_id`, and `[x, y]` position are
	part of the trial data. Reauthor trial words, pairs, and audio for the
	learning language rather than copying the English content unchanged.
3. Put any referenced audio and images in `audios/` and `images/`. In new
	trials use paths such as `audios/a.wav` and `images/a.png`; paths cannot
	point outside the pack or to the internet. Audio is optional, but supplying
	recordings avoids reliance on device-installed speech voices.
4. Run `node scripts/validate-packs.mjs` to find incomplete trial references,
	missing files, and invalid pack metadata. A release operator can run
	`npm run package` to make the ZIP; packaging discovers new folders
	automatically, with no game-code changes. Upload the language ZIP and its
	separate tile icon with `npm run cms:upload`. Ask Curious Learning staff
	to register a new language code before uploading it.

To add a trial to an existing pack:

1. Add `trial-<n>.json` under `public/lang/english/trials/`.
2. Add its number to `public/lang/english/trials/index.json`.
3. Put referenced images and audio under `public/lang/english/images/` or `public/lang/english/audios/` and use paths relative to the language folder in the JSON. Older English trials also use `lang/english/...` paths, which remain supported.
4. Give each object a unique `object_id`; use reciprocal `pair_id` references for matching partners. Positions are `[x, y]` coordinates in the 1120 by 650 design space.
5. Run `npm test` to check the shipped trial data and assets.

The authoritative schema, validation behavior, and media-path rules are in [DEVSPEC.md](docs/DEVSPEC.md), section 2. Keep authored assets local: the shipped game is intended to run offline without network requests.

## Current implementation notes

- The English trial index lists trials 1 through 22: ten unchanged letter
  trials, three word/image trials, and nine word/audio trials. Each word trial
  has four matching pairs. Only the 36 existing words with recordings are
  included; all appear once with a speaker, and the 12 with real pictures
  also appear once with their picture. Word-placeholder images are not used.
  The vocabulary in `test-trials/words.md` remains a source list;
  words without recordings are omitted from playable trials.
- `cr_lang` selects the pack. An absent or unsupported code falls back to English; an installed but broken pack shows an error instead of silently showing English content. Only English is checked in; replace its placeholder content with reviewed learning content before publishing.
- `?trial=<number>` opens a trial directly. With no valid trial number, the selector is shown.
- Learner progress is stored in browser `localStorage` on the device running the game.
- All object types share a responsive square base (176px design size, 68px
  minimum height). Text prefers at least 20px and grows up to 72px. Word cards
  widen to keep words on one line; only constrained region space reduces
  the font, below 20px if necessary to avoid overflow. Word/audio and word/image
  boards use the same sizing, and the play area uses the full available shell width.

## Specifications

These documents are the source of truth for scope, runtime behavior, UI requirements, and verification:

- [PRD.md](docs/PRD.md): product goals, scope, and milestones
- [DEVSPEC.md](docs/DEVSPEC.md): data schema, modules, runtime, and packaging behavior
- [UISPEC.md](docs/UISPEC.md): screens, interactions, accessibility, and layout requirements
- [TESTSPEC.md](docs/TESTSPEC.md): automated checks, acceptance cases, and offline release procedure
- [third-party-game-spec.md](docs/third-party-game-spec.md): Curious Reader container contract
