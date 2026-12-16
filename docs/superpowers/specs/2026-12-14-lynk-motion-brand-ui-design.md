# Lynk Motion: brand identity and interface design

Status: draft for approval by Lars (Creative Director). Date: 2026-12-14. Nothing in this document gets built until Lars approves it.

## 1. Intent

Lynk Motion gets its own brand and a redesigned interface. Lars is making the app for his mother, who wants to make social videos. An AI model (Claude, or another one she uses) does about 95% of the editing and delivers a complete video. She steps in afterwards for finishing touches: changing or adding text, or fixing a part she doesn't like.

The core creative idea: **the brand and the interface tell the visual story of an edit, from raw footage to finished video.** She sees it happen every time she uses the app: her video takes shape while the AI works, the logo forms with it, and when the video is done, the rest of the editor arrives around it.

The look builds on three references Lars supplied, led by the full-screen one: footage edge to edge, dark translucent panels floating over it, a lime accent and capsule-shaped controls.

## 2. Goals, non-goals, anti-goals

Goals
- A brand: logo, colour, type, motion principle and app icon, ready for Windows and macOS now and a browser version later.
- A logo built from one organic, high-end form that changes shape. It doubles as the AI's progress indicator: loose and unformed while the AI edits, resolved when the video is finished.
- An interface built around the three stages of the journey (section 5), with the video as the screen by default.
- Formats she actually uses: 9:16 (1080×1920) first, 4:5 (1080×1350) second.
- Everything meets the professional standards listed in section 7.

Non-goals (for this round)
- Changing the app's code. Implementation is a separate step with its own plan, after Lars approves the designs.
- An AI or chat box inside the app. The app stays free of AI, as the repo's original design decided; the AI works from outside through MCP.
- Landscape (16:9) workflows, multi-user features, a mobile app.

Anti-goals (a failure even if it looks good)
- His mother feels lost or scared of the editor when it opens.
- The brand looks like a copy of any reference, in particular the 3D knot in reference 2.
- The logo only works as an animation and falls apart as a small static icon.
- Motion that is pretty but slows her down or ignores reduced-motion settings.
- Text or controls that fail contrast or keyboard use.

## 3. Constraints

- Product facts from the repo: Lynk Motion v0.1 works and ships as a Windows installer (Electron). The studio is React; dark UI with one lime accent (`#c9f45c`), Inter for UI text and Roboto Mono for data (Roboto Mono leaves the interface, see section 5). AI edits arrive live in the editor and can be undone there.
- Fonts that ship with the app must be licensed for bundling in an MIT repo (SIL Open Font License or similar), since the export renderer uses them too.
- The AI's progress cannot be measured by the app on its own. A progress indicator needs the AI to announce its plan (a list of steps) and tick steps off. This needs a small addition to the agent interface during implementation. Time shown is an estimate based on steps.
- The same interface must later run in a browser, so nothing in the design may depend on native-only features.

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| **A** | **Canvas first, in two rounds:** brand directions, then key screens and a motion test, on the Claude Design canvas. Code only after approval. | Lars sees real visuals early and steers each step; two rounds before the app changes. |
| B | Straight into the app's code | Working result sooner, but every creative change goes through code, which is slower to steer and harder for Lars to judge. |
| C | Brand only, UI later | Quick, but the core idea lives in the interface, so the brand can't be judged without the screens. |

**Chosen: A** (Lars, 2026-12-14).

## 5. Decided with Lars

**The audience and the job.** His mother. Social videos in 9:16 and 4:5. The AI makes the full video; she finishes it.

**The journey: three stages.**
1. **The AI is editing.** Only her video is on screen, taking shape as the AI works: clips line up, pauses disappear, captions appear. The logo moves and changes shape as the progress indicator, with the step list ("3 of 6 · captions") and an estimated time left. Editing tools stay hidden.
2. **Handover.** When the video is finished, the logo settles into its final form and the rest of the interface animates in around the video.
3. **She takes over.** Timeline, text and tools are available for her finishing touches.

