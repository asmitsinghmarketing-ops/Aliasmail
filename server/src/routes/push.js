// Notifications API: the public key browsers subscribe with, and turning them on, off or
// changing them per device (the device is identified by its push endpoint). See push.js.
import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { HttpError } from '../errors.js';
import { personOf } from '../team.js';
import { firebaseEnabled } from '../firebase-push.js';
import { deviceFor, devicesOf, lastNativeFailure, nativeDeviceFor, nativeDevicesOf, notify, publicKey, subscribe, subscribeNative, unsubscribe, unsubscribeNative, updateDevice, updateNativeDevice } from '../push.js';

const router = Router();
router.use(requireAuth());

/** The key to subscribe with, and this device's settings if it already gets notifications. */
router.post('/status', (req, res) => {
  const me = personOf(req.user);
  const device = req.body?.endpoint ? deviceFor(me, String(req.body.endpoint)) : null;
  res.json({
    publicKey: publicKey(),
    device: device ? { mail: device.mail, notes: device.notes, tasks: device.tasks, calls: device.calls } : null,
    devices: devicesOf(me).length,
  });
});

router.post('/subscribe', (req, res) => {
  res.status(201).json(subscribe(personOf(req.user), req.body ?? {}));
});

router.post('/unsubscribe', (req, res) => {
  unsubscribe(personOf(req.user), String(req.body?.endpoint || ''));
  res.json({ ok: true });
});

router.patch('/device', (req, res) => {
  res.json(updateDevice(personOf(req.user), String(req.body?.endpoint || ''), req.body ?? {}));
});

router.post('/native/status', (req, res) => {
  const token = String(req.body?.token || '');
  const device = token ? nativeDeviceFor(personOf(req.user), token) : null;
  // serverReady: without the Firebase service account the server can't wake the Android app at all.
  res.json({ device: device ? { mail: device.mail, notes: device.notes, tasks: device.tasks, calls: device.calls } : null, serverReady: firebaseEnabled() });
});

router.post('/native/subscribe', (req, res) => {
  res.status(201).json(subscribeNative(personOf(req.user), req.body ?? {}));
});

router.post('/native/unsubscribe', (req, res) => {
  unsubscribeNative(personOf(req.user), req.body?.token);
  res.json({ ok: true });
});

router.patch('/native/device', (req, res) => {
  res.json(updateNativeDevice(personOf(req.user), req.body?.token, req.body ?? {}));
});

/** A test notification to every device of the signed-in person. */
const PHONE_TEST_DELAY_S = 8;

router.post('/test', async (req, res) => {
  const payload = {
    kind: 'test',
    title: 'Nextspace notifications work',
    body: 'You’ll be told about new mail, notes and calls here, even when Nextspace is closed.',
    url: '/',
    tag: 'test',
  };
  const me = personOf(req.user);
  // The Android app only shows notifications while it's in the background (open, it shows things
  // itself). So the phone's test goes out a few seconds later, giving time to leave the app.
  const phones = nativeDevicesOf(me).filter((s) => s.mail !== false);
  if (phones.length && firebaseEnabled()) {
    const browsers = await notify(me, 'mail', payload, { native: false });
    setTimeout(() => { void notify(me, 'mail', payload, { web: false }); }, PHONE_TEST_DELAY_S * 1000).unref?.();
    return res.json({ ok: true, sent: browsers + phones.length, phoneDelay: PHONE_TEST_DELAY_S });
  }
  const sent = await notify(me, 'mail', payload);
  if (!sent) {
    // Say exactly what's wrong, so it can be fixed without reading server logs.
    const me = personOf(req.user);
    const phones = nativeDevicesOf(me).length;
    const browsers = devicesOf(me).length;
    const failure = lastNativeFailure();
    let reason;
    if (!phones && !browsers) reason = 'No device of yours is registered for notifications. On the phone, open Settings → Notifications and turn them on.';
    else if (phones && !firebaseEnabled()) reason = 'The server isn’t connected to Firebase, so it can’t reach the Android app. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY (or FIREBASE_SERVICE_ACCOUNT) on the server, then restart it.';
    else if (phones && failure && /authentication/i.test(failure.message)) reason = `Firebase refused the server’s key (${failure.message}). FIREBASE_CLIENT_EMAIL or FIREBASE_PRIVATE_KEY is wrong or cut off: paste them again from the service-account file, then restart the server.`;
    else if (phones && failure) reason = `The Android app couldn’t be reached: ${failure.message}.`;
    else reason = 'No device got it. Check that “New mail” is ticked for this device, or turn notifications off and on again.';
    throw new HttpError(400, reason);
  }
  res.json({ ok: true, sent });
});

export default router;
