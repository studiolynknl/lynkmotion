# Dialog

A modal over the editor for export, connecting Claude and settings.

- `scrim` behind; the dialog is solid `bg-100`, `radius-xl`, `space-7` padding, `shadow-dialog`, 600 to 640px wide.
- Header: `title` style, a `body-sm` subtitle in `text-dim`, a 40px close IconButton. Sections separated by `space-6`, titled with `overline`.
- Actions bottom right: secondary then the one primary.
- `role="dialog"`, `aria-modal="true"`, focus moves into the dialog and returns on close; Escape closes.
