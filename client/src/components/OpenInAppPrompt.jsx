import { useState } from 'react';
import { appLinkFor } from '../openInApp.js';
import Icon from './Icon.jsx';

/** On a meeting link opened in a browser: offer to carry on in the installed Nextspace app. */
export default function OpenInAppPrompt() {
  const [link] = useState(() => appLinkFor());
  const [hidden, setHidden] = useState(false);
  if (!link || hidden) return null;
  const android = link.startsWith('intent:');
  return (
    <aside className="device-install-prompt" role="region" aria-label="Open in the Nextspace app">
      <span className="device-install-prompt-icon" aria-hidden="true"><Icon name={android ? 'phone' : 'computer'} size={24} /></span>
      <div className="device-install-prompt-copy">
        <strong>Open in the Nextspace app</strong>
        <span>{android ? 'Join with native calls and notifications.' : 'Have the Windows app? Join from there instead.'}</span>
      </div>
      <a className="btn btn-primary" href={link}>Open app</a>
      <button type="button" className="icon-btn device-install-prompt-close" aria-label="Stay in the browser" title="Stay in the browser" onClick={() => setHidden(true)}>
        <Icon name="close" size={18} />
      </button>
    </aside>
  );
}
