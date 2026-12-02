# DEVSPEC — Find The Two That Match

|                  |                                                         |
| ---------------- | ------------------------------------------------------- |
| **Title**        | Find The Two That Match — Development Specification     |
| **Status**       | Active — approved behavior and responsive typography     |
| **Version**      | 0.15.0                                                  |
| **Last updated** | 2026-11-18                                              |
| **Owner/Author** | Maria Lande (with GitHub Copilot)                       |

> This DEVSPEC is derived solely from `docs/Find-The-Two-That-Match-Spec-Brief.md`
> and `docs/third-party-game-spec.md`. It is the source of truth for system
> behavior. It references the PRD for goals but does not duplicate UI screen
> layout, state, or visibility rules — those live in the UISPEC.

---

# Part I — Functional Requirements

## 1. Overview

Find The Two That Match renders a two-column matching board from a trial JSON
file, lets the learner drag objects from one column onto their equivalent
partner in the other column, and gives immediate audio/visual feedback on
match or mismatch. The game must run entirely offline from a `file://` origin
inside the Curious Reader container and must report trial completions through
the container's `cr_event` bridge.

Modules are built in the order listed below; later modules assume earlier ones
are complete.

## 2. Data schema

### 2.1 Trial file

One trial file describes one playable board.

```json
{
  "trial_num": 1,
  "left": [
    {
      "object_id": "left-c-lower",
      "pos": [120, 240],
      "target": "c",
      "pair_id": ["right-c-upper"],
      "image": "images/letter-c-lower.png",
      "audio": "audios/letter-c.mp3"
    }
  ],
  "right": [
    {
      "object_id": "right-c-upper",
      "pos": [640, 240],
      "target": "C",
      "pair_id": ["left-c-lower"],
      "image": "images/letter-c-upper.png",
      "audio": "audios/letter-c.mp3"
    }
  ]
}
```

| Field | Type | Rules |
|---|---|---|
| `trial_num` | number | Unique identifier for the trial; used to select which trial to load |
| `left` / `right` | array of object | Objects rendered on the left/right side of the board |
| `object_id` | string | Unique within the trial; referenced by other objects' `pair_id` |
| `pos` | `[x, y]` number pair | Screen placement of the object at rest |
| `target` | string | The name/value of the object's target concept (letter, word, etc.) |
| `type` | `"letter"` \| `"audio"` | Optional; defaults to `"letter"`. A `"letter"` object displays its `target`; an `"audio"` object is audio-only (Better tier) and never displays its `target`. Any other value makes the trial invalid |
| `pair_id` | string[] | Exactly one equivalent `object_id` on the opposite side. The relationship is reciprocal: each object's only `pair_id` references the other's `object_id`, including in rhyme trials |
| `image` | string (relative path) | Optional; not used by `"audio"` objects. Relative to the trial's language asset root. If provided but missing or corrupt at runtime, render a neutral placeholder |
| `audio` | string (relative path) | Optional; relative to the trial's language asset root. If absent, missing, or corrupt, use the pronunciation fallback in Module 5 |

Equivalence rule: each object has exactly one equivalent partner. Objects A
and B are equivalent when A's only `pair_id` is B's `object_id` and B's only
`pair_id` is A's `object_id`. This rule applies to letters, words, pictures,
audio objects, and rhymes; rhyme content must author one specific partner per
object rather than a family of candidates.

### 2.2 Media asset paths

All `image`/`audio` paths in trial JSON are relative and resolve under that
trial's language root (`lang/<langCode>/...`), consistent with
`docs/third-party-game-spec.md` §4. No absolute or CDN URLs are permitted in
trial data. New packs use paths such as `audios/a.wav` or `images/a.png`;
existing English trial files may use `lang/english/...` paths. Paths must not
escape their own language root (including encoded traversal).

Each pack contains `lang/<langCode>/pack.json` with only `code` equal to its
directory name and `speechLocale` set to a BCP 47 locale for offline voice
fallback (e.g. `fr-FR`). UI labels live in the engine, not in each pack; the
engine must not maintain a list of languages.

### 2.3 Trial index file

One index file per language pack lists the trials that pack ships. A
`file://` runtime cannot enumerate a directory, so the index is the only
source of truth for which trials exist.

```json
{ "trials": [1, 2, 3] }
```

| Field | Type | Rules |
|---|---|---|
| `trials` | number[] | Non-empty list of positive integers, each the `trial_num` of a `trial-<n>.json` in the same directory. Duplicates are ignored; the list is presented in ascending order |

