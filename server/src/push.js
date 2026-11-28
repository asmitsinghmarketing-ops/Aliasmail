// Phone and desktop notifications (Web Push): new mail and instant notes, even when Nextspace
// isn't open. Each browser that allows notifications sends its subscription here; the server
// sends through the browser's push service (Google, Apple, Mozilla), end-to-end encrypted.
// The signing keys (VAPID) are made once and kept in the database, the private one encrypted.
import crypto from 'node:crypto';
import webpush from 'web-push';
import config from './config.js';
import { db, save } from './store.js';
import { HttpError } from './errors.js';
import { seal, unseal } from './secret-box.js';
import { isVisibleTo } from './aliases.js';
import { callEvents, mailEvents, noteEvents } from './mail-events.js';
import { sendFirebase } from './firebase-push.js';

const PURPOSE = 'nextspace-push-key';
const MAX_DEVICES = 10; // per person
const FRESH_MS = 30 * 60e3; // only mail that arrived in the last half hour (not an import of old mail)

// How notifications are sent; tests swap in their own.
let send = (...args) => webpush.sendNotification(...args);
export const useSender = (fn) => { send = fn; };
let sendNative = sendFirebase;
export const useNativeSender = (fn) => { sendNative = fn; };
// Why the last Android delivery failed (shown by "Send a test", so it can be fixed without logs).
let lastNativeError = null;
export const lastNativeFailure = () => lastNativeError;

const state = () => {
  const p = (db().push ||= {});
  p.subscriptions ||= [];
  p.nativeSubscriptions ||= [];
  return p;
};

/** The signing keys, made on first use. */
function keys() {
  const p = state();
  let privateKey = p.vapid ? unseal(p.vapid.privateKey, PURPOSE) : '';
  if (!privateKey) {
    const made = webpush.generateVAPIDKeys();
    p.vapid = { publicKey: made.publicKey, privateKey: seal(made.privateKey, PURPOSE) };
    privateKey = made.privateKey;
    // Subscriptions made with old keys no longer work.
    p.subscriptions = [];
    save();
  }
  return { publicKey: p.vapid.publicKey, privateKey };
}

export const publicKey = () => keys().publicKey;

const contact = () => (config.appUrl ? config.appUrl : `mailto:${config.mailbox || 'admin@localhost'}`);

const view = (s) => ({ id: s.id, device: s.device, createdAt: s.createdAt, mail: s.mail, notes: s.notes, tasks: s.tasks, calls: s.calls });

const cleanToken = (value) => {
  const token = String(value || '').trim();
  if (!/^[A-Za-z0-9_:\-.]{40,4096}$/.test(token)) throw new HttpError(400, 'Invalid Android notification token');
  return token;
};

/** Register or update the installed Android app's Firebase token. */
export function subscribeNative(person, input = {}) {
  const token = cleanToken(input.token);
  const p = state();
  // The app registers again on every start and whenever Android rotates its token: keep the
  // choices this person already made for this phone. Another account on the phone starts fresh.
  const before = p.nativeSubscriptions.find((s) => s.token === token && s.person === person);
  const choice = (kind) => (kind in input ? input[kind] !== false : before ? before[kind] !== false : true);
  p.nativeSubscriptions = p.nativeSubscriptions.filter((s) => s.token !== token);
  const entry = {
    id: before?.id || crypto.randomUUID(), person, token,
    device: String(input.device || before?.device || 'Nextspace Android app').slice(0, 80),
    createdAt: before?.createdAt || new Date().toISOString(),
    mail: choice('mail'), notes: choice('notes'), tasks: choice('tasks'), calls: choice('calls'),
  };
  p.nativeSubscriptions.push(entry);
  const mine = p.nativeSubscriptions.filter((s) => s.person === person);
  for (const old of mine.slice(0, Math.max(0, mine.length - MAX_DEVICES))) p.nativeSubscriptions.splice(p.nativeSubscriptions.indexOf(old), 1);
  save();
  return view(entry);
}

export const nativeDevicesOf = (person) => state().nativeSubscriptions.filter((s) => s.person === person);
export const nativeDeviceFor = (person, token) => state().nativeSubscriptions.find((s) => s.person === person && s.token === token);

export function unsubscribeNative(person, token) {
  const clean = cleanToken(token);
  const p = state();
  p.nativeSubscriptions = p.nativeSubscriptions.filter((s) => !(s.person === person && s.token === clean));
  save();
}

