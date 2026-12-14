# Examples

| file | what it shows |
|---|---|
| [build-a-reel.sh](build-a-reel.sh) | The whole CLI loop on your own video: init, import, transcribe, cut silences, captions, graphics, contact sheet, export. |
| [ops/01-tighten-and-caption.json](ops/01-tighten-and-caption.json) | An op batch that removes silences and generates word-pop captions. Works on any project with a transcribed video on the timeline. |
| [ops/02-graphics.json](ops/02-graphics.json) | Templates: a progress bar over the whole video and a "Follow for more" call to action at 3 s, plus a marker. |
| [scenes/spinning-badge.js](scenes/spinning-badge.js) | A custom Three.js scene. Copy it into a project's `scenes/` folder and add a `three` clip that points at it. |

Apply an op batch to a project:

```bash
lynk ops my-reel --file examples/ops/01-tighten-and-caption.json
```

The op batches and the scene are run by the test suite (`apps/cli/test/docs.test.ts`), so they stay in step with the code.
