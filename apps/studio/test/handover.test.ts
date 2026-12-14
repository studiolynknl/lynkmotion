import { describe, expect, it } from 'vitest';
import { flipTransform, handoverPlan, parseTime, workingScale, WORKING_SCALE } from '../src/lib/handover.ts';

const tokens = { panel: 450, video: 700, fast: 150, easeOut: 'cubic-bezier(0.22, 1, 0.36, 1)' };

describe('handover choreography', () => {
  it('follows the design system timings with full motion', () => {
    const p = handoverPlan(false, tokens);
    const by = Object.fromEntries(p.moves.map((m) => [m.part, m]));
    // card out: fade 400 ms and 24 px to the right in 500 ms
    expect(by['card-fade']).toMatchObject({ duration: 400, from: { opacity: 1 }, to: { opacity: 0 } });
    expect(by['card-slide']).toMatchObject({ duration: 500, to: { transform: 'translateX(24px)' } });
    // the video into the editor in duration-video
    expect(by.stage).toMatchObject({ duration: 700, easing: tokens.easeOut });
    // top bar from 24 px above, rail and inspector from 32 px at the sides with 80 ms stagger, timeline 40 px at 160 ms
    const start = by.topbar.delay;
    expect(by.topbar).toMatchObject({ duration: 450, from: { opacity: 0, transform: 'translateY(-24px)' } });
    expect(by.rail).toMatchObject({ duration: 450, delay: start + 80, from: { opacity: 0, transform: 'translateX(-32px)' } });
    expect(by.inspector).toMatchObject({ duration: 450, delay: start + 80, from: { opacity: 0, transform: 'translateX(32px)' } });
    expect(by.timeline).toMatchObject({ duration: 500, delay: start + 160, from: { opacity: 0, transform: 'translateY(40px)' } });
    expect(by.stage.delay).toBe(start);
    // the panels come after the card has started to leave
    expect(start).toBeGreaterThan(by['card-fade'].delay);
    for (const m of p.moves) expect(p.total).toBeGreaterThanOrEqual(m.delay + m.duration);
  });

  it('under reduced motion only fades, at most 300 ms each, and never moves anything', () => {
    const p = handoverPlan(true, tokens);
    expect(p.moves.length).toBeGreaterThan(0);
    for (const m of p.moves) {
      expect(m.duration).toBeLessThanOrEqual(300);
      expect(m.from.transform, m.part).toBeUndefined();
      expect(m.to.transform, m.part).toBeUndefined();
    }
    // the video fades out where it is, jumps while invisible, fades in in the editor
    expect(p.jumpAt).toBeGreaterThan(0);
    const out = p.moves.find((m) => m.part === 'stage-out')!;
    const back = p.moves.find((m) => m.part === 'stage')!;
    expect(out.delay + out.duration).toBeLessThanOrEqual(p.jumpAt);
    expect(back.delay).toBeGreaterThanOrEqual(p.jumpAt);
    for (const m of p.moves) expect(p.total).toBeGreaterThanOrEqual(m.delay + m.duration);
  });
});

describe('parseTime', () => {
  it('reads duration tokens in ms or s, as the browser may serialise them', () => {
    expect(parseTime('450ms')).toBe(450);
    expect(parseTime('0.7s')).toBe(700);
    expect(parseTime(' 1.6s ')).toBe(1600);
    expect(parseTime('')).toBeNaN();
    expect(parseTime('ease')).toBeNaN();
  });
});

describe('working placement', () => {
  it('flipTransform maps the editor frame onto the working slot, origin at the stage corner', () => {
    const stage = { x: 108, y: 64, width: 1000, height: 560 };
    const frame = { x: 450, y: 72, width: 300, height: 533 };
    const slot = { x: 300, y: 130, width: 330, height: 586.3 };
    const t = flipTransform(frame, slot, stage);
    const map = (px: number, py: number) => ({ x: stage.x + t.scale * (px - stage.x) + t.x, y: stage.y + t.scale * (py - stage.y) + t.y });
    const tl = map(frame.x, frame.y);
    const br = map(frame.x + frame.width, frame.y + frame.height);
    expect(tl.x).toBeCloseTo(slot.x, 6);
    expect(tl.y).toBeCloseTo(slot.y, 6);
    expect(br.x).toBeCloseTo(slot.x + slot.width, 6);
    expect(br.y).toBeCloseTo(slot.y + slot.height, 6);
  });

  it('workingScale makes her video a little larger than in the editor, but keeps it inside the window', () => {
    // 1440 x 900: the editor shows a 9:16 video 300 px wide; while Claude works it is 330 px
    expect(WORKING_SCALE).toBeCloseTo(1.1, 6);
    expect(workingScale({ width: 300, height: 533 }, { width: 1440, height: 848 }, { card: 380, gap: 72, pad: 24 })).toBeCloseTo(1.1, 6);
    // a short window limits the height
    const k = workingScale({ width: 300, height: 533 }, { width: 1440, height: 500 }, { card: 380, gap: 72, pad: 24 });
    expect(533 * k).toBeCloseTo(500 - 48, 6);
    // a narrow window limits the width next to the card
    const w = workingScale({ width: 600, height: 480 }, { width: 1000, height: 848 }, { card: 380, gap: 72, pad: 24 });
    expect(600 * w).toBeCloseTo(1000 - 48 - 380 - 72, 6);
  });
});
