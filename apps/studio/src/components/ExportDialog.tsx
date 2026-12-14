import { useEffect, useMemo, useState } from 'react';
import { projectDuration } from '@lynkmotion/core';
import { api } from '../lib/api.ts';
import { useStudio } from '../lib/store.ts';
import { useStrings } from '../strings/index.ts';
import { Icon } from './Icon.tsx';

type Presets = Awaited<ReturnType<typeof api.presets>>;

function aspectOf(w: number, h: number) {
  const g = (a: number, b: number): number => (b ? g(b, a % b) : a);
  const d = g(w, h);
  return `${w / d}:${h / d}`;
}

export function ExportDialog() {
  const s = useStrings(); const E = s.export;
  const project = useStudio((s) => s.project)!;
  const jobs = useStudio((s) => s.jobs);
  const [presets, setPresets] = useState<Presets | null>(null);
  const [preset, setPreset] = useState('tiktok');
  const [quality, setQuality] = useState('balanced');
  const [target, setTarget] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const job = jobId ? jobs[jobId] : null;
  const close = () => useStudio.setState({ exportOpen: false });
  const aspect = aspectOf(project.settings.width, project.settings.height);
  const duration = projectDuration(project);

  useEffect(() => { void api.presets().then(setPresets); }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const platform = useMemo(() => presets?.platforms.find((p) => p.id === preset), [presets, preset]);
  const start = async () => {
    setError(null);
    try {
      const j = await api.startExport({ preset, quality, targetSizeMB: target ? Number(target) : undefined });
      useStudio.setState({ jobs: { ...useStudio.getState().jobs, [j.id]: j } });
      setJobId(j.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && job?.status !== 'running') close(); }}>
      <div className="modal" role="dialog" aria-label={E.title} data-testid="export-dialog">
        <header><h2>{E.title}</h2><button className="icon-btn" onClick={close} aria-label={E.close}><Icon name="close" /></button></header>
        {!job && (
          <>
            <h4>{E.platform}</h4>
            <div className="platforms">
              {presets?.platforms.map((p) => {
                const fits = !p.aspects.length || p.aspects.includes(aspect);
                return (
                  <button key={p.id} className={`platform ${preset === p.id ? 'on' : ''} ${fits ? '' : 'mismatch'}`} onClick={() => setPreset(p.id)} data-testid={`platform-${p.id}`}
                    title={E.platformNotes[p.id] ?? p.notes}>
                    <span className="p-label">{E.platforms[p.id] ?? p.label}</span>
                    <span className="p-sub tabular">{p.aspects.join(' ') || E.anyAspect} · {p.maxFps}fps{p.targetSizeMB ? ` · ${p.targetSizeMB}MB` : ''}</span>
                  </button>
                );
              })}
            </div>
            {platform && <p className="hint">{E.platformNotes[platform.id] ?? platform.notes}{platform.aspects.length && !platform.aspects.includes(aspect) ? ` ${E.aspectWarning(aspect)}` : ''}</p>}
            <div className="export-row">
              <div>
                <h4>{E.quality}</h4>
                <div className="seg">
                  {(presets?.quality ?? []).map((q) => (
                    <button key={q.id} className={quality === q.id ? 'on' : ''} onClick={() => setQuality(q.id)} title={`${E.qualityHints[q.id] ? `${E.qualityHints[q.id]}. ` : ''}${E.crfHint(q.crf, q.maxrateKbps / 1000)}`}>{E.qualityOptions[q.id] ?? q.label}</button>
                  ))}
                </div>
              </div>
              <label className="target">
                <h4>{E.targetSize}</h4>
                <input value={target} placeholder={platform?.targetSizeMB ? String(platform.targetSizeMB) : E.noTarget} inputMode="decimal" onChange={(e) => setTarget(e.target.value.replace(/[^\d.]/g, ''))} onKeyDown={(e) => e.stopPropagation()} />
              </label>
            </div>
            <p className="hint tabular">H.264 High · yuv420p · BT.709 · AAC 48 kHz · −14 LUFS · faststart · {duration.toFixed(2)}s</p>
            {error && <p className="error">{error}</p>}
            <footer><button className="btn ghost" onClick={close}>{E.close}</button><button className="btn primary" onClick={() => void start()} disabled={duration <= 0} data-testid="export-start">{E.start}</button></footer>
          </>
        )}
        {job && (
          <div className="job" data-testid="export-job" data-status={job.status}>
            <div className="job-stage">{job.status === 'error' ? E.failed : E.stages[job.stage] ?? job.stage}</div>
            <div className="progress"><div style={{ width: `${Math.round(job.progress * 100)}%` }} /></div>
            {job.status === 'running' && <p className="hint tabular">{Math.round(job.progress * 100)}%</p>}
            {job.status === 'error' && <p className="error">{job.error}</p>}
            {job.status === 'done' && job.result && (
              <div className="result" data-testid="export-result">
                <div className="big tabular">{(job.result.size / 1048576).toFixed(2)} MB</div>
                <div className="tabular dim">{job.result.width}×{job.result.height} · {job.result.fps} fps · {job.result.duration.toFixed(2)}s · {job.result.bitrateKbps} kb/s</div>
                {job.result.warnings.map((w) => <p key={w} className="warn">{w}</p>)}
                <p className="tabular dim small">{job.result.file}</p>
              </div>
            )}
            <footer>
              {job.status !== 'running' && <button className="btn ghost" onClick={() => setJobId(null)}>{E.again}</button>}
              {job.status === 'done' && job.result && (
                <a className="btn primary" href={`/project-files/exports/${encodeURIComponent(job.result.file.split(/[\\/]/).pop()!)}`} download data-testid="export-download">{E.open}</a>
              )}
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
