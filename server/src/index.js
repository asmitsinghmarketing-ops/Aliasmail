import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import compression from 'compression';
import express from 'express';
import config from './config.js';
import { db, flush, load } from './store.js';
import { closeMailbox } from './mailbox.js';
import { liveSync } from './live-sync.js';
import { runScheduled } from './outbox.js';
import { readAvatar } from './avatars.js';
import { HttpError } from './errors.js';
import { driveEnabled } from './google-auth.js';
import authRoutes from './routes/auth.js';
import mailRoutes from './routes/mail.js';
import notesRoutes from './routes/notes.js';
import assistantRoutes from './routes/assistant.js';
import pushRoutes from './routes/push.js';
import tasksRoutes from './routes/tasks.js';
import notificationRoutes from './routes/notifications.js';
import automationRoutes from './routes/automations.js';
import callRoutes, { guestRouter as meetRoutes } from './routes/calls.js';
import { cloudflareTurnEnabled, startCloudflareTurn } from './cloudflare-turn.js';
import recordingRoutes from './routes/recordings.js';
import meetingRoutes from './routes/meetings.js';
import attendanceRoutes from './routes/attendance.js';
import { startPush } from './push.js';
import { startEmailAutomations } from './automations.js';
import { attachLive } from './live.js';
import adminRoutes from './routes/admin.js';

// Log what kills the process, so the host's runtime logs show why requests got a 502.
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaught exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => console.error('[error] unhandled rejection:', err));

await load();

// Marks which process owns the data folder (see checkDeployment).
const lockFile = path.join(path.dirname(config.dataFile), '.pid');

const app = express();
app.disable('x-powered-by');
// Real client IPs and HTTPS behind a proxy. TRUST_PROXY=true trusts one proxy hop of any kind.
// Otherwise only a proxy on this same machine (GoDaddy's, Passenger, a local nginx) is trusted:
// nobody outside can connect from loopback, so they can't forge X-Forwarded-For that way.
app.set('trust proxy', config.trustProxy ? 1 : 'loopback');

// Security headers. The CSP lets email HTML (shown in a sandboxed srcdoc frame, which inherits it)
// load images and inline styles, but no scripts other than the app's own.
// Google's Drive file picker (Insert from Drive) needs its loader script and its frames; only
// allowed when Drive is set up. Email bodies stay sandboxed without scripts either way.
const PICKER = driveEnabled() ? ' https://apis.google.com' : '';
const PICKER_FRAMES = driveEnabled() ? ' https://docs.google.com https://drive.google.com https://content.googleapis.com' : '';
// Attachments are uploaded by the browser straight to the PHP bridge's upload.php, next to its index.php.
let BRIDGE = '';
try { BRIDGE = ` ${new URL(config.mailBridge.url).origin}`; } catch {}
const CSP = [
  "default-src 'self'",
  `script-src 'self'${PICKER}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data: https:",
  `connect-src 'self'${PICKER}${BRIDGE}`,
  `frame-src 'self' about:${PICKER_FRAMES}`,
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

// FORCE_HTTPS=true: send plain-HTTP visitors to HTTPS (needs TRUST_PROXY=true behind GoDaddy's proxy).
if (config.forceHttps) {
  app.use((req, res, next) => {
    if (req.secure) return next();
    if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(301, `https://${req.hostname}${req.originalUrl}`);
    res.status(403).json({ error: 'Use HTTPS' });
  });
}

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    // Only the site name, never a path, so a website-restricted Google API key (Drive picker)
    // recognises AliasMail. Email bodies are stricter: their frame sends no referrer at all.
    'Referrer-Policy': 'strict-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    // Camera, microphone and screen for calls, and location when asked (Security settings): only
    // for this site, never for anything embedded in it, such as an email.
    'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), speaker-selection=(self), geolocation=(self), payment=()',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.path.startsWith('/api/')) {
    if (!req.path.startsWith('/api/avatars/')) res.set('Cache-Control', 'no-store');
  } else {
    res.set('Content-Security-Policy', CSP);
    // Ask Chrome/Edge for the phone model and Windows version, shown in "Where you're signed in".
    res.set('Accept-CH', 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version');
  }
  next();
});