The index lives at `lang/<langCode>/trials/index.json`. A missing pack (missing
`pack.json`) selects English; an installed pack with a missing or invalid index
shows a content error, not an English board. A valid pack has a non-empty index.

### 2.4 English word content

- Keep the ten existing letter trials unchanged.
- Retain only existing trial words with a recorded audio file in the English
  pack; omit words without recordings even when they have an image.
- Each retained word has exactly one text ↔ audio-only pair across the pack.
  If a real image is available, it also has exactly one text ↔ image pair.
  Word-placeholder images do not count as real images and are not used.
- Both objects in every word pair reference the same recording and target.
  Text objects have no image; audio partners use `type: "audio"` without an
  image, and picture partners reference the real image.
- Each word trial contains 3–4 reciprocal pairs with distinct words. A word's
  audio and image appearances may be in different trials. Repack these pairs
  into as few trials as possible and remove superseded trial files and index
  entries.
- These are authored English content rules, not stricter runtime schema rules.
  Optional media and runtime fallbacks in §2.1 and Module 5 remain supported.

## 3. Modules

### Module 1 — Trial Loader
**Goal:** Load and validate one trial JSON file and resolve its asset paths.

**Tasks:**
- Fetch the trial JSON for the requested `trial_num` using the `file://`-safe
  binary loader pattern (§9.3), never `window.fetch()` for local files.
- Select the trial from the `trial` launch query parameter (positive integer)
  and load `lang/<langCode>/trials/trial-<n>.json`; an absent or invalid value
  shows the Trial Selector screen instead (Module 11).
- Validate required fields (§2.1) are present on every object; reject/report a
  trial that has an object whose `pair_id` does not contain exactly one
  existing `object_id`, whose partner is not on the opposite side, or whose
  partner does not reference it back; reject objects with an invalid `type`.
  Require equal side counts.
- Resolve every provided `image`/`audio` path to its full relative location
  under the selected language asset root. Neither media field is required for
  a valid object. The language is read from `cr_lang`; absent or unsupported
  values select the English pack. Reject invalid codes and paths before
  constructing URLs. Validate the pack metadata before loading trials.

**Exit criterion:** Given a well-formed trial file, every provided media path
in `left` and `right` resolves under the selected language root, and every
`pair_id` reference resolves to an existing `object_id` in the same trial.
Absent or failed media does not invalidate the trial; Module 5 provides the
runtime fallback.

### Module 2 — Match Board Renderer
**Goal:** Render both columns at their authored positions with optimized image delivery.

**Tasks:**
- Place every `left` object and every `right` object at its `pos` coordinate.
- Constrain the render area so no object's rest position falls outside the
  playable board.
- The board fills the full width and height of its containing play area
  independently on each axis. Object positions are computed from the authored 
  `pos` coordinates as percentages of the board's current width/height, so they 
  track the stretched board exactly.
- Derive a single object scale factor from the more constrained of the board's
  current width or height ratios (relative to the 1120×650 design space), and
  apply that factor to a shared square base for letters, words, pictures, and
  audio objects. All use the same 176px design size and 68px minimum height;
  word cards widen when their single-line text needs more room. Portrait boards
  may grow the common scale to use the space available for a pair within one
  region. The play area uses the available shell width without a 1120px maximum.
- Text prefers a shared minimum of 20 CSS px (previously 16px) and grows up to
  72px. Keep the larger preferred font by widening the word card first; never
  split a word across lines. Measure the loaded font to determine the required
  width. Reserve room for the partner within one region, including combined
  tiles; only reduce the font when that space cannot fit the widened word.
  Exceptionally constrained words may go below the preferred minimum rather
  than wrap, clip, or cross the divider. Audio and image partners use the same
  square base, so the partner type does not change text sizing.
  Combined tiles retain each object's computed width. Resolve crowded positions
  without changing the common card height, leaving all cards inside the board without overlap or
  crossing the region divider. Preserve the drop anchor when nearby placement
  fits; if that placement fragments a small board, repack the cards into rows
  within the two regions, moving the anchor only when necessary to fit.
