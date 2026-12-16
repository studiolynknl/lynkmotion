import type { MenuItemConstructorOptions } from 'electron';

/**
 * The Edit menu. On macOS a text field only undoes, redoes and selects all through these menu roles (⌘Z,
 * ⇧⌘Z, ⌘A); the page sees those keys first, so outside a text field the studio's own shortcuts run and
 * stop them. Elsewhere there are no such accelerators: the studio uses Ctrl+Z, Ctrl+Y and Ctrl+A itself.
 */
export function editMenu(platform: NodeJS.Platform): MenuItemConstructorOptions {
  const clipboard: MenuItemConstructorOptions[] = [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }];
  if (platform !== 'darwin') return { label: 'Edit', submenu: clipboard };
  return { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, ...clipboard, { role: 'selectAll' }] };
}

/**
 * The menu as each system expects it. macOS shows the first menu under the app's name, so the app
 * menu (About, Hide, Quit…) goes first there, and Quit leaves the File menu.
 */
export function platformMenu(template: MenuItemConstructorOptions[], platform: NodeJS.Platform): MenuItemConstructorOptions[] {
  if (platform !== 'darwin') return template;
  const [file, ...rest] = template;
  const items = Array.isArray(file.submenu) ? file.submenu.filter((i) => i.role !== 'quit') : [];
  // no separator left dangling where Quit was
  while (items.length && items[items.length - 1].type === 'separator') items.pop();
  return [{ role: 'appMenu' }, { ...file, submenu: items }, ...rest];
}