**The logo is the progress indicator.** Approved by Lars.

**Colour base.** Dark with a lime accent, as in the full-screen reference and the current app. (Proposed by Claude, not contested; Lars can still change it in round 1.)

**The logo is flat.** A flat vector mark, with no 3D or glossy rendering. Its richness comes from the form and the way it moves, not from lighting.

**Chosen logo (round 1, 2026-12-14): B, Lus, the resolved form of version 1.** One line of even thickness with round ends that ties itself into a handwritten l. It is the only version of the mark, at every size from 16 px up; there is no contrast version and no separate small version (Lars rejected the fluid contrast variant).

**Progress without a morphing logo (Claude's reading of Lars's "die progressie niet doen", to confirm).** The logo keeps its one fixed form. While the AI works, progress shows as a step list, a progress bar and an estimate; the logo only breathes gently (a slow scale of a few percent), and not at all with reduced motion.

**No monospaced type in the design.** Timecodes, sizes and other numbers use Inter with tabular (equal-width) figures. Roboto Mono leaves the interface; it can stay available as a caption font for her videos, which is content, not interface.

**Language.** The interface is Dutch first, with English as the second language. All mockups are written in Dutch, so Lars judges real labels and lengths. The language can be switched in settings; the app's text is already kept in one place (`strings.ts`), so this is a translation table, not a redesign.

## 6. Claude's proposals in this design (Lars to confirm in round 1 or 2)

- **Video first.** The video is the screen by default. Tools appear in stage 3 and can be put away again.
- **Portrait video in a landscape window.** A 9:16 video only fills a narrow strip down the middle of a laptop screen. The rest of the window shows a soft, blurred, darkened copy of her own footage, so the whole screen feels like her video.
- **She lands in stage 3 after the handover**, with no extra screen in between.
- **Waiting screen.** If she opens a project before any AI has started, she sees a calm screen with one line on how to connect an AI (based on the existing "Connect an AI agent" guide).
- **Notes back to the AI.** She can pin a note on a moment in the video ("make this text bigger"). Notes are stored as markers in the project, which the AI reads next time it opens the project. The project format already has markers.
- **Three seed ideas for the logo directions** (round 1 shows each as a sequence from loose to resolved):
  1. *Drop:* a liquid form that slows down and settles into a soft frame shape, like footage finding its frame.
  2. *Link:* one continuous ribbon that starts as a loose tangle and tightens into a clean loop. It refers to the "Lynk" name.
  3. *Cut:* a soft organic mass that gets divided into a rhythm of pieces (like clips on a timeline) and flows back into one shape.

## 7. Professional standards (fixed rules)

Lars asked that the UI follows the rules professionals work by. These apply to every screen in both rounds and to the later implementation.

**Accessibility: WCAG 2.2, level AA.** This is the current W3C standard and the version the 2026 European standard EN 301 549 refers to. In practice:
- Text contrast at least 4.5:1, large text (24 px, or 18.66 px bold) and UI parts such as icons, borders and focus rings at least 3:1. This includes text on the translucent panels over footage: panels get enough tint or blur to hold contrast on any footage.
- Every control works with the keyboard, with a visible focus ring, in a logical order.
- Pointer targets at least 24×24 px (WCAG 2.5.8); this design uses 32 px for normal controls and 40 px or more for primary actions.
- Colour is never the only signal: a selected clip also changes its outline or label.
- No flashing more than three times per second.
- With the system's reduced-motion setting on, the logo progress becomes a calm, non-morphing version (for example a slow fill) and panels fade in without moving.
- Icon-only buttons have text labels for screen readers and tooltips with their shortcut.

