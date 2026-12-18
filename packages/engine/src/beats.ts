/**
 * Beats of music, in TypeScript on the 8 kHz mono PCM the analysis already decodes (no native module,
 * no model). Onset strength by spectral flux on ~23 ms hops, the tempo by autocorrelation of that curve
 * within 60–200 BPM, and the beats by dynamic programming (Ellis 2007, "Beat tracking by dynamic
 * programming"): the beat sequence that lands on strong onsets while keeping close to the tempo.
 */

const MIN_SECONDS = 4;
const MIN_BPM = 60;
const MAX_BPM = 200;
/** Tempo prior: a log-normal weight around 120 BPM, one octave wide, so a pulse heard at half or double speed loses to the one nearer the middle. */
const PRIOR_BPM = 120;
const PRIOR_OCTAVES = 1;
/**
 * The least autocorrelation (of the zero-mean onset curve, 1 at lag 0) at the chosen tempo for a pulse to
 * count: 0.2, and 5 / √frames for short audio. White noise reaches about 4.5 / √frames at its highest lag
 * (0.2 over 10 s, 0.3 over 5 s, under 0.1 over 3 minutes); click tracks and drum patterns give 0.7 and more.
 */
const MIN_PULSE = 0.2;
const MIN_PULSE_FRAMES = 5;
/**
 * The least onset strength the beats must have on average, as if every bin of the spectrum rose by
 * this many dB at once: 1 dB, about the smallest change in level one hears. The pulse test above is
 * relative (the autocorrelation is divided by the curve's own energy), so a curve that barely wobbles
 * passes it when the wobble repeats exactly, and steady sound makes such wobbles. A tone's phase in
 * the window moves on by the same step every hop, and its spectrum, which interferes with its own
 * mirror image, changes a little with that phase; notes a few Hz apart beat against each other; an
 * AAC encoder's faint ripple repeats with its frames. The audio is brought to one level first (see
 * LEVEL_RMS), so the floor means the same for a quiet track and a loud one. Measured there: tones from
 * 50 Hz to 3 kHz, quiet or loud, from PCM and after AAC, and held chords stay under 0.35 dB; a kick
 * drum under a held chord gives 1.2 dB and more, down to 30 dB below a normal level.
 */
const MIN_BEAT_RISE_DB = 1;
/**
 * The level (RMS, of full scale) the onsets are read at: -20 dBFS, about where music sits. The log
 * spectrum stops counting rises in its faintest bins (log1p), at a fixed level; read as it comes, a
 * quiet track has more of its spectrum down there than a loud one, and its onsets measure weaker.
 * Quiet audio is lifted by at most MAX_LIFT_DB, 30 dB (music down to -50 dBFS): more would lift
 * 16-bit audio's own rounding noise, and the rounding pattern of a faint steady tone, which repeats,
 * into the range where it reads as a pulse. Loud audio is lowered to the same level.
 */
const LEVEL_RMS = 0.1;
const MAX_LIFT_DB = 30;
/** How strictly beats keep the tempo: the cost of a beat interval τ is TIGHTNESS · ln(τ / period)². */
const TIGHTNESS = 100;

export interface Beats { bpm: number; beats: number[] }

/**
 * The tempo (to 0.1 BPM) and the beat times (seconds from the start of `pcm`, to the millisecond,
 * ascending) of mono 16-bit audio; null for audio under 4 s or without a clear pulse.
 */
export function detectBeats(pcm: Int16Array, sampleRate: number): Beats | null {
  const duration = pcm.length / sampleRate;
  if (duration < MIN_SECONDS) return null;
  let energy = 0;
  for (let i = 0; i < pcm.length; i++) energy += pcm[i] * pcm[i];
  const rms = Math.sqrt(energy / pcm.length) / 32768;
  const gain = rms > 0 ? Math.min(LEVEL_RMS / rms, 10 ** (MAX_LIFT_DB / 20)) : 1;
  const { onset, hop, size } = onsetStrength(pcm, sampleRate, gain);
  const fps = sampleRate / hop;
  const period = tempoPeriod(onset, fps);
  if (period === null) return null;
  const frames = trim(trackBeats(onset, period), onset);
  // the beats must be onsets one hears, not a repeating wobble of a steady sound (see MIN_BEAT_RISE_DB)
  const bins = size / 2 + 1;
  if (meanNear(onset, frames) < bins * Math.log(10 ** (MIN_BEAT_RISE_DB / 20))) return null;
  // a frame's time is the middle of its window
  const at = (f: number) => (f * hop + size / 2) / sampleRate;
  const times = frames.map((f) => at(refine(onset, f))).filter((t) => t >= 0 && t <= duration);
  if (times.length < 4) return null;
  return { bpm: Math.round(bpmOf(times) * 10) / 10, beats: times.map((t) => Math.round(t * 1000) / 1000) };
}

