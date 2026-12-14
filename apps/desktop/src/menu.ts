import type { MenuItemConstructorOptions } from 'electron';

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
