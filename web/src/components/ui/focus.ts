/**
 * Opens a dialog modally and returns what closes it. Closing puts focus back on the element that had it
 * before (the button that opened the dialog), so a keyboard user continues where they were instead of at
 * the top of the page. Removing a modal dialog from the page without `close()` leaves focus on <body>.
 * Focus stays where it is when an action inside the dialog already moved it elsewhere, or when the opener
 * itself is gone (a row that was just deleted).
 */
export function openModal(d: HTMLDialogElement): () => void {
  const doc = d.ownerDocument;
  const opener = doc.activeElement as HTMLElement | null;
  if (!d.open) d.showModal();
  return () => {
    const at = doc.activeElement;
    const ours = !at || at === doc.body || d.contains(at);
    if (d.open) d.close();
    if (ours && opener && opener !== doc.body && opener.isConnected) opener.focus();
  };
}