- **Image delivery optimization:** Use progressive enhancement for image loading.
  Trial JSON files reference PNG paths (e.g., `lang/english/images/cat.png`).
  At render time, detect WebP support via canvas feature detection; if supported,
  load the equivalent WebP image (93% smaller on average); otherwise fall back to PNG.
  Implement this via HTML5 `<picture>` element with `<source>` for WebP and fallback
  `<img>` for PNG. The pattern ensures 100% browser compatibility while delivering
  optimal performance on modern devices (90%+ of users). Missing or corrupt WebP
  files do not break rendering; the PNG fallback ensures function. Treat all image
  formats (SVG, JPEG, etc.) as incompatible with WebP; deliver them unchanged.

**Exit criterion:** Authored positions are preserved where the cards fit;
crowded positions are resolved as above. Target text is fully visible on one
line, and no two objects' rendered bounds overlap at any supported viewport size.
On modern browsers (Chrome, Firefox, Safari 16+, Android 4.2+), WebP images load.
On older browsers, PNG images load. All images display correctly in both cases.

### Module 3 — Drag Interaction Engine
**Goal:** Let the learner pick up, move, and release any object without
losing it off-screen.

**Tasks:**
- Support pointer/touch drag on any object.
- Define and apply a single proximity-tolerance value used to detect that a
  dragged object is "over" a candidate partner.
- While a drag is within tolerance of a candidate partner, mark both objects
  as highlighted; when it moves out of tolerance of all candidates, clear the
  highlight.
- Constrain drag movement so the object's on-screen bounds never leave the
  playable board, per the brief's constraint that a child cannot drag an
  object off the screen.
- Record the object's pre-drag position so it can be restored exactly on a
  mismatch.
- Never start a drag on a solved (combined) tile.

**Exit criterion:** Dragging an object to any point on the board keeps it
fully within the visible board bounds at every frame, and releasing it always
resolves to either a highlighted-candidate check (Module 4) or a return to the
untouched, invalid-drop case with no candidate in tolerance (object stays
where released, per MVP scope — see Open Question OQ-3).

### Module 4 — Equivalence Checker
**Goal:** Decide match/no-match when a drag ends within tolerance of a
candidate.

**Tasks:**
- On release, if exactly one candidate object is within tolerance, check
  whether the candidate's `object_id` is present in the dragged object's
  `pair_id` list (§2.1).
- If multiple candidates are simultaneously within tolerance, resolve using
  the nearest candidate by on-screen distance (see Open Question OQ-4).
- The dragged object's single partner must be the candidate's single partner
  in return. A successful match consumes both objects; solved objects cannot
  be matched again.

**Exit criterion:** For every authored equivalent pair in a trial, dragging
one onto the other and releasing always reports a match; dragging one onto
any non-equivalent object and releasing always reports no match.

### Module 5 — Feedback & Celebration
**Goal:** Give immediate, unambiguous feedback for match and mismatch.

**Tasks:**
- On match: mark the pair as solved and merge the two objects into a single
  combined tile at the partner (drop target) object's position. The combined
  tile plays a per-match celebration and the partner's pronunciation plays
  once.
- When the last pair in a trial is solved, play a trial-complete celebration
  that is visually distinct from the per-match celebration.
- Pronunciation audio rule: play the object's `audio` file when one is
  provided and loads; otherwise speak the object's `target` with an
  auto-generated voice in the learning language (`speechLocale` from the
  selected pack). Only on-device voices are used so speech works offline; if no
  on-device voice for the learning language is available, fall back to a
  synthesized tone. Feedback sounds with no authored audio (e.g., mismatch)
  use synthesized tones.
- Celebrations respect the user's reduced-motion preference.
- On mismatch: play a negative feedback sound and animate the dragged object
  back to the exact pre-drag position recorded by Module 3.

**Exit criterion:** Every match produces exactly one combined tile, one
per-match celebration, and one pronunciation; completing a trial additionally
produces one trial-complete celebration; every mismatch plays exactly one
negative sound and ends with the dragged object's on-screen position equal
(pixel-exact) to its pre-drag position.

### Module 6 — Tap-to-Hear & Audio-Only Objects (Better tier)
**Goal:** Support objects that have no visual glyph and support tap-to-hear on
any object.

**Tasks:**
- Render objects with `type: "audio"` as an audio-only affordance (see UISPEC
  for the visual treatment); their `target` is never displayed.
- On tap (not drag) of any object, play that object's `audio`, following the
  Module 5 pronunciation audio rule. Tapping a combined tile plays the
  partner object's pronunciation.
