# Lynk Motion round 3: AI in the app

Status: designs approved by Lars (Creative Director) on 15 Dec 2026, including the chat placement (variant A, section 4).

This builds on `2026-12-14-lynk-motion-brand-ui-design.md` and its plan. Everything in round 2 still holds unless it is changed here.

## 1. Intent

Lars's mother makes social videos. Until now an outside AI app (Claude Desktop through MCP) did the editing. In round 3 the AI moves into Lynk Motion:
- She types what she wants.
- She watches the AI edit live.
- She takes over for the finishing touches.

She never leaves the app, and she never sets up a connector.

## 2. Where the designs are

- **Round 3 screens.** `docs/design/round-3/*.png` at 1440×900. The `.dc.html` files next to them are the canvas sources; they render only inside the design canvas, so treat the PNGs as the reference.
  - `R3-00-Overzicht.png`: summary of the changes (Dutch).
  - `R3-01-Instellingen-start.png`: Settings opened from the start screen, AI tab.
  - `R3-02-Wat-wil-je-maken.png`: the new first screen of a project, replacing "Klaar voor Claude".
  - `R3-03-Claude-bewerkt.png`: the AI working, with its steps shown in the chat.
  - `R3-05A-Bewerken-chat-links.png`: the editor with the chat (chosen). `R3-05B-Bewerken-chat-rechts.png` is the variant that was not chosen; keep it for reference only.
  - `R3-07-Exporteren.png`: the export dialog with nine platforms.
- **Design system.** `design/lynk-motion/`.
  - `tokens.json` (also generated to `apps/studio/src/theme/tokens.css`).
  - `README.md` with the brand rules.
  - `components/*/README.md` and `preview.html` for each component.
  - `design-system.json`, plus the fonts, logos and icons.
- **The app as built in round 2.** `docs/screenshots/`, with the differences from the canvas listed in `VERSCHILLEN.md`.

## 3. Decisions (Lars, 15 Dec 2026)

### 3.1 AI chat built into the app

**Chat.** Lynk Motion gets its own chat with an AI model. The model edits the project with the same operations the MCP server exposes (apply_ops, get_context, render frames and so on). The edits show up live, exactly like agent edits do today.

**Providers.** There are two:
- Claude, through the Anthropic API.
- ChatGPT, through the OpenAI API.

She picks one in Settings, AI tab.

**Authentication.** Only an API key, which Lars enters once. Do not build a claude.ai or ChatGPT account login: Anthropic does not allow third-party apps to offer claude.ai login or to route requests through Pro or Max plan credentials. Usage is paid per call to the provider, and Settings says so in plain words.

**Where the key lives.**
- The key stays on the machine. In the desktop app, store it with Electron `safeStorage` (OS keychain), never in `localStorage`.
- In browser mode (`lynk studio`) the Node server holds the key, and the page never sees it.
- The model calls run in the server or main process, not in the page.

**Agent loop.** The loop runs server-side.
- It reports progress through the existing progress channel (`report_progress` semantics: a plan with steps, then the current step, then done). The stage model (`deriveStage`) and the handover therefore keep working unchanged.
- Agent edits are tagged with their own source, for example `assistant`, so they count as agent activity and never as `studio`.

**Undo.** Every AI reply that changed the project shows an "Ongedaan maken" button in the chat. It undoes that reply's edits as one step.

**Stopping.** While the AI works, the composer is disabled and shows a stop button. Stopping ends the agent loop and keeps the edits made so far.

**Errors to handle, in plain Dutch and English:**
- No key set: the chat points to Settings.
- A wrong key.
- Rate limit or no credit.
- Network failure.

**Copy.** All copy exists in Dutch (default) and English. The chat shows the provider's name ("Claude" or "ChatGPT") as the speaker.

### 3.2 Journey (A to Z) with the chat

1. **Screen R3-02, "Wat wil je maken?"** This replaces "Klaar voor Claude".
   - Her footage sits on the left, as a drop zone and a file list.
   - On the right is a composer with a placeholder and suggestion chips.
   - "Beginnen" is the single lime primary action. "Zelf beginnen" skips to the editor.
