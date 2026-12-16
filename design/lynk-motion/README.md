# Lynk Motion

Lynk Motion is a video editor for short social videos that an AI edits for you. Claude (or another AI) does almost all of the editing; the person, in the first place Lars's mother, watches the video take shape and then adds the finishing touches. This design system is the single source for the app's look: tokens, type, the logo, icons and the components of every screen.

The screens it was built from live on the Lynk Motion design canvas (page "App-schermen", screens 01 to 13). The design decisions behind it are in the repo at `docs/superpowers/specs/2026-12-14-lynk-motion-brand-ui-design.md`.

## The one idea

**The video is the brightest thing on screen.** The interface is a calm, dark frame around her own footage. Her footage, blurred and darkened, fills the window behind the UI; tools float over it on glass; one lime accent marks only what matters right now.

The edit is a journey from raw footage to a finished video. While the AI works, she sees only the video forming and a progress card. When it is done, the rest of the editor arrives around the video. That handover is the one moment the interface is allowed to take its time.

## Voice and copy

- **Dutch first, English second.** Every string exists in both; the language follows the setting in Instellingen. Write the Dutch first, in plain words a non-editor understands, and check the English fits the same space.
- Address the person as **je** (informal). Name Claude by name: "Claude bewerkt je video", not "De AI is bezig".
- **Sentence case** everywhere: "Nieuw project", not "Nieuw Project". Section titles use the overline style; CSS sets the capitals.
- **Say what happens, not how it works.** "Stiltes weggeknipt", "Ondertitels toevoegen", "Nog ongeveer 2 minuten". No jargon such as render, encode, bitrate, MCP or ops in the interface.
- Calm, never hyped: no exclamation marks, no "Magic", no "AI-powered".
- Numbers: Dutch decimal comma ("2,8 s", "21,4 MB"), and an estimate says so ("Geschat ± 20 MB", "nog ongeveer").
- Examples from the screens: "Klaar voor Claude", "Zodra Claude begint, zie je je video hier ontstaan. Daarna kun je alles nog zelf aanpassen.", "Je video is klaar", "Notitie voor Claude".

## Colour

One dark theme. Lime is the only colour with a voice.

- **Surfaces.** `bg-000` is the window; `bg-100` solid panels and dialogs; `bg-200` raised areas inside them; `bg-300` and `bg-400` control fills. Over footage, panels are `glass` with `blur-glass` and a `glass-edge` line.
- **Text.** `text` for main text and icons. Secondary text is `text-dim` on solid surfaces and `text-dim-glass` on glass: never swap them, the glass one is lighter because glass can sit over bright footage.
- **The lime rule.** `accent` appears in exactly three roles: (1) the one primary action on a screen (Exporteren, Claude koppelen, Map openen), (2) progress (the progress bar and the ring of the current step), (3) selection outlines (a selected title on the video, a selected clip). Plus the logo. Play buttons, active tools, toggles, chosen options and done-checks are white or grey, not lime.
- **Her footage behind the UI.** A copy of the current video frame, `blur-footage` with `saturate-footage`, under `backdrop-dim`. In her video itself, the caption style may use lime for the active word; that is content, not interface.
- `danger` and `warn` only with words.

### Contrast (WCAG 2.2 AA, measured)

| Pair | Ratio | Needed | Result |
| --- | --- | --- | --- |
| text on bg-000 | 16.17:1 | 4.5:1 | Pass |
| text-dim on bg-100 | 5.85:1 | 4.5:1 | Pass |
| text-dim on bg-300 | 4.79:1 | 4.5:1 | Pass |
| text-dim-glass on glass over white footage | 6.06:1 | 4.5:1 | Pass |
| accent-ink on accent | 14.60:1 | 4.5:1 | Pass |
| accent on bg-000 (focus ring, progress) | 15.25:1 | 3:1 | Pass |
| line-strong on bg-100 (control outline) | 3.53:1 | 3:1 | Pass |
| text-faint on bg-100 | 2.99:1 | 4.5:1 | Fail: decoration only |

