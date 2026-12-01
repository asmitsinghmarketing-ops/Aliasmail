// Admin console API: manage aliases and every message in the real mailbox.
import net from 'node:net';
import tls from 'node:tls';
import { Router } from 'express';
import config from '../config.js';
import { db, save } from '../store.js';
import { endSessions, signOutAccount } from '../sessions.js';
import { audit } from '../audit.js';
import { PALETTE, aliasesOf, createAlias, createRole, deleteAlias, deleteRole, findAliasById, typeOf, updateAlias, updateRole, withCounts } from '../aliases.js';
import { requireAuth } from '../auth.js';
import { GatewayError, gatewaySend } from '../godaddy-gateway.js';
import { cacheOf, deleteFromServer, fetchParsed, prefetch, recentReceives, recentSends, sendPart, syncInbox, testConnection } from '../mailbox.js';
import { bodyOf, byDateDesc, matchesQuery, paginate, toUidList } from '../util.js';
import { HttpError, describeError } from '../errors.js';
import { liveSync } from '../live-sync.js';
import { revokeToken } from '../google-auth.js';
import { chatAccess, driveAccess, meetAccess } from '../google-drive.js';
import { signInLockedUntil, unlockSignIn, unseal } from '../security.js';
import { CALL_QUALITY_RETENTION_MS, summarizeCallQuality } from '../call-quality.js';

const router = Router();
router.use(requireAuth('admin'));

// Inbox mail belongs to the aliases it was delivered to; sent mail to the alias it came from.
const ownersOf = (m, folder) => (folder === 'sent' ? db().aliases.filter((a) => a.address === m.from.address) : aliasesOf(m));
const folderParam = (value) => (value === 'sent' ? 'sent' : 'inbox');

router.get('/call-quality', (req, res) => {
  const requestedDays = Math.max(1, Math.min(7, Number(req.query.days) || 7));
  const since = Date.now() - Math.min(CALL_QUALITY_RETENTION_MS, requestedDays * 24 * 60 * 60_000);
  const items = (db().callQuality || []).filter((item) => Number(item.at) >= since);
  res.json({
    retentionDays: 7,
    since,
    summary: summarizeCallQuality(items),
    recent: items.slice(-200).reverse(),
  });
});

const adminSummary = (m, folder = 'inbox') => ({
  id: m.uid,
  subject: m.subject,
  from: m.from,
  to: m.to,
  cc: m.cc,
  date: m.date,
  snippet: m.snippet || '',
  size: m.size,
  hasAttachments: m.hasAttachments,
  aliases: ownersOf(m, folder).map((a) => ({ address: a.address, color: a.color })),
});

function getAlias(req) {
  const alias = findAliasById(req.params.id);
  if (!alias) throw new HttpError(404, 'Alias not found');
  return alias;
}

// Where the time goes: the last sends (browser → app → bridge → relay) and the last new messages
// (sent → reached the mailbox → seen by AliasMail), plus the last mail check.
// Which of GoDaddy's mail servers and ports this app's own host can reach (sending straight from
// here would skip the bridge's slow relay). Only connects and reads the greeting: nothing is
// sent and nobody signs in. A fixed list, so it can't be used to probe other places.
const SMTP_TARGETS = [
  { host: 'smtpout.secureserver.net', port: 465, tls: true },
  { host: 'smtpout.secureserver.net', port: 587 },
  { host: 'smtpout.secureserver.net', port: 25 },
  { host: 'smtpout.secureserver.net', port: 80 },
  { host: 'smtpout.secureserver.net', port: 3535 },
  { host: 'relay-hosting.secureserver.net', port: 25 },
];
function probe({ host, port, tls: secure }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const done = (result) => {
      socket.destroy();
      resolve({ target: `${host}:${port}${secure ? ' (SSL)' : ''}`, ms: Date.now() - started, ...result });
    };
    const socket = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    socket.setTimeout(8000, () => done({ open: false, error: 'timed out' }));
    socket.once('error', (err) => done({ open: false, error: err.code || err.message }));
    socket.once('data', (chunk) => done({ open: true, greeting: chunk.toString().split(/\r?\n/)[0].slice(0, 160) }));
  });
}
router.get('/smtp-check', async (req, res) => {
  res.json({ results: await Promise.all(SMTP_TARGETS.map(probe)) });
});