// Compress the app's code and styles and the API's JSON. Nothing else from the API: attachment
// downloads report their progress, and the live event stream has to reach the browser at once.
app.use(compression({
  filter: (req, res) => (req.path.startsWith('/api/') && !String(res.getHeader('Content-Type')).includes('json') ? false : compression.filter(req, res)),
}));

// Requests that change something must carry this header. Browsers won't let another website add
// it to a request sent to us, which (with SameSite=Strict cookies) blocks cross-site request forgery.
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('X-Requested-With') === 'AliasMail') return next();
  res.status(403).json({ error: 'Request blocked' });
});

// Sign-in requests come from people who aren't signed in yet: keep them tiny. Only signed-in
// routes (sending mail with attachments) accept large bodies.
app.use('/api/auth', express.json({ limit: '16kb' }));
app.use(express.json({ limit: '35mb' }));

// Profile pictures. File names are random and change on every upload, so they cache forever.
app.get('/api/avatars/:file', async (req, res) => {
  const avatar = await readAvatar(req.params.file);
  if (!avatar) return res.status(404).end();
  res.set({ 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
  res.type(avatar.type).send(avatar.data);
});

app.use('/api/auth', authRoutes);
// Health check for the host (GoDaddy pings the site to see that the app started).
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Android App Links: lets the installed Android app open https://…/join/… and other Nextspace
// links itself. The fingerprint is the SHA-256 of the key every published APK is signed with
// (client/android-tools/AndroidHome/debug.keystore, see client/scripts/release-android.mjs).
app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'com.nexternconsultancy.nextspace',
      sha256_cert_fingerprints: ['95:BD:C2:3C:A5:9C:F8:22:AE:41:0B:7E:2E:54:7E:79:BF:FE:AA:E2:59:81:8F:88:16:BD:E3:FC:54:D8:D4:06'],
    },
  }]);
});

// Public Android installer linked from /install. Keep it outside client/dist so Capacitor does not
// package a copy of the APK inside itself. The stable URL always downloads the current tested build.
const androidInstaller = path.resolve(config.clientDist, '../../downloads/nextspace-android.apk');
let androidInstallerChecksum = { key: '', sha256: '' };

async function currentAndroidInstaller() {
  const stat = await fs.promises.stat(androidInstaller);
  const key = `${stat.size}:${stat.mtimeMs}`;
  if (androidInstallerChecksum.key !== key) {
    const sha256 = await new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      fs.createReadStream(androidInstaller).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
    });
    androidInstallerChecksum = { key, sha256 };
  }
  return {
    platform: 'android',
    sha256: androidInstallerChecksum.sha256,
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
    url: `/downloads/nextspace-android.apk?v=${androidInstallerChecksum.sha256.slice(0, 12)}`,
  };
}

app.get('/api/app/android-update', async (_req, res, next) => {
  try {
    if (!fs.existsSync(androidInstaller)) return res.status(404).json({ error: 'Android app is not available yet.' });
    res.set('Cache-Control', 'no-cache');
    return res.json(await currentAndroidInstaller());
  } catch (error) {
    return next(error);
  }
});

app.get('/downloads/nextspace-android.apk', (req, res, next) => {
  if (!fs.existsSync(androidInstaller)) return res.status(404).send('Android app is not available yet.');
  res.set({
    'Cache-Control': 'no-cache',
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Disposition': 'attachment; filename="Nextspace-Android.apk"',
  });
  return res.sendFile(androidInstaller, (err) => (err ? next(err) : undefined));
});

