import type { ClipInput, Project } from '../types.ts';

export interface TemplateInfo {
  description: string;
  params: Record<string, string>;
  defaultDuration: number;
}

export const TEMPLATES: Record<string, TemplateInfo> = {
  lowerThird: {
    description: 'Name + role bar in the lower left with an accent stripe. Slides in, fades out.',
    params: { title: 'main line (required)', subtitle: 'second line', accent: 'hex colour of the stripe (default #7C3AED)' },
    defaultDuration: 4,
  },
  titleCard: {
    description: 'Full-frame coloured card with a big title (pop) and optional subtitle (rise).',
    params: { title: 'title (required)', subtitle: 'subtitle', background: 'hex (default #111111)', color: 'text colour (default #ffffff)' },
    defaultDuration: 2.5,
  },
  callToAction: {
    description: 'Pulsing pill button text near the bottom ("Follow for more").',
    params: { text: 'button text (default "Follow for more")', accent: 'pill colour (default #FFD60A)', color: 'text colour (default #111111)' },
    defaultDuration: 3,
  },
  progressBar: {
    description: 'Thin bar that fills over the video (retention trick). Default spans the whole project.',
    params: { color: 'hex (default #ffffff)', height: 'px (default 10)', position: 'top | bottom (default top)' },
    defaultDuration: 0,
  },
  highlightBox: {
    description: 'Rounded outline that pops in around something on screen, with a subtle pulse.',
    params: { x: 'centre x px', y: 'centre y px', width: 'px (default 500)', height: 'px (default 200)', color: 'hex (default #FFD60A)' },
    defaultDuration: 2,
  },
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Part = { role: string; clip: DistributiveOmit<ClipInput, 'id'> };

export function expandTemplate(
  name: string,
  params: Record<string, unknown>,
  project: Project,
  start: number,
  duration: number,
): Part[] | { error: string } {
  const W = project.settings.width;
  const H = project.settings.height;
  const str = (k: string, d = '') => (params[k] === undefined ? d : String(params[k]));
  const num = (k: string, d: number) => (params[k] === undefined ? d : Number(params[k]));
  const base = { start, duration };
  switch (name) {
    case 'lowerThird': {
      const title = str('title');
      if (!title) return { error: 'lowerThird needs params.title' };
      const accent = str('accent', '#7C3AED');
      const x = Math.round(W * 0.08);
      const y = Math.round(H * 0.74);
      const parts: Part[] = [
        { role: 'stripe', clip: { ...base, type: 'shape', shape: 'rect', width: 10, height: str('subtitle') ? 132 : 76, fill: accent, radius: 5,
          transform: { x, y, anchorX: 0, anchorY: 0.5 }, animations: [{ preset: 'wipeIn', direction: 'down', duration: 0.35 }, { preset: 'fadeOut', duration: 0.3 }] } },
        { role: 'title', clip: { ...base, type: 'text', text: title, style: { preset: 'lower-third', background: { color: 'rgba(17,17,17,0.92)', padding: 18, radius: 10, mode: 'box' } },
          transform: { x: x + 26, y: str('subtitle') ? y - 32 : y, anchorX: 0, anchorY: 0.5 }, animations: [{ preset: 'slideIn', direction: 'right', duration: 0.45, delay: 0.1 }, { preset: 'fadeOut', duration: 0.3 }] } },
      ];
      if (str('subtitle')) {
        parts.push({ role: 'subtitle', clip: { ...base, type: 'text', text: str('subtitle'), style: { fontFamily: 'Inter', fontWeight: 500, fontSize: 34, color: '#ffffff', align: 'left', background: { color: 'rgba(17,17,17,0.75)', padding: 12, radius: 8, mode: 'box' } },
          transform: { x: x + 26, y: y + 40, anchorX: 0, anchorY: 0.5 }, animations: [{ preset: 'slideIn', direction: 'right', duration: 0.45, delay: 0.22 }, { preset: 'fadeOut', duration: 0.3 }] } });
      }
      return parts;
    }
    case 'titleCard': {
      const title = str('title');
      if (!title) return { error: 'titleCard needs params.title' };
      const color = str('color', '#ffffff');
      const parts: Part[] = [
        { role: 'background', clip: { ...base, type: 'shape', shape: 'rect', width: W, height: H, fill: str('background', '#111111'), animations: [{ preset: 'fadeIn', duration: 0.25 }, { preset: 'fadeOut', duration: 0.25 }] } },
        { role: 'title', clip: { ...base, type: 'text', text: title, style: { preset: 'bold-title', color }, transform: { y: H * 0.47 }, animations: [{ preset: 'popIn', duration: 0.5, delay: 0.1 }, { preset: 'fadeOut', duration: 0.25 }] } },
      ];
      if (str('subtitle')) parts.push({ role: 'subtitle', clip: { ...base, type: 'text', text: str('subtitle'), style: { fontFamily: 'Inter', fontWeight: 500, fontSize: 44, color }, transform: { y: H * 0.47 + 120 }, animations: [{ preset: 'riseIn', duration: 0.45, delay: 0.35 }, { preset: 'fadeOut', duration: 0.25 }] } });
      return parts;
    }
    case 'callToAction':
      return [{ role: 'cta', clip: { ...base, type: 'text', text: str('text', 'Follow for more'), style: { preset: 'label', fontSize: 48, color: str('color', '#111111'), background: { color: str('accent', '#FFD60A'), padding: 26, radius: 40, mode: 'box' } },
        transform: { y: H * 0.8 }, animations: [{ preset: 'popIn', duration: 0.45 }, { preset: 'pulse', intensity: 1 }, { preset: 'popOut', duration: 0.3 }] } }];
    case 'progressBar': {
      const h = num('height', 10);
      const top = str('position', 'top') !== 'bottom';
      return [{ role: 'bar', clip: { ...base, type: 'shape', shape: 'progress', width: W, height: h, fill: str('color', '#ffffff'), transform: { x: 0, y: top ? 0 : H, anchorX: 0, anchorY: top ? 0 : 1 } } }];
    }
    case 'highlightBox':
      return [{ role: 'box', clip: { ...base, type: 'shape', shape: 'rect', width: num('width', 500), height: num('height', 200), fill: 'rgba(0,0,0,0)', stroke: { color: str('color', '#FFD60A'), width: 8 }, radius: 18,
        transform: { x: num('x', W / 2), y: num('y', H / 2) }, animations: [{ preset: 'popIn', duration: 0.35 }, { preset: 'pulse', intensity: 0.6 }, { preset: 'fadeOut', duration: 0.3 }] } }];
    default:
      return { error: `Unknown template "${name}". Available: ${Object.keys(TEMPLATES).join(', ')}` };
  }
}