/* ----- outside mail through GoDaddy's Node gateway ----- */

router.get('/sending', (req, res) => res.json({ ...db().sending, picturesLinkable: Boolean(config.appUrl) }));

router.patch('/sending', (req, res) => {
  for (const key of ['gateway', 'gatewayReplies']) {
    if (typeof req.body?.[key] === 'boolean') db().sending[key] = req.body[key];
  }
  save();
  audit(req, 'admin-changed-sending', req.user.email, `gateway ${db().sending.gateway ? 'on' : 'off'}, replies ${db().sending.gatewayReplies ? 'on' : 'off'}`);
  res.json({ ...db().sending, picturesLinkable: Boolean(config.appUrl) });
});

/** Send one test email through the gateway, to see whether it works here and how fast. */
router.post('/sending/test', async (req, res) => {
  const to = String(req.body?.to || '').trim().toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) throw new HttpError(400, 'Enter the email address to send the test to');
  const started = Date.now();
  try {
    const { messageId } = await gatewaySend({
      to: [to],
      subject: 'Nextspace test: sending through GoDaddy’s Node gateway',
      text: `This test was sent by Nextspace through GoDaddy's Node.js email gateway at ${new Date().toISOString()}.\nIf it arrived quickly, outside mail can go this way.`,
      from: config.mailbox,
    });
    res.json({ ok: true, ms: Date.now() - started, messageId, sentAt: new Date().toISOString() });
  } catch (err) {
    res.json({ ok: false, ms: Date.now() - started, reason: err.message, notSent: err instanceof GatewayError ? err.notSent : null });
  }
});

router.get('/timings', (req, res) => {
  res.json({ sends: recentSends, receives: recentReceives, lastCheck: db().sync.lastRun || null, checking: liveSync.status() });
});

router.get('/overview', (req, res) => {
  const msgs = Object.values(db().messages);
  res.json({
    mailbox: config.mailbox,
    configured: config.configured,
    sync: { ...db().sync, checking: liveSync.status() },
    palette: PALETTE,
    totals: {
      messages: msgs.length,
      aliases: db().aliases.length,
      unassigned: msgs.filter((m) => aliasesOf(m).length === 0).length,
      sent: Object.keys(db().sentBox.messages).length,
    },
    aliases: db().aliases.map((a) => withLock(withCounts(a))),
  });
});

router.post('/sync', async (req, res) => res.json(await syncInbox()));
/** Check mail access from PHP, where the provider permits the mailbox ports. */
router.get('/network-check', async (req, res) => {
  try {
    const result = await testConnection();
    res.json({ results: [
      { purpose: 'IMAP (PHP host)', target: `${config.imap.host}:${config.imap.port}`, ok: result.imap },
      { purpose: 'SMTP (PHP host)', target: `${config.smtp.host}:${config.smtp.port}`, ok: result.smtp },
    ], dns: [] });
  } catch (err) {
    res.json({ results: [{ purpose: 'PHP mail bridge', target: config.mailBridge.url || '(not configured)', ok: false, error: describeError(err) }], dns: [] });
  }
});

router.post('/test-connection', async (req, res) => {
  try {
    res.json(await testConnection());
  } catch (err) {
    throw new HttpError(502, `Connection failed: ${err instanceof HttpError ? err.message : describeError(err)}`);
  }
});

