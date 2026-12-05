// Chat in its own window: /chat, opened once and brought to the front after that. Phones and the
// Android app have no separate windows, so there the notes panel (full screen) is used instead.
import { Capacitor } from '@capacitor/core';

export const CHAT_PATH = '/chat';
const WINDOW_NAME = 'nextspace-chat';
let chatWindow = null;

export const isChatWindow = () => typeof window !== 'undefined' && /^\/chat\/?$/.test(window.location.pathname);

/** Whether this device can show Chat in a window of its own. */
export function canOpenChatWindow() {
  if (Capacitor.isNativePlatform()) return false;
  return !window.matchMedia?.('(max-width: 800px), (pointer: coarse) and (max-width: 1100px)').matches;
}

/**
 * Open (or bring forward) the Chat window, on the conversation `withKey` if given ("someone@x" or
 * "group:<id>"). Returns false when no window could be opened (blocked, or not on this device).
 */
export function openChatWindow(withKey = null) {
  if (!canOpenChatWindow()) return false;
  if (chatWindow && !chatWindow.closed) {
    chatWindow.focus();
    if (withKey) chatWindow.postMessage({ type: 'nextspace:chat-open', key: withKey }, window.location.origin);
    return true;
  }
  const width = Math.min(1180, Math.round(window.screen.availWidth * 0.8));
  const height = Math.min(800, Math.round(window.screen.availHeight * 0.85));
  const left = Math.round(window.screenX + Math.max(0, (window.outerWidth - width) / 2));
  const top = Math.round(window.screenY + Math.max(0, (window.outerHeight - height) / 2));
  const url = `${CHAT_PATH}${withKey ? `?with=${encodeURIComponent(withKey)}` : ''}`;
  chatWindow = window.open(url, WINDOW_NAME, `popup=yes,width=${width},height=${height},left=${left},top=${top}`);
  if (!chatWindow) return false;
  chatWindow.focus();
  return true;
}

/** In the main window: calls asked for from the Chat window start here, where calls are shown. */
export function listenForChatWindowCalls(start) {
  const onMessage = (event) => {
    if (event.origin !== window.location.origin) return;
    let fromChat = false;
    try { fromChat = /^\/chat\/?$/.test(event.source?.location?.pathname || ''); } catch { /* not ours */ }
    if (!fromChat) return;
    const data = event.data;
    if (data?.type === 'nextspace:chat-call' && Array.isArray(data.to)) {
      window.focus();
      start({ to: data.to.map(String).slice(0, 8), video: Boolean(data.video) });
    } else if (data?.type === 'nextspace:chat-meeting') {
      window.focus();
      start({ meeting: true });
    }
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}