// Native Windows desktop installer. scripts/release-desktop.mjs writes client/desktop/latest.json
// (version, file, SHA-256) next to the installer; installed apps compare it with their own version.
const desktopDir = path.resolve(config.clientDist, '../desktop');
const desktopManifestPath = path.join(desktopDir, 'latest.json');
// GoDaddy deploys from GitHub without Git LFS files, so the installer there is only a small pointer:
// the real file then comes from GitHub's LFS media host, at the same branch.
const desktopMediaBase = 'https://media.githubusercontent.com/media/asmitsinghmarketing-ops/Aliasmail/main/client/desktop/';
const legacyDesktop = { version: '1.0.0', file: 'Nextspace-Desktop-1.0.0-Setup.exe', sha256: '' };

function desktopManifest() {
  try {
    const manifest = JSON.parse(fs.readFileSync(desktopManifestPath, 'utf8'));
    if (manifest?.version && /^[\w.-]+\.exe$/.test(manifest.file || '')) return manifest;
  } catch {
    // No release written yet: the original 1.0.0 installer.
  }
  return legacyDesktop;
}

app.get('/api/app/desktop-update', (_req, res) => {
  const manifest = desktopManifest();
  res.set('Cache-Control', 'no-cache');
  res.json({
    platform: 'windows',
    version: manifest.version,
    sha256: manifest.sha256 || null,
    size: manifest.size || null,
    releasedAt: manifest.releasedAt || null,
    url: `/downloads/nextspace-desktop.exe?v=${encodeURIComponent(manifest.version)}`,
  });
});

app.get('/downloads/nextspace-desktop.exe', async (req, res, next) => {
  const { file } = desktopManifest();
  const installer = path.join(desktopDir, file);
  const localSize = await fs.promises.stat(installer).then((stat) => stat.size).catch(() => 0);
  if (localSize < 1_000_000) {
    res.set('Cache-Control', 'no-cache');
    return res.redirect(302, desktopMediaBase + encodeURIComponent(file));
  }
  res.set({
    'Cache-Control': 'no-cache',
    'Content-Type': 'application/vnd.microsoft.portable-executable',
    'Content-Disposition': 'attachment; filename="Nextspace-Desktop-Setup.exe"',
  });
  return res.sendFile(installer, (err) => (err ? next(err) : undefined));
});

// A page that broke in someone's browser (ErrorBoundary) reports where, for the runtime logs.
// No message content; at most 30 reports a minute so it can't flood the log.
let clientErrors = { minute: 0, count: 0 };
app.post('/api/client-error', (req, res) => {
  const minute = Math.floor(Date.now() / 60_000);
  if (clientErrors.minute !== minute) clientErrors = { minute, count: 0 };
  if (++clientErrors.count <= 30) {
    const b = req.body ?? {};
    const line = (v, n) => String(v ?? '').replace(/\s+/g, ' ').slice(0, n);
    console.warn(`[client-error] ${line(b.message, 300)} | at ${line(b.stack, 1500)} | in ${line(b.components, 600)} | page ${line(b.page, 100)} | ${line(b.browser, 200)}`);
  }
  res.status(204).end();
});
app.use('/api/mail', mailRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/assistant', assistantRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/automations', automationRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/meet', meetRoutes); // meeting links: guests without an account
app.use('/api/recordings', recordingRoutes);
app.use('/api/meetings', meetingRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Serve the built React app in production (npm run build in ../client).
if (fs.existsSync(config.clientDist)) {
  // Built files have a hash of their content in the name, so a browser can keep them for good. A
  // file that is gone (an old tab after a release) is a 404, not the app's page in its place.
  app.use('/assets', express.static(path.join(config.clientDist, 'assets'), { immutable: true, maxAge: '1y', index: false }));
  app.use('/assets', (req, res) => res.status(404).end());
  app.use(express.static(config.clientDist));
  app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(path.join(config.clientDist, 'index.html')) : next()));
}

