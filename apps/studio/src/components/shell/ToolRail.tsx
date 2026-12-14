import { RAIL_TOOLS, type RailTool } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';

export type { RailTool };

const ICON: Record<RailTool, string> = { media: 'media', text: 'text', captions: 'captions', music: 'music', shapes: 'shapes', notes: 'note' };

/**
 * The vertical tool menu at the left of the editor. Every tool keeps its label visible (she is not an
 * editor); the open tool is pressed. The order is fixed; new tools go at the end.
 */
export function ToolRail({ active, onChange }: { active: RailTool | null; onChange(t: RailTool): void }) {
  const s = useStrings();
  return (
    <nav className="rail glass" aria-label={s.rail.label} data-testid="tool-rail">
      {RAIL_TOOLS.map((t) => (
        <button key={t} type="button" className="rail-item" aria-pressed={active === t} data-testid={`rail-${t}`} onClick={() => onChange(t)}>
          <Icon name={ICON[t]} size={20} />
          <span className="t-rail-label">{s.rail[t]}</span>
        </button>
      ))}
    </nav>
  );
}
