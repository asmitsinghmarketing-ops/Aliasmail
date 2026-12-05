'use strict';

// "Share your screen": a picker with live thumbnails of every screen and window, grouped like
// Teams/Meet, instead of a row of plain buttons. It runs in its own small sandboxed window and only
// hands back the id of a source we offered.
const path = require('node:path');
const { BrowserWindow, desktopCapturer, ipcMain } = require('electron');

const THUMB = { width: 352, height: 198 };
const MAX_SOURCES = 30;

const escape = (value) => String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(sources) {
  const card = (source, index) => {
    const thumb = source.thumbnail && !source.thumbnail.isEmpty() ? `data:image/jpeg;base64,${source.thumbnail.toJPEG(72).toString('base64')}` : '';
    const icon = source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.resize({ width: 18, height: 18 }).toDataURL() : '';
    const name = source.id.startsWith('screen:') && !source.name ? `Screen ${index + 1}` : source.name;
    return `<button class="card" data-id="${escape(source.id)}" title="${escape(name)}">
      <span class="shot">${thumb ? `<img src="${thumb}" alt="">` : '<span class="none">No preview</span>'}</span>
      <span class="name">${icon ? `<img class="icon" src="${icon}" alt="">` : ''}<span>${escape(name)}</span></span>
    </button>`;
  };
  const screens = sources.filter((source) => source.id.startsWith('screen:'));
  const windows = sources.filter((source) => !source.id.startsWith('screen:'));
  const section = (title, list) => (list.length ? `<h2>${title}</h2><div class="grid">${list.map(card).join('')}</div>` : '');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Share your screen</title><style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:#17181b;color:#e8eaed;font:14px 'Segoe UI',system-ui,sans-serif;user-select:none}
  body{display:flex;flex-direction:column;border:1px solid #33353a;border-radius:14px;overflow:hidden}
  header{display:flex;align-items:center;gap:12px;padding:18px 20px 6px;-webkit-app-region:drag}
  header>div{flex:1;min-width:0}
  header h1{margin:0;font-size:18px;font-weight:600}
  header p{margin:4px 0 0;color:#9aa0a6;font-size:13px;font-weight:400}
  .x{-webkit-app-region:no-drag;width:34px;height:34px;border:0;border-radius:50%;background:none;color:#bdc1c6;font-size:20px;cursor:pointer}
  .x:hover{background:#2a2c31}
  main{flex:1;overflow:auto;padding:4px 20px 12px}
  h2{margin:14px 0 10px;color:#9aa0a6;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}
  .card{display:flex;flex-direction:column;gap:8px;padding:8px;border:2px solid transparent;border-radius:12px;background:#202226;color:inherit;font:inherit;text-align:left;cursor:pointer}
  .card:hover{background:#262930}
  .card.on{border-color:#8ab4f8;background:#1f2a3a}
  .card:focus-visible{outline:2px solid #8ab4f8;outline-offset:2px}
  .shot{display:flex;align-items:center;justify-content:center;aspect-ratio:16/9;overflow:hidden;border-radius:8px;background:#0d0e10}
  .shot img{max-width:100%;max-height:100%;object-fit:contain}
  .none{color:#5f6368;font-size:12px}
  .name{display:flex;align-items:center;gap:7px;min-width:0;padding:0 2px}
  .name span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .icon{flex:none;width:18px;height:18px}
  footer{display:flex;justify-content:flex-end;gap:10px;padding:14px 20px;border-top:1px solid #2a2c31}
  footer button{height:38px;padding:0 20px;border-radius:19px;font:600 14px 'Segoe UI',system-ui,sans-serif;cursor:pointer}
  .cancel{border:1px solid #3c4043;background:none;color:#8ab4f8}
  .cancel:hover{background:#1f2a3a}
  .share{border:0;background:#8ab4f8;color:#10233f}
  .share:disabled{background:#3c4043;color:#80868b;cursor:default}
</style></head><body>
<header><div><h1>Share your screen</h1><p>Only what you choose is shown to people in the call.</p></div><button class="x" id="close" aria-label="Cancel">&#x2715;</button></header>
<main>${section('Entire screen', screens)}${section('Windows', windows)}</main>
<footer><button class="cancel" id="cancel">Cancel</button><button class="share" id="share" disabled>Share</button></footer>
<script>
  let chosen = '';
  const share = document.getElementById('share');
  const cards = [...document.querySelectorAll('.card')];
  const select = (card) => {
    cards.forEach((each) => each.classList.toggle('on', each === card));
    chosen = card.dataset.id;
    share.disabled = false;
  };
  cards.forEach((card) => {
    card.addEventListener('click', () => select(card));
    card.addEventListener('dblclick', () => { select(card); window.picker.choose(chosen); });
  });
  share.addEventListener('click', () => chosen && window.picker.choose(chosen));
  document.getElementById('cancel').addEventListener('click', () => window.picker.choose(''));
  document.getElementById('close').addEventListener('click', () => window.picker.choose(''));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') window.picker.choose('');
    if (event.key === 'Enter' && chosen && !event.target.closest('#cancel, #close')) window.picker.choose(chosen);
  });
  if (cards[0]) { select(cards[0]); cards[0].focus(); }
</script></body></html>`;
}

/** Show the picker over `parent`. Resolves with the chosen source, or null if cancelled. */
async function pickSource(parent) {
  // The meeting window itself would only show the call inside the call, so it isn't offered.
  let own = '';
  try { own = parent && !parent.isDestroyed() ? parent.getMediaSourceId() : ''; } catch { /* older Electron */ }
  const sources = (await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: THUMB,
    fetchWindowIcons: true,
  })).filter((source) => (source.id.startsWith('screen:') || source.name) && source.id !== own).slice(0, MAX_SOURCES);
  if (!sources.length) return null;

  const bounds = parent && !parent.isDestroyed() ? parent.getBounds() : null;
  const width = Math.min(940, Math.max(640, (bounds?.width || 1000) - 80));
  const height = Math.min(680, Math.max(460, (bounds?.height || 760) - 80));
  const win = new BrowserWindow({
    width,
    height,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    modal: Boolean(parent && !parent.isDestroyed()),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#17181b',
    title: 'Share your screen',
    webPreferences: {
      preload: path.join(__dirname, 'pickerPreload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  return new Promise((resolve) => {
    let done = false;
    const finish = (source) => {
      if (done) return;
      done = true;
      ipcMain.removeListener('picker:choose', onChoose);
      if (!win.isDestroyed()) win.destroy();
      resolve(source);
    };
    const onChoose = (event, id) => {
      if (event.sender !== win.webContents) return;
      // Only ever a source we offered.
      finish(sources.find((source) => source.id === id) || null);
    };
    ipcMain.on('picker:choose', onChoose);
    win.on('closed', () => finish(null));
    win.once('ready-to-show', () => win.show());
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(sources))}`).catch(() => finish(null));
  });
}

module.exports = { pickSource };
