# Button

A capsule button with a text label, optionally with a leading 18px icon.

- **Primary**: `accent` fill, `accent-ink` text, weight 600. ONE per screen, for the action that moves her forward (Exporteren, Claude koppelen, Map openen, Klaar).
- **Secondary**: `fill-subtle`, no border, `text`.
- **Ghost**: transparent, for low-weight actions (Zelf beginnen, Tekst verwijderen in text-dim-glass).
- Sizes: sm 32px (padding 12, 13px), md 40px (padding 18, 14px), lg 48px (padding 24, 16px).
- Hover: primary brightness 1.06; secondary `fill-selected`. Focus: 2px `accent` outline, offset 2.
- Labels are verbs in sentence case. The consumer provides the label and the onClick.