/**
 * Spectral flux: per hop, how much the log spectrum rose since the hop before, less its local mean, never
 * below 0. The samples are read multiplied by `gain` (see LEVEL_RMS).
 */
function onsetStrength(pcm: Int16Array, sampleRate: number, gain: number): { onset: Float64Array; hop: number; size: number } {
  const size = 2 ** Math.ceil(Math.log2(sampleRate * 0.032));
  const hop = Math.round(sampleRate * 0.023);
  const frames = Math.max(0, Math.floor((pcm.length - size) / hop) + 1);
  const fft = fftOf(size);
  const window = new Float64Array(size);
  for (let i = 0; i < size; i++) window[i] = (gain * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size))) / 32768;
  const bins = size / 2 + 1;
  let prev = new Float64Array(bins);
  let cur = new Float64Array(bins);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const flux = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    const start = f * hop;
    for (let i = 0; i < size; i++) {
      re[i] = pcm[start + i] * window[i];
      im[i] = 0;
    }
    fft(re, im);
    let sum = 0;
    for (let k = 0; k < bins; k++) {
      // log compression, so a soft onset counts and a loud one does not drown the rest
      cur[k] = Math.log1p(100 * Math.sqrt(re[k] * re[k] + im[k] * im[k]));
      if (f > 0 && cur[k] > prev[k]) sum += cur[k] - prev[k];
    }
    flux[f] = sum;
    [prev, cur] = [cur, prev];
  }
  // less a moving mean over about a second: what is left are the onsets, not how busy the music is
  const half = Math.round(sampleRate / hop / 2);
  const onset = new Float64Array(frames);
  let acc = 0;
  let lo = 0;
  let hi = 0;
  for (let f = 0; f < frames; f++) {
    while (hi < frames && hi <= f + half) acc += flux[hi++];
    while (lo < f - half) acc -= flux[lo++];
    onset[f] = Math.max(0, flux[f] - acc / (hi - lo));
  }
  return { onset, hop, size };
}

/** The beat period in frames (fractional), or null when the onsets have no clear pulse. */
function tempoPeriod(onset: Float64Array, fps: number): number | null {
  const n = onset.length;
  // smoothed a little, so a period between two whole frames still shows as one peak
  const x = new Float64Array(n);
  const kernel = [1, 4, 6, 4, 1];
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let k = 0; k < 5; k++) v += kernel[k] * onset[Math.min(n - 1, Math.max(0, i + k - 2))];
    x[i] = v / 16;
  }
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[i];
  mean /= n || 1;
  for (let i = 0; i < n; i++) x[i] -= mean;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += x[i] * x[i];
  if (!(energy > 0)) return null;
  const minLag = Math.max(1, Math.floor((60 * fps) / MAX_BPM));
  const maxLag = Math.ceil((60 * fps) / MIN_BPM);
  if (maxLag + 1 >= n) return null;
  // from lag 1: a candidate's half period is read too
  const r = new Float64Array(maxLag + 2);
  for (let lag = 1; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    r[lag] = s / energy;
  }
  const at = (lag: number) => {
    const i = Math.floor(lag);
    return r[i] + (r[i + 1] - r[i]) * (lag - i);
  };
  let best = -1;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (r[lag] < r[lag - 1] || r[lag] < r[lag + 1]) continue;
    const bpm = (60 * fps) / lag;
    if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
    const octaves = Math.log2(bpm / PRIOR_BPM) / PRIOR_OCTAVES;
    // a period whose half falls between the onsets is one and a half beats (eighth notes give that
    // lag a peak too): it loses what its half lacks. A true beat's half is an eighth note or nothing.
    const score = (r[lag] + 0.5 * Math.min(0, at(lag / 2))) * Math.exp(-0.5 * octaves * octaves);
    if (score > bestScore) {
      bestScore = score;
      best = lag;
    }
  }
  if (best < 0 || r[best] < Math.max(MIN_PULSE, MIN_PULSE_FRAMES / Math.sqrt(n))) return null;
  // the peak between whole lags, from the parabola through it and its neighbours
  const a = r[best - 1];
  const b = r[best];
  const c = r[best + 1];
  const bend = a - 2 * b + c;
  return best + (bend < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / bend)) : 0);
}