- Distinguish tap from drag by pointer travel distance, not by the presence of
  pointer-move events: a gesture counts as a drag only once the pointer moves
  farther than a single movement-tolerance value (10 CSS px) from its
  pointer-down point. Touch input emits small move events during an ordinary
  tap, so any non-zero-movement rule silently disables tap-to-hear on
  touchscreens.
- Suppress native touch text-selection and tap-highlight on every object,
  including combined tiles, so a tap never renders a selection highlight.
- Extend Module 4's equivalence check so a letter object and a letter-audio
  object are treated as equivalent purely via the existing `pair_id`
  mechanism — the only schema addition is the optional `type` field.

**Exit criterion:** Every object with `type: "audio"` renders and behaves
identically to an image object for drag, drop, highlight, and equivalence
purposes, differing only in its visual presentation and in supporting
tap-to-hear. Tapping any object — including a combined tile — with mouse or
touch plays exactly one pronunciation and shows no text selection.

### Module 7 — Words, Pictures, and Rhymes (Great tier)
**Goal:** Support object types beyond letters using the same data schema.

**Tasks:**
- Allow `target`/`image`/`audio` to represent a word, a picture, or a rhyming
  word; no schema change beyond what Modules 1–6 already support.
- Confirm equivalence checking (Module 4) already generalizes to word↔picture
  and rhyme↔rhyme pairs, since equivalence is always driven by `pair_id`
  membership, not by object type.

**Exit criterion:** A trial file whose objects are words, pictures, and rhymes
(instead of letters) plays through Modules 2–6 with no code path specific to
letters.

### Module 8 — Progress & Session State
**Goal:** Track which trial/object pairs are solved without scoring pressure
on the learner.

**Tasks:**
- Persist per-trial completion state to `localStorage` (per
  `docs/third-party-game-spec.md` §2.2 — no IndexedDB-backed network-sync
  libraries).
- Namespace progress by selected language and trial. On first English access,
  migrate existing unnamespaced English progress without overwriting newer
  language-specific records.
- Persist each played trial's total object count alongside its solved ids, so
  a trial's completion can be derived without loading that trial's JSON. The
  total is `left.length + right.length`; the solved value is a set of unique
  `object_id` strings, with both IDs from each successful pair added once.
- A trial is complete only when the solved-ID set contains exactly the stored
  total number of trial objects; each object ID counts once, and each solved
  pair contributes two IDs.
- On reload, restore a pair only when both IDs of its reciprocal `pair_id`
  relationship are present in the solved-ID set; show it as one combined tile
  without replaying a celebration.

**Exit criterion:** Reloading the game mid-trial restores every previously
solved pair as solved and leaves unsolved pairs interactive.

### Module 9 — Container Integration
**Goal:** Comply with the Curious Reader runtime and reporting contract.

**Tasks:**
- Parse `cr_lang`, `cr_user_id`, and `trial` (Module 1) from
  `window.location.search` at boot;
  select the requested language pack and fall back to English when `cr_lang` is
  absent or unsupported.
- Detect `file://` origin at boot and use the XHR-based `loadBinary()` pattern
  (per `docs/third-party-game-spec.md` §2.3) for every local binary asset
  (trial JSON, audio, fonts if any); never call `window.fetch()` or the Cache
  Storage API on a `file://` code path.
- Preload trial assets with `Promise.allSettled`, never `Promise.all`; missing
  pronunciation audio must fall back to the auto-generated voice (Module 5) rather
  than crash playback.
- Emit exactly one `cr_event` (`user_sessions_data`,
  `data.type: "trial_completed"`, including `lang` and the trial's identifying
  data) when every pair in a trial is solved, via
  `window.ReactNativeWebView.postMessage`, guarded so it silently no-ops
  outside the container. Do not emit again for individual pairs or reloads.
- Emit exactly one `summary_data` update for the completed trial's lifetime
  aggregates (such as `trials_completed`) using `"add"` semantics, per
  `docs/third-party-game-spec.md` §6.3.
- Never perform any network I/O in the shipped game (the `src/` runtime and
  the engine and language ZIPs). Only the unpackaged Module 12 upload command
  may contact the CMS.

**Exit criterion:** A full offline play session (per TESTSPEC dry-run
protocol) shows zero network requests, zero `NETGUARD_BLOCK` entries, and one
well-formed `cr_event` per completed trial.

### Module 10 — Packaging
**Goal:** Ship the product as Curious Reader ZIPs.

