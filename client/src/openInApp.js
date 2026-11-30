// Nextspace links (meeting invites, tasks, calls) open in the installed apps.
//
// Android: App Links (AndroidManifest + /.well-known/assetlinks.json) open https links in the app
// straight from WhatsApp, Gmail and the like. The Windows app registers nextspace://, because a
// website can't hand an https link to a desktop app; a page opened in a browser offers a button.
import { nativeCallsAvailable } from './nativeCalls.js';

const ANDROID_PACKAGE = 'com.nexternconsultancy.nextspace';

export const insideApp = () => nativeCallsAvailable() || Boolean(window.nextspaceDesktop?.isDesktop);

/** Pages a link can usefully open in the app (notes stay on the device that wrote them). */
const openable = (url) => url.pathname === '/' || /^\/join\/[a-z-]+\/?$/i.test(url.pathname);

/**
 * The address that opens this page in the installed app from a browser on this device, or null
 * when there is no app for it (or we are already inside one).
 */
export function appLinkFor(href = window.location.href, userAgent = navigator.userAgent) {
  if (insideApp()) return null;
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!openable(url)) return null;
  const page = `${url.pathname}${url.search}`;
  if (/Android/i.test(userAgent)) {
    // Opens the app when installed; otherwise Chrome goes to the install page instead.
    const fallback = encodeURIComponent(`${url.origin}/install`);
    return `intent://${url.host}${page}#Intent;scheme=https;package=${ANDROID_PACKAGE};S.browser_fallback_url=${fallback};end`;
  }
  if (/Windows/i.test(userAgent) && !/Windows Phone/i.test(userAgent)) {
    return url.pathname === '/' ? `nextspace://open/${url.search}` : `nextspace:/${page}`;
  }
  return null;
}

/**
 * A link that arrives while the app is already open (Android App Link, nextspace:// on Windows).
 * Asks first during a call, since opening another page would end it.
 */
export function watchIncomingLinks() {
  const onLink = (event) => {
    let url;
    try {
      url = new URL(String(event.detail || ''), window.location.origin);
    } catch {
      return;
    }
    if (url.origin !== window.location.origin || !openable(url)) return;
    if (url.href === window.location.href) return;
    if (document.querySelector('.nx-room') && !window.confirm('Leave the call to open this link?')) return;
    window.location.assign(url.href);
  };
  window.addEventListener('nextspace:open-link', onLink);
  return () => window.removeEventListener('nextspace:open-link', onLink);
}
