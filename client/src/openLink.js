// Opening links from mail, notes and the rest of the app. In the Android app a link that opens a
// new window (target="_blank", which every email link does) went nowhere: the WebView has no
// windows. There, navigating the page itself to the link makes Capacitor hand it to the phone's
// browser (or dialer, maps...) without leaving Nextspace. Email addresses start a new message.
import { Capacitor } from '@capacitor/core';

export const COMPOSE_EVENT = 'nextspace:compose';

const native = () => Capacitor.isNativePlatform();

/** { to, cc, bcc, subject, body } from a mailto: link. */
export function parseMailto(href) {
  try {
    const url = new URL(href);
    const field = (name) => url.searchParams.get(name) || '';
    return {
      to: [decodeURIComponent(url.pathname || ''), field('to')].filter(Boolean).join(', '),
      cc: field('cc'),
      bcc: field('bcc'),
      subject: field('subject'),
      body: field('body'),
    };
  } catch {
    return null;
  }
}

/** Open a link the way this device should. Returns false for links it won't open (javascript: etc). */
export function openLink(href) {
  let url;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return false;
  }
  if (url.protocol === 'mailto:') {
    const draft = parseMailto(url.href);
    if (draft) window.dispatchEvent(new CustomEvent(COMPOSE_EVENT, { detail: draft }));
    return true;
  }
  if (!['http:', 'https:', 'tel:', 'sms:', 'geo:'].includes(url.protocol)) return false;
  // Nextspace's own pages (a meeting link, say) open right here.
  if (url.origin === window.location.origin && (url.protocol === 'http:' || url.protocol === 'https:')) {
    window.location.assign(url.href);
    return true;
  }
  if (native()) {
    window.location.href = url.href; // Capacitor opens it outside the app
    return true;
  }
  if (url.protocol === 'tel:' || url.protocol === 'sms:' || url.protocol === 'geo:') {
    window.location.href = url.href;
    return true;
  }
  window.open(url.href, '_blank', 'noopener,noreferrer');
  return true;
}

/** Handle a click on a link (in the page, or inside an email's frame). */
export function handleLinkClick(event) {
  if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target?.closest?.('a[href]');
  if (!anchor) return;
  const href = anchor.getAttribute('href') || '';
  if (!href || href.startsWith('#')) return; // a jump inside the same email or page
  const mailto = /^mailto:/i.test(href);
  const opensWindow = anchor.target === '_blank' || anchor.ownerDocument !== document;
  // Ordinary in-app links (same window) behave as usual, except on the phone app and for mailto.
  if (!mailto && !opensWindow && !native()) return;
  if (anchor.hasAttribute('download')) return;
  if (openLink(anchor.href)) event.preventDefault();
}

/** Once, at start: links anywhere in the app open properly in the Android app. */
export function watchLinks() {
  document.addEventListener('click', (event) => {
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor) return;
    // Only links that would open a new window, or mailto, and only where that doesn't work by itself.
    const href = anchor.getAttribute('href') || '';
    if (/^mailto:/i.test(href) || (native() && anchor.target === '_blank')) handleLinkClick(event);
  });
}