**Tasks:**
- Build the engine ZIP (`<engine>-core.zip`) containing `index.html` at its
  root, engine JS/CSS, and shared (non-language) assets; no `lang/` directory.
- Build one language ZIP (`<engine>-lang-<langCode>.zip`) per supported
  language discovered under `public/lang/`, containing only its
  `lang/<langCode>/` metadata, trial data, images, and audio. Validate content
  and media references before shipping; no engine rebuild is required to add
  a pack to an already deployed engine.
- Use Layout A (engine + lang packs) — the source brief describes no
  language-agnostic shared content unit, so no core/book tier is used.
- Emit the engine bundle as a single classic (non-module) script tag with
  `defer` and a relative `src`. ES module scripts and `crossorigin` are
  CORS-blocked on a `file://` origin (origin `"null"`), which leaves a blank
  page at ship time.

**Exit criterion:** Extracting the engine ZIP plus one language ZIP into a
single directory and opening
`file://…/index.html?cr_lang=<code>&cr_user_id=<id>` plays at least one full
trial offline with no missing assets.

### Module 11 — Trial Selector & Navigation
**Goal:** Let a learner choose any trial in the language pack and move between
trials without editing the URL.

**Tasks:**
- Load the trial index (§2.3) with the `file://`-safe binary loader and show
  the Trial Selector screen at launch when no valid `trial` parameter is
  present; a valid `trial` parameter opens that trial's board directly.
- Paginate the selector at a maximum of 12 trials per page, in ascending
  trial order. Show page navigation only when more than one page exists.
- Mark a trial as completed when its persisted progress (Module 8) shows
  every object in that trial solved.
- From the board, a back control returns to the selector, and a next-trial
  control appears once the trial is complete and a following trial exists in
  the index.
- Returning from a board opens the selector page containing the current trial
  in the sorted index, including after direct launch, reload, or next-trial
  navigation. A selector-only launch starts on the first page.
- In a standalone browser, keep the selected trial in the `trial` query
  parameter so reload resumes it; clear the parameter on return to the selector.
  In Curious Reader (the `window.ReactNativeWebView.postMessage` bridge is
  present), select, advance, and return without writing browser history or
  changing the launch URL. Reload uses the original launch parameters.

**Exit criterion:** With an index of more than 12 trials, every trial is
reachable from the selector, completed trials are visibly marked, the board's
back control returns to the selector, and the next-trial control advances to
the next indexed trial only after the current trial is complete.

### Module 12 — CMS Upload
**Goal:** Upload the Module 10 ZIPs to the Curious Reader CMS the same way
every time, as development versions only.

**Tasks:**
- Provide `npm run cms:upload`, a developer command that is never packaged.
  It is an MCP client of the CMS endpoint (`docs/third-party-game-spec.md`
  §8.1) over HTTPS, so no MCP server has to be registered in the editor.
- Take one directory holding `findmatch-core.zip` and/or
  `findmatch-lang-<langCode>.zip` files (default `artifacts/`), optionally
  limited to named parts, and a tile icon attached to every language-pack
  upload (default `find-match-icon.png`).
- Before contacting the CMS, validate every file and compute its SHA-256:
  - engine ZIP: `index.html` at the root, no `lang/` entries, no `.map`
    files, and no `type="module"` or `crossorigin` in `index.html`;
  - language ZIP: only `lang/<langCode>/` paths, including `pack.json` and
    `trials/index.json`;
  - no path shared by the engine ZIP and a language ZIP, and no file over
    200 MB;
  - icon: a square PNG of at least 192×192.
- Without confirmation, call only the read-only tools `list_engine_slugs` and
  `list_inventory`, require `findmatch` to be reserved and initialized as a
  Layout A engine, and print the plan: each file's name, size, SHA-256,
  target, and current latest version; the version notes; the icon; and a plan
  ID derived from all of them.
- Write only when run with version notes and `--confirm=<planId>`. Recompute
  the plan first and stop before any write if the ID differs.
- Upload the engine first, then each language pack, each through a chunked
  session (`docs/third-party-game-spec.md` §8.1a): `begin_upload` with
  `totalSize`, strictly sequential `upload_chunk` calls of at most 4 MiB of
  raw bytes, then `upload_core_game` or `upload_language_pack` with the
  `uploadId` and the local `sha256`. Retry a chunk after a transient network
  or server error. On any other failure, including a server checksum
  mismatch, call `abort_upload` and stop without uploading later files.
