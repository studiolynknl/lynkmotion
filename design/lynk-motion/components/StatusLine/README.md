# StatusLine

Claude's status in the top bar: a 6px dot and one short line.

- Idle or done: dot `text-dim-glass`, text "Claude was klaar om 14:32" / "Nog niet begonnen".
- Live: dot `accent` with a 3px `accent-tint` halo, text "Claude is bezig". The halo may pulse with `duration-breath`, not under reduced motion.
- `label` style, `text-dim-glass`. It is text, not a button.
