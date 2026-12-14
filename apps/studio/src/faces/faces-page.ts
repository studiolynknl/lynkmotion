/**
 * Headless face detection page. The engine opens it in its Chromium session during media
 * analysis and sends JPEG frames. Uses MediaPipe Face Detection (BlazeFace, full-range model),
 * served from `mediapipe/` next to this page: nothing is fetched from the network.
 */

/** Normalised to the image: x, y = top-left corner, w, h = size, all 0..1. */
export interface PageFace { x: number; y: number; w: number; h: number; score: number }

interface MpDetection { boundingBox: { xCenter: number; yCenter: number; width: number; height: number } }
interface MpResults { detections: MpDetection[] }
interface MpFaceDetection {
  setOptions(o: Record<string, unknown>): void;
  onResults(cb: (r: MpResults) => void): void;
  initialize(): Promise<void>;
  send(input: { image: HTMLImageElement }): Promise<void>;
}

declare global {
  interface Window {
    FaceDetection: new (o: { locateFile: (file: string) => string }) => MpFaceDetection;
    lynkFaces: { model: string; detect(jpegsBase64: string[]): Promise<PageFace[][]> };
    lynkFacesReady?: boolean;
    lynkFacesError?: string;
  }
}

const MODEL = 'mediapipe-face_detection-full_range@0.4.1646425229';

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.appendChild(s);
  });
}

/**
 * The detection score. The solution build is minified, so the score sits in an array of
 * `{ index, <score> }` objects under a mangled key.
 */
function scoreOf(d: MpDetection): number {
  const rec = d as unknown as Record<string, unknown>;
  if (typeof rec.score === 'number') return rec.score;
  for (const v of Object.values(rec)) {
    if (!Array.isArray(v) || typeof v[0] !== 'object' || v[0] === null || 'x' in v[0]) continue;
    const n = Object.entries(v[0] as Record<string, unknown>).find(([k, x]) => k !== 'index' && typeof x === 'number');
    if (n) return n[1] as number;
  }
  return 1;
}

async function init() {
  await loadScript('mediapipe/face_detection.js');
  const fd = new window.FaceDetection({ locateFile: (file) => `mediapipe/${file}` });
  fd.setOptions({ model: 'full', minDetectionConfidence: 0.5, selfieMode: false });
  let last: MpResults = { detections: [] };
  fd.onResults((r) => { last = r; });
  await fd.initialize();
  window.lynkFaces = {
    model: MODEL,
    async detect(jpegs) {
      const out: PageFace[][] = [];
      for (const b64 of jpegs) {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${b64}`;
        await img.decode();
        last = { detections: [] };
        await fd.send({ image: img });
        out.push(last.detections.map((d) => {
          const b = d.boundingBox;
          return { x: b.xCenter - b.width / 2, y: b.yCenter - b.height / 2, w: b.width, h: b.height, score: scoreOf(d) };
        }));
      }
      return out;
    },
  };
  window.lynkFacesReady = true;
}

init().catch((e) => { window.lynkFacesError = (e as Error).message ?? String(e); });