The glass figure is the worst case: `glass` (86% #141619) over pure white footage gives #353739. Any lighter tint fails, so do not lower the glass opacity.

## Type

- **Inter** for the whole interface, with the styles in the Interface group. **Bricolage Grotesque** only for the wordmark. Both are SIL Open Font License; the variable woff2 files are in `fonts/` and ship inside the app (it must work offline).
- **No monospaced font anywhere.** Timecodes, sizes, percentages and ruler numbers use Inter with `font-variant-numeric: tabular-nums`, so digits keep their width while the video plays.
- Timecode format: HH:MM:SS:FF (`00:00:12:04`). Short times in lists: `0:38`.
- Minimum text size 11px, only for rail labels and overlines; running text 14px or more.

## Spacing, radius and layout

- 4px base. The editor gutter is `space-3` (12px) between and around every floating panel.
- Editor layout (1440 × 900, must still work at 1280 × 800): top bar `topbar-height`; below it three columns, tool rail `rail-width`, the video stage, inspector `inspector-width` (as tall as the video, at least `inspector-min-height`, centred on a shorter video); the timeline spans the bottom (tools row 56px, ruler 22px, four tracks of `track-height`).
- Every button is a capsule (`radius-pill`). Panels `radius-lg`, dialogs `radius-xl`, fields `radius-md`, clips `radius-xs`.
- Her video keeps its own aspect ratio (9:16 or 4:5), centred in the stage, `radius-lg` corners and `shadow-video`.

## Logo

The Lus: one line of even thickness that ties itself into a handwritten l, for Lynk. Flat, one ink, no contrast, no gradient. The same drawing is used at every size; at 16px the line is still about 2px thick.

- In the app: 22px lime mark plus the wordmark (`wordmark` style) at the left of the top bar.
- macOS: the app icon tile (`lynk-app-icon.svg`). Windows: the bare lime mark, or the ink mark on a light taskbar.
- **While the AI works** the mark keeps its shape. It breathes: scale 1 to 1.08 and back, `duration-breath` each way, `ease-in-out`. With reduced motion on, it stays still.
- Clear space: a quarter of the mark's height. Files and rules: the Logos asset group.

## Iconography

Line icons, 24px grid, 1.75px stroke, round caps and joins, drawn in `currentColor`. Icon-only buttons are 36px (`target-md`) with an `aria-label` and a tooltip that names the shortcut. The tool rail shows a label under every icon, because the main user is not an editor. Files: the Icons asset group.

## Motion

- Small changes `duration-fast`; selection and toggles `duration-base`; everything entering uses `ease-out`.
- **The handover** (screen 04, playable on the canvas): when the last step is done, the progress card fades and slides 24px right (400 to 500ms); the video moves from its centred working position into the editor stage (`duration-video`); then the top bar drops in from 24px above, rail and inspector slide in from 32px at the sides (`duration-panel`, 80ms stagger), and the timeline rises 40px (500ms, 160ms delay).
- **Reduced motion** (system setting, or Rustige beweging in Instellingen): nothing slides or scales; panels and card only fade, at `duration-fast` to 300ms.
- Motion always explains something: where a panel came from, what changed, how far Claude is.

## Accessibility and platform rules

These follow WCAG 2.2 level AA (the version EN 301 549 builds on) and the habits of professional editors.

- Contrast as measured above. Text on glass uses `text-dim-glass`, never `text-dim`.
- Pointer targets: 32px small, 36px icon buttons, 40px buttons and fields, 44px play. WCAG asks 24px minimum.
- Focus: a 2px `accent` outline with 2px offset on every focusable element. Tab order follows the layout: top bar, rail, stage, inspector, timeline.
- Real elements: buttons are `<button>`, fields have labels, toggles are `role="switch"`, segmented controls are radio groups, the timeline zoom is a slider.
- Colour is never the only signal: selected = outline plus handles; done = check icon; current step = ring plus heavier text.
- Keyboard: Space play/pause, J/K/L shuttle, I/O in and out, arrow keys one frame, S split at playhead, Delete removes, Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo. Show them in tooltips and in Hulp.
- Windows: caption buttons (minimise, maximise, close) at the top right of the top bar. macOS: the traffic lights at the top left; the logo moves right to make room. The browser version (later) has no caption buttons.
- Social safe zones: drawn as a dashed outline over the video when enabled in Instellingen, per platform. Check the numbers against each platform's own help pages when building them.

## Screens

01 Start (je projecten) · 02 Klaar voor Claude · 03 Claude bewerkt · 04 Overdracht · 05 Bewerken (9:16) · 06 Bewerken (4:5) · 07 Exporteren · 08 Bezig met exporteren · 09 Export klaar · 10 Claude koppelen · 11 Instellingen · 12 Editing (English check) · 13 Controle.

## Mapping to the current code

The studio (`apps/studio/src/styles.css`) already uses CSS variables. Rename them to the tokens here:

| Current | Token |
| --- | --- |
| `--bg0` … `--bg4` | `bg-000` … `bg-400` |
| `--line`, `--line2` | `line`, `line-strong` (new value #686e77) |
| `--text`, `--dim`, `--faint` | `text`, `text-dim`, `text-faint` (decoration only) |
| `--accent`, `--accent-ink`, `--accent-soft` | `accent`, `accent-ink`, `accent-tint` |
| `--danger`, `--warn` | `danger`, `warn` |
| `--mono` | removed: use Inter with tabular-nums |
| `--sans` | `sans` family |
