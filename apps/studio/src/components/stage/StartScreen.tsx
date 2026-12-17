import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { toClock, type MediaAsset } from '@lynkmotion/core';
import { api } from '../../lib/api.ts';
import { assistant, startProblem, type AssistantView } from '../../lib/assistant.ts';
import { useStudio } from '../../lib/store.ts';
import { draggingFiles, MEDIA_ACCEPT, useMediaUpload } from '../../lib/upload.ts';
import { getLang, useStrings } from '../../strings/index.ts';
import { LynkMark } from '../brand/LynkMark.tsx';
import { Composer } from '../chat/Composer.tsx';
import { Icon } from '../Icon.tsx';
import { Backdrop, FRAME_EVENT } from '../shell/Backdrop.tsx';
import './stage.css';

const NO_MEDIA: MediaAsset[] = [];
/** The thumbnail in the file list, as R3-02 draws it. */
const THUMB = { w: 36, h: 52 };

/**
 * The chosen provider and how its key does, asked when the screen opens and again each time Settings
 * closes (she may have added a key or chosen the other provider there). Null until the first answer.
 */
function useAssistantView(): [AssistantView | null, (v: AssistantView) => void] {
  const [view, setView] = useState<AssistantView | null>(null);
  const settingsOpen = useStudio((x) => x.dialog === 'settings');
  useEffect(() => {
    if (settingsOpen) return;
    let live = true;
    void assistant.get().then((r) => { if (live && r.ok) setView(r.info); });
    return () => { live = false; };
  }, [settingsOpen]);
  return [view, setView];
}

/** Where the studio serves a project file (an image's own pixels). */
const fileUrl = (m: MediaAsset) => `/project-files/${m.path.split('/').map(encodeURIComponent).join('/')}`;

/** A video's middle frame from its filmstrip, once analysed; an image itself; otherwise its kind's icon. */
function Thumb({ m }: { m: MediaAsset }) {
  const ready = useStudio((x) => !!x.analysis[m.id] && !x.analyzing.includes(m.id));
  const [strip, setStrip] = useState<{ count: number; tileWidth: number; tileHeight: number } | null>(null);
  useEffect(() => {
    if (m.kind !== 'video' || !ready) return;
    let live = true;
    void api.filmstrip(m.id).then((meta) => { if (live) setStrip(meta); }, () => undefined);
    return () => { live = false; };
  }, [m.id, m.kind, ready]);
  let style: CSSProperties | undefined;
  if (m.kind === 'image') style = { backgroundImage: `url(${fileUrl(m)})`, backgroundSize: 'cover', backgroundPosition: 'center' };
  else if (strip && strip.tileWidth > 0 && strip.tileHeight > 0) {
    // cover the thumbnail with one tile of the strip, centred
    const aspect = strip.tileWidth / strip.tileHeight;
    const h = Math.max(THUMB.h, THUMB.w / aspect);
    const w = h * aspect;
    const tile = Math.floor(strip.count / 2);
    style = {
      backgroundImage: `url(/cache/filmstrips/${m.id}.jpg)`,
      backgroundSize: `${strip.count * w}px ${h}px`,
      backgroundPosition: `${-(tile * w) - (w - THUMB.w) / 2}px ${-(h - THUMB.h) / 2}px`,
    };
  }
  return (
    <span className="start-file-thumb" style={style} aria-hidden>
      {!style && <Icon name={m.kind === 'audio' ? 'music' : 'media'} size={18} />}
    </span>
  );
}

/**
 * One frame of her first footage that has one, drawn into a small canvas for the Backdrop: a video's
 * middle filmstrip tile once it is analysed, or an image itself. Null until it is drawn (and while she
 * has no footage), so the backdrop stays plain `bg-000`. Dispatches FRAME_EVENT each time it draws.
 */