// Addresses on the mailbox's domain that are receiving mail but aren't registered yet -
// i.e. aliases already set up at GoDaddy that still need a login here.
router.get('/aliases/detected', (req, res) => {
  const domain = config.mailbox.split('@')[1];
  const registered = new Set(db().aliases.map((a) => a.address));
  const counts = {};
  for (const msg of Object.values(db().messages)) {
    for (const address of msg.recipients) {
      if (address.endsWith(`@${domain}`) && address !== config.mailbox && !registered.has(address)) {
        counts[address] = (counts[address] || 0) + 1;
      }
    }
  }
  res.json(Object.entries(counts).map(([address, messages]) => ({ address, messages })).sort((a, b) => b.messages - a.messages));
});

router.post('/aliases', async (req, res) => res.status(201).json(withCounts(await createAlias(req.body ?? {}))));

router.patch('/aliases/:id', async (req, res) => {
  const alias = await updateAlias(getAlias(req), req.body ?? {});
  // A new password from the admin is a lock-out: the old Google sign-in goes too.
  if (req.body?.password && alias.google) {
    audit(req, 'google-disconnected', alias.address, `by ${req.user.email} (new password)`);
    for (const [feature, cache] of [['drive', driveAccess], ['meet', meetAccess], ['chat', chatAccess]]) {
      if (!alias.google[feature]) continue;
      try {
        void revokeToken(unseal(alias.google[feature].refresh));
      } catch {
        /* unreadable token: nothing to revoke */
      }
      cache.delete(`user:${alias.address}`);
    }
    delete alias.google;
    save();
  }
  // A new password, disabling the alias or making it a shared (sign-in-less) group mailbox
  // signs that person out everywhere.
  if (req.body?.password || req.body?.active === false || typeOf(alias) === 'group') signOutAccount('user', alias.address);
  if (req.body?.type) audit(req, 'admin-set-mailbox-type', alias.address, `${typeOf(alias)} by ${req.user.email}`);
  if (req.body?.password) audit(req, 'admin-set-password', alias.address, `by ${req.user.email}`);
  if (typeof req.body?.active === 'boolean') audit(req, req.body.active ? 'admin-enabled-alias' : 'admin-disabled-alias', alias.address, `by ${req.user.email}`);
  res.json(withCounts(alias));
});

router.delete('/aliases/:id', (req, res) => {
  const alias = getAlias(req);
  signOutAccount('user', alias.address);
  deleteAlias(alias);
  audit(req, 'admin-deleted-alias', alias.address, `by ${req.user.email}`);
  res.status(204).end();
});

/** Lift a sign-in lock (too many wrong passwords or codes) for this person. */
router.post('/aliases/:id/unlock', (req, res) => {
  const alias = getAlias(req);
  unlockSignIn(alias.address);
  audit(req, 'admin-unlocked-sign-in', alias.address, `by ${req.user.email}`);
  res.json(withLock(withCounts(alias)));
});

/** For someone who lost their phone: turn their 2-step verification off and sign them out. */
router.post('/aliases/:id/reset-mfa', (req, res) => {
  const alias = getAlias(req);
  delete alias.mfa;
  delete alias.mfaPending;
  save();
  signOutAccount('user', alias.address);
  audit(req, 'admin-reset-2-step', alias.address, `by ${req.user.email}`);
  res.json(withCounts(alias));
});

/* ----- roles: which people can open which group mailboxes ----- */

/** An alias for the console, with when its sign-in lock ends (if it's locked). */
function withLock(alias) {
  const until = signInLockedUntil(alias.address);
  return until ? { ...alias, lockedUntil: new Date(until).toISOString() } : alias;
}

const roleView = (role) => ({ id: role.id, name: role.name, mailboxes: role.mailboxes, members: role.members, createdAt: role.createdAt });

router.get('/roles', (req, res) => res.json(db().roles.map(roleView)));

router.post('/roles', (req, res) => {
  const role = createRole(req.body ?? {});
  audit(req, 'admin-created-role', role.name, `by ${req.user.email}`);
  res.status(201).json(roleView(role));
});

