// Chat in its own window (/chat): every chat and group from Instant notes, full size. Calls started
// here ring through the main Nextspace window when it's open, so a call never shows twice.
import { lazy, Suspense, useEffect, useState } from 'react';
import { api } from '../api.js';
import { startCall, startMeeting } from '../calls.js';
import { subscribe } from '../live.js';
import InstantNotes from './InstantNotes.jsx';
import { hideBoot } from './Loading.jsx';

const CallCenter = lazy(() => import('./CallCenter.jsx'));
const BASE_TITLE = 'Chat · Nextspace';

const mainWindow = () => {
  try {
    const main = window.opener;
    return main && !main.closed && main.location.origin === window.location.origin ? main : null;
  } catch {
    return null;
  }
};

export default function ChatWindow() {
  const [me, setMe] = useState(null);
  const [failed, setFailed] = useState(false);
  const [incoming, setIncoming] = useState(null);
  const [unread, setUnread] = useState(0);
  const [startWith, setStartWith] = useState(() => new URLSearchParams(window.location.search).get('with'));
  const [ownCalls, setOwnCalls] = useState(() => !mainWindow());

  useEffect(() => {
    api('/notes/unread', { signInFlow: true })
      .then(({ me: self, unread: count }) => { setMe(self); setUnread(count); })
      .catch(() => setFailed(true))
      .finally(hideBoot);
  }, []);

  // New notes as they arrive, and the unread count in the window title.
  useEffect(() => subscribe((message) => {
    if (message.type === 'note') setIncoming(message.note);
    if (message.type === 'note' || message.type === 'note-read' || message.type === 'open') {
      api('/notes/unread').then(({ unread: count }) => setUnread(count)).catch(() => {});
    }
  }), []);
  useEffect(() => {
    document.title = unread > 0 ? `(${unread}) ${BASE_TITLE}` : BASE_TITLE;
  }, [unread]);

  // The main window asks for a particular chat (its "Chat" button, or a notification's Reply).
  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== window.location.origin || event.data?.type !== 'nextspace:chat-open') return;
      setStartWith(String(event.data.key || ''));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const call = ({ to, video }) => {
    const main = mainWindow();
    if (main) {
      main.postMessage({ type: 'nextspace:chat-call', to, video }, window.location.origin);
      return;
    }
    setOwnCalls(true);
    startCall({ to, video }).catch(() => {});
  };
  const meeting = () => {
    const main = mainWindow();
    if (main) {
      main.postMessage({ type: 'nextspace:chat-meeting' }, window.location.origin);
      return;
    }
    setOwnCalls(true);
    startMeeting({ video: true }).catch(() => {});
  };

  if (failed) {
    return (
      <div className="chat-window">
        <div className="chat-window-message" role="alert">
          <strong>Sign in to use Chat</strong>
          <span className="muted">Sign in to Nextspace, then open Chat again.</span>
          <a className="btn primary" href="/">Open Nextspace</a>
        </div>
      </div>
    );
  }
  if (!me) return <div className="chat-window" aria-busy="true" />;
  return (
    <div className="chat-window">
      <InstantNotes
        page
        me={me}
        incoming={incoming}
        startWith={startWith}
        onClose={() => window.close()}
        onRead={(count) => setUnread((n) => Math.max(0, n - count))}
        onCall={call}
        onMeeting={meeting}
      />
      {/* No main window to hand calls to: this one shows them itself. */}
      {ownCalls && <Suspense fallback={null}><CallCenter /></Suspense>}
    </div>
  );
}