app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (!(err instanceof HttpError) && status >= 500) console.error(err);
  // Don't leak internal error details to the browser.
  const message = err instanceof HttpError || status < 500 ? err.message : 'Something went wrong on the server';
  // The host's CDN replaces 502/503/504 answers with its own "Bad gateway" page, which would
  // hide the reason ("waking up" in the browser). Mail server problems go out as 500 instead.
  res.status([502, 503, 504].includes(status) ? 500 : status).json({ error: message || 'Something went wrong' });
});

// Fetch the first short-lived TURN sign-in before accepting calls. A failed provider request is
// logged by cloudflare-turn and startup continues, so the rest of Nextspace remains available.
await startCloudflareTurn();
const server = app.listen(config.port, () => console.log(`Nextspace API running on http://localhost:${config.port}`));
// Live WebSocket for the mailbox: mail changes, instant notes, who is online and typing.
attachLive(server);
// Notifications for new mail and instant notes.
startPush();
startEmailAutomations();
checkDeployment();

if (config.configured) {
  liveSync.start();
  setInterval(runScheduled, 30_000);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    liveSync.stop();
    await closeMailbox();
    await flush();
    releaseLock();
    process.exit(0);
  });
}

/* ---------------------------------- deployment checks ---------------------------------- */

function releaseLock() {
  try {
    if (fs.readFileSync(lockFile, 'utf8') === String(process.pid)) fs.rmSync(lockFile);
  } catch {
    /* already gone */
  }
}

/** Loud warnings for settings that are unsafe on a public server. */
function checkDeployment() {
  const warn = (msg) => console.warn(`\n[SECURITY] ${msg}\n`);
  const appDir = path.resolve(path.dirname(config.dataFile), '..');

  // Anything inside public_html can be downloaded directly by Apache: .env, the data file, secrets.
  if (/[\\/]public_html([\\/]|$)/i.test(appDir) || /[\\/]public_html([\\/]|$)/i.test(config.dataFile)) {
    warn(`The app or its data is inside public_html (${appDir}). Move it outside public_html - otherwise .env and data/db.json can be downloaded from the web.`);
  }
  if (process.env.NODE_ENV === 'production') {
    if (!config.cookieSecure) warn('NODE_ENV=production but COOKIE_SECURE is not true. Serve over HTTPS and set COOKIE_SECURE=true.');
    if (!config.trustProxy) console.warn('[security] TRUST_PROXY is not set: client IPs are taken from a proxy on this machine only. If sign-in activity shows 127.0.0.1 or a private address for everyone, set TRUST_PROXY=true.');
    if (!config.calls.turnUrls.length && !cloudflareTurnEnabled()) console.warn('[calls] No TURN relay is set. Calls between people on office Wi-Fi, mobile hotspots or VPNs will stay on "Connecting…". Set CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN (Cloudflare Realtime TURN), or CALL_TURN_URLS with CALL_TURN_USERNAME and CALL_TURN_CREDENTIAL (or CALL_TURN_SECRET for coturn).');
  }
  if (config.forceHttps && !config.trustProxy) warn('FORCE_HTTPS=true without TRUST_PROXY=true can redirect forever behind a proxy.');
  if (config.admin.password && config.admin.password.length < 12) warn('ADMIN_PASSWORD is shorter than 12 characters. Use a long, unique password.');
  if (!db().owner.mfa?.enabled) console.warn('[security] The admin account has no 2-Step Verification yet (Mailbox → Settings → Security).');

  // The JSON data file must only be written by one process. Hosting that starts several copies
  // of the app (some Passenger setups) would overwrite each other's changes.
  try {
    const other = Number(fs.readFileSync(lockFile, 'utf8'));
    if (other && other !== process.pid) {
      process.kill(other, 0); // throws if that process is gone
      warn(`Another Nextspace process (pid ${other}) is using ${path.dirname(config.dataFile)}. Run only ONE instance, or data will be lost.`);
    }
  } catch {
    /* no lock, or a stale one */
  }
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, String(process.pid));
  process.on('exit', releaseLock);
}
