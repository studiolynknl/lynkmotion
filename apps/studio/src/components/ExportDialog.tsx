import { useEffect, useRef, useState } from 'react';
import { projectDuration } from '@lynkmotion/core';
import { api } from '../lib/api.ts';
import { desktop } from '../lib/desktop.ts';
import { EXPORT_PLATFORMS, exportPlan, formatClock, formatMB, overallProgress, renderedFrames } from '../lib/exportPlan.ts';
import { useStudio } from '../lib/store.ts';
import { getLang, useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';
import { Dialog, DialogSection } from './ui/Dialog.tsx';
import { ExportOption } from './ui/ExportOption.tsx';
import { radioKey } from './ui/radio.ts';
import { SegmentedControl } from './ui/SegmentedControl.tsx';

type Presets = Awaited<ReturnType<typeof api.presets>>;

/** Presets never change while the studio runs: fetched once, then the dialog opens at once with focus on the choice. */
let presetCache: Presets | null = null;

function aspectOf(w: number, h: number) {
  const g = (a: number, b: number): number => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return `${w / d}:${h / d}`;
}

/** A still of her current frame, copied once from the viewer canvas. */
function FrameThumb({ source, width, aspect }: { source: HTMLCanvasElement | null; width: number; aspect: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const height = Math.round(width / aspect);
  useEffect(() => {
    const out = ref.current;
    const ctx = out?.getContext('2d');
    if (!out || !ctx || !source?.width) return;
    out.width = width * 2;
    out.height = height * 2;
    try { ctx.drawImage(source, 0, 0, out.width, out.height); } catch { /* nothing drawn yet */ }
  }, [source, width, height]);
  return <canvas ref={ref} className="ui-export-thumb" style={{ width, height }} aria-hidden />;
}

/** Folder of an exported file, as its last two names ("Mijn tuin › exports"). */
function folderOf(file: string) {
  const parts = file.split(/[\\/]/).filter(Boolean);
  return parts.slice(-3, -1).join(' › ');
}

/**
 * Screens 07 to 09: choose the platform and quality, follow the export, then open or download the file.
 * The job lives on the server; the dialog follows it through the store, so it can close and reopen
 * during an export. The engine cannot cancel an export, so there is no Stoppen.
 */
export function ExportDialog({ frame = null }: { frame?: HTMLCanvasElement | null }) {
  const s = useStrings(); const E = s.export;
  const project = useStudio((x) => x.project)!;
  const jobs = useStudio((x) => x.jobs);
  const jobId = useStudio((x) => x.exportJob);
  const [presets, setPresets] = useState<Presets | null>(presetCache);
  const { preset, quality } = useStudio((x) => x.exportChoice);
  const choose = (c: Partial<{ preset: string; quality: string }>) => useStudio.setState({ exportChoice: { ...useStudio.getState().exportChoice, ...c } });
  const setPreset = (id: string) => choose({ preset: id });
  const setQuality = (id: string) => choose({ quality: id });
  const [target, setTarget] = useState('');
  const [error, setError] = useState<string | null>(null);
  const job = jobId ? jobs[jobId] ?? null : null;
  const close = () => useStudio.setState({ exportOpen: false });
  const setJob = (id: string | null) => useStudio.setState({ exportJob: id });
  const { width: W, height: H } = project.settings;
  const aspect = aspectOf(W, H);
  const duration = projectDuration(project);

  useEffect(() => {
    if (presetCache) return;
    let live = true;
    api.presets().then((p) => { presetCache = p; if (live) setPresets(p); }, (e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, []);

  const platforms = EXPORT_PLATFORMS.map((id) => presets?.platforms.find((p) => p.id === id)).filter((p) => !!p);
  const platform = platforms.find((p) => p.id === preset);
  const q = presets?.quality.find((x) => x.id === quality);
  const targetMB = preset === 'custom' && target ? Number(target) : undefined;
  const plan = platform && q ? exportPlan(project.settings, platform, q, duration, targetMB) : null;
  const platformName = E.platforms[preset] ?? platform?.label ?? preset;
  const lang = getLang();

  const meta = (p: Presets['platforms'][number]) => {
    if (p.id === 'custom') return E.customSubtitle;
    const a = p.aspects[0] ?? aspect;
    return p.targetSizeMB ? `${a} · ${E.whatsappLimit}` : a;
  };

  const start = async () => {
    setError(null);
    try {
      const j = await api.startExport({ preset, quality, targetSizeMB: targetMB });
      useStudio.setState({ jobs: { ...useStudio.getState().jobs, [j.id]: j } });
      setJob(j.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (job && job.status === 'done' && job.result) {
    const r = job.result;
    const name = r.file.split(/[\\/]/).pop()!;
    const href = `/project-files/exports/${encodeURIComponent(name)}`;
    const inApp = desktop.canShowInFolder();
    return (
      <Dialog
        key="done" title={E.doneTitle} subtitle={E.doneSubtitle(E.platforms[r.preset] ?? platformName)} onClose={close} width={600} testId="export-dialog"
        actions={(
          <>
            <button type="button" className="btn" onClick={() => setJob(null)} data-testid="export-again">{E.another}</button>
            {inApp
              ? <button type="button" className="btn primary" onClick={() => void desktop.showItemInFolder(r.file)} data-testid="export-open-folder"><Icon name="folder" size={18} />{E.openFolder}</button>
              : <a className="btn primary" href={href} download data-testid="export-download"><Icon name="export" size={18} />{E.download}</a>}
          </>
        )}
      >
        <div className="ui-export-job" data-testid="export-result">
          <FrameThumb source={frame} width={140} aspect={W / H} />
          <div className="ui-export-job-text is-done">
            <span className="t-body-sm ui-export-saved"><Icon name="check" size={18} />{E.saved}</span>
            <div className="ui-export-file">{name}</div>
            <div className="t-body-sm ui-export-dim tabular">{`${formatMB(r.size / 1048576, lang)} MB · ${formatClock(r.duration)} · ${r.width}×${r.height}`}</div>
            <div className="t-body-sm ui-export-dim">{folderOf(r.file)}</div>
            {r.warnings.map((w) => <p key={w} className="t-body-sm ui-export-warn">{w}</p>)}
          </div>
        </div>
      </Dialog>
    );
  }

  if (job) {
    const pct = Math.round(overallProgress(job) * 100);
    const total = plan?.frames ?? Math.max(1, Math.round(duration * project.settings.fps));
    const frames = renderedFrames(job, total);
    const failed = job.status === 'error';
    return (
      <Dialog
        key="busy" title={failed ? E.failed : E.busyTitle} subtitle={failed ? undefined : E.busySubtitle(platformName)} onClose={close} width={600} testId="export-dialog"
        actions={failed
          ? <button type="button" className="btn primary" onClick={() => setJob(null)} data-testid="export-again">{E.again}</button>
          : <button type="button" className="btn" onClick={close}>{E.close}</button>}
      >
        <div className="ui-export-job" data-testid="export-job" data-status={job.status}>
          <FrameThumb source={frame} width={120} aspect={W / H} />
          <div className="ui-export-job-text">
            <div className="t-heading">{`${project.name} · ${platformName}`}</div>
            <div className="ui-progress" role="progressbar" aria-label={E.busyTitle} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} data-testid="export-progress">
              <div style={{ width: `${pct}%` }} />
            </div>
            <div className="t-body-sm ui-export-row">
              <span>{frames !== null ? E.frames(frames, total) : E.stages[job.stage] ?? job.stage}</span>
              <span>{`${pct}%`}</span>
            </div>
            {failed
              ? <p className="t-body-sm ui-export-error" role="alert">{job.error}</p>
              : <div className="t-body-sm ui-export-dim">{E.keepWatching}</div>}
          </div>
        </div>
      </Dialog>
    );
  }

  // Until the presets are in (a few milliseconds, once), so focus lands on the chosen platform.
  if (!presets && !error) return null;

  return (
    <Dialog
      key="choose" title={E.title} subtitle={E.subtitle} onClose={close} testId="export-dialog"
      actions={(
        <>
          <button type="button" className="btn" onClick={close}>{E.cancel}</button>
          <button type="button" className="btn primary" onClick={() => void start()} disabled={duration <= 0 || !plan} data-testid="export-start"><Icon name="export" size={18} />{E.start}</button>
        </>
      )}
    >
      <DialogSection title={E.where} id="export-where">
        <div className="ui-export-grid" role="radiogroup" aria-labelledby="export-where">
          {platforms.map((p, i) => {
            const fits = !p.aspects.length || p.aspects.includes(aspect);
            return (
              <ExportOption
                key={p.id} name={E.platforms[p.id] ?? p.label} meta={meta(p)} checked={preset === p.id} autoFocus
                onSelect={() => setPreset(p.id)} onKeyDown={(e) => radioKey(e, i, platforms.length, (n) => setPreset(platforms[n].id))}
                title={`${E.platformNotes[p.id] ?? p.notes}${fits ? '' : ` ${E.aspectWarning(aspect)}`}`} testId={`platform-${p.id}`}
              />
            );
          })}
        </div>
        {platform && platform.aspects.length > 0 && !platform.aspects.includes(aspect) && <p className="t-body-sm ui-export-warn">{E.aspectWarning(aspect)}</p>}
      </DialogSection>
      <DialogSection title={E.quality} id="export-quality">
        <SegmentedControl
          labelledBy="export-quality" tall fill value={quality} onChange={setQuality}
          options={(presets?.quality ?? []).map((x) => ({ value: x.id, label: E.qualityOptions[x.id] ?? x.label, hint: E.qualityHints[x.id], testId: `quality-${x.id}` }))}
        />
      </DialogSection>
      {preset === 'custom' && (
        <label className="ui-target">
          <span className="t-label">{E.targetSize}</span>
          <input value={target} placeholder={E.noTarget} inputMode="decimal" onChange={(e) => setTarget(e.target.value.replace(/[^\d.]/g, ''))} data-testid="export-target" />
        </label>
      )}
      {plan && (
        <div className="ui-dialog-info t-body-sm">
          <span data-testid="export-info">{`${plan.width}×${plan.height} · ${plan.fps} fps · ${formatClock(duration)}`}</span>
          <span data-testid="export-estimate">{E.estimate(formatMB(plan.mb, lang, 0))}</span>
        </div>
      )}
      {error && <p className="t-body-sm ui-export-error" role="alert">{error}</p>}
    </Dialog>
  );
}