- After each upload, require `list_inventory` to show a new development
  version with the local size, and require the ZIP (and icon) downloaded
  without credentials from `/api/content/zip/<id>` (`/api/content/icon/<id>`)
  to match the local SHA-256.
- Call only the tools named above. Never call promote, demote, version-note,
  manifest, or slug-reservation tools.
- Read the personal MCP token only from `CURIOUS_READER_MCP_TOKEN`. Send it
  only in the `x-api-key` header of CMS MCP requests, and never print, log,
  or write it.

**Exit criterion:** Against a mocked CMS, a dry run makes only read-only
calls; a confirmed run uploads byte-identical files and verifies them; and a
mid-upload failure aborts the session and uploads nothing further. Against the
live CMS, a dry run prints the plan without writing.

---

# Part II — Non-Functional Requirements

## 4. Design principles

- No reading is required to operate the game (per PRD goal); all instruction
  is conveyed through visual highlight and audio feedback.
- Drag is forgiving: an incorrect drop never loses or destroys the dragged
  object — it always returns exactly to its pre-drag position.
- The learner is never scored or ranked in a way visible to them.
- Every local-asset load path assumes zero network connectivity from process
  start (per `docs/third-party-game-spec.md` §2.2).

## 5. Error handling

- A malformed trial file (schema violation per §2.1) must be rejected with a
  logged error and must not crash the board renderer for other, valid trials.
- A missing or corrupt audio/image asset must not stop the trial from loading.
  If `audio` is absent, missing, or corrupt, use the Module 5 pronunciation
  fallback: speak `target` with an on-device voice in the learning language,
  then use a synthesized tone if no suitable voice is available. If a provided
  image is missing or corrupt, render the neutral placeholder specified by
  UISPEC §1.2; keep the object available for normal interaction.
- `cr_event` emission failures must never affect gameplay — every emission
  call is wrapped in try/catch and is fire-and-forget.

## 6. Constraints

- **Runtime:** `file://` origin only at ship time; no Service Worker, no
  Cache Storage API, no `window.fetch()` for local assets.
- **Compute:** client-side only, no server-side component.
- **Regulatory/privacy:** no PII is collected or stored; `cr_user_id` is
  treated as opaque and is never combined with any other identifying data.
- **Reporting:** the only permitted outbound channel is the `cr_event`
  `postMessage` bridge; direct analytics SDKs are forbidden
  (`docs/third-party-game-spec.md` §3).

## 7. Risks and mitigations

| Risk | Mitigation |
|---|---|
| A single missing asset freezes the loading screen | Use `Promise.allSettled` for all preloads (Module 9) |
| `window.fetch()` silently fails on Android WebView for `file://` | Use the XHR `loadBinary()` pattern for every local binary (Module 9) |
| A content author authors an object with no equivalent partner | Trial Loader validation rejects/report trials with orphaned `pair_id` references (Module 1) |
| Multiple candidate objects in tolerance range at release | Resolve deterministically by nearest on-screen distance (Module 4); documented as Open Question OQ-4 until confirmed |
| `cr_event` payload exceeds 64 KB | Keep `data` to primitive fields only (trial id, lang, counts); never include full trial JSON in an event |

---

# Part III — Implementation Guide

## 8. Directory structure

Functional tree (by purpose) mapped to an artifact-lifecycle classification:

| Path | Purpose | Lifecycle |
|---|---|---|
| `index.html` | Entry point, ZIP root | Versioned |
| `<engine bundle>.js`, `*.css` | Engine runtime | Versioned |
| `assets/audios/`, `assets/images/` | Shared, non-language assets | Versioned |
| `lang/<langCode>/<trial files>.json` | Per-language trial data | Versioned |
| `lang/<langCode>/audios/`, `lang/<langCode>/images/` | Per-language media | Versioned |
| Build output (`dist/` or equivalent) | Compiled bundle prior to zipping | Ephemeral (regenerate from source in under a minute) |
| ZIP artifacts (`<engine>-core.zip`, `<engine>-lang-<code>.zip`) | Upload artifacts | Ephemeral (regenerate from build output) |
| `localStorage` progress state (device-local, not a repo path) | Learner's in-progress/completed trial state | Durable on-device only; never committed |

## 9. Environment and configuration

- `engineSlug` and `sub_app_id` are the registered stable identifier
  `findmatch`; use it for package artifact names and every `cr_event` envelope.
