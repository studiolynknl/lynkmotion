/**
 * A file dropped outside the drop zones (the media panel, the start screen) must not open in the
 * window, where the browser would show it in place of the studio. Only drags that carry files are
 * refused here; the timeline's own drags are left alone. A drop zone that takes the files has handled
 * them before the event reaches the window. Returns the uninstall.
 */
export function blockStrayFileDrops(target: EventTarget = window): () => void {
  const refuse = (e: Event) => {
    const types = (e as DragEvent).dataTransfer?.types;
    if (types && Array.from(types).includes('Files')) e.preventDefault();
  };
  target.addEventListener('dragover', refuse);
  target.addEventListener('drop', refuse);
  return () => {
    target.removeEventListener('dragover', refuse);
    target.removeEventListener('drop', refuse);
  };
}
