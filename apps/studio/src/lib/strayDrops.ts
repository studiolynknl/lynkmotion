/**
 * A file dropped outside the drop zones (the media panel, the start screen) must not open in the
 * window, where the browser would show it in place of the studio. Only drags that carry files are
 * refused here; the timeline's own drags are left alone. A drop zone that takes the files has handled
 * them before the event reaches the window; anywhere else the cursor says "not allowed". Returns the uninstall.
 */
export function blockStrayFileDrops(target: EventTarget = window): () => void {
  const files = (e: Event) => {
    const types = (e as DragEvent).dataTransfer?.types;
    return !!types && Array.from(types).includes('Files');
  };
  const over = (e: Event) => {
    if (!files(e) || e.defaultPrevented) return;
    e.preventDefault();
    (e as DragEvent).dataTransfer!.dropEffect = 'none';
  };
  const drop = (e: Event) => { if (files(e)) e.preventDefault(); };
  target.addEventListener('dragover', over);
  target.addEventListener('drop', drop);
  return () => {
    target.removeEventListener('dragover', over);
    target.removeEventListener('drop', drop);
  };
}