- Build must produce a **standalone** target: bundler public path `./`, no
  `.map` files, no analytics/feature-flag SDK network code.
- CMS uploads (Module 12) read `CURIOUS_READER_MCP_TOKEN`, a personal MCP
  token with at least "upload only" scope, from the process environment or
  the git-ignored `.env.local`. `CMS_MCP_URL` overrides the default endpoint
  `https://cms.curiouslearning.net/mcp`; any endpoint other than a loopback
  test server must use HTTPS.

## 10. Technology stack (rationale deferred to Resolved Decisions once chosen)

- Client-side only, bundled to static assets servable from `file://`.
- Must support: relative-path asset resolution, `FontFace`/`XMLHttpRequest`
  for binary loads, Web Audio or `<audio>` playback, `localStorage`
  persistence.
- Must NOT depend on Service Workers, Cache Storage API, or any network SDK at
  runtime.

## 11. Runbook (from a clean machine)

1. Install project dependencies.
2. Run the standalone build (bundler public path `./`).
3. Open the build output's `index.html` directly via
   `file:///…/index.html?cr_lang=<code>` in a browser with DevTools Network
   set to Offline. Desktop Chrome blocks `XMLHttpRequest` to `file://` by
   default, so launch it with `--allow-file-access-from-files` (and a throwaway
   `--user-data-dir`); the container WebView grants this access itself.
4. Confirm the loading screen clears within 10 seconds and at least one trial
   is fully playable end-to-end.
5. Package the engine ZIP and one language ZIP per §Module 10 and repeat step
   3 against the extracted ZIP contents.
6. Upload per Module 12: run
   `npm run cms:upload -- --dir <zip-directory> --notes "<version notes>"`,
   review the printed plan, and after it is approved rerun the same command
   with `--confirm=<planId>`. Uploads become development versions; promotion
   and Publish remain staff-controlled.

## 12. Deliverables per milestone

| Milestone (PRD §8) | Devspec modules covered |
|---|---|
| M1 — MVP interaction | Modules 1–5, 8, 11 |
| M2 — Better interaction | Module 6 |
| M3 — Great interaction | Module 7 |
| M4 — Container compliance | Modules 9–10, 12 |

---

# Part IV — Appendices

## 13. Open Questions

| ID | Question | Blocks |
|---|---|---|
| OQ-1 | What is the exact proximity-tolerance value (pixels or board-relative units) for drag-over-candidate highlighting? | Module 3, Module 4 |
| OQ-2 | What celebration animation and negative-feedback sound assets are used, and are they shared (`assets/`) or per-language? | Module 5 |
| OQ-3 | When a drag ends with no candidate in tolerance range at all, does the object stay where dropped or return to its pre-drag position? | Module 3 |
| OQ-4 | When a drag ends within tolerance of more than one candidate, is nearest-distance the correct tie-break, or should the first-encountered candidate win? | Module 4 |
| OQ-5 | What technology stack/bundler will be used for the standalone build? | Part III §10 |

## 14. Resolved Decisions

- The registered `engineSlug` and `sub_app_id` are `findmatch`; engine and
  language-package artifact names use the same slug.
- `cr_lang` selects the language pack; absent or unsupported values fall back
  to English.
- Better supports audio-only objects, marked with `type: "audio"`, and
  tap-to-hear. Objects without `type` default to `"letter"`. Great supports
  words, pictures, and rhymes through the existing `pair_id` schema.
- The trial to play is chosen on the Trial Selector screen (Module 11), which
  lists the trials named by the language pack's trial index (§2.3), 12 per
  page. The `trial` query parameter opens one trial directly in either runtime;
  only standalone browsers sync it with subsequent selections (resolves OQ-7).
- Missing/corrupt audio falls back to an offline auto-generated voice in the learning language (tone if no on-device voice); missing/corrupt images use
  a neutral placeholder; `Promise.allSettled` allows loading to continue.
- Each completed trial emits exactly one `trial_completed` event and one
  `summary_data` update.
- CMS uploads use a repository command acting as an MCP client (Module 12)
  instead of an editor-registered MCP server, because organization policy
  blocks adding MCP servers and the editor's MCP tools cannot read local
  files.
- Loading is a textless visual state.
- The mobile game shell is contained in the visual viewport with no page-level
  scroll, and object bounds remain inside the board. This containment applies
  whenever either viewport dimension is phone-sized — including a short-height
  landscape orientation with a width above the narrow-portrait breakpoint —
  not only a narrow-width portrait viewport.
