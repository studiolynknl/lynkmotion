# ProgressCard

What she sees while Claude edits (screen 03): the logo, a heading, a progress bar with a time estimate, and the step list.

- Glass, `radius-xl`, 380px wide, `space-5` padding. The 28px mark breathes (see the README, Logo).
- Bar 4px: track `fill-selected`, fill `accent`. Under it the estimate ("Nog ongeveer 2 minuten") and percentage in `text-dim-glass`, tabular figures.
- Steps: done = 18px check in `text-dim-glass`, text `text-dim-glass`; current = 22px ring, `accent` top arc, text `text` weight 600; to do = 22px ring in white at 22%.
- The steps come from the AI's announced plan; the app cannot measure progress on its own. `role="progressbar"` with the percentage.
