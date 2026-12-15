import { useRef, useState } from 'react';
import { useStudio } from '../../lib/store.ts';
import { draggingFiles, MEDIA_ACCEPT, useMediaUpload } from '../../lib/upload.ts';
import { useStrings } from '../../strings/index.ts';
import { LynkMark } from '../brand/LynkMark.tsx';
import { Icon } from '../Icon.tsx';
import './stage.css';

/**
 * Screen 02, "Klaar voor Claude": an empty project. A drop zone for her footage (the same import as the
 * Media panel; files dropped anywhere on the screen count), three steps, "Claude koppelen" and
 * "Zelf beginnen", which opens the editor.
 */
export function WaitingScreen({ onConnect }: { onConnect?: () => void }) {
  const s = useStrings();
  const w = s.stage.waiting;
  const skipToEditor = useStudio((x) => x.skipToEditor);
  const mediaCount = useStudio((x) => x.project?.media.length ?? 0);
  const upload = useMediaUpload();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const steps = [[w.step1Title, w.step1Body], [w.step2Title, w.step2Body], [w.step3Title, w.step3Body]] as const;
  return (
    <main
      className="waiting" data-testid="waiting-screen"
      onDragOver={(e) => { if (draggingFiles(e)) { e.preventDefault(); setOver(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setOver(false); void upload(e.dataTransfer.files); } }}
    >
      <div className="waiting-grid">
        <div className={`drop-zone ${over ? 'is-over' : ''}`} data-testid="drop-zone">
          <span className="drop-icon" aria-hidden><Icon name="upload" size={26} /></span>
          <div className="t-heading">{w.drop}</div>
          <div className="t-label drop-types">{w.dropTypes}</div>
          <button type="button" className="btn small" onClick={() => input.current?.click()}>{w.choose}</button>
          <input
            ref={input} type="file" multiple hidden accept={MEDIA_ACCEPT} data-testid="waiting-file-input"
            onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ''; }}
          />
          <div className="t-label drop-added" role="status">{mediaCount > 0 ? w.added(mediaCount) : ''}</div>
        </div>
        <div className="waiting-text">
          <div className="waiting-intro">
            <LynkMark size={36} decorative />
            <h1 className="t-title-lg">{w.title}</h1>
            <p className="t-body">{w.body}</p>
          </div>
          <ol className="waiting-steps glass">
            {steps.map(([title, body], i) => (
              <li key={i}>
                <span className="waiting-step-n" aria-hidden>{i + 1}</span>
                <div>
                  <div className="waiting-step-title">{title}</div>
                  <div className="t-body-sm waiting-step-body">{body}</div>
                </div>
              </li>
            ))}
          </ol>
          <div className="waiting-actions">
            <button type="button" className="btn primary" onClick={onConnect} data-testid="connect-claude">{w.connect}</button>
            <button type="button" className="btn ghost" onClick={skipToEditor} data-testid="start-myself">{w.selfStart}</button>
          </div>
        </div>
      </div>
    </main>
  );
}