function useFootageFrame(): HTMLCanvasElement | null {
  const media = useStudio((x) => x.project?.media ?? NO_MEDIA);
  const analysed = useStudio((x) => x.analysis);
  const analyzing = useStudio((x) => x.analyzing);
  const first = media.find((m) => m.kind === 'image' || (m.kind === 'video' && !!analysed[m.id] && !analyzing.includes(m.id)));
  const [canvas] = useState(() => document.createElement('canvas'));
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    if (!first) { setDrawn(false); return; }
    let live = true;
    const draw = (img: HTMLImageElement, sx: number, sy: number, sw: number, sh: number) => {
      if (!live || sw <= 0 || sh <= 0) return;
      // small: the backdrop copies it into 64 px and blurs it
      const scale = Math.min(1, 160 / sw);
      canvas.width = Math.max(1, Math.round(sw * scale));
      canvas.height = Math.max(1, Math.round(sh * scale));
      canvas.getContext('2d')?.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      setDrawn(true);
      canvas.dispatchEvent(new Event(FRAME_EVENT));
    };
    const load = (src: string, then: (img: HTMLImageElement) => void) => {
      const img = new Image();
      img.onload = () => then(img);
      img.src = src;
    };
    if (first.kind === 'image') load(fileUrl(first), (img) => draw(img, 0, 0, img.naturalWidth, img.naturalHeight));
    else {
      void api.filmstrip(first.id).then((strip) => {
        if (!live || !strip || strip.count < 1) return;
        const tile = Math.floor(strip.count / 2);
        load(`/cache/filmstrips/${first.id}.jpg`, (img) => draw(img, tile * strip.tileWidth, 0, strip.tileWidth, strip.tileHeight));
      }, () => undefined);
    }
    return () => { live = false; };
  }, [canvas, first?.id, first?.kind, first?.path]);
  return drawn ? canvas : null;
}

/** R3-02's background: her footage blurred behind the screen once she has added some, plain before. */
export function StartBackdrop() {
  return <Backdrop source={useFootageFrame()} />;
}

/**
 * Screen R3-02, "Wat wil je maken?": the first screen of an empty project. Her footage on the left (a drop
 * zone and the file list, the same import as the Media panel; files dropped anywhere on the screen
 * count), and on the right what she wants: the composer with Beginnen, the screen's one lime action,
 * suggestions that fill the composer, and "Zelf beginnen", which opens the editor.
 *
 * Beginnen sends her words to the in-app assistant, whose reply moves the studio to the working stage.
 * Without a key that works it opens Settings on the AI tab, saying why; when the key is fine but the
 * provider cannot be reached now (offline, rate-limited, overloaded) it says so under the composer. Her
 * words stay either way.
 */