export function updateNativeDevice(person, token, prefs = {}) {
  const s = nativeDeviceFor(person, cleanToken(token));
  if (!s) throw new HttpError(404, 'This Android app does not get notifications');
  for (const kind of ['mail', 'notes', 'tasks', 'calls']) if (kind in prefs) s[kind] = Boolean(prefs[kind]);
  save();
  return view(s);
}

/** This browser allows notifications: { subscription: { endpoint, keys: { p256dh, auth } }, device }. */
export function subscribe(person, input = {}) {
  const sub = input.subscription || {};
  const endpoint = String(sub.endpoint || '');
  const { p256dh, auth } = sub.keys || {};
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'Invalid subscription');
  }
  if (url.protocol !== 'https:' || !p256dh || !auth || String(p256dh).length > 200 || String(auth).length > 100) throw new HttpError(400, 'Invalid subscription');
  const p = state();
  // The same browser again (or now signed in as someone else): replace it.
  p.subscriptions = p.subscriptions.filter((s) => s.endpoint !== endpoint);
  const entry = {
    id: crypto.randomUUID(),
    person,
    endpoint,
    keys: { p256dh: String(p256dh), auth: String(auth) },
    device: String(input.device || 'Browser').slice(0, 80),
    createdAt: new Date().toISOString(),
    mail: input.mail !== false,
    notes: input.notes !== false,
    tasks: input.tasks !== false,
    calls: input.calls !== false,
  };
  p.subscriptions.push(entry);
  const mine = p.subscriptions.filter((s) => s.person === person);
  for (const old of mine.slice(0, Math.max(0, mine.length - MAX_DEVICES))) p.subscriptions.splice(p.subscriptions.indexOf(old), 1);
  save();
  return view(entry);
}

/** This browser stops notifications (or changes what it gets): by endpoint. */
export function unsubscribe(person, endpoint) {
  const p = state();
  p.subscriptions = p.subscriptions.filter((s) => !(s.person === person && s.endpoint === endpoint));
  save();
}

export function updateDevice(person, endpoint, prefs = {}) {
  const s = state().subscriptions.find((x) => x.person === person && x.endpoint === endpoint);
  if (!s) throw new HttpError(404, 'This device doesn’t get notifications');
  if ('mail' in prefs) s.mail = Boolean(prefs.mail);
  if ('notes' in prefs) s.notes = Boolean(prefs.notes);
  if ('tasks' in prefs) s.tasks = Boolean(prefs.tasks);
  if ('calls' in prefs) s.calls = Boolean(prefs.calls);
  save();
  return view(s);
}

export const devicesOf = (person) => state().subscriptions.filter((s) => s.person === person).map(view);
export const deviceFor = (person, endpoint) => state().subscriptions.find((s) => s.person === person && s.endpoint === endpoint);

/** Send one notification to every device of `person` that wants this kind. */
export async function notify(person, kind, payload, { web = true, native = true } = {}) {
  const targets = web ? state().subscriptions.filter((s) => s.person === person && s[kind] !== false) : [];
  const nativeTargets = native ? state().nativeSubscriptions.filter((s) => s.person === person && s[kind] !== false) : [];
  if (!targets.length && !nativeTargets.length) return 0;
  // Native FCM delivery does not need VAPID. Keeping it independent means an Android call can
  // still ring even if browser-push key storage is temporarily unavailable.
  const vapid = targets.length ? keys() : null;
  let sent = 0;
  await Promise.all(targets.map(async (s) => {
    try {
      await send({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), {
        vapidDetails: { subject: contact(), publicKey: vapid.publicKey, privateKey: vapid.privateKey },
        TTL: kind === 'mail' ? 6 * 3600 : kind === 'calls' ? 90 : 3600,
        urgency: 'high',
        topic: payload.tag?.replace(/[^\w-]/g, '').slice(0, 32) || undefined,
      });
      sent++;
    } catch (err) {
      // Gone (uninstalled, permission withdrawn): forget it. Other errors: try again next time.
      if (err.statusCode === 404 || err.statusCode === 410) {
        state().subscriptions = state().subscriptions.filter((x) => x !== s);
        save();
      } else {
        console.warn(`[push] couldn’t notify a device: ${err.statusCode || ''} ${String(err.body || err.message).slice(0, 120)}`);
      }
    }
  }));
  await Promise.all(nativeTargets.map(async (s) => {
    try {
      if (await sendNative(s.token, payload)) sent++;
    } catch (err) {
      if (err.gone) {
        state().nativeSubscriptions = state().nativeSubscriptions.filter((x) => x !== s);
        save();
      } else {
        lastNativeError = { message: String(err.message).slice(0, 200), at: new Date().toISOString() };
        console.warn(`[push] native Android delivery failed: ${lastNativeError.message}`);
      }
    }
  }));
  return sent;
}

