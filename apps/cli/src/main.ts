import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Command, Option } from 'commander';
import { parseTime, projectJsonSchema, referenceMarkdown, toTimecode } from '@lynkmotion/core';
import { closeRenderers, ProjectStore, type ExportOptions, type QualityLevel } from '@lynkmotion/engine';
import {
  applyOpsAction, contextAction, opsInputSource, cutoutAction, exportAction, formatOpError, frameAction, importAction,
  presetsAction, progressAction, providersAction, sheetAction, transcribeAction, validateAction, Workspace,
} from './actions.ts';
import { VERSION } from './version.ts';

const ws = new Workspace();

function print(json: boolean, value: unknown, human: () => string) {
  process.stdout.write(json ? JSON.stringify(value, null, 2) + '\n' : human() + '\n');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const program = new Command()
  .name('lynk')
  .description('Lynk Motion — video editing as data. Every edit is a JSON op; agents and people share the same engine.')
  .version(VERSION)
  .showHelpAfterError();

program.command('init')
  .description('Create a project folder')
  .argument('<dir>', 'project folder')
  .option('--name <name>', 'project name (default: folder name)')
  .option('--width <px>', 'width', (v) => Number(v), 1080)
  .option('--height <px>', 'height', (v) => Number(v), 1920)
  .option('--fps <fps>', 'frame rate', (v) => Number(v), 30)
  .option('--json', 'machine-readable output')
  .action(async (dir: string, o) => {
    const s = await ProjectStore.init(dir, { name: o.name, width: o.width, height: o.height, fps: o.fps });
    print(o.json, { dir: s.dir, project: s.project }, () => `Created ${s.project.name} (${o.width}×${o.height} @ ${o.fps} fps) in ${s.dir}\nNext: lynk import ${dir} <video>  ·  lynk context ${dir}`);
    await s.close();
  });

program.command('import')
  .description('Copy media into the project, probe and analyse it (silences, scenes, loudness, proxy, waveform)')
  .argument('<dir>', 'project folder')
  .argument('<files...>', 'video, audio or image files')
  .option('--no-analyze', 'skip analysis')
  .option('--no-faces', 'skip face detection (also LYNK_FACES=0)')
  .option('--link', 'reference the file in place instead of copying it')
  .option('--json', 'machine-readable output')
  .action(async (dir: string, files: string[], o) => {
    const store = await ws.open(dir);
    const assets = await importAction(store, files, { analyze: o.analyze, copy: !o.link, faces: o.faces === false ? false : undefined, source: 'cli' });
    print(o.json, assets, () => assets.map((a) => {
      const an = a.analysis;
      const facesNote = an?.faces !== undefined ? `, up to ${an.faces} face${an.faces === 1 ? '' : 's'}` : '';
      const warn = an?.warnings?.length ? `\n  ! ${an.warnings.join('\n  ! ')}` : '';
      return `${a.id}  ${a.kind}  ${a.name}  ${a.probe.width ? `${a.probe.width}×${a.probe.height} ` : ''}${a.probe.duration ? a.probe.duration.toFixed(2) + 's' : ''}${an ? `  · ${an.silences} silences, ${an.scenes} scene changes${facesNote}` : ''}${warn}`;
    }).join('\n'));
  });

program.command('analyze')
  .description('Re-run media analysis (silences, scenes, loudness, faces)')
  .argument('<dir>', 'project folder')
  .argument('[mediaId]', 'media id (default: all)')
  .option('--faces', 'only (re)run face detection')
  .option('--no-faces', 'skip face detection')
  .action(async (dir: string, mediaId: string | undefined, o) => {
    const store = await ws.open(dir);
    const ids = mediaId ? [mediaId] : store.project.media.map((m) => m.id);
    const faces = o.faces === true ? 'only' : o.faces === false ? false : undefined;
    for (const id of ids) {
      await store.analyze(id, { faces });
      // faces follow the rest of the analysis; the command reports them, as before
      await store.faces(id, { timeoutMs: Infinity });
      const a = store.analysis[id];
      const n = a.faces ? Math.max(0, ...a.faces.frames.map((f) => f.faces.length)) : undefined;
      console.log(`${id}: ${a.silences.length} silences, ${a.scenes.length} scene changes${a.loudness ? `, ${a.loudness.integrated.toFixed(1)} LUFS` : ''}${n !== undefined ? `, up to ${n} face${n === 1 ? '' : 's'}` : ''}`);
      for (const w of a.warnings ?? []) console.log(`  ! ${w}`);
    }
  });

program.command('transcribe')
  .description('Word-level transcript of a media asset (or "all"), or import SRT/VTT/JSON with --from')
  .argument('<dir>', 'project folder')
  .argument('<mediaId>', 'media id or "all"')
  .option('--provider <name>', 'whisper | openai | deepgram | elevenlabs (default: first available)')
  .option('--language <code>', 'language code, e.g. en, nl')
  .option('--model <name>', 'provider model')
  .option('--from <file>', 'import an existing .srt, .vtt or .json transcript')
  .option('--force', 'replace an existing transcript (hand corrections in it are lost)')
  .option('--json', 'machine-readable output')
  .action(async (dir: string, mediaId: string, o) => {
    const store = await ws.open(dir);
    const r = await transcribeAction(store, mediaId, { provider: o.provider, language: o.language, model: o.model, from: o.from, force: o.force, source: 'cli' });
    print(o.json, r, () => r.map((t) => t.skipped
      ? `${t.mediaId}: kept existing transcript (${t.words} words); use --force to replace it`
      : `${t.mediaId}: ${t.words} words (${t.provider}, ${t.language ?? '?'})\n  ${t.preview}…`).join('\n'));
  });

program.command('context')
  .description('Compact Markdown overview of the project for LLMs (ids, times, transcript, silences, presets)')
  .argument('<dir>', 'project folder')
  .option('--words', 'list every timeline word with id and time')
  .option('--no-catalogue', 'leave out presets/templates')
  .option('--from <time>', 'only the spoken text and silences from this time on (seconds or timecode)')
  .option('--to <time>', 'only the spoken text and silences before this time')
  .action(async (dir: string, o) => {
    const store = await ws.open(dir);
    const fps = store.project.settings.fps;
    const at = (t: string | undefined) => (t === undefined ? undefined : parseTime(t, fps));
    process.stdout.write(contextAction(store, { words: o.words, catalogue: o.catalogue, from: at(o.from), to: at(o.to) }) + '\n');
  });

program.command('project')
  .description('Print project.json')
  .argument('<dir>', 'project folder')
  .action(async (dir: string) => {
    const store = await ws.open(dir);
    process.stdout.write(JSON.stringify(store.project, null, 2) + '\n');
  });

program.command('ops')
  .description('Apply an atomic batch of ops (JSON argument, --file, or "-" for stdin)')
  .argument('<dir>', 'project folder')
  .argument('[ops]', 'JSON array of ops, or "-" to read stdin')
  .option('-f, --file <file>', 'read ops from a JSON file')
  .option('--source <name>', 'who made the edit (shown in history)', 'cli')
  .option('--json', 'machine-readable output')
  .action(async (dir: string, opsArg: string | undefined, o) => {
    const from = opsInputSource(opsArg, o.file, !!process.stdin.isTTY);
    if (from === 'usage') {
      process.stderr.write(`Usage: lynk ops <dir> '<json array of ops>'\n       lynk ops <dir> --file ops.json\n       lynk ops <dir> - < ops.json\nNo ops given.\n`);
      process.exitCode = 1;
      return;
    }
    const text = from === 'file' ? await readFile(o.file, 'utf8') : from === 'stdin' ? await readStdin() : opsArg!;
    const store = await ws.open(dir);
    const r = await applyOpsAction(store, text, o.source);
    if (!r.ok) {
      process.stderr.write(formatOpError(r.error) + '\n');
      if (o.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      process.exitCode = 1;
      return;
    }
    print(o.json, r, () => [
      `✓ applied (revision ${r.revision}, duration ${r.duration.toFixed(2)}s)`,
      r.created.length ? `  created: ${r.created.join(', ')}` : '',
      ...r.warnings.map((w) => `  warning: ${w}`),
    ].filter(Boolean).join('\n'));
  });

for (const kind of ['undo', 'redo'] as const) {
  program.command(kind)
    .description(kind === 'undo' ? 'Undo the last batch (shared with the studio and MCP)' : 'Redo the last undone batch')
    .argument('<dir>', 'project folder')
    .action(async (dir: string) => {
      const store = await ws.open(dir);
      const done = await store[kind]('cli');
      if (!done) {
        console.error(`Nothing to ${kind}.`);
        process.exitCode = 1;
        return;
      }
      console.log(`✓ ${kind === 'undo' ? 'undone' : 'redone'} (revision ${store.project.revision})`);
    });
}

program.command('progress')
  .description('Tell the person what you are about to do: announce your steps, then advance after each one')
  .argument('<dir>', 'project folder')
  .option('--steps <list>', 'your plan as step names separated by | (needed on the first call)')
  .requiredOption('--current <n>', '0-based index of the step you are on', (v) => Number(v))
  .option('--done', 'everything is finished')
  .option('--eta <seconds>', 'rough seconds left', (v) => Number(v))
  .action(async (dir: string, o) => {
    const store = await ws.open(dir);
    const steps = typeof o.steps === 'string' ? o.steps.split('|').map((x: string) => x.trim()).filter(Boolean) : undefined;
    try {
      const p = progressAction(store, { steps, current: o.current, done: o.done === true, etaSeconds: o.eta }, 'cli');
      process.stdout.write(JSON.stringify(p, null, 2) + '\n');
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 1;
    }
  });

program.command('frame')
  .description('Render one frame as PNG (what the export will look like)')
  .argument('<dir>', 'project folder')
  .argument('<time>', 'seconds, "1.5s", "00:00:01:15" or "m:ss"')
  .option('-o, --out <file>', 'output PNG (default: exports/frame-<time>.png)')
  .option('--width <px>', 'image width', (v) => Number(v))
  .action(async (dir: string, time: string, o) => {
    const store = await ws.open(dir);
    const png = await frameAction(store, time, o.width);
    const out = resolve(o.out ?? join(store.paths.exports, `frame-${time.replace(/[^\w.]+/g, '-')}.png`));
    await mkdir(resolve(out, '..'), { recursive: true });
    await writeFile(out, png);
    console.log(out);
  });

program.command('sheet')
  .description('Contact sheet: a grid of frames with timecodes, to review a whole edit at a glance')
  .argument('<dir>', 'project folder')
  .option('-o, --out <file>', 'output PNG (default: exports/contact-sheet.png)')
  .option('--times <list>', 'comma-separated times')
  .option('--count <n>', 'number of evenly spaced frames', (v) => Number(v), 12)
  .option('--columns <n>', 'columns', (v) => Number(v))
  .option('--cell-width <px>', 'cell width', (v) => Number(v))
  .action(async (dir: string, o) => {
    const store = await ws.open(dir);
    const png = await sheetAction(store, { times: o.times?.split(','), count: o.count, columns: o.columns, cellWidth: o.cellWidth });
    const out = resolve(o.out ?? join(store.paths.exports, 'contact-sheet.png'));
    await mkdir(resolve(out, '..'), { recursive: true });
    await writeFile(out, png);
    console.log(out);
  });

program.command('export')
  .description('Render and encode an H.264 MP4 tuned for a platform')
  .argument('<dir>', 'project folder')
  .addOption(new Option('--preset <name>', 'platform preset').default('tiktok'))
  .addOption(new Option('--quality <level>', 'small | balanced | high').choices(['small', 'balanced', 'high']).default('balanced'))
  .option('--target-size <MB>', 'two-pass encode to hit a file size', (v) => Number(v))
  .option('-o, --out <file>', 'output file (default: exports/<name>-<preset>-<time>.mp4)')
  .option('--range <a-b>', 'only export a time range, e.g. 0-10')
  .option('--no-normalize', 'skip loudness normalisation')
  .option('--workers <n>', 'parallel render pages', (v) => Number(v))
  .option('--json', 'machine-readable output')
  .action(async (dir: string, o) => {
    const store = await ws.open(dir);
    const opts: ExportOptions = { preset: o.preset, quality: o.quality as QualityLevel, targetSizeMB: o.targetSize, out: o.out ? resolve(o.out) : undefined, normalize: o.normalize, workers: o.workers };
    if (o.range) {
      const [a, b] = String(o.range).split('-').map(Number);
      opts.range = { start: a, end: b };
    }
    let last = '';
    const r = await exportAction(store, opts, (p) => {
      const line = `${p.stage} ${Math.round(p.progress * 100)}%`;
      if (line !== last && process.stderr.isTTY) process.stderr.write(`\r${line.padEnd(20)}`);
      last = line;
    });
    if (process.stderr.isTTY) process.stderr.write('\r'.padEnd(22) + '\r');
    print(o.json, r, () => [
      `✓ ${r.file}`,
      `  ${(r.size / 1048576).toFixed(2)} MB · ${r.width}×${r.height} @ ${r.fps} fps · ${toTimecode(r.duration, r.fps)} · ${r.bitrateKbps} kb/s (${r.preset})`,
      ...r.warnings.map((w) => `  warning: ${w}`),
    ].join('\n'));
  });

program.command('cutout')
  .description('Cut out the subject (person/product) of an image or video via an API; imports the result')
  .argument('<dir>', 'project folder')
  .argument('<mediaId>', 'media id')
  .option('--provider <name>', 'removebg (images) | replicate (video)')
  .option('--json', 'machine-readable output')
  .action(async (dir: string, mediaId: string, o) => {
    const store = await ws.open(dir);
    const r = await cutoutAction(store, mediaId, o.provider, 'cli');
    print(o.json, r, () => `✓ ${r.asset.id} ${r.asset.name}\n  ${r.hint}`);
  });

program.command('validate')
  .description('Check project.json against the schema and timeline rules')
  .argument('<dir>', 'project folder')
  .option('--json', 'machine-readable output')
  .action(async (dir: string, o) => {
    const r = await validateAction(dir);
    if (!r.ok) {
      process.stderr.write(r.errors.map((e) => `✗ ${e.path || '(root)'}: ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ''}`).join('\n') + '\n');
      if (o.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      process.exitCode = 1;
      return;
    }
    print(o.json, r, () => ['✓ project.json is valid', ...r.warnings.map((w) => `  warning: ${w}`)].join('\n'));
  });

program.command('reference')
  .description('Schema and ops reference (generated from the code)')
  .argument('[section]', 'project | clips | ops | presets')
  .option('--write <dir>', 'write docs/reference/*.md and project.schema.json')
  .action(async (section: string | undefined, o) => {
    if (o.write) {
      const dir = resolve(o.write);
      await mkdir(dir, { recursive: true });
      for (const s of ['project', 'clips', 'ops', 'presets'] as const) {
        await writeFile(join(dir, `${s}.md`), `<!-- Generated by \`lynk reference --write\`. Do not edit by hand. -->\n\n${referenceMarkdown(s)}\n`);
      }
      await writeFile(join(dir, 'project.schema.json'), JSON.stringify(projectJsonSchema(), null, 2) + '\n');
      console.log(`Wrote reference to ${dir}`);
      return;
    }
    if (section && !['project', 'clips', 'ops', 'presets'].includes(section)) throw new Error(`Unknown section "${section}". Options: project, clips, ops, presets.`);
    process.stdout.write(referenceMarkdown(section as 'project' | undefined) + '\n');
  });

program.command('presets')
  .description('Export platform presets and quality levels')
  .option('--json', 'machine-readable output')
  .action((o) => {
    const p = presetsAction();
    print(o.json, p, () => [
      'Platforms:',
      ...p.platforms.map((x) => `  ${x.id.padEnd(16)} ${x.label.padEnd(16)} ${x.aspects.join('/').padEnd(9)} ≤${x.maxLongSide}px ≤${x.maxFps}fps${x.targetSizeMB ? ` target ${x.targetSizeMB} MB` : ''} — ${x.notes}`),
      'Quality:',
      ...p.quality.map((q) => `  ${q.id.padEnd(9)} CRF ${q.crf}, max ${q.maxrateKbps / 1000} Mb/s at 1080p30`),
    ].join('\n'));
  });

program.command('providers')
  .description('Transcription and cut-out providers and whether they are configured')
  .option('--json', 'machine-readable output')
  .action(async (o) => {
    const p = await providersAction();
    print(o.json, p, () => [
      'Transcription:',
      ...p.transcription.map((x) => `  ${x.available ? '✓' : '·'} ${x.name.padEnd(11)} ${x.description} (needs ${x.requires})`),
      'Cut-out:',
      ...p.cutout.map((x) => `  ${x.available ? '✓' : '·'} ${x.name.padEnd(11)} ${x.description} (needs ${x.requires})`),
    ].join('\n'));
  });

program.command('studio')
  .description('Open the editor: local web studio with live sync')
  .argument('[dir]', 'project folder', '.')
  .option('--port <port>', 'port', (v) => Number(v), 4310)
  .option('--host <host>', 'host to bind', '127.0.0.1')
  .action(async (dir: string, o) => {
    if (!existsSync(join(resolve(dir), 'project.json'))) throw new Error(`No project.json in ${resolve(dir)}. Create one with \`lynk init ${dir}\`.`);
    const { defaultAgentConfig, startStudioServer } = await import('./server.ts');
    const { currentProjectFile } = await import('./current.ts');
    const entry = process.argv[1] ? resolve(process.argv[1]) : undefined;
    // `lynk mcp` without a folder (the Connect dialog's config) edits this project
    const srv = await startStudioServer({ dir, port: o.port, host: o.host, agentConfig: () => defaultAgentConfig(entry), currentProjectFile: currentProjectFile() });
    console.log(`Lynk Motion studio: ${srv.url}\nEditing ${resolve(dir)} — edits from the CLI/MCP appear live. Ctrl+C to stop.`);
    await new Promise<void>((r) => {
      process.once('SIGINT', r);
      process.once('SIGTERM', r);
    });
    await srv.close();
  });

program.command('mcp')
  .description('MCP server on stdio (for Claude and other agents)')
  .argument('[dir]', 'project folder for tools called without one (default: none; the agent asks which project and passes it)')
  .action(async (dir?: string) => {
    const { runMcpStdio } = await import('./mcp.ts');
    await runMcpStdio(dir);
  });

const KEEP_ALIVE = new Set(['studio', 'mcp']);

try {
  await program.parseAsync(process.argv);
} catch (e) {
  process.stderr.write(`✗ ${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  const cmd = process.argv[2];
  if (!KEEP_ALIVE.has(cmd)) {
    await ws.close();
    await closeRenderers();
  }
}
