# GlassPanel

The floating surface for everything that sits over her footage: top bar, tool rail, inspector, timeline and progress card.

- `glass` background with `backdrop-filter: blur(var(--blur-glass))`, a 1px `glass-edge` border, `radius-lg` (progress card `radius-xl`).
- Text inside uses `text` and `text-dim-glass`. Never `text-dim`: glass can sit over bright footage.
- Do not lower the opacity: 86% is the minimum for readable secondary text over white footage.
- Always placed on the backdrop: her current frame blurred with `blur-footage` and `saturate-footage`, under `backdrop-dim`.