const short = (text, n) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const senderName = (m) => m.from?.name || m.from?.address || 'Someone';

/**
 * New mail: one notification per person and batch ("Email from Prince Singh" or "3 new emails").
 * Browsers flag sites whose notifications look like spam or impersonation, and anyone can put any
 * name on an email. So the title says it's an email rather than showing a stranger's chosen name
 * alone, and only Primary mail notifies: not newsletters, promotions or automated messages.
 */
export function notifyNewMail(records) {
  const fresh = records.filter((r) => !r.arrivedAt || Date.now() - Date.parse(r.arrivedAt) < FRESH_MS);
  if (!fresh.length || fresh.length > 50) return; // nothing new, or a mailbox import: no flood
  const people = [...new Set([...state().subscriptions, ...state().nativeSubscriptions].filter((s) => s.mail !== false).map((s) => s.person))];
  for (const person of people) {
    const theirs = fresh.filter((m) => isVisibleTo(m, person) && m.from?.address !== person && (m.category || 'primary') === 'primary');
    if (!theirs.length) continue;
    const payload = theirs.length === 1
      ? { title: `Email from ${senderName(theirs[0])}`, body: short(theirs[0].subject || '(no subject)', 120), url: `/?message=${theirs[0].uid}`, tag: `mail-${theirs[0].uid}` }
      : { title: `${theirs.length} new emails`, body: short(theirs.slice(0, 3).map(senderName).join(', '), 120), url: '/', tag: 'mail-batch' };
    void notify(person, 'mail', { kind: 'mail', ...payload });
  }
}

/**
 * A ringing call stopped (answered elsewhere, declined, missed or the caller hung up): tell the
 * Android app so a phone that rang while Nextspace was closed stops ringing. Browsers close their
 * own call notification when the page sees the call end, so this goes to the app only.
 */
export async function notifyCallEnded(person, callId) {
  const targets = state().nativeSubscriptions.filter((s) => s.person === person && s.calls !== false);
  await Promise.all(targets.map((s) => sendNative(s.token, { kind: 'call-ended', callId, tag: `call-${callId}` }).catch(() => {})));
}

let started = false;
/** Listen for new mail and instant notes (once, at startup). */
export function startPush() {
  if (started) return;
  started = true;
  callEvents.on('ended', (to, response) => { if (response?.id) void notifyCallEnded(to, response.id); });
  mailEvents.on('arrived', notifyNewMail);
  noteEvents.on('note', (to, note) => {
    const files = note.files?.length ? `${note.files.length === 1 ? 'A file' : `${note.files.length} files`}` : '';
    const sender = note.fromName || note.from;
    for (const recipient of to.filter((a) => a !== note.from)) {
      // @mentioned, or marked Urgent: say so in the title, so it stands out on the lock screen.
      const urgent = note.priority === 'urgent' ? 'Urgent · ' : '';
      if ((note.mentions || []).includes(recipient)) {
        void notify(recipient, 'notes', {
          kind: 'note',
          title: `${urgent}${sender} mentioned you${note.group ? ` in ${note.groupName || 'a group'}` : ''}`,
          body: short(note.text || files || 'New note', 140),
          url: `/?notes=${encodeURIComponent(note.group ? `group:${note.group}` : note.from)}`,
          tag: `note-mention-${note.id}`,
        });
        continue;
      }
      void notify(recipient, 'notes', note.group
        ? {
          kind: 'note',
          title: `${urgent}${note.groupName || 'Group note'}`,
          body: short(`${sender}: ${note.text || files || 'New note'}`, 140),
          url: `/?notes=${encodeURIComponent(`group:${note.group}`)}`,
          tag: `note-group-${note.group}`,
        }
        : {
          kind: 'note',
          title: `${urgent}Note from ${sender}`,
          body: short(note.text || files || 'New note', 140),
          url: `/?notes=${encodeURIComponent(note.from)}`,
          tag: `note-${note.from}`,
        });
    }
  });
}