2. **Screen R3-03, the working stage.** The video sits beside the chat.
   - The AI's plan appears inside its message as the progress card: the lime bar and the step list.
   - The status line says "Claude is bezig".
   - "Toch zelf bewerken" stays as a quiet link.
3. **Handover.** Same as round 2: the editor panels animate in, and reduced motion gives fades only.
4. **Editing (R3-05).** The chat stays available. She can keep asking for changes, and each change can be undone from the chat.

### 3.3 External AI apps stay possible

Settings, AI tab, has "Andere AI-app koppelen" for advanced use. It opens the existing Connect dialog (MCP config).

When `lynk mcp` gets no project folder, the agent must ask the person which project to edit before editing. Lars decided "eerst vragen", which replaces the round-2 fix that silently used the open project. Concretely:
- MCP tools called without a folder refuse to edit.
- They return the open project's name and folder, so the agent can ask "Zal ik Mijn tuin bewerken?" and then pass the folder explicitly.
- Add this to the MCP instructions.

### 3.4 Settings on the start screen

The start screen gets a Settings button at the top right. It opens the same Settings dialog as inside a project, with two tabs:
- **Algemeen:** taal, Rustige beweging, veilige zones, automatisch bijwerken.
- **AI-assistent:** provider cards for Claude and ChatGPT, the key field (masked, with a "Wijzigen" button and a "Werkt. Bewaard op deze computer." status), the cost note with a "Waar vind ik mijn sleutel?" link, and "Andere AI-app koppelen".

The settings apply to all projects (desktop `settings.json`; the key goes through `safeStorage`).

### 3.5 Export platforms

The export dialog shows nine cards in a 3 × 3 grid, in this order:
1. TikTok
2. Instagram Reels
3. YouTube Shorts
4. Instagram feed
5. YouTube (16:9 liggend)
6. LinkedIn (1:1 of 4:5)
7. X (16:9 of 1:1)
8. WhatsApp
9. Eigen instelling

"Meta" means Instagram, which is already in the list. The engine presets for youtube, linkedin and x already exist.

### 3.6 Inspector height

The inspector ends level with the bottom of the video, as on the canvas. It is centred vertically next to the video, at the same height, and scrolls inside when its content is longer.

### 3.7 Accessibility over the canvas (confirmed)

- The lighter hint text on a chosen export card or quality option stays (AA contrast).
- Track buttons stay 32 px.

## 4. Chat placement in the editor (decided: A)

Lars chose variant A (`R3-05A`):
- **Placement.** The chat is its own glass panel, about 360 px wide, between the tool rail and the video.
- **Tool rail.** "Claude" (chat icon) becomes the first item of the rail, above Media, with a thin divider under it. The label follows the chosen provider, so it reads "ChatGPT" when that is selected. Clicking it shows or hides the chat panel.
- **Closing.** The panel has a close button. When it is closed, the video takes the space back.
- **Inspector.** It stays on the right, at the short height of section 3.6.
- **Narrow windows.** At 1280 × 800, and in 4:5 projects, the chat panel may narrow to 320 px. When it does not fit next to an open inspector, the chat overlays the stage as a floating glass panel rather than squeezing the video below a usable size. Keep the Review Focus rule: video, rail, inspector and timeline fit without clipping.
- **Variant B is not built.**

## 5. Constraints (unchanged from round 2)

- Tokens only.
- Lime only for the one primary action per screen, progress, selection outlines and the logo. In the editor, Exporteren stays the primary action, so the chat's send button is white, not lime.
- Inter for the interface; no monospace; `tabular-nums` for numbers that change.
- WCAG 2.2 AA, 32 px minimum targets, and focus rings.
- Reduced motion gives fades of 300 ms or less.
- Dutch and English for all copy; no em dashes.
- Everything works in the plain browser.

## 6. Left to the builder

- The model choice per provider, with sensible current defaults that can be changed in code.
- The system prompt for the in-app agent. Base it on the MCP instructions: plan with steps, report progress, act on "Notes from the person", keep text inside the safe zones.
- Token and cost limits per request.
- How the conversation is stored per project, for example `.cache/chat.json`.