**Platform conventions.**
- macOS: window buttons at top left, ⌘ shortcuts, a real menu bar, native full-screen. Follow Apple's Human Interface Guidelines. The translucent panels sit well next to Apple's current Liquid Glass look, but they are our own material, not a copy of it.
- Windows: window buttons at top right, Ctrl shortcuts, follow Microsoft's Fluent design guidance for window chrome and the title bar.
- Browser (later): the same layout without native chrome; nothing that only works in the desktop app.
- App icon made to each platform's icon grid and sizes (macOS layered icon; Windows icon set from 16 to 256 px). The logo must read at 16 px.

**Video editing conventions** that editors know from Premiere, DaVinci Resolve, Final Cut and CapCut:
- Space plays and pauses; J/K/L shuttle; I/O set in and out; arrow keys step one frame; S splits at the playhead (the shortcut the app already uses); ⌘/Ctrl+Z undoes.
- Timecode as HH:MM:SS:FF with tabular (equal-width) figures, so digits don't jump during playback. No monospaced font (Lars, 2026-12-14).
- Higher tracks draw on top; one playhead across all tracks; snapping to clip edges and the playhead.
- The viewer shows the export frame exactly (the app already guarantees this).

**Social video conventions.**
- A safe-zone overlay for each platform (TikTok, Instagram Reels, YouTube Shorts), so text stays clear of the platform's buttons and captions. Published numbers differ between sources and change over time, so the builder checks each platform's own help pages when drawing them, and the overlay is labelled with the platform name.
- 9:16 and 4:5 are the two format presets shown first.

**Interface motion.**
- Small state changes 150 to 250 ms; panels entering 300 to 450 ms with a gentle ease-out; the logo settling at the handover around 800 to 1200 ms, as the one moment that is allowed to take time.
- Motion always explains something: where a panel came from, what changed, how far the AI is.

## 8. What gets made

**Round 1: brand directions** (on the Design canvas Lars has open)
- Three flat logo directions (section 6), each shown as a strip of 4 to 5 states from loose to resolved, the final mark large, and the mark at 16, 32 and 128 px.
- For each direction: how it looks as the progress indicator and as the app icon on macOS and Windows.
- A first colour and type setup: the dark scale, the lime accent with contrast checks, a typeface proposal (OFL) for the brand next to Inter and Roboto Mono for the UI.
- Lars picks one direction (or combines) before round 2 starts.

**Round 2: key screens and motion**
- Screens in the chosen brand, in a landscape desktop window (1440×900), each with a 9:16 and a 4:5 version where the layout differs:
  1. Waiting screen (no AI working yet)
  2. Stage 1: the AI is editing, with the logo progress and step list
  3. Stage 2: the handover, as a short sequence of frames
  4. Stage 3: editing, with timeline, text editing and a pinned note
  5. Export
- A short motion test of the logo from loose to resolved and the panels animating in, playable in the browser.
- A one-page summary of the standards check per screen (contrast, targets, focus, reduced motion).

**Round 2 status:** screens 01 to 13 approved by Lars on 2026-12-14, after a pass that made the UI calmer: lime only for the primary action, progress and selection; softer blurred backdrop; lighter panels; Inter for UI headings, Bricolage Grotesque only in the wordmark.

**After approval of round 2:** an implementation plan for the studio code, including the agent-side plan and progress messages from section 3. That is a separate approval.

## 9. Calls Claude made while checking this document

- The brand includes a wordmark ("Lynk Motion") next to the mark, shown in round 1 with each direction.
- Dark mode only for now. Video editors are dark so the footage stays the brightest thing on screen; a light mode can follow later.
- Screens are drawn for a 1440×900 laptop window and must still work at 1280×800.
- One mockup per key screen shows the English version, to check that both languages fit.

## 10. Left to the builder

- Exact sizes, spacing, radii and the colour scale, within section 7.
- The order of tools in stage 3 and which ones are visible by default, based on the existing app's features.
- Icon style, as long as icons are line icons that match the brand and have labels.
- How the motion test is built (CSS, SVG or canvas), as long as it plays in the browser and has a reduced-motion version.