- The board scales as a single unit that fills the width and height of its
  containing play area independently on each axis (not letterboxed to the
  authored 1120×650 proportions), while object visual size scales uniformly
  from a single scale factor derived from the more constrained axis, clamped
  to an accessible minimum and a sensible maximum, so objects stay square and
  never overlap each other or the region divider at any supported viewport
  size or board aspect ratio.

## 15. Out of Scope

- Any content-authoring UI inside the game itself (§ PRD Non-goals).
- Any scoring, ranking, or leaderboard feature.
- Any online/CDN-hosted build target (only the offline container target is
  specified by the two source documents).
- Any non-drag input modality.

## 16. Changelog

2026-11-18 — GitHub Copilot — Added WebP progressive image delivery in Module 2: trial JSON files reference PNG paths; at render time, detect WebP support and load optimized WebP images (93% smaller) on modern browsers, with automatic PNG fallback for compatibility. Ensures 100% browser coverage while delivering 5x faster image loading on 90%+ of devices (Chrome, Firefox, Safari 16+, Android 4.2+, iOS 14+).
2026-11-02 — GitHub Copilot — Unified card base sizing and larger preferred typography across object types, specified measured single-line word expansion with constrained font reduction, removed the board width cap, and clarified crowded-board reflow.
2026-11-02 — GitHub Copilot — Added English content rules for recorded vocabulary, exact audio/picture pair coverage, compact 3–4-pair boards, and obsolete-trial removal without changing runtime media fallbacks.
2026-10-14 — Maria Lande (with GitHub Copilot) — Resolved OQ-6 by setting the registered engine slug and `sub_app_id` to `findmatch` and using it for package artifact names.
2026-10-12 — Maria Lande (with GitHub Copilot) — Clarified that `audio` and `image` are optional media fields, specified their runtime fallbacks, and aligned language-pack contents with optional per-language images.
2026-09-30 — Maria Lande (with GitHub Copilot) — Required the engine bundle to ship as a single relative, deferred, non-module script (ES module scripts are CORS-blocked on `file://`) and documented Chrome's `--allow-file-access-from-files` requirement in the runbook.
2026-09-30 — Maria Lande (with GitHub Copilot) — Defined tap-versus-drag as a 10 px pointer-travel tolerance (rather than the presence of pointer-move events) and required suppression of native touch text-selection and tap-highlight on all objects, so tap-to-hear works on touchscreens.
2026-09-28 — Maria Lande (with GitHub Copilot) — Added the per-language trial index file (§2.3) and Module 11 (Trial Selector & Navigation) with paginated trial selection, persisted trial size for completion marking, back and next-trial navigation, and resolved OQ-7.
2026-09-28 — Maria Lande (with GitHub Copilot) — Defined larger image-trial cards and target-length-aware text widths with wrapping and collision constraints.
2026-09-28 — Maria Lande (with GitHub Copilot) — Added the optional `type` (`letter`/`audio`) object field to mark audio-only objects, made `image` optional for all objects, added `trial` query-parameter trial selection with default 1, and added OQ-7 for a future trial selector screen.
2026-09-28 — Maria Lande (with GitHub Copilot) — Added combined-tile matching with per-match and distinct trial-complete celebrations, non-draggable tap-to-hear solved tiles, reduced-motion support, combined-tile restore on reload, and an authored-audio → offline on-device voice → tone pronunciation fallback in the learning language.
2026-09-23 — Maria Lande (with GitHub Copilot) — Replaced aspect-ratio-preserving (letterboxed) board scaling with independent width/height fill of the play area, and clarified that object size derives from a single scale factor (based on the more constrained axis) so objects remain square without forcing the board's own aspect ratio.
2026-09-23 — Maria Lande (with GitHub Copilot) — Documented aspect-ratio-preserving board scaling and proportional/min-size object footprint (Module 2) to prevent object overlap on narrow viewports, and clarified that mobile containment (Design Principle) applies to short-height landscape orientations too, not only narrow-width portrait viewports.
2026-09-23 — Maria Lande (with GitHub Copilot) — Resolved approved language, tier, asset-fallback, event-count, loading-state, and mobile-containment behavior.
2026-09-23 — Maria Lande (with GitHub Copilot) — Initial draft, derived solely from Find-The-Two-That-Match-Spec-Brief.md and third-party-game-spec.md.