router.patch('/roles/:id', (req, res) => {
  const role = updateRole(req.params.id, req.body ?? {});
  audit(req, 'admin-changed-role', role.name, `by ${req.user.email}`);
  res.json(roleView(role));
});

router.delete('/roles/:id', (req, res) => {
  const name = db().roles.find((r) => r.id === req.params.id)?.name || '';
  deleteRole(req.params.id);
  audit(req, 'admin-deleted-role', name, `by ${req.user.email}`);
  res.status(204).end();
});

/* ----- security settings ----- */

router.get('/security', (req, res) => {
  res.json({
    requireMfa: Boolean(db().security.requireMfa),
    adminMfaEnabled: Boolean(db().owner.mfa?.enabled),
    activeSessions: db().sessions.length,
  });
});

router.patch('/security', (req, res) => {
  if (typeof req.body?.requireMfa === 'boolean') {
    db().security.requireMfa = req.body.requireMfa;
    audit(req, req.body.requireMfa ? 'admin-required-2-step' : 'admin-made-2-step-optional', req.user.email);
  }
  save();
  res.json({ requireMfa: db().security.requireMfa });
});

/** Sign every alias user out (the admin's own session stays). */
router.post('/security/sign-out-all', (req, res) => {
  const ended = endSessions((s) => s.id !== req.session.id);
  audit(req, 'admin-signed-everyone-out', req.user.email, `${ended} sessions`);
  res.json({ ended });
});

/** Recent security activity, newest first. ?failures=1 for failures and lockouts only. */
router.get('/security/activity', (req, res) => {
  const failures = /failed|locked/;
  let entries = db().audit.slice().reverse();
  if (req.query.failures) entries = entries.filter((e) => failures.test(e.event));
  res.json(entries.slice(0, Math.min(Number(req.query.limit) || 100, 500)));
});

router.get('/messages', (req, res) => {
  const { alias, q, page } = req.query;
  const folder = folderParam(req.query.folder);
  let msgs = Object.values(cacheOf(folder).messages);
  if (alias === 'unassigned') msgs = msgs.filter((m) => ownersOf(m, folder).length === 0);
  else if (alias) msgs = msgs.filter((m) => (folder === 'sent' ? m.from.address === alias : m.recipients.includes(alias)));
  const result = paginate(msgs.map((m) => adminSummary(m, folder)).filter((m) => matchesQuery(m, q)).sort(byDateDesc), page);
  res.json(result);
  prefetch(result.items.slice(0, 20).map((m) => m.id), folder);
});

// /messages/:uid reads the INBOX, /sent/:uid the Sent folder.
for (const [route, folder] of [['messages', 'inbox'], ['sent', 'sent']]) {
  router.get(`/${route}/:uid`, async (req, res) => {
    const msg = cacheOf(folder).messages[req.params.uid];
    if (!msg) throw new HttpError(404, 'Message not found');
    const parsed = await fetchParsed(msg.uid, folder);
    if (!parsed) throw new HttpError(404, 'This message was deleted from the mailbox');
    res.json({ ...adminSummary(msg, folder), kind: folder === 'sent' ? 'sent' : 'inbox', replyTo: msg.replyTo, ...bodyOf(parsed) });
  });

  router.get(`/${route}/:uid/attachments/:index`, async (req, res) => {
    const att = (await fetchParsed(req.params.uid, folder))?.attachments[Number(req.params.index)];
    if (!att) throw new HttpError(404, 'Attachment not found');
    await sendPart(res, att, req.params.uid, folder);
  });
}

router.post('/messages/delete', async (req, res) => {
  const folder = folderParam(req.body?.folder);
  const uids = toUidList(req.body?.ids).filter((uid) => cacheOf(folder).messages[uid]);
  await deleteFromServer(uids, { permanent: Boolean(req.body?.permanent), folder });
  res.json({ deleted: uids.length });
});

export default router;