export function StartScreen() {
  const s = useStrings();
  const w = s.stage.start;
  const skipToEditor = useStudio((x) => x.skipToEditor);
  const sendChat = useStudio((x) => x.sendChat);
  const media = useStudio((x) => x.project?.media ?? NO_MEDIA);
  const upload = useMediaUpload();
  const input = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const live = useRef(true);
  const [over, setOver] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<'busy' | 'tooLong' | 'failed' | 'rate-limited' | 'overloaded' | 'offline' | 'blocked' | null>(null);
  const [view, setView] = useAssistantView();
  const provider = view?.provider ?? 'claude';
  const name = s.settings.providers[provider].name;

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  /** A suggestion fills an empty composer, or is added to what she wrote; it never sends. */
  const suggest = (chip: string) => {
    const now = text.trimEnd();
    const next = !now ? chip : `${now}${/[.!?]$/.test(now) ? '' : '.'} ${chip}`;
    setText(next);
    setProblem(null);
    field.current?.focus();
    // the caret after the new words, once they are in the field
    requestAnimationFrame(() => field.current?.setSelectionRange(next.length, next.length));
  };

  const begin = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    setProblem(null);
    // asked again, and a refused key checked again: she may have fixed it since the screen opened
    const r = await assistant.get({ fresh: true });
    if (!live.current) return;
    if (!r.ok) {
      // the backend did not answer: nothing about her key, so no Settings
      setSending(false);
      setProblem('failed');
      return;
    }
    setView(r.info);
    const blocked = startProblem(r.info.status);
    if (blocked) {
      setSending(false);
      // only a key she has to change opens Settings; the rest is said under the composer
      if ('say' in blocked) setProblem(blocked.say);
      else useStudio.setState({ dialog: 'settings', exportOpen: false, settingsReason: { kind: blocked.settings, provider: r.info.provider } });
      return;
    }
    const sent = await sendChat(message, getLang());
    if (!live.current) return;
    setSending(false);
    if (sent.ok) setText('');
    else setProblem(sent.code === 'BUSY' ? 'busy' : sent.code === 'TOO_LONG' ? 'tooLong' : 'failed');
  };

  const videos = media.length > 0 && media.every((m) => m.kind === 'video');
  return (
    <main
      className="start" data-testid="start-screen"
      onDragOver={(e) => { if (draggingFiles(e)) { e.preventDefault(); setOver(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setOver(false); void upload(e.dataTransfer.files); } }}
    >
      <div className="start-grid">
        <section className={`drop-zone ${over ? 'is-over' : ''} ${media.length ? 'has-files' : ''}`} data-testid="drop-zone" aria-label={w.files}>
          <div className="start-added t-heading" role="status" data-testid="start-added">{media.length > 0 ? w.added(media.length, videos) : ''}</div>
          {media.length > 0 && (
            <ul className="start-files" data-testid="start-files">
              {media.map((m) => (
                <li key={m.id} className="start-file">
                  <Thumb m={m} />
                  <span className="start-file-text">
                    <span className="start-file-name t-body-sm" title={m.name}>{m.name}</span>
                    {m.probe.duration > 0 && <span className="start-file-dur t-caption tabular">{toClock(m.probe.duration)}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="start-drop">
            <span className={media.length ? 'start-drop-icon' : 'drop-icon'} aria-hidden><Icon name="upload" size={media.length ? 22 : 26} /></span>
            {media.length ? <span className="t-label">{w.dropMore}</span> : (
              <>
                <div className="t-heading">{w.drop}</div>
                <div className="t-label drop-types">{w.dropTypes}</div>
              </>
            )}
            <button type="button" className="btn small" onClick={() => input.current?.click()}>{w.choose}</button>
          </div>
          <input
            ref={input} type="file" multiple hidden accept={MEDIA_ACCEPT} data-testid="start-file-input"
            onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ''; }}
          />
        </section>
        <div className="start-text glass">
          <div className="start-intro">
            <LynkMark size={36} decorative />
            <h1 className="t-title-lg">{w.title}</h1>
            <p className="t-body">{w.body(name)}</p>
          </div>
          <Composer
            value={text} onChange={(v) => { setText(v); setProblem(null); }} onSend={() => void begin()} inputRef={field}
            label={w.message(name)} placeholder={w.placeholder} sendLabel={w.begin} sending={sending} testId="start-composer"
            note={problem && <span role="alert">{problem === 'busy' ? w.busy(name) : problem === 'tooLong' || problem === 'failed' ? w[problem] : s.chat.errors[problem](name)}</span>}
          />
          <div className="start-chips" role="group" aria-label={w.suggestions} data-testid="start-chips">
            {Object.values(w.chips).map((chip) => (
              <button key={chip} type="button" className="start-chip t-label" onClick={() => suggest(chip)}>{chip}</button>
            ))}
          </div>
          <div className="start-self">
            <button type="button" className="btn ghost start-self-btn" onClick={skipToEditor} data-testid="start-myself">{w.selfStart}</button>
            <span className="t-label start-self-note">{w.viaKey(name)}</span>
          </div>
        </div>
      </div>
    </main>
  );
}
