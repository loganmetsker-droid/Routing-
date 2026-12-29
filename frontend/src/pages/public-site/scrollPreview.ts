import type { KeyboardEvent } from 'react';

// WebKit can ignore the first native arrow scroll as the dialog opens.
export function scrollPreview(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const region = event.currentTarget;
  if (event.target !== region || region.scrollWidth <= region.clientWidth) return;
  event.preventDefault();
  region.scrollLeft += event.key === 'ArrowRight' ? 40 : -40;
}
