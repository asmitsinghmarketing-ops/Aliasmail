import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env') });

const env = (key, fallback = '') => process.env[key]?.trim() || fallback;
/**
 * Firebase service-account settings, forgiving about how they were pasted into a hosting panel:
 * surrounding quotes, "\n" written out instead of line breaks, Windows line endings, or the whole
 * downloaded JSON file in FIREBASE_SERVICE_ACCOUNT.
 */
function firebaseSettings() {
  const unquote = (value) => String(value || '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
  let json = null;
  const whole = unquote(env('FIREBASE_SERVICE_ACCOUNT'));
  if (whole) {
    try { json = JSON.parse(whole); } catch { console.warn('[config] FIREBASE_SERVICE_ACCOUNT is not valid JSON; using FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY'); }
  }
  const privateKey = unquote(json?.private_key || env('FIREBASE_PRIVATE_KEY'))
    .replace(/\\r/g, '')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n');
  const settings = {
    projectId: unquote(json?.project_id || env('FIREBASE_PROJECT_ID')),
    clientEmail: unquote(json?.client_email || env('FIREBASE_CLIENT_EMAIL')),
    privateKey,
  };
  if (settings.privateKey && !/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(settings.privateKey)) {
    console.warn('[config] FIREBASE_PRIVATE_KEY looks cut off or mangled: it should run from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY-----');
  }
  return settings;
}

const bool = (key, fallback) => {
  const value = env(key);
  return value ? value.toLowerCase() === 'true' : fallback;
};

const mailUser = env('MAIL_USER');
const mailPassword = env('MAIL_PASSWORD');
const mailBridgeUrl = env('MAIL_BRIDGE_URL').replace(/\/$/, '');
const mailBridgeToken = env('MAIL_BRIDGE_TOKEN');

// Without a JWT_SECRET, generate one once and keep it beside the data file, so sign-ins and
// encrypted secrets survive restarts.
function jwtSecret(dataFile) {
  const fromEnv = env('JWT_SECRET');
  if (fromEnv && fromEnv !== 'change-me') return fromEnv;
  const file = path.join(path.dirname(dataFile), '.secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const secret = crypto.randomBytes(48).toString('base64');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, secret, { mode: 0o600 });
    console.warn(`[config] JWT_SECRET not set - generated one in ${file}`);
    return secret;
  }
}

// Hosting providers name database settings differently: accept a full URL under common names,
// or build one from separate host / user / password / name variables.
function findDatabaseUrl() {
  for (const key of ['DATABASE_URL', 'MYSQL_URL', 'MYSQL_DATABASE_URL', 'DB_URL', 'POSTGRES_URL', 'PG_URL']) {
    if (env(key)) return env(key);
  }
  for (const prefix of ['DB_', 'MYSQL_', 'DATABASE_']) {
    const host = env(`${prefix}HOST`);
    const user = env(`${prefix}USER`) || env(`${prefix}USERNAME`);
    const name = env(`${prefix}NAME`) || env(`${prefix}DATABASE`) || (prefix === 'MYSQL_' ? '' : env(`${prefix}DB`));
    if (!host || !user || !name) continue;
    const password = env(`${prefix}PASSWORD`) || env(`${prefix}PASS`);
    const scheme = /^(postgres|pg)/i.test(env(`${prefix}DIALECT`) || env(`${prefix}TYPE`) || env(`${prefix}CONNECTION`)) ? 'postgres' : 'mysql';
    const port = env(`${prefix}PORT`, scheme === 'postgres' ? '5432' : '3306');
    const e = encodeURIComponent;
    return `${scheme}://${e(user)}:${e(password)}@${host}:${port}/${e(name)}`;
  }
  return '';
}

// Refuse an ephemeral production store instead of silently recreating accounts.
const databaseUrl = findDatabaseUrl();
if (databaseUrl) {
  let protocol;
  try { protocol = new URL(databaseUrl).protocol; } catch { throw new Error('DATABASE_URL must be a valid MySQL or PostgreSQL connection URL'); }
  if (!['mysql:', 'postgres:', 'postgresql:'].includes(protocol)) throw new Error('DATABASE_URL must use mysql://, postgres://, or postgresql://');
}
if (process.env.NODE_ENV === 'production') {
  if (!databaseUrl && !bool('ALLOW_FILE_STORAGE', false)) {
    // Names only, never values, so the host's log shows what the provider actually set.
    const seen = Object.keys(process.env).filter((k) => /DB|DATABASE|MYSQL|POSTGRES|^PG/i.test(k));
    throw new Error(`Persistent storage is required: set DATABASE_URL (or DB_HOST, DB_USER, DB_PASSWORD, DB_NAME) in the hosting environment. Database-related variables found: ${seen.join(', ') || 'none'}. Local files may be erased on redeploy. Use ALLOW_FILE_STORAGE=true only with a persistent DATA_FILE volume.`);
  }
  if (!env('JWT_SECRET') || env('JWT_SECRET') === 'change-me') {
    throw new Error('Set a stable JWT_SECRET in the hosting environment before deploying. A generated local secret does not survive rebuilds.');
  }
}
const dataFile = path.resolve(root, env('DATA_FILE', 'data/db.json'));
const list = (value) => value.split(',').map((item) => item.trim()).filter(Boolean);
const organizationId = env('ORGANIZATION_ID');
const multiTenant = bool('MULTI_TENANT', false);
if (multiTenant && !organizationId) {
  throw new Error('MULTI_TENANT=true requires ORGANIZATION_ID for this application instance');
}

const config = {
  port: Number(env('PORT', '4000')),
  jwtSecret: jwtSecret(dataFile),
  admin: {
    email: env('ADMIN_EMAIL', mailUser).toLowerCase(),
    password: env('ADMIN_PASSWORD'),
  },
  mailbox: mailUser.toLowerCase(),
  configured: Boolean(mailUser && (mailPassword || (mailBridgeUrl && mailBridgeToken))),
  mailBridge: { url: mailBridgeUrl, token: mailBridgeToken, configured: Boolean(mailBridgeUrl && mailBridgeToken) },
  // Existing bridge installations stay on the bridge until direct access is enabled.
  mailTransport: env('MAIL_TRANSPORT', mailBridgeUrl && mailBridgeToken ? 'bridge' : 'direct').toLowerCase(),
  folders: { inbox: env('MAIL_INBOX_FOLDER', 'INBOX'), sent: env('MAIL_SENT_FOLDER'), spam: env('MAIL_SPAM_FOLDER'), trash: env('MAIL_TRASH_FOLDER') },
  messageCache: {
    enabled: bool('MESSAGE_CACHE_ENABLED', true),
    maxBytes: Math.max(1, Number(env('MESSAGE_CACHE_MB', '250')) || 250) * 1024 * 1024,
    maxAgeMs: Math.max(1, Number(env('MESSAGE_CACHE_DAYS', '30')) || 30) * 86400_000,
  },
  imap: {
    host: env('IMAP_HOST', 'imap.secureserver.net'),
    port: Number(env('IMAP_PORT', '993')),
    secure: bool('IMAP_SECURE', true),
    auth: { user: mailUser, pass: mailPassword },
    logger: false,
    // Fail fast when the host blocks the port, instead of outlasting the proxy (which shows 502).
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
  },
  smtp: {
    host: env('SMTP_HOST', 'smtpout.secureserver.net'),
    port: Number(env('SMTP_PORT', '465')),
    secure: bool('SMTP_SECURE', true),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    // SMTP_AUTH=false for GoDaddy shared hosting's local relay (SMTP_HOST=localhost, port 25),
    // which accepts mail from the server without a login.
    ...(bool('SMTP_AUTH', true) && { auth: { user: mailUser, pass: mailPassword } }),
  },
  syncIntervalMs: Number(env('SYNC_INTERVAL_SECONDS', '60')) * 1000,
  // While someone has the app open, check the INBOX this often (at least every 5 seconds).
  liveSyncMs: Math.max(5, Number(env('LIVE_SYNC_SECONDS', '10')) || 10) * 1000,
  // Sign-in lifetime: sessions end after SESSION_DAYS, or after SESSION_IDLE_HOURS without use.
  sessionDays: Number(env('SESSION_DAYS', '7')),
  sessionIdleHours: Number(env('SESSION_IDLE_HOURS', '24')),
  // How long "don't ask again on this device" skips the authenticator code.
  mfaTrustDays: Number(env('MFA_TRUST_DAYS', '30')),
  // Set true when served over HTTPS (cookies are then Secure even behind a proxy).
  cookieSecure: bool('COOKIE_SECURE', false),
  trustProxy: bool('TRUST_PROXY', false),
  forceHttps: bool('FORCE_HTTPS', false),
  // "Sign in with Google": an OAuth client from Google Cloud. Unset = the button is hidden.
  // APP_URL (e.g. https://mail.example.com) builds the redirect URI; otherwise the request's own.
  google: {
    clientId: env('GOOGLE_CLIENT_ID'),
    clientSecret: env('GOOGLE_CLIENT_SECRET'),
    authUrl: env('GOOGLE_AUTH_URL', 'https://accounts.google.com/o/oauth2/v2/auth'),
    tokenUrl: env('GOOGLE_TOKEN_URL', 'https://oauth2.googleapis.com/token'),
    revokeUrl: env('GOOGLE_REVOKE_URL', 'https://oauth2.googleapis.com/revoke'),
    // Google Drive (Insert from Drive): a browser API key restricted to this site, and the
    // Cloud project number, both used by Google's file picker. Unset = Drive is hidden.
    apiKey: env('GOOGLE_API_KEY'),
    appId: env('GOOGLE_PROJECT_NUMBER'),
    driveApiUrl: env('GOOGLE_DRIVE_API_URL', 'https://www.googleapis.com/drive/v3'),
    // Google Meet (needs the Calendar API on in the Cloud project). GOOGLE_MEET=off hides it.
    meet: bool('GOOGLE_MEET', true),
    calendarApiUrl: env('GOOGLE_CALENDAR_API_URL', 'https://www.googleapis.com/calendar/v3'),
    // Google Chat, on trial: Google documents its API for Workspace accounts only, so Settings
    // offers a test with the person's own account first. GOOGLE_CHAT=off hides it.
    chat: bool('GOOGLE_CHAT', true),
    chatApiUrl: env('GOOGLE_CHAT_API_URL', 'https://chat.googleapis.com/v1'),
  },
  // The Assistant (assistant.js): Claude through the Anthropic API, or Google Gemini (for
  // testing on its free tier). Off until a key is set. ASSISTANT_PROVIDER picks one when both
  // keys are set; otherwise whichever key there is.
  assistant: {
    apiKey: env('ANTHROPIC_API_KEY'),
    model: env('ASSISTANT_MODEL', 'claude-opus-5-5'),
    effort: env('ASSISTANT_EFFORT', 'medium'),
    provider: env('ASSISTANT_PROVIDER').toLowerCase(),
    geminiKey: env('GEMINI_API_KEY'),
    geminiModel: env('GEMINI_MODEL', 'gemini-3.8-flash'),
    // How much Gemini thinks before answering: low is much faster; high for harder requests;
    // off leaves it to the model's own default.
    geminiThinking: env('GEMINI_THINKING', 'low').toLowerCase(),
    geminiUrl: env('GEMINI_API_URL', 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, ''),
    // OpenRouter (or any OpenAI-style service via OPENROUTER_URL). The model must support tools.
    openrouterKey: env('OPENROUTER_API_KEY'),
    openrouterModel: env('OPENROUTER_MODEL'),
    openrouterUrl: env('OPENROUTER_URL', 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
  },
  // Team calls. STUN lets browsers find each other; TURN relays for networks that block direct
  // connections (many offices). See "Calls" in README.md.
  calls: {
    stunUrls: list(env('CALL_STUN_URLS', 'stun:stun.l.google.com:19302')),
    turnUrls: list(env('CALL_TURN_URLS')),
    turnSecret: env('CALL_TURN_SECRET'),
    turnUsername: env('CALL_TURN_USERNAME'),
    turnCredential: env('CALL_TURN_CREDENTIAL'),
    // Cloudflare Realtime TURN (dashboard → Realtime → TURN Server): used instead of CALL_TURN_* when set.
    cloudflareTurnKeyId: env('CLOUDFLARE_TURN_KEY_ID'),
    cloudflareTurnToken: env('CLOUDFLARE_TURN_API_TOKEN'),
    // Realtime SFU app credentials. CALLS_APP_* are Cloudflare's example-project names; the
    // explicit names make their purpose clearer on hosting dashboards. Never send the secret.
    cloudflareSfuAppId: env('CLOUDFLARE_SFU_APP_ID', env('CALLS_APP_ID')),
    cloudflareSfuAppSecret: env('CLOUDFLARE_SFU_APP_SECRET', env('CALLS_APP_SECRET')),
    turnTtlSeconds: Math.max(600, Number(env('CALL_TURN_TTL_SECONDS', '14400')) || 14400),
    // Call recordings kept in the app (database or data folder): oldest go first past either limit.
    recordingKeepDays: Math.max(1, Number(env('RECORDING_KEEP_DAYS', '15')) || 15),
    recordingMaxMb: Math.max(100, Number(env('RECORDING_MAX_MB', '5000')) || 5000),
  },
  // Firebase Cloud Messaging wakes the installed Android app for incoming calls. These are the
  // three fields from a Firebase service-account JSON file; keep the private key in server env.
  // Either the three fields, or the whole JSON file pasted into FIREBASE_SERVICE_ACCOUNT.
  firebase: firebaseSettings(),
  appUrl: env('APP_URL').replace(/\/$/, ''),
  // Approximate sign-in locations via ipapi.co (sends the visitor's IP there). IP_LOCATION=off disables it.
  ipLocation: env('IP_LOCATION', 'on').toLowerCase() !== 'off',
  dataFile,
  organizationId,
  multiTenant,
  // mysql://user:pass@host:3306/db or postgres://user:pass@host:5432/db. Unset: use dataFile.
  databaseUrl,
  databaseSsl: bool('DATABASE_SSL', false),
  clientDist: path.resolve(root, '../client/dist'),
};

if (!['bridge', 'direct', 'auto'].includes(config.mailTransport)) throw new Error('MAIL_TRANSPORT must be bridge, direct, or auto');

if (!config.configured) console.warn('[config] MAIL_USER or PHP mail bridge settings missing - mailbox sync is disabled.');
// Which way mail goes, so a missing or misnamed variable shows up in the host's log at startup.
if (config.mailBridge.configured) {
  let where = 'an invalid MAIL_BRIDGE_URL';
  try { where = new URL(config.mailBridge.url).origin; } catch {}
  console.log(`[config] Mail goes through the PHP bridge at ${where} (MAIL_TRANSPORT=${config.mailTransport})`);
} else {
  console.warn(`[config] PHP bridge NOT used (MAIL_BRIDGE_URL ${mailBridgeUrl ? 'set' : 'missing'}, MAIL_BRIDGE_TOKEN ${mailBridgeToken ? 'set' : 'missing'}): sending directly to ${config.smtp.host}:${config.smtp.port}`);
}
if (!config.admin.password) console.warn('[config] ADMIN_PASSWORD missing - admin login is disabled.');

export default config;
