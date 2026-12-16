import { RAIL_TOOLS, type RailTool } from '../../lib/store.ts';
import { useStrings } from '../../strings/index.ts';
import { Icon } from '../Icon.tsx';

export type { RailTool };

const ICON: Record<RailTool, string> = { media: 'media', text: 'text', captions: 'captions', music: 'music', shapes: 'shapes', notes: 'note' };

/**
 * The vertical tool menu at the left of the editor. Every tool keeps its label visible (she is not an
 * editor); the open tool is pressed. The order is fixed; new tools go at the end.
 *
 * The chat with the in-app assistant comes first (R3-05A), labelled with the provider she has chosen
 * ("Claude" or "ChatGPT"), with a thin divider under it. It shows or hides the chat panel.
 */
export function ToolRail({ active, onChange, chat }: {
  active: RailTool | null;
  onChange(t: RailTool): void;
  chat?: { open: boolean; label: string; onToggle(): void };
}) {
  const s = useStrings();
  return (
    <nav className="rail glass" aria-label={s.rail.label} data-testid="tool-rail">
      {chat && (
        <>
          <button type="button" className="rail-item" aria-pressed={chat.open} data-testid="rail-chat" onClick={chat.onToggle}>
            <Icon name="chat" size={20} />
            <span className="t-rail-label">{chat.label}</span>
          </button>
          <span className="rail-divider" aria-hidden />
        </>
      )}
      {RAIL_TOOLS.map((t) => (
        <button key={t} type="button" className="rail-item" aria-pressed={active === t} data-testid={`rail-${t}`} onClick={() => onChange(t)}>
          <Icon name={ICON[t]} size={20} />
          <span className="t-rail-label">{s.rail[t]}</span>
        </button>
      ))}
    </nav>
  );
}