/** Ellis' dynamic programme: per frame the best score of a beat sequence ending there, then back from the best end. */
function trackBeats(onset: Float64Array, period: number): number[] {
  const n = onset.length;
  let sd = 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += onset[i];
  mean /= n;
  for (let i = 0; i < n; i++) sd += (onset[i] - mean) ** 2;
  sd = Math.sqrt(sd / n) || 1;
  const lo = Math.max(1, Math.round(period / 2));
  const hi = Math.round(period * 2);
  const cost = new Float64Array(hi + 1);
  for (let tau = lo; tau <= hi; tau++) cost[tau] = TIGHTNESS * Math.log(tau / period) ** 2;
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  for (let t = 0; t < n; t++) {
    let best = 0;
    let from = -1;
    for (let tau = lo; tau <= hi && t - tau >= 0; tau++) {
      const v = score[t - tau] - cost[tau];
      if (v > best) {
        best = v;
        from = t - tau;
      }
    }
    // a sequence only goes on from one that scored: in silence a new one starts
    score[t] = onset[t] / sd + best;
    back[t] = from;
  }
  let end = n - 1;
  for (let t = Math.max(0, n - hi); t < n; t++) if (score[t] > score[end]) end = t;
  const beats: number[] = [];
  for (let t = end; t >= 0; t = back[t]) beats.push(t);
  return beats.reverse();
}

/** The onset strength at frame `f`: the strongest of it and its neighbours, as a beat may sit a frame off its onset. */
function near(onset: Float64Array, f: number): number {
  return Math.max(onset[f - 1] ?? 0, onset[f], onset[f + 1] ?? 0);
}

/** The mean onset strength at `frames`, 0 for none. */
function meanNear(onset: Float64Array, frames: number[]): number {
  return frames.reduce((sum, f) => sum + near(onset, f), 0) / (frames.length || 1);
}

/** Drop beats at the start and the end that fall on no onset (a quiet intro or ending the sequence ran on through). */
function trim(beats: number[], onset: Float64Array): number[] {
  const strength = beats.map((f) => near(onset, f));
  const rms = Math.sqrt(strength.reduce((s, v) => s + v * v, 0) / (strength.length || 1));
  let first = 0;
  let last = beats.length - 1;
  while (first <= last && strength[first] < 0.5 * rms) first++;
  while (last >= first && strength[last] < 0.5 * rms) last--;
  return beats.slice(first, last + 1);
}

/** A beat frame moved to the top of its onset peak, between frames, when it sits on one. */
function refine(onset: Float64Array, f: number): number {
  if (f <= 0 || f >= onset.length - 1) return f;
  const a = onset[f - 1];
  const b = onset[f];
  const c = onset[f + 1];
  const bend = a - 2 * b + c;
  if (b < a || b < c || bend >= 0) return f;
  return f + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / bend));
}

/**
 * The tempo of the beats: the slope of a least-squares line through them, numbered by whole periods so
 * a skipped beat does not halve it.
 */
function bpmOf(times: number[]): number {
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const typical = gaps[Math.floor(gaps.length / 2)];
  const index = [0];
  for (let i = 1; i < times.length; i++) index.push(index[i - 1] + Math.max(1, Math.round((times[i] - times[i - 1]) / typical)));
  const m = times.length;
  const mx = index.reduce((s, v) => s + v, 0) / m;
  const my = times.reduce((s, v) => s + v, 0) / m;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < m; i++) {
    sxy += (index[i] - mx) * (times[i] - my);
    sxx += (index[i] - mx) ** 2;
  }
  return 60 / (sxy / sxx);
}

/** An in-place radix-2 FFT of `size` (a power of two) points. */
function fftOf(size: number): (re: Float64Array, im: Float64Array) => void {
  const bits = Math.log2(size);
  const rev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / size);
    sin[i] = -Math.sin((2 * Math.PI * i) / size);
  }
  return (re, im) => {
    for (let i = 0; i < size; i++) {
      const j = rev[i];
      if (j > i) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let len = 2; len <= size; len <<= 1) {
      const step = size / len;
      const halfLen = len >> 1;
      for (let start = 0; start < size; start += len) {
        for (let k = 0; k < halfLen; k++) {
          const wr = cos[k * step];
          const wi = sin[k * step];
          const i = start + k;
          const j = i + halfLen;
          const tr = re[j] * wr - im[j] * wi;
          const ti = re[j] * wi + im[j] * wr;
          re[j] = re[i] - tr;
          im[j] = im[i] - ti;
          re[i] += tr;
          im[i] += ti;
        }
      }
    }
  };
}
