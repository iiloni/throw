/** Copies plain text from a press, on a server without HTTPS too. */
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // A self-hosted Throw on HTTP can still copy using the current user gesture.
  }
  let copied = false;
  const copy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    copied = true;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener('copy', copy, { capture: true, once: true });
  try {
    if (!document.execCommand('copy') || !copied) throw new Error('Clipboard unavailable');
  } finally {
    document.removeEventListener('copy', copy, true);
  }
}
