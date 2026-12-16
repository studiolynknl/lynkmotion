# Contributing

Thanks for helping with Lynk Motion. This file covers setup, how the code is organised, and what a change needs before it can be merged. Agents working on the code should also read [AGENTS.md](AGENTS.md).

## Setup

You need Node.js 22+, pnpm 10 and FFmpeg 6+ with libx264 (see the README).

```bash
pnpm install
pnpm setup:browser   # Chromium for rendering, matched to the playwright-core version
pnpm build           # the studio bundle; export rendering and the server tests use it
pnpm test
pnpm typecheck
```

While working on the UI, run the studio server and the Vite dev server side by side:

```bash
pnpm lynk studio path/to/project --port 4310
pnpm dev
```

The dev server proxies `/api`, `/ws` and project files to port 4310. Rebuild with `pnpm build` before running the tests, because the export tests render through the built bundle.

## How the code is organised

- `packages/core`: schema (zod), ops, captions, transcript mapping, the LLM context and the generated reference. Pure TypeScript, no Node or DOM APIs, so it runs anywhere.
- `packages/renderer`: `evaluateFrame` turns a project and a time into render nodes; `Compositor` draws them with Canvas2D and Three.js. The studio preview and the export use this same code, which is how they stay identical.
- `packages/engine`: the Node side. Project store (atomic writes, file lock, history, shared undo), FFmpeg wrappers, media analysis, transcription and cut-out providers, the frame server and the export pipeline.
- `apps/cli`: the CLI, the studio HTTP/WebSocket server and the MCP server. All three call the actions in `src/actions.ts`.
- `apps/studio`: the React editor, plus `render.html`, the page headless Chromium uses to draw export frames.
- `apps/desktop`: the Windows app. Electron main process, welcome screen, bundled tools, installer and updater. How to run, package and release it is in [docs/desktop.md](docs/desktop.md).

The design document is [docs/superpowers/specs/2026-12-14-lynk-motion-design.md](docs/superpowers/specs/2026-12-14-lynk-motion-design.md).

## What a change needs

- **A test that failed first.** Write the test, watch it fail for the right reason, then make it pass. Core logic gets unit tests; anything that renders or encodes gets a test that renders or encodes real frames with FFmpeg's test sources. UI behaviour is covered by `apps/cli/test/studio.e2e.test.ts`, which drives the real studio in Chromium.
- **A green suite and typecheck:** `pnpm test` and `pnpm typecheck`.
- **Agent-friendly errors.** Anything an agent can get wrong must fail with a `code`, a `path` where it helps, and a `hint` that says how to fix it. Never accept bad input silently.
- **Regenerated reference** after changing the schema, an op or a preset: `pnpm docs:reference`. The docs test fails if `docs/reference` is out of date, if README misses a CLI command or if AGENTS.md misses an MCP tool.
- **Strings in one place.** UI text goes in `apps/studio/src/strings.ts`.
- **Preview equals export.** Rendering changes go in `packages/renderer`, not in the studio or the export path, and must be deterministic: a frame may depend only on the project, the media and the time.
- **Permissive licences only.** New dependencies must be MIT, BSD, Apache-2.0, ISC or similar. FFmpeg stays an external program.

### Adding an op

1. Define its fields in `packages/core/src/ops/schema.ts` with a `.describe()` text; that text ends up in the reference.
2. Implement it in `packages/core/src/ops/apply.ts`. Use `fail(code, message, hint, path)` for errors.
3. Test it in `packages/core/test/ops.test.ts`, including the failure cases.
4. Run `pnpm docs:reference`. If agents should know when to use it, add an example to [docs/agents/editing-playbook.md](docs/agents/editing-playbook.md).

### Adding a preset, template or 3D scene

Animation, text and caption presets live in `packages/core/src/presets.ts`, templates in `packages/core/src/ops/templates.ts`, and built-in scenes in `packages/renderer/src/scenes/` (with a catalogue entry in `presets.ts`). A scene must be a pure function of clip time: no `Date`, no unseeded `Math.random`.

## Commits and pull requests

Keep commits focused and write messages that say what changed and why. Open pull requests against `main`. CI runs the typecheck and the full test suite on Ubuntu and Windows with FFmpeg and Chromium. It runs the files with timing bounds and the heaviest ones (listed in `vitest.config.ts`) in a step of their own, one at a time; `LYNK_TEST_GROUP=parallel pnpm test` and then `LYNK_TEST_GROUP=serial pnpm test` do the same locally.

By contributing you agree that your work is released under the [MIT licence](LICENSE).
