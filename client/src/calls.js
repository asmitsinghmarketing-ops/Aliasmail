// A team call in this window: camera, microphone and screen media through Cloudflare SFU when it is
// configured, with the original direct WebRTC mesh as the no-SFU mode. Nothing here depends on React:
// call carries on while moving between mail, tasks and the rest of the app.
//
// Every connection has three fixed channels: microphone, camera, shared screen. Turning a camera or
// screen on or off only changes what goes into a channel, which needs no renegotiating and so can't
// collide with what the other side is doing. Of each pair, one side (the larger id) starts things.
import { api, LOGOUT_EVENT } from './api.js';
import {
  createCloudflareSfu, mediaStatsDelta, MAX_REMOTE_CAMERAS, hasVideoPressure, adaptiveCameraLimit,
  adaptiveCameraQuality, recommendedCameraLimit, cameraPolicyLimit,
} from './cloudflareSfu.js';
import { notify as notifyLive, subscribe as subscribeLive } from './live.js';
import { applyBoardOp, replaceBoard, resetBoard } from './meetingBoard.js';
import { canNativeScreenShare, startNativeScreenShare } from './nativeScreenShare.js';

const SLOTS = ['audio', 'camera', 'screen'];
const CHECK_IN_MS = 15_000;
const NETWORK_SAMPLE_MS = 4_000;
const RECONNECT_AFTER_MS = 5_000;
// After a repaired SFU endpoint stays healthy for this long, a later network handoff gets its own
// repair attempt instead of immediately bridging this participant over P2P/TURN.
const SFU_STABLE_MS = 15_000;
// Waits before each repair of a failed SFU endpoint, before that endpoint uses the P2P/TURN bridge.
const SFU_REPAIR_WAITS_MS = [1_200, 4_000, 8_000, 15_000, 30_000];
// Without a TURN relay the bridge can't reliably cross office and mobile networks, so the endpoint
// stays on the SFU and keeps retrying.
const SFU_RETRY_WITHOUT_RELAY_MS = 30_000;
// Still not connected after this long: it's not going to work by itself, so say why.
const STUCK_AFTER_MS = 30_000;
const ENDED_NOTICE_MS = 3_000;
// Not connected to someone for this long: try again (and again, at this pace) until it works.
const RECOVER_EVERY_MS = 12_000;
// A connection message that couldn't be sent (network blip): try again after these waits.
const SIGNAL_RETRIES = [1_000, 3_000];
// Each camera's upper limit, by how many others it goes to: everyone sends to everyone, so the
// more people, the less each picture may use (as Meet does), and the call stays smooth.
const CAMERA_BITRATE = [1_500_000, 1_500_000, 900_000, 650_000, 450_000, 350_000];
const SCREEN_BITRATE = 1_200_000;
const OFFLINE_NOTICE = 'You’re offline. The call will reconnect when your connection is back.';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const browserNavigator = typeof navigator === 'undefined' ? {} : navigator;
const IS_MOBILE_DEVICE = /Android|iPhone|iPad|iPod|Mobile/i.test(browserNavigator.userAgent || '');
const DEVICE_VIDEO_LIMIT = recommendedCameraLimit({
  mobile: IS_MOBILE_DEVICE,
  cores: browserNavigator.hardwareConcurrency,
  memory: browserNavigator.deviceMemory,
  saveData: browserNavigator.connection?.saveData,
});
const COARSE_BROWSER = /Firefox/i.test(browserNavigator.userAgent || '') ? 'firefox'
  : /Safari/i.test(browserNavigator.userAgent || '') && !/Chrome|Chromium|CriOS|Edg/i.test(browserNavigator.userAgent || '') ? 'safari'
    : /Chrome|Chromium|CriOS|Edg/i.test(browserNavigator.userAgent || '') ? 'chromium' : 'other';
const COARSE_DEVICE = /iPad|Tablet/i.test(browserNavigator.userAgent || '') ? 'tablet'
  : /Android|iPhone|iPod|Mobile/i.test(browserNavigator.userAgent || '') ? 'mobile' : 'desktop';

const IDLE = {
  phase: 'idle', // idle | joining | in-call | ended
  call: null,
  me: null, // this window's id in the call
  peers: [], // the others: { id, address, name, muted, camera, sharing, hand, connection, audio, cameraStream, screenStream }
  muted: false,
  cameraOn: false,
  sharing: false,
  hand: false,
  recording: false,
  guest: false, // joined with a meeting link, without an account
  // Screen control: { role: 'controller' | 'controlled', peer, name, status: 'asking' | 'incoming' | 'on' }
  control: null,
  micAvailable: true,
  localCamera: null,
  localScreen: null,
  localAudio: null,
  notice: '',
  endReason: '',
  startedAt: null,
  chat: [], // in-call messages: { id, from, name, guest, text, at, pending?, failed? }
  unread: 0, // chat messages that came in while the chat wasn't open
  networkQuality: 'unknown', // unknown | good | fair | poor
  mediaDiagnostics: null, // local WebRTC quality readings; never sent to the server
  videoReceiveLimit: DEVICE_VIDEO_LIMIT,
  mediaUsage: null, // local WebRTC byte counters for this call; never sent to the server
};

let chatOpen = false;

let state = IDLE;
const watchers = new Set();
const set = (patch) => {
  state = { ...state, ...patch };
  watchers.forEach((fn) => fn());
};

/** For useSyncExternalStore. */
export const callState = () => state;
export const watchCall = (fn) => {
  watchers.add(fn);
  return () => watchers.delete(fn);
};

let connections = new Map(); // other window's id -> its connection
let transport = null; // how this window talks to the server about the call (memberTransport / guestTransport)
let iceServers = [];
let mic = null;
let camera = null;
let screen = null;
let stopLive = null;
let checkIn = null;
let networkSampler = null;
let qualityTelemetryTimer = null;
let qualityReconnects = 0;
let endedTimer = null;
let attempt = 0; // Bumped to abandon a call still being set up.
let stateWork = Promise.resolve();
let callRevision = -1;
let rejoining = false;
let wakeLock = null;
let sfu = null;
let sfuMedia = new Map(); // peer id -> { audio, camera, screen }
let sfuSources = new Map(); // peer id -> current publisher session id
let sfuVideoPriority = [];
let sfuVisibleVideoIds = null;
let sfuVideoLimit = DEVICE_VIDEO_LIMIT;
let sfuVideoPolicyLimit = DEVICE_VIDEO_LIMIT;
let sfuVideoPaused = typeof document !== 'undefined' && document.visibilityState === 'hidden';
let sfuCameraQuality = 'adaptive';
let sfuCameraHealthySamples = 0;
let sfuVideoStressSamples = 0;
let sfuVideoHealthySince = 0;
let sfuVideoLastIncreaseAt = 0;
let sfuProblemShown = false;
let sfuNetwork = new WeakMap();
let sfuRetryCount = 0;
let sfuRetryTimer = null;
let sfuStableTimer = null;
let sfuNoticeTimer = null;

const tracks = { audio: () => mic, camera: () => camera, screen: () => screen };

const usesSfu = () => state.call?.media === 'sfu';
const localUsesSfu = (call = state.call) => call?.media === 'sfu'
  && call.peers.find((peer) => peer.id === state.me)?.media !== 'p2p';
const needsP2p = (peerId, call = state.call) => call?.media !== 'sfu'
  || call?.peers.find((peer) => peer.id === state.me)?.media === 'p2p'
  || call?.peers.find((peer) => peer.id === peerId)?.media === 'p2p';

function receiveSfuTrack(peerId, name, track, sessionId, options = {}) {
  if (sfuSources.get(peerId) !== sessionId) {
    track?.stop();
    return;
  }
  const media = sfuMedia.get(peerId) || {};
  if (!track) {
    const previous = media[name];
    delete media[name];
    if (options.stopTrack !== false) previous?.getTracks().forEach((oldTrack) => oldTrack.stop());
    if (Object.keys(media).length) sfuMedia.set(peerId, media);
    else sfuMedia.delete(peerId);
    publishPeers();
    return;
  }
  const stream = new MediaStream([track]);
  const previous = media[name];
  media[name] = stream;
  sfuMedia.set(peerId, media);
  previous?.getTracks().filter((oldTrack) => oldTrack !== track).forEach((oldTrack) => oldTrack.stop());
  track.onended = () => {
    if (sfuMedia.get(peerId)?.[name] !== stream) return;
    delete media[name];
    publishPeers();
  };
  publishPeers();
}

const effectiveSfuVideoLimit = () => cameraPolicyLimit(
  Math.min(sfuVideoLimit, sfuVideoPolicyLimit),
  { hidden: sfuVideoPaused },
);

export function setSfuVideoPriority(peerIds = [], { presenting = false, compact = false, visibleIds = null } = {}) {
  sfuVideoPriority = [...new Set(peerIds.filter((id) => typeof id === 'string' && id && id !== state.me))];
  sfuVisibleVideoIds = Array.isArray(visibleIds)
    ? [...new Set(visibleIds.filter((id) => typeof id === 'string' && id && id !== state.me))]
    : null;
  sfuVideoPolicyLimit = cameraPolicyLimit(DEVICE_VIDEO_LIMIT, { presenting, compact });
  const videoReceiveLimit = effectiveSfuVideoLimit();
  if (state.phase === 'in-call' && sfu && state.call) {
    sfu.sync(state.call, sfuVideoPriority, videoReceiveLimit, sfuCameraQuality, sfuVisibleVideoIds).catch(() => {});
  }
  if (state.phase === 'in-call' && state.videoReceiveLimit !== videoReceiveLimit) set({ videoReceiveLimit });
}

function reportSfuError(err, role = 'subscriber') {
  if (state.phase !== 'in-call') return;
  if (sfuRetryTimer) return;
  qualityReconnects += 1;
  clearTimeout(sfuStableTimer);
  sfuStableTimer = null;
  // A short network handoff or failed renegotiation should repair the SFU endpoint first. Only a
  // persistent failure gives this participant a P2P/TURN bridge; everyone else remains on the SFU.
  const relayAvailable = iceServers.some(({ urls }) => (Array.isArray(urls) ? urls : [urls])
    .some((url) => /^turns?:/i.test(String(url || ''))));
  const repairing = sfuRetryCount < SFU_REPAIR_WAITS_MS.length;
  if ((repairing || !relayAvailable) && navigator.onLine !== false) {
    const wait = repairing ? SFU_REPAIR_WAITS_MS[sfuRetryCount] : SFU_RETRY_WITHOUT_RELAY_MS;
    sfuRetryCount += 1;
    clearTimeout(sfuNoticeTimer);
    sfuNoticeTimer = setTimeout(() => {
      sfuNoticeTimer = null;
      const mediaConnections = sfu?.mediaConnections() || [];
      const healthy = mediaConnections.length > 0 && mediaConnections.every(({ pc }) => pc.connectionState === 'connected');
      if (state.phase === 'in-call' && !healthy) set({ notice: 'Reconnecting media…' });
    }, 2_000);
    sfuRetryTimer = setTimeout(() => {
      sfuRetryTimer = null;
      if (state.phase !== 'in-call' || !usesSfu()) return;
      ensureSfu();
      const endpoint = sfu;
      endpoint?.restart(role);
      if (role === 'publisher') endpoint?.start({ audio: mic, camera, screen }).catch(() => {});
      else endpoint?.sync(state.call, sfuVideoPriority, effectiveSfuVideoLimit(), sfuCameraQuality, sfuVisibleVideoIds).catch(() => {});
    }, wait);
    return;
  }
  if (navigator.onLine === false) {
    clearTimeout(sfuNoticeTimer);
    sfuNoticeTimer = null;
    sfu?.close();
    sfu = null;
    set({ notice: OFFLINE_NOTICE });
    return;
  }
  if (sfuProblemShown) return;
  sfuProblemShown = true;
  clearTimeout(sfuNoticeTimer);
  sfuNoticeTimer = null;
  sfu?.close();
  sfu = null;
  sfuMedia = new Map();
  set({ notice: 'Cloudflare media couldn’t connect on this device, so it is switching to the call relay.' });
  transport?.post('/media/fallback', { peerId: state.me, reason: String(err?.message || '').slice(0, 160) })
    .then((result) => applyCall(result.call || result, result.iceServers))
    .catch(() => {});
}

function ensureSfu() {
  if (!localUsesSfu() || sfu || !transport || state.phase !== 'in-call') return;
  sfu = createCloudflareSfu({
    post: transport.post,
    peerId: state.me,
    iceServers,
    onCall: applyCall,
    onMedia: receiveSfuTrack,
    onState: () => {
      const mediaConnections = sfu?.mediaConnections() || [];
      const healthy = mediaConnections.length > 0 && mediaConnections.every(({ pc }) => pc.connectionState === 'connected');
      if (healthy) {
        clearTimeout(sfuNoticeTimer);
        sfuNoticeTimer = null;
        if (state.notice === 'Reconnecting media…') set({ notice: '' });
      }
      if (healthy && sfuRetryCount && !sfuStableTimer) {
        const repaired = sfu;
        sfuStableTimer = setTimeout(() => {
          sfuStableTimer = null;
          if (sfu === repaired && repaired.mediaConnections().every(({ pc }) => pc.connectionState === 'connected')) sfuRetryCount = 0;
        }, SFU_STABLE_MS);
      } else if (!healthy && sfuStableTimer) {
        clearTimeout(sfuStableTimer);
        sfuStableTimer = null;
      }
      publishPeers();
    },
    onError: reportSfuError,
  });
  sfu.start({ audio: mic, camera, screen }).catch(() => {});
}

/* ---------------------------------- this computer's devices ---------------------------------- */

const mediaError = (err, what) => {
  if (err?.name === 'NotAllowedError') return `Your browser is blocking the ${what}. Allow it in the site settings, then try again.`;
  if (err?.name === 'NotFoundError') return `No ${what} was found on this device.`;
  if (err?.name === 'NotReadableError') return `Another app is using the ${what}.`;
  return `Couldn’t use the ${what}.`;
};

// `exact` when picked during a call (fail loudly if it's gone); `ideal` for a remembered choice
// (that device if it's still there, otherwise the default one).
const deviceConstraint = (deviceId, exact) => deviceId && { deviceId: exact ? { exact: deviceId } : { ideal: deviceId } };
const micOptions = (deviceId, exact = true) => ({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: { ideal: 1 },
  ...deviceConstraint(deviceId, exact),
});
// Encoding 720p/30 while also decoding a gallery is expensive in Android WebView and mobile
// browsers. A 540p/20 camera remains clear in phone-sized tiles and leaves CPU for smooth audio/UI.
const cameraOptions = (deviceId, exact = true) => ({
  width: { ideal: IS_MOBILE_DEVICE ? 960 : 1280 },
  height: { ideal: IS_MOBILE_DEVICE ? 540 : 720 },
  frameRate: IS_MOBILE_DEVICE ? { ideal: 20, max: 24 } : { ideal: 24, max: 30 },
  ...deviceConstraint(deviceId, exact),
});

/* The microphone, speaker and camera picked last time, kept on this computer for the next call. */
const DEVICES_KEY = 'aliasmail:call-devices';
function savedDevices() {
  try {
    return JSON.parse(localStorage.getItem(DEVICES_KEY)) || {};
  } catch {
    return {};
  }
}
function saveDevice(kind, deviceId) {
  try {
    localStorage.setItem(DEVICES_KEY, JSON.stringify({ ...savedDevices(), [kind]: deviceId }));
  } catch {
    // Private windows can refuse storage; the choice then lasts for this call only.
  }
}
const deviceOf = (track) => track?.getSettings?.().deviceId || '';

/** Before joining (the join page): the devices picked there, and remembering a new pick. */
export const rememberedDevices = savedDevices;
export const rememberDevice = saveDevice;

/** Microphone and (if asked) camera. A missing camera or microphone doesn't stop anyone joining. */
async function openDevices(video, muted = false) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Calls need a secure (https) connection and a modern browser.');
  const saved = savedDevices();
  const notices = [];
  try {
    const track = (await navigator.mediaDevices.getUserMedia({ audio: micOptions(saved.audioinput, false) })).getAudioTracks()[0];
    track.enabled = !muted; // honour the pre-join choice before this track can reach another person
    useMic(track);
  } catch (err) {
    notices.push(`${mediaError(err, 'microphone')} You can still listen.`);
  }
  if (video) {
    try {
      useCamera((await navigator.mediaDevices.getUserMedia({ video: cameraOptions(saved.videoinput, false) })).getVideoTracks()[0]);
    } catch (err) {
      notices.push(mediaError(err, 'camera'));
    }
  }
  return notices.join(' ');
}

/**
 * Start using a microphone track. If it stops by itself (headset unplugged, USB mic removed, the
 * browser revoking access), switch to the default microphone instead of going silent.
 */
/**
 * Phones stop the camera (and sometimes the microphone) while the call is in the background, e.g.
 * while someone answers a message in another app. That isn't a device being unplugged: note it,
 * and turn them back on as soon as the call is on screen again (see `resumeDevices`).
 */
const resumeOnReturn = { camera: false, mic: false };
const inBackground = () => document.visibilityState === 'hidden';

function useMic(track) {
  mic = track;
  const activeDevice = deviceOf(track);
  if (activeDevice) saveDevice('audioinput', activeDevice);
  track.onended = async () => {
    if (mic !== track || state.phase !== 'in-call') return;
    if (inBackground()) {
      resumeOnReturn.mic = true;
      mic = null;
      setChannel('audio', null);
      publishLocal();
      return;
    }
    try {
      const next = (await navigator.mediaDevices.getUserMedia({ audio: micOptions() })).getAudioTracks()[0];
      if (mic !== track || state.phase !== 'in-call') return next.stop();
      next.enabled = !state.muted;
      useMic(next);
      track.stop();
      setChannel('audio', next);
      set({ micDevice: deviceOf(next), notice: `Your microphone was disconnected. Now using ${next.label || 'the default microphone'}.` });
    } catch (err) {
      mic = null;
      setChannel('audio', null);
      set({ notice: `Your microphone was disconnected. ${mediaError(err, 'microphone')}` });
    }
    publishLocal();
    sendState();
  };
}

/** Start using a camera track. If the camera goes away, turn the camera off and say so. */
function useCamera(track) {
  camera = track;
  const activeDevice = deviceOf(track);
  if (activeDevice) saveDevice('videoinput', activeDevice);
  track.onended = () => {
    if (camera !== track || state.phase !== 'in-call') return;
    camera = null;
    setChannel('camera', null);
    if (inBackground()) resumeOnReturn.camera = true;
    else set({ notice: 'Your camera was disconnected, so it has been turned off.' });
    publishLocal();
    sendState();
  };
}

const streamOf = (track) => (track ? new MediaStream([track]) : null);

function publishLocal() {
  set({
    micAvailable: Boolean(mic),
    micDevice: deviceOf(mic) || state.micDevice,
    cameraDevice: deviceOf(camera) || state.cameraDevice,
    localAudio: streamOf(mic),
    localCamera: streamOf(camera),
    localScreen: streamOf(screen),
    cameraOn: Boolean(camera),
    sharing: Boolean(screen),
  });
}

function stopDevices() {
  [mic, camera, screen].forEach((track) => track?.stop());
  mic = camera = screen = null;
}

/* ---------------------------------- talking to the server ---------------------------------- */

/** Teammates: signed-in requests under /calls/<id>, and the app's live connection. */
const memberTransport = (callId) => ({
  guest: false,
  post: (suffix, body, method = 'POST') => api(`/calls/${callId}${suffix}`, { method, body }),
  refresh: () => api(`/calls/${callId}`),
  // Dropped by the server (the phone slept, the network went): back in, as a new window.
  rejoin: (peerId) => api(`/calls/${callId}/rejoin`, { method: 'POST', body: { peerId } }),
  subscribe: subscribeLive,
  // Closing the tab: an ordinary request wouldn't finish in time, and a beacon can't carry the
  // header the server requires.
  leaveNow: (body) => fetch(`/api/calls/${callId}/leave`, {
    method: 'POST', keepalive: true, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'AliasMail' }, body: JSON.stringify(body),
  }),
});

/**
 * Guests (meeting link, no account): requests under /meet/<code> that carry the private token they
 * got when they knocked, and their own event stream (`subscribe`, from the join page).
 */
export function guestTransport({ code, guestId, token, subscribe }) {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'AliasMail', 'X-Guest-Id': guestId, 'X-Guest-Token': token };
  const url = (suffix) => `/api/meet/${encodeURIComponent(code)}${suffix}`;
  return {
    guest: true,
    async post(suffix, body, method = 'POST') {
      const res = await fetch(url(suffix), { method, headers, credentials: 'same-origin', body: JSON.stringify(body || {}) });
      const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
      if (!res.ok) throw Object.assign(new Error(data?.error || 'Something went wrong. Try again.'), { status: res.status });
      return data;
    },
    refresh: null, // the guest's event stream sends where things stand each time it reconnects
    rejoin() {
      return this.post('/rejoin', {});
    },
    subscribe,
    leaveNow: (body) => fetch(url('/leave'), { method: 'POST', keepalive: true, credentials: 'same-origin', headers, body: JSON.stringify(body) }),
  };
}

function postState(body) {
  if (state.phase !== 'in-call' || rejoining || !transport) return Promise.resolve();
  const mine = attempt;
  const via = transport;
  const callId = state.call?.id;
  stateWork = stateWork.catch(() => {}).then(async () => {
    if (mine !== attempt || via !== transport || state.phase !== 'in-call' || state.call?.id !== callId) return;
    try {
      const call = await via.post('/state', { peerId: state.me, ...body });
      if (mine === attempt && via === transport) applyCall(call);
    } catch (err) {
      // The server no longer has this window in the call: get back in. Anything else: the next check-in tries again.
      if (mine === attempt && via === transport && err?.status === 404) await rejoin();
    }
  });
  return stateWork;
}

function sendState() {
  return postState({ muted: state.muted, camera: state.cameraOn, sharing: state.sharing, hand: state.hand, recording: state.recording });
}

/**
 * Back into the call after the server let this window go: a phone that slept or switched apps, or
 * a network that went away for a while. The camera and microphone carry on; the connections to the
 * others start afresh.
 */
async function rejoin() {
  if (rejoining || state.phase !== 'in-call' || !transport?.rejoin) return;
  const mine = attempt;
  rejoining = true;
  set({ notice: 'Reconnecting to the call…' });
  let joined;
  try {
    joined = await transport.rejoin(state.me);
  } catch (err) {
    if (mine !== attempt) return;
    rejoining = false;
    // The call is over (or full): say so. A network problem: the next check-in tries again.
    if ([403, 404, 409].includes(err?.status)) finish('ended');
    return;
  }
  if (mine !== attempt) return;
  rejoining = false;
  [...connections.keys()].forEach(disconnect);
  sfu?.close();
  sfu = null;
  sfuMedia = new Map();
  sfuSources = new Map();
  sfuProblemShown = false;
  sfuRetryCount = 0;
  clearTimeout(sfuRetryTimer);
  sfuRetryTimer = null;
  clearTimeout(sfuStableTimer);
  sfuStableTimer = null;
  clearTimeout(sfuNoticeTimer);
  sfuNoticeTimer = null;
  sfuNetwork = new WeakMap();
  if (joined.iceServers) iceServers = joined.iceServers;
  set({ me: joined.peerId, notice: '' });
  applyCall(joined.call);
  sendState();
}

/* ---------------------------------- one connection per person ---------------------------------- */

function send(connection, data) {
  // One at a time, so the other side gets them in order. A network blip: try again shortly.
  connection.sending = connection.sending.then(async () => {
    for (let i = 0; ; i++) {
      if (connections.get(connection.id) !== connection || !transport) return;
      try {
        await transport.post('/signal', { peerId: state.me, to: connection.id, data });
        return;
      } catch (err) {
        // They left, or the server let this window go: a check-in sorts out which (and rejoins).
        if (err?.status === 404) return sendState();
        if (err?.status || i >= SIGNAL_RETRIES.length) return;
        await pause(SIGNAL_RETRIES[i]);
      }
    }
  }).catch(() => {});
}

function queueCandidate(connection, candidate) {
  connection.outgoing.push(candidate);
  if (connection.outgoingTimer) return;
  connection.outgoingTimer = setTimeout(() => {
    connection.outgoingTimer = null;
    send(connection, { candidates: connection.outgoing.splice(0) });
  }, 60);
}

// The microphone and camera go out under one stream id, so the other side plays them as a
// lip-synced pair rather than two tracks that drift apart. Set before each offer or answer.
const localSync = typeof MediaStream === 'function' ? new MediaStream() : null;

function fillChannels(connection) {
  connection.pc.getTransceivers().forEach((transceiver, i) => {
    const slot = SLOTS[i];
    if (!slot) return;
    transceiver.direction = 'sendrecv';
    if (slot !== 'screen' && localSync) {
      try { transceiver.sender.setStreams?.(localSync); } catch { /* older browsers: unsynced */ }
    }
    transceiver.sender.replaceTrack(tracks[slot]() || null).catch(() => {});
  });
}

/** How much each picture may use, by how many people it goes to. */
function tuneSenders() {
  const cameraLimit = CAMERA_BITRATE[Math.min(connections.size, CAMERA_BITRATE.length - 1)];
  for (const connection of connections.values()) {
    const transceivers = connection.pc.getTransceivers();
    const factor = connection.network?.quality === 'poor' ? 0.45 : connection.network?.quality === 'fair' ? 0.7 : 1;
    limitBitrate(transceivers[SLOTS.indexOf('camera')]?.sender, Math.round(cameraLimit * factor));
    limitBitrate(transceivers[SLOTS.indexOf('screen')]?.sender, Math.round(SCREEN_BITRATE * Math.max(0.65, factor)));
    prioritizeAudio(transceivers[SLOTS.indexOf('audio')]?.sender);
  }
}

/** Speech first: when the connection is congested, video gives way before audio does. */
function prioritizeAudio(sender) {
  if (!sender?.getParameters) return;
  try {
    const params = sender.getParameters();
    const encoding = params.encodings?.[0];
    if (!encoding || encoding.priority === 'high') return;
    encoding.priority = 'high';
    encoding.networkPriority = 'high';
    sender.setParameters(params).catch(() => {});
  } catch {
    // Older browsers choose for themselves.
  }
}

/**
 * Read WebRTC counters and reduce video before a weak connection starts freezing. Audio is left
 * alone because intelligible speech matters more than a sharp picture on a constrained network.
 */
async function sampleConnection(connection) {
  if (connection.pc.connectionState !== 'connected' || !connection.pc.getStats) return null;
  const reports = await connection.pc.getStats();
  const media = mediaStatsDelta(reports, connection.mediaTotals);
  connection.mediaTotals = media.totals;
  let pair = null;
  let received = 0;
  let lost = 0;
  for (const report of reports.values()) {
    if (report.type === 'transport' && report.selectedCandidatePairId) pair = reports.get(report.selectedCandidatePairId) || pair;
    if (report.type === 'candidate-pair' && report.state === 'succeeded' && (report.nominated || report.selected)) pair ||= report;
    if (report.type === 'inbound-rtp' && !report.isRemote) {
      received += Number(report.packetsReceived) || 0;
      lost += Math.max(0, Number(report.packetsLost) || 0);
    }
  }
  const previous = connection.networkTotals;
  connection.networkTotals = { received, lost };
  const receivedDelta = previous ? Math.max(0, received - previous.received) : 0;
  const lostDelta = previous ? Math.max(0, lost - previous.lost) : 0;
  const loss = receivedDelta + lostDelta ? lostDelta / (receivedDelta + lostDelta) : 0;
  const rttMs = Math.round((Number(pair?.currentRoundTripTime) || 0) * 1000);
  const jitterMs = media.delta.jitterMs;
  const quality = loss >= 0.08 || rttMs >= 600 || jitterMs >= 100
    ? 'poor'
    : loss >= 0.03 || rttMs >= 300 || jitterMs >= 50 ? 'fair' : 'good';
  const localCandidate = pair?.localCandidateId ? reports.get(pair.localCandidateId) : null;
  const remoteCandidate = pair?.remoteCandidateId ? reports.get(pair.remoteCandidateId) : null;
  const route = localCandidate?.candidateType === 'relay' || remoteCandidate?.candidateType === 'relay'
    ? 'relay'
    : localCandidate || remoteCandidate ? 'direct' : 'unknown';
  const protocol = localCandidate?.protocol || remoteCandidate?.protocol || 'unknown';
  connection.network = { quality, loss, rttMs, jitterMs, route, protocol };
  return {
    ...media.delta,
    quality,
    loss,
    rttMs,
    route,
    protocol,
  };
}

function summarizeMediaDiagnostics(samples, networkQuality, videoReceiveLimit = MAX_REMOTE_CAMERAS) {
  const active = samples.filter(Boolean);
  const sum = (field) => active.reduce((total, sample) => total + (Number(sample[field]) || 0), 0);
  const max = (field) => active.reduce((value, sample) => Math.max(value, Number(sample[field]) || 0), 0);
  const inboundVideoSamples = active.filter((sample) => sample.videoFramesDecoded || sample.videoFramesDropped || sample.videoFps);
  const outboundVideoSamples = active.filter((sample) => sample.sentVideoFps || sample.sentVideoWidth || sample.sentVideoHeight);
  const chooseResolution = (items, widthField, heightField) => items.reduce((best, sample) => {
    const width = Number(sample[widthField]) || 0;
    const height = Number(sample[heightField]) || 0;
    return width * height > best.width * best.height ? { width, height } : best;
  }, { width: 0, height: 0 });
  const decoded = sum('videoFramesDecoded');
  const dropped = sum('videoFramesDropped');
  const routes = [...new Set(active.map((sample) => sample.route).filter((route) => route && route !== 'unknown'))];
  const protocols = [...new Set(active.map((sample) => sample.protocol).filter((protocol) => protocol && protocol !== 'unknown'))];
  const inboundResolution = chooseResolution(inboundVideoSamples, 'videoWidth', 'videoHeight');
  const outboundResolution = chooseResolution(outboundVideoSamples, 'sentVideoWidth', 'sentVideoHeight');
  return {
    networkQuality,
    rttMs: max('rttMs'),
    packetLossPercent: max('loss') * 100,
    jitterMs: max('jitterMs'),
    videoFps: inboundVideoSamples.length
      ? inboundVideoSamples.reduce((total, sample) => total + (Number(sample.videoFps) || 0), 0) / inboundVideoSamples.length
      : 0,
    videoFramesDecoded: decoded,
    videoFramesDropped: dropped,
    videoDropPercent: decoded + dropped ? dropped * 100 / (decoded + dropped) : 0,
    videoFreezeCount: sum('videoFreezeCount'),
    videoFreezeDurationMs: sum('videoFreezeDurationMs'),
    videoDecodeMsPerFrame: decoded ? sum('videoDecodeTimeMs') / decoded : 0,
    videoWidth: inboundResolution.width,
    videoHeight: inboundResolution.height,
    sentVideoFps: max('sentVideoFps'),
    sentVideoWidth: outboundResolution.width,
    sentVideoHeight: outboundResolution.height,
    qualityLimitationReason: active.find((sample) => sample.qualityLimitationReason)?.qualityLimitationReason || '',
    route: routes.includes('relay') ? 'relay' : routes.length ? 'direct' : 'unknown',
    protocol: protocols.length === 1 ? protocols[0] : protocols.length ? 'mixed' : 'unknown',
    videoReceiveLimit,
    maxVideoReceiveLimit: MAX_REMOTE_CAMERAS,
  };
}

function updateSfuVideoLimit(quality, diagnostics, now = Date.now()) {
  const pressured = hasVideoPressure(diagnostics);
  sfuVideoStressSamples = pressured ? sfuVideoStressSamples + 1 : 0;
  if (quality === 'good' && !pressured) {
    if (!sfuVideoHealthySince) sfuVideoHealthySince = now;
  } else sfuVideoHealthySince = 0;

  const healthyForMs = sfuVideoHealthySince ? now - sfuVideoHealthySince : 0;
  const nextLimit = adaptiveCameraLimit(sfuVideoLimit, quality, diagnostics, sfuVideoStressSamples, healthyForMs);
  if (nextLimit > sfuVideoLimit && now - sfuVideoLastIncreaseAt < 15_000) return sfuVideoLimit;
  if (nextLimit > sfuVideoLimit) sfuVideoLastIncreaseAt = now;
  sfuVideoLimit = Math.min(DEVICE_VIDEO_LIMIT, nextLimit);
  return sfuVideoLimit;
}

function nextSfuUsage(holders, samples) {
  if (!samples.some(Boolean)) return null;
  const previous = state.mediaUsage;
  const add = (role, direction, kind) => holders.reduce((total, holder, index) => {
    if (holder.role !== role) return total;
    return total + (samples[index]?.[`${direction}${kind}Bytes`] || 0);
  }, 0);
  const now = Date.now();
  return {
    transport: 'cloudflare-sfu',
    startedAt: previous?.startedAt || now,
    updatedAt: now,
    receivedAudioBytes: (previous?.receivedAudioBytes || 0) + add('subscriber', 'received', 'Audio'),
    receivedVideoBytes: (previous?.receivedVideoBytes || 0) + add('subscriber', 'received', 'Video'),
    sentAudioBytes: (previous?.sentAudioBytes || 0) + add('publisher', 'sent', 'Audio'),
    sentVideoBytes: (previous?.sentVideoBytes || 0) + add('publisher', 'sent', 'Video'),
  };
}

async function reportQualityTelemetry() {
  const diagnostics = state.mediaDiagnostics;
  if (state.phase !== 'in-call' || !transport || !diagnostics) return;
  const reconnects = qualityReconnects;
  const limitation = diagnostics.qualityLimitationReason;
  try {
    await transport.post('/quality', {
      peerId: state.me,
      sample: {
        transport: localUsesSfu() ? 'cloudflare-sfu' : 'p2p',
        quality: diagnostics.networkQuality || state.networkQuality,
        route: diagnostics.route,
        protocol: diagnostics.protocol,
        browser: COARSE_BROWSER,
        device: COARSE_DEVICE,
        senderLimit: ['cpu', 'bandwidth'].includes(limitation) ? limitation : limitation ? 'other' : 'none',
        cameraLayer: diagnostics.cameraLayerQuality || 'unknown',
        rttMs: diagnostics.rttMs,
        packetLossPercent: diagnostics.packetLossPercent,
        jitterMs: diagnostics.jitterMs,
        freezeDurationMs: diagnostics.videoFreezeDurationMs,
        videoDropPercent: diagnostics.videoDropPercent,
        videoReceiveLimit: diagnostics.videoReceiveLimit,
        reconnects,
      },
    });
    qualityReconnects = Math.max(0, qualityReconnects - reconnects);
  } catch {
    // Quality reporting must never affect the call; the next interval can try again.
  }
}

async function sampleNetwork() {
  if (state.phase !== 'in-call') return;
  if (localUsesSfu()) {
    const holders = (sfu?.mediaConnections() || []).map(({ pc, role }) => {
      let holder = sfuNetwork.get(pc);
      if (!holder) {
        holder = { pc, role };
        sfuNetwork.set(pc, holder);
      }
      return holder;
    });
    const samples = await Promise.all(holders.map((holder) => sampleConnection(holder).catch(() => null)));
    const mediaUsage = nextSfuUsage(holders, samples);
    const qualities = holders.filter(({ pc }) => pc.connectionState === 'connected').map((holder) => holder.network?.quality || 'unknown');
    const networkQuality = qualities.includes('poor') ? 'poor' : qualities.includes('fair') ? 'fair' : qualities.includes('good') ? 'good' : 'unknown';
    const previousVideoLimit = effectiveSfuVideoLimit();
    updateSfuVideoLimit(networkQuality, summarizeMediaDiagnostics(samples, networkQuality, sfuVideoLimit));
    const effectiveVideoReceiveLimit = effectiveSfuVideoLimit();
    const previousCameraQuality = sfuCameraQuality;
    const baseDiagnostics = summarizeMediaDiagnostics(samples, networkQuality, effectiveVideoReceiveLimit);
    const cameraPressured = networkQuality === 'poor' || hasVideoPressure(baseDiagnostics);
    sfuCameraHealthySamples = cameraPressured ? 0 : sfuCameraHealthySamples + 1;
    sfuCameraQuality = adaptiveCameraQuality(
      sfuCameraQuality,
      networkQuality,
      baseDiagnostics,
      sfuCameraHealthySamples,
    );
    const mediaDiagnostics = { ...baseDiagnostics, cameraLayerQuality: sfuCameraQuality };
    if (sfu && state.call
      && (effectiveVideoReceiveLimit !== previousVideoLimit || sfuCameraQuality !== previousCameraQuality)) {
      sfu.sync(state.call, sfuVideoPriority, effectiveVideoReceiveLimit, sfuCameraQuality, sfuVisibleVideoIds).catch(() => {});
    }
    sfu?.tunePublisher(networkQuality, baseDiagnostics);
    await Promise.all([...connections.values()].map((connection) => sampleConnection(connection).catch(() => null)));
    tuneSenders();
    // Publish stats, usage and peer state together. This used to redraw the complete meeting two
    // or three times per sample, which was visible as a periodic hitch on phones.
    publishPeers({
      networkQuality,
      videoReceiveLimit: effectiveVideoReceiveLimit,
      mediaDiagnostics,
      ...(mediaUsage && { mediaUsage }),
    });
    return;
  }
  const samples = await Promise.all([...connections.values()].map((connection) => sampleConnection(connection).catch(() => null)));
  tuneSenders();
  const qualities = [...connections.values()]
    .filter((connection) => connection.pc.connectionState === 'connected')
    .map((connection) => connection.network?.quality || 'unknown');
  const networkQuality = qualities.includes('poor') ? 'poor' : qualities.includes('fair') ? 'fair' : qualities.includes('good') ? 'good' : 'unknown';
  publishPeers({ networkQuality, mediaDiagnostics: summarizeMediaDiagnostics(samples, networkQuality, sfuVideoLimit) });
}

function limitBitrate(sender, maxBitrate) {
  if (!sender?.getParameters) return;
  try {
    const params = sender.getParameters();
    // Not set up yet: done again once connected.
    if (!params.encodings?.length || params.encodings[0].maxBitrate === maxBitrate) return;
    params.encodings[0].maxBitrate = maxBitrate;
    sender.setParameters(params).catch(() => {});
  } catch {
    // Older browsers choose for themselves.
  }
}

function setChannel(slot, track) {
  if (localUsesSfu()) {
    ensureSfu();
    sfu?.replace(slot, track).catch(() => {});
  }
  const index = SLOTS.indexOf(slot);
  for (const connection of connections.values()) {
    connection.pc.getTransceivers()[index]?.sender.replaceTrack(track || null).catch(() => {});
  }
}

const RESEND_OFFER_MS = 8_000;

async function offer(connection, options) {
  const { pc } = connection;
  if (pc.signalingState !== 'stable') {
    connection.restartPending ||= Boolean(options?.iceRestart);
    return;
  }
  await pc.setLocalDescription(await pc.createOffer(options));
  send(connection, { description: pc.localDescription });
  // No answer yet: the other window may not have been listening when it arrived. Ask again.
  clearTimeout(connection.offerTimer);
  connection.offerTimer = setTimeout(function again() {
    if (connections.get(connection.id) !== connection || pc.signalingState !== 'have-local-offer') return;
    send(connection, { description: pc.localDescription });
    connection.offerTimer = setTimeout(again, RESEND_OFFER_MS);
  }, RESEND_OFFER_MS);
}

function recover(connection) {
  if (connections.get(connection.id) !== connection || connection.recoverQueued) return;
  connection.recoveredAt = Date.now();
  if (connection.initiator) {
    connection.recoverQueued = true;
    connection.work = connection.work.catch(() => {}).then(() => offer(connection, { iceRestart: true })).catch(() => {}).finally(() => {
      connection.recoverQueued = false;
    });
  } else send(connection, { restart: true });
}

function closeSharePopup(event){

}

function connect(id) {
  const existing = connections.get(id);
  if (existing) return existing;
  // max-bundle: microphone, camera and screen share one network path, so only one is set up (and relayed).
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  const connection = {
    id, pc, initiator: state.me > id, media: {}, waiting: [], outgoing: [], outgoingTimer: null, retryTimer: null,
    work: Promise.resolve(), sending: Promise.resolve(), since: Date.now(), stuckTimer: null, warned: false,
    recoverQueued: false, restartPending: false,
  };
  connections.set(id, connection);
  const watchStuck = () => {
    clearTimeout(connection.stuckTimer);
    connection.stuckTimer = setTimeout(publishPeers, STUCK_AFTER_MS - (Date.now() - connection.since) + 50);
  };
  watchStuck();
  pc.onicecandidate = ({ candidate }) => candidate && queueCandidate(connection, candidate);
  pc.ontrack = ({ track, transceiver }) => {
    const slot = SLOTS[pc.getTransceivers().indexOf(transceiver)];
    if (!slot) return;
    connection.media[slot] = new MediaStream([track]);
    publishPeers();
  };
  pc.onconnectionstatechange = () => {
    clearTimeout(connection.retryTimer);
    if (pc.connectionState === 'connected') {
      connection.since = null;
      connection.warned = false;
      clearTimeout(connection.stuckTimer);
      tuneSenders();
    } else if (!connection.since) {
      connection.since = Date.now();
      watchStuck();
    }
    if (pc.connectionState === 'failed') recover(connection);
    else if (pc.connectionState === 'disconnected') connection.retryTimer = setTimeout(() => recover(connection), RECONNECT_AFTER_MS);
    publishPeers();
  };
  if (connection.initiator) {
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    fillChannels(connection);
    connection.work = connection.work.then(() => offer(connection)).catch(() => {});
  }
  return connection;
}

function disconnect(id) {
  const connection = connections.get(id);
  if (!connection) return;
  clearTimeout(connection.retryTimer);
  clearTimeout(connection.outgoingTimer);
  clearTimeout(connection.stuckTimer);
  clearTimeout(connection.offerTimer);
  connection.pc.close();
  connections.delete(id);
}

async function handleSignal(connection, data) {
  const { pc } = connection;
  if (data.restart) {
    if (connection.initiator) await offer(connection, { iceRestart: true });
    return;
  }
  if (data.description) {
    await pc.setRemoteDescription(data.description);
    if (data.description.type === 'answer') clearTimeout(connection.offerTimer);
    if (data.description.type === 'offer') {
      fillChannels(connection);
      await pc.setLocalDescription(await pc.createAnswer());
      send(connection, { description: pc.localDescription });
    }
    for (const candidate of connection.waiting.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
    if (data.description.type === 'answer' && connection.restartPending) {
      connection.restartPending = false;
      await offer(connection, { iceRestart: true });
    }
    publishPeers();
  }
  for (const candidate of data.candidates || []) {
    if (pc.remoteDescription) await pc.addIceCandidate(candidate).catch(() => {});
    else connection.waiting.push(candidate); // Candidates can overtake the description they belong to.
  }
}

function publishPeers(patch = {}) {
  if (!state.call) return;
  if (usesSfu()) {
    const pcs = sfu?.peerConnections() || [];
    const connected = pcs.some((pc) => pc.connectionState === 'connected');
    const connecting = pcs.some((pc) => ['new', 'connecting'].includes(pc.connectionState));
    const stuckNames = [];
    const peers = state.call.peers.filter((peer) => peer.id !== state.me).map((peer) => {
      if (needsP2p(peer.id)) {
        const connection = connections.get(peer.id);
        const stuck = Boolean(connection?.since && Date.now() - connection.since >= STUCK_AFTER_MS);
        if (stuck && !connection.warned) {
          connection.warned = true;
          stuckNames.push(peer.name);
        }
        return {
          ...peer,
          connection: connection?.pc.connectionState || 'new',
          stuck,
          networkQuality: connection?.network?.quality || 'unknown',
          networkRttMs: connection?.network?.rttMs || 0,
          packetLoss: connection?.network?.loss || 0,
          audio: connection?.media.audio || null,
          cameraStream: connection?.media.camera || null,
          screenStream: connection?.media.screen || null,
        };
      }
      const media = sfuMedia.get(peer.id) || {};
      return {
        ...peer,
        connection: media.audio || media.camera || media.screen ? 'connected' : connected ? 'connected' : connecting ? 'connecting' : 'new',
        stuck: false,
        networkQuality: patch.networkQuality ?? state.networkQuality,
        networkRttMs: 0,
        packetLoss: 0,
        audio: media.audio || null,
        cameraStream: media.camera || null,
        screenStream: media.screen || null,
      };
    });
    const bridgeRecovered = state.call.peers.find((peer) => peer.id === state.me)?.media === 'p2p'
      && peers.some((peer) => peer.connection === 'connected')
      && state.notice === 'Cloudflare media couldn’t connect on this device, so it is switching to the call relay.';
    const relayAvailable = iceServers.some(({ urls }) => (Array.isArray(urls) ? urls : [urls])
      .some((url) => /^turns?:/i.test(String(url || ''))));
    const stuckNotice = relayAvailable
      ? `The connection to ${stuckNames.join(', ')} is taking longer than usual. The call is still retrying in the background.`
      : `Can’t connect to ${stuckNames.join(', ')} yet. Try another network if this continues.`;
    const pathRecovered = !peers.some((peer) => peer.stuck)
      && /^(The connection to|Can’t connect to)/.test(state.notice || '');
    set({ ...patch, peers, ...((bridgeRecovered || pathRecovered) && { notice: '' }), ...(stuckNames.length && { notice: stuckNotice }) });
    return;
  }
  const stuckNames = [];
  const peers = state.call.peers.filter((peer) => peer.id !== state.me).map((peer) => {
    const connection = connections.get(peer.id);
    const stuck = Boolean(connection?.since && Date.now() - connection.since >= STUCK_AFTER_MS);
    if (stuck && !connection.warned) {
      connection.warned = true;
      stuckNames.push(peer.name);
    }
    return {
      ...peer,
      connection: connection?.pc.connectionState || 'new',
      stuck,
      networkQuality: connection?.network?.quality || 'unknown',
      networkRttMs: connection?.network?.rttMs || 0,
      packetLoss: connection?.network?.loss || 0,
      audio: connection?.media.audio || null,
      cameraStream: connection?.media.camera || null,
      screenStream: connection?.media.screen || null,
    };
  });
  const backupRecovered = peers.some((peer) => peer.connection === 'connected')
    && state.notice === 'Cloudflare media couldn’t connect, so this meeting is switching to its backup connection.';
  const relayAvailable = iceServers.some(({ urls }) => (Array.isArray(urls) ? urls : [urls])
    .some((url) => /^turns?:/i.test(String(url || ''))));
  const stuckNotice = relayAvailable
    ? `The connection to ${stuckNames.join(', ')} is taking longer than usual. The call is still retrying in the background.`
    : `Can’t connect to ${stuckNames.join(', ')} yet. Try another network if this continues.`;
  const pathRecovered = !peers.some((peer) => peer.stuck)
    && /^(The connection to|Can’t connect to)/.test(state.notice || '');
  set({
    ...patch,
    peers,
    ...((backupRecovered || pathRecovered) && { notice: '' }),
    ...(stuckNames.length && { notice: stuckNotice }),
  });
}

/* ---------------------------------- the call as a whole ---------------------------------- */

const END_REASONS = {
  declined: 'They declined the call.',
  missed: 'No answer.',
  cancelled: 'Call cancelled.',
  ended: 'Call ended.',
};

/**
 * The regular check-in: tells the server this window is still here, and tries again with anyone
 * it still isn't connected to (a lost message or a changed network otherwise leaves them stuck).
 */
function checkInNow() {
  sendState();
  const now = Date.now();
  for (const connection of connections.values()) {
    if (connection.pc.connectionState === 'connected' || !connection.since) continue;
    if (now - connection.since < RECOVER_EVERY_MS || now - (connection.recoveredAt || 0) < RECOVER_EVERY_MS) continue;
    recover(connection);
  }
}

/** Back online, or back to this tab (a phone unlocked): catch up and repair what broke meanwhile. */
function catchUp() {
  if (state.phase !== 'in-call') return;
  if (state.notice === OFFLINE_NOTICE) set({ notice: '' });
  sendState();
  transport?.refresh?.().then(applyCall).catch(() => {});
  if (localUsesSfu() && !sfu) {
    ensureSfu();
    sfu?.sync(state.call, sfuVideoPriority, effectiveSfuVideoLimit(), sfuCameraQuality, sfuVisibleVideoIds).catch(() => {});
  }
  for (const connection of connections.values()) {
    if (!['connected', 'new'].includes(connection.pc.connectionState)) recover(connection);
  }
  keepAwake();
}

/** Keep a phone's screen on during the call, as Meet does. */
async function keepAwake() {
  if (wakeLock || !navigator.wakeLock || document.visibilityState !== 'visible' || state.phase !== 'in-call') return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (state.phase !== 'in-call' || wakeLock) return void lock.release().catch(() => {});
    wakeLock = lock;
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    // Battery saver, or not allowed: the screen sleeps as usual.
  }
}

function letSleep() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function tearDown() {
  endControl();
  stopControlLive?.();
  stopControlLive = null;
  attempt++;
  stateWork = Promise.resolve();
  callRevision = -1;
  rejoining = false;
  letSleep();
  clearInterval(checkIn);
  checkIn = null;
  clearInterval(networkSampler);
  networkSampler = null;
  clearInterval(qualityTelemetryTimer);
  qualityTelemetryTimer = null;
  qualityReconnects = 0;
  boardSends = Promise.resolve();
  resetBoard();
  stopLive?.();
  stopLive = null;
  [...connections.keys()].forEach(disconnect);
  connections = new Map();
  sfu?.close();
  sfu = null;
  sfuMedia = new Map();
  sfuSources = new Map();
  sfuVideoPriority = [];
  sfuVisibleVideoIds = null;
  sfuVideoLimit = DEVICE_VIDEO_LIMIT;
  sfuVideoPolicyLimit = DEVICE_VIDEO_LIMIT;
  sfuVideoPaused = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  sfuCameraQuality = 'adaptive';
  sfuCameraHealthySamples = 0;
  sfuVideoStressSamples = 0;
  sfuVideoHealthySince = 0;
  sfuVideoLastIncreaseAt = 0;
  sfuProblemShown = false;
  sfuRetryCount = 0;
  clearTimeout(sfuRetryTimer);
  sfuRetryTimer = null;
  clearTimeout(sfuStableTimer);
  sfuStableTimer = null;
  clearTimeout(sfuNoticeTimer);
  sfuNoticeTimer = null;
  sfuNetwork = new WeakMap();
  stopDevices();
  transport = null;
}

function finish(reason) {
  tearDown();
  set({ ...IDLE, phase: 'ended', endReason: END_REASONS[reason] || END_REASONS.ended });
  clearTimeout(endedTimer);
  endedTimer = setTimeout(() => set(IDLE), ENDED_NOTICE_MS);
}

/** The server's view of the call: connect to whoever is new, drop whoever has gone. */
function applyCall(call, servers) {
  if (state.phase !== 'in-call' || call.id !== state.call?.id) return;
  const revision = Number(call.revision);
  if (Number.isFinite(revision) && revision < callRevision) return;
  if (Number.isFinite(revision)) callRevision = revision;
  if (call.status === 'ended') return finish(call.reason);
  if (Array.isArray(servers) && servers.length) iceServers = servers;
  const others = call.peers.filter((peer) => peer.id !== state.me);
  const ids = new Set(others.map((peer) => peer.id));
  // The other side of screen control left the call (or stopped presenting): control ends.
  if (state.control && !ids.has(state.control.peer)) endControl();
  else if (state.control?.role === 'controller' && !others.find((peer) => peer.id === state.control.peer)?.sharing) endControl();
  for (const id of [...connections.keys()]) if (!ids.has(id)) disconnect(id);
  for (const id of [...sfuMedia.keys()]) if (!ids.has(id)) sfuMedia.delete(id);
  for (const id of [...sfuSources.keys()]) if (!ids.has(id)) sfuSources.delete(id);
  for (const peer of others) {
    const source = peer.sfu?.sessionId || null;
    if (sfuSources.get(peer.id) !== source) {
      Object.values(sfuMedia.get(peer.id) || {}).forEach((stream) => stream?.getTracks().forEach((track) => track.stop()));
      sfuMedia.delete(peer.id);
      if (source) sfuSources.set(peer.id, source);
      else sfuSources.delete(peer.id);
    }
  }
  set({ call, startedAt: state.startedAt || (others.length ? Date.now() : null) });
  if (call.media === 'sfu') {
    const localSfu = call.peers.find((peer) => peer.id === state.me)?.media !== 'p2p';
    for (const peer of others) {
      if (needsP2p(peer.id, call)) connect(peer.id);
      else disconnect(peer.id);
    }
    if (localSfu) {
      ensureSfu();
      sfu?.sync(call, sfuVideoPriority, effectiveSfuVideoLimit(), sfuCameraQuality, sfuVisibleVideoIds).catch(() => {});
    } else if (sfu) {
      sfu.close();
      sfu = null;
      sfuMedia = new Map();
      sfuSources = new Map();
      sfuNetwork = new WeakMap();
      clearTimeout(sfuStableTimer);
      sfuStableTimer = null;
    }
    tuneSenders();
  } else {
    if (sfu) {
      sfu.close();
      sfu = null;
      sfuMedia = new Map();
      sfuSources = new Map();
      sfuNetwork = new WeakMap();
      clearTimeout(sfuStableTimer);
      sfuStableTimer = null;
    }
    others.forEach((peer) => connect(peer.id));
    tuneSenders();
  }
  publishPeers();
}

function onLive(message) {
  if (message.type === 'call-room') applyCall(message.call, message.iceServers);
  else if (message.type === 'call-signal' && message.id === state.call?.id && message.to === state.me && message.data?.chat) {
    addChat([message.data.chat], !chatOpen);
  } else if (message.type === 'call-signal' && message.id === state.call?.id && message.to === state.me && message.data?.board) {
    const byName = state.call.peers?.find((peer) => peer.id === message.data.board.by)?.name || '';
    applyBoardOp(message.data.board, { remote: true, byName });
  } else if (message.type === 'call-signal' && message.id === state.call?.id && message.to === state.me) {
    if (!needsP2p(message.from)) return;
    const connection = connect(message.from);
    connection.work = connection.work.then(() => handleSignal(connection, message.data)).catch(() => {});
  } else if (message.type === 'open' && state.call) {
    // Back online after a dropped connection: catch up on anything missed meanwhile.
    transport?.refresh?.().then(applyCall).catch(() => {});
    loadBoard();
  }
}

function enter({ call, peerId, iceServers: servers }, notice, via, { muted = false } = {}) {
  iceServers = servers;
  transport = via || memberTransport(call.id);
  stateWork = Promise.resolve();
  callRevision = -1;
  clearTimeout(endedTimer);
  const saved = savedDevices();
  set({
    phase: 'in-call',
    call,
    me: peerId,
    notice,
    muted,
    hand: false,
    recording: false,
    guest: transport.guest,
    startedAt: null,
    mediaUsage: null,
    mediaDiagnostics: null,
    networkQuality: 'unknown',
    videoReceiveLimit: effectiveSfuVideoLimit(),
    speakerDevice: saved.audiooutput || 'default',
    cameraDevice: saved.videoinput,
  });
  publishLocal();
  stopLive = transport.subscribe(onLive);
  listenForControl();
  checkIn = setInterval(checkInNow, CHECK_IN_MS);
  networkSampler = setInterval(sampleNetwork, NETWORK_SAMPLE_MS);
  qualityTelemetryTimer = setInterval(reportQualityTelemetry, 30_000);
  applyCall(call);
  sendState();
  keepAwake();
  loadChat();
  resetBoard();
  loadBoard();
}

/* ---------------------------------- chat and reactions ---------------------------------- */

/** Messages in, oldest first, each once (history and live messages can overlap). */
function addChat(messages, countUnread = false) {
  const known = new Set(state.chat.map((message) => message.id));
  const fresh = messages.filter((message) => message?.id && !known.has(message.id));
  if (!fresh.length) return;
  const chat = [...state.chat, ...fresh].sort((a, b) => a.at - b.at);
  const unread = countUnread ? state.unread + fresh.filter((message) => message.from !== state.me).length : state.unread;
  set({ chat, unread });
}

/** What was said before this window joined (or while it was reconnecting). */
function loadChat() {
  const call = state.call?.id;
  transport?.post('/chat/history', { peerId: state.me })
    .then((result) => { if (state.call?.id === call) addChat(result?.items || []); })
    .catch(() => {});
}

/** The chat panel is open (nothing counts as unread) or closed. */
export function setChatOpen(open) {
  chatOpen = open;
  if (open && state.unread) set({ unread: 0 });
}

export async function sendChat(text) {
  const clean = String(text || '').trim();
  if (!clean || state.phase !== 'in-call') return;
  const draft = { id: `local-${Date.now()}-${Math.random().toString(36).slice(2)}`, from: state.me, name: 'You', text: clean, at: Date.now(), pending: true };
  set({ chat: [...state.chat, draft] });
  try {
    const sent = await transport.post('/chat', { peerId: state.me, text: clean });
    set({ chat: state.chat.map((message) => (message.id === draft.id ? sent : message)) });
  } catch (err) {
    set({ chat: state.chat.map((message) => (message.id === draft.id ? { ...draft, pending: false, failed: err.message || 'Not sent' } : message)) });
  }
}

/** Try a message that didn't go again. */
export function resendChat(id) {
  const failed = state.chat.find((message) => message.id === id && message.failed);
  if (!failed) return;
  set({ chat: state.chat.filter((message) => message.id !== id) });
  void sendChat(failed.text);
}

/* ---------------------------------- whiteboard ---------------------------------- */

let boardSends = Promise.resolve();

/** Everything drawn so far (after joining, or after the connection came back). */
function loadBoard() {
  const call = state.call?.id;
  transport?.post('/board/history', { peerId: state.me })
    .then((result) => { if (state.call?.id === call) replaceBoard(result?.strokes || []); })
    .catch(() => {});
}

/**
 * Send one whiteboard change (already shown on this window's board). Changes go one at a time so
 * the pieces of a stroke arrive in order. Resolves false when the server refused or was unreachable.
 */
export function sendBoard(op) {
  if (state.phase !== 'in-call' || !transport) return Promise.resolve(false);
  const via = transport;
  const peerId = state.me;
  const sent = boardSends.then(() => via.post('/board', { peerId, ...op })).then(() => true, (err) => {
    // The shared copy is the truth: show it again rather than a board only this window has.
    loadBoard();
    throw err;
  });
  boardSends = sent.catch(() => {});
  return sent;
}

export const REACTIONS = ['👍', '❤️', '😂', '😮', '👏', '🎉', '🙏', '🤔'];

/** A quick emoji everyone sees float up for a moment. */
export function react(emoji) {
  if (state.phase !== 'in-call' || !REACTIONS.includes(emoji)) return Promise.resolve();
  return postState({ reaction: emoji });
}

async function begin(video, request, via, { muted = false } = {}) {
  if (state.phase === 'in-call' || state.phase === 'joining') await hangUp();
  clearTimeout(endedTimer);
  const mine = ++attempt;
  set({ ...IDLE, phase: 'joining' });
  try {
    const notice = await openDevices(video, muted);
    if (mine !== attempt) return;
    const joined = await request();
    if (mine !== attempt) {
      (via || memberTransport(joined.call.id)).post('/leave', { peerId: joined.peerId }).catch(() => {});
      return;
    }
    enter(joined, notice, via, { muted });
  } catch (err) {
    if (mine !== attempt) return;
    tearDown();
    set(IDLE);
    throw err;
  }
}

/** Ring teammates. Call this from a click, so the browser allows the camera and microphone. */
export const startCall = ({ to, video = false }) => begin(video, () => api('/calls', { method: 'POST', body: { to, video } }));

/** Answer a ringing call. */
export const joinCall = (id, { video = false } = {}) => begin(video, () => api(`/calls/${id}/join`, {
  method: 'POST',
  body: { peerId: crypto.randomUUID().replace(/-/g, '') },
}));

/** A meeting with a link to share, before anyone else is in it. */
export const startMeeting = ({ video = true } = {}) => begin(video, () => api('/calls', { method: 'POST', body: { to: [], video, meeting: true } }));

/** A teammate opening a meeting link: straight in. */
export const joinByCode = (code, { video = false, muted = true } = {}) => begin(video, () => api(`/calls/code/${encodeURIComponent(code)}/join`, {
  method: 'POST',
  body: { peerId: crypto.randomUUID().replace(/-/g, '') },
}), undefined, { muted });

/** A guest who has just been let in (`admitted` is what the server sent them). */
export const joinAsGuest = (admitted, via, { video = true, muted = false } = {}) => begin(video, async () => admitted, via, { muted });

export async function hangUp() {
  const { me, phase } = state;
  const via = transport;
  tearDown();
  set(IDLE);
  if (phase === 'in-call' && via) await via.post('/leave', { peerId: me }).catch(() => {});
}

/** The meeting link for this call (made the first time it's asked for). Returns the code. */
export async function meetingCode() {
  if (state.call?.code) return state.call.code;
  const { code, call } = await transport.post('/link', { peerId: state.me });
  applyCall(call);
  return code;
}

export const meetingLink = (code) => `${window.location.origin}/join/${code}`;

/** Let someone waiting outside in, or not. */
export const admitGuest = (guestId, allow) => transport.post('/admit', { peerId: state.me, guestId, allow }).then(applyCall);

export function toggleMute() {
  if (!mic) return retryMicrophone();
  mic.enabled = state.muted;
  set({ muted: !state.muted });
  sendState();
  return undefined;
}

/** No microphone yet (blocked, missing or busy when joining): ask for it again. */
export async function retryMicrophone() {
  if (mic || state.phase !== 'in-call') return;
  try {
    const next = (await navigator.mediaDevices.getUserMedia({ audio: micOptions(state.micDevice || savedDevices().audioinput, false) })).getAudioTracks()[0];
    if (mic || state.phase !== 'in-call') return next.stop();
    useMic(next);
    setChannel('audio', next);
    set({ muted: false, notice: '' });
    publishLocal();
    sendState();
  } catch (err) {
    set({ notice: mediaError(err, 'microphone') });
  }
}

export async function toggleCamera() {
  if (camera) {
    camera.stop();
    camera = null;
    setChannel('camera', null);
  } else {
    try {
      useCamera((await navigator.mediaDevices.getUserMedia({ video: cameraOptions(state.cameraDevice, false) })).getVideoTracks()[0]);
      setChannel('camera', camera);
    } catch (err) {
      set({ notice: mediaError(err, 'camera') });
      return;
    }
  }
  publishLocal();
  sendState();
}

/**
 * Screen capture support must be detected from the browser, not from the device name. Some mobile
 * browsers now expose getDisplayMedia while iOS and older Android browsers still do not. Trying the
 * real capability lets supported phones use the system share picker and leaves the picture fallback
 * for browsers that genuinely cannot capture their screen.
 */
const canShareScreen = () => canNativeScreenShare() || Boolean(navigator.mediaDevices?.getDisplayMedia);
export { canShareScreen };

let screenRedraw = null; // keeps a shared photo's picture flowing (see sharePicture)
let screenStarting = false; // two quick taps must not open two Android/browser capture prompts

function stopScreen() {
  clearInterval(screenRedraw);
  screenRedraw = null;
  const active = screen;
  screen = null;
  active?.stop();
  active?.nextspaceRelease?.();
  setChannel('screen', null);
  publishLocal();
  sendState();
  if (state.control?.role === 'controlled') stopControl();
}

/* ---------------------------------- screen control ---------------------------------- */
// A teammate watching your shared screen asks to control it; you allow it; their mouse and
// keyboard over the picture go to your computer (the Nextspace desktop app on Windows does the
// clicking and typing). Messages go over the live connection, checked by the server.

let stopControlLive = null;
let controlAskTimer = null;
const desktopControl = () => window.nextspaceDesktop?.control || null;
const sendControl = (to, payload) => notifyLive({ type: 'control', callId: state.call?.id, from: state.me, to, payload });

const CONTROL_DENIED = {
  declined: (name) => `${name} didn’t allow screen control.`,
  'needs-desktop': (name) => `${name} is presenting from a browser. Screen control needs the Nextspace desktop app on their Windows PC.`,
  window: (name) => `${name} is sharing one window. Screen control works when they share their whole screen.`,
  'not-sharing': (name) => `${name} isn’t presenting their screen any more.`,
  busy: (name) => `Someone else is already controlling ${name}’s screen.`,
  unsupported: (name) => `${name}’s computer can’t be controlled from Nextspace.`,
  timeout: (name) => `${name} didn’t answer the request to control their screen.`,
};

function listenForControl() {
  stopControlLive?.();
  stopControlLive = state.guest ? null : subscribeLive(onControl);
}

/** Control is over, whoever ended it (no message sent). */
function endControl(notice) {
  clearTimeout(controlAskTimer);
  const was = state.control;
  if (was?.role === 'controlled') desktopControl()?.stop();
  if (was || notice) set({ control: null, ...(notice ? { notice } : {}) });
}

function onControl(message) {
  if (message?.type !== 'control' || !state.call || message.callId !== state.call.id || message.to !== state.me) return;
  const payload = message.payload || {};
  const current = state.control;
  const from = message.from;
  const name = message.name || 'A teammate';
  switch (payload.kind) {
    case 'request': {
      if (current) return sendControl(from, { kind: 'deny', reason: current.peer === from ? 'busy' : 'busy' });
      if (!state.sharing) return sendControl(from, { kind: 'deny', reason: 'not-sharing' });
      if (!desktopControl()) return sendControl(from, { kind: 'deny', reason: 'needs-desktop' });
      set({ control: { role: 'controlled', peer: from, name, status: 'incoming' } });
      return undefined;
    }
    case 'cancel':
      if (current?.role === 'controlled' && current.peer === from) endControl();
      return undefined;
    case 'grant':
      if (current?.role === 'controller' && current.peer === from && current.status === 'asking') {
        clearTimeout(controlAskTimer);
        set({ control: { ...current, status: 'on' } });
      }
      return undefined;
    case 'deny':
      if (current?.role === 'controller' && current.peer === from) endControl((CONTROL_DENIED[payload.reason] || CONTROL_DENIED.declined)(current.name || name));
      return undefined;
    case 'stop':
      if (current?.peer === from) endControl(current.role === 'controller' ? `${current.name} took back control of their screen.` : `${name} stopped controlling your screen.`);
      return undefined;
    case 'input':
      if (current?.role === 'controlled' && current.status === 'on' && current.peer === from) desktopControl()?.input(payload.e);
      return undefined;
    default:
      return undefined;
  }
}

/** Ask the presenter (peer id) to let you control their screen. */
export function requestControl(peerId) {
  if (state.phase !== 'in-call' || state.control || state.guest) return;
  const peer = state.peers.find((p) => p.id === peerId);
  if (!peer || peer.guest) return;
  set({ control: { role: 'controller', peer: peerId, name: peer.name || 'Your teammate', status: 'asking' } });
  sendControl(peerId, { kind: 'request' });
  clearTimeout(controlAskTimer);
  controlAskTimer = setTimeout(() => {
    if (state.control?.role !== 'controller' || state.control.status !== 'asking') return;
    sendControl(peerId, { kind: 'cancel' });
    endControl(CONTROL_DENIED.timeout(state.control.name));
  }, 45_000);
}

/** You're presenting and a teammate asked: allow (the desktop app takes their input) or not. */
export async function answerControl(allow) {
  const current = state.control;
  if (current?.role !== 'controlled' || current.status !== 'incoming') return;
  if (!allow) {
    sendControl(current.peer, { kind: 'deny', reason: 'declined' });
    endControl();
    return;
  }
  const desktop = desktopControl();
  const started = desktop ? await desktop.start(current.name).catch(() => ({ ok: false, reason: 'unsupported' })) : { ok: false, reason: 'needs-desktop' };
  if (state.control !== current) return; // they cancelled meanwhile
  if (!started?.ok) {
    sendControl(current.peer, { kind: 'deny', reason: started?.reason || 'unsupported' });
    const local = { window: 'You’re sharing one window. Share your whole screen to let someone control it.', unsupported: 'Screen control works in the Nextspace desktop app for Windows.', 'not-sharing': 'Share your screen first.' };
    endControl(local[started?.reason] || local.unsupported);
    return;
  }
  set({ control: { ...current, status: 'on' } });
  sendControl(current.peer, { kind: 'grant' });
}

/** Stop control: the controller gives it back, or the presenter takes it back. */
export function stopControl() {
  const current = state.control;
  if (!current) return;
  sendControl(current.peer, { kind: current.role === 'controller' && current.status === 'asking' ? 'cancel' : 'stop' });
  endControl();
}

/** Controller: one mouse or keyboard event over the presenter's screen. */
export function sendControlInput(event) {
  const current = state.control;
  if (current?.role !== 'controller' || current.status !== 'on') return;
  sendControl(current.peer, { kind: 'input', e: event });
}

// The always-on-top "Stop" bar on the controlled computer.
desktopControl()?.onStopped(() => {
  if (state.control?.role === 'controlled') stopControl();
});

export async function toggleScreen() {
  if (screen) {
    stopScreen();
    return true;
  }
  if (screenStarting) return true;
  if (!canShareScreen()) return false;
  screenStarting = true;
  const nativeScreen = canNativeScreenShare();
  try {
    const track = nativeScreen
      ? await startNativeScreenShare(() => { if (screen?.nextspaceNativeScreen) stopScreen(); })
      : (await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false })).getVideoTracks()[0];
    if (!track) return false;
    // The permission sheet can outlive a call. Do not start a ghost share after it has ended.
    if (state.phase !== 'in-call') {
      track.stop();
      await track.nextspaceRelease?.();
      return false;
    }
    // Keep text sharp rather than motion smooth.
    track.contentHint = 'detail';
    track.onended = stopScreen; // The browser's own "Stop sharing" button.
    screen = track;
    setChannel('screen', track);
    publishLocal();
    sendState();
    return true;
  } catch (err) {
    // The mobile dialog offers a screenshot immediately after native capture fails. Do not cover it
    // with a second generic error; desktop browsers still get their normal capture error notice.
    if (!nativeScreen && err?.name !== 'NotAllowedError') set({ notice: mediaError(err, 'screen') });
    return false;
  } finally {
    screenStarting = false;
  }
}

/**
 * Present a photo or screenshot (phones, whose browsers can't share the screen itself). It goes out
 * on the same channel as a shared screen, so everyone sees it the same way. Another call replaces it.
 */
export async function sharePicture(file) {
  if (state.phase !== 'in-call' || !file) return;
  const canvas = document.createElement('canvas');
  if (!canvas.captureStream) {
    set({ notice: 'This browser can’t present pictures in a call.' });
    return;
  }
  let picture;
  let released = false;
  let releasePicture = () => { released = true; };
  try {
    if (typeof createImageBitmap === 'function') {
      picture = await createImageBitmap(file);
      releasePicture = () => {
        if (released) return;
        released = true;
        picture.close?.();
      };
    }
    else {
      const url = URL.createObjectURL(file);
      releasePicture = () => {
        if (released) return;
        released = true;
        URL.revokeObjectURL(url);
      };
      picture = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = url;
      });
    }
  } catch {
    releasePicture();
    set({ notice: 'That file isn’t a picture this browser can open. Choose a photo or screenshot.' });
    return;
  }
  // At most 1920 × 1080, keeping its shape, so a tall phone screenshot stays tall.
  const scale = Math.min(1, 1920 / picture.width, 1080 / picture.height);
  canvas.width = Math.max(2, Math.round(picture.width * scale));
  canvas.height = Math.max(2, Math.round(picture.height * scale));
  const context = canvas.getContext('2d');
  const draw = () => context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  draw();
  const track = canvas.captureStream(5).getVideoTracks()[0];
  track.contentHint = 'detail';
  track.nextspaceRelease = releasePicture;
  const previousEnded = track.onended;
  track.onended = () => {
    previousEnded?.();
    releasePicture();
    if (screen === track) stopScreen();
  };
  if (screen) stopScreen();
  // A still picture produces no new frames by itself; some browsers then show the others nothing.
  screenRedraw = setInterval(() => {
    draw();
    track.requestFrame?.();
  }, 500);
  screen = track;
  setChannel('screen', track);
  publishLocal();
  sendState();
}

export function toggleHand() {
  set({ hand: !state.hand });
  sendState();
}

/** Tell everyone in the room when this browser is recording the call. */
export function setRecording(recording) {
  set({ recording: Boolean(recording) });
  sendState();
}

export const clearNotice = () => set({ notice: '' });

export const inviteToCall = (to) => transport.post('/invite', { peerId: state.me, to }).then(applyCall);

/** Change microphone or camera during a call. */
export async function chooseDevice(kind, deviceId) {
  try {
    if (kind === 'audioinput') {
      const next = (await navigator.mediaDevices.getUserMedia({ audio: micOptions(deviceId) })).getAudioTracks()[0];
      next.enabled = !state.muted;
      const previous = mic;
      useMic(next); // First, so stopping the old one isn't taken for a disconnected microphone.
      previous?.stop();
      setChannel('audio', next);
      set({ micDevice: deviceId });
    } else if (kind === 'videoinput') {
      set({ cameraDevice: deviceId });
      if (camera) {
        const next = (await navigator.mediaDevices.getUserMedia({ video: cameraOptions(deviceId) })).getVideoTracks()[0];
        const previous = camera;
        useCamera(next);
        previous.stop();
        setChannel('camera', next);
      }
    } else {
      set({ speakerDevice: deviceId });
    }
    saveDevice(kind, deviceId);
    publishLocal();
    sendState();
  } catch (err) {
    set({ notice: mediaError(err, kind === 'audioinput' ? 'microphone' : 'camera') });
  }
}

// Closing the tab: say goodbye so others don't wait for the timeout.
window.addEventListener('pagehide', () => {
  if (state.phase !== 'in-call' || !transport) return;
  transport.leaveNow({ peerId: state.me }).catch(() => {});
});

window.addEventListener('online', catchUp);
window.addEventListener('offline', () => {
  if (state.phase === 'in-call') set({ notice: OFFLINE_NOTICE });
});
document.addEventListener('visibilitychange', () => {
  const paused = document.visibilityState !== 'visible';
  if (paused !== sfuVideoPaused) {
    sfuVideoPaused = paused;
    const videoReceiveLimit = effectiveSfuVideoLimit();
    if (state.phase === 'in-call' && localUsesSfu() && sfu && state.call) {
      sfu.sync(state.call, sfuVideoPriority, videoReceiveLimit, sfuCameraQuality, sfuVisibleVideoIds).catch(() => {});
    }
    if (state.phase === 'in-call') set({ videoReceiveLimit });
  }
  if (document.visibilityState !== 'visible') return;
  catchUp();
  void resumeDevices();
});

/** Back on screen: turn on again whatever the phone stopped while the call was in the background. */
async function resumeDevices() {
  if (state.phase !== 'in-call') return;
  // Some phones end the track without telling us: check it too.
  if (camera?.readyState === 'ended') {
    camera = null;
    setChannel('camera', null);
    resumeOnReturn.camera = true;
  }
  if (mic?.readyState === 'ended') {
    mic = null;
    setChannel('audio', null);
    resumeOnReturn.mic = true;
  }
  const saved = savedDevices();
  if (resumeOnReturn.mic && !mic) {
    resumeOnReturn.mic = false;
    try {
      const track = (await navigator.mediaDevices.getUserMedia({ audio: micOptions(state.micDevice || saved.audioinput, false) })).getAudioTracks()[0];
      if (state.phase !== 'in-call' || mic) track.stop();
      else {
        track.enabled = !state.muted;
        useMic(track);
        setChannel('audio', track);
      }
    } catch (err) {
      set({ notice: `Your microphone couldn’t restart. ${mediaError(err, 'microphone')}` });
    }
  }
  if (resumeOnReturn.camera && !camera) {
    resumeOnReturn.camera = false;
    try {
      const track = (await navigator.mediaDevices.getUserMedia({ video: cameraOptions(state.cameraDevice || saved.videoinput, false) })).getVideoTracks()[0];
      if (state.phase !== 'in-call' || camera) track.stop();
      else {
        useCamera(track);
        setChannel('camera', track);
      }
    } catch (err) {
      set({ notice: `Your camera couldn’t restart. ${mediaError(err, 'camera')}` });
    }
  }
  publishLocal();
  sendState();
}

/*
 * The phone's / computer's own call controls (notification shade, lock screen, the browser's media
 * hub): the meeting's name, mute, camera and hang up, so the call is easy to handle from outside
 * the page. Browsers that don't know an action simply ignore it.
 */
let watchedLive = false;
function mediaAction(action, handler) {
  try {
    navigator.mediaSession?.setActionHandler(action, handler);
  } catch { /* not supported here */ }
}
watchCall(() => {
  const session = navigator.mediaSession;
  if (!session) return;
  const live = state.phase === 'in-call';
  try {
    if (live) {
      const title = state.call?.title || (state.peers.length ? state.peers.map((peer) => peer.name).join(', ') : 'Nextspace call');
      if (session.metadata?.title !== title && window.MediaMetadata) session.metadata = new window.MediaMetadata({ title, artist: 'Nextspace call', artwork: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }] });
      session.setMicrophoneActive?.(Boolean(mic) && !state.muted);
      session.setCameraActive?.(Boolean(camera));
    } else if (session.metadata?.artist === 'Nextspace call') session.metadata = null;
  } catch { /* older browsers */ }
  if (live === watchedLive) return;
  watchedLive = live;
  mediaAction('hangup', live ? () => { void hangUp(); } : null);
  mediaAction('togglemicrophone', live ? () => toggleMute() : null);
  mediaAction('togglecamera', live ? () => { void toggleCamera(); } : null);
});

// Some browsers do not fire a track's `ended` event when a USB/Bluetooth device disappears.
// Device enumeration catches that case and also moves a vanished speaker back to the system default.
navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
  if (state.phase !== 'in-call' || !navigator.mediaDevices?.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => null);
  if (!devices) return;
  const micId = deviceOf(mic);
  if (mic && micId && !devices.some((device) => device.kind === 'audioinput' && device.deviceId === micId)) void mic.onended?.();
  if (state.speakerDevice && state.speakerDevice !== 'default' && !devices.some((device) => device.kind === 'audiooutput' && device.deviceId === state.speakerDevice)) {
    saveDevice('audiooutput', 'default');
    set({ speakerDevice: 'default', notice: 'Your speaker was disconnected. Now using the default speaker.' });
  }
});

window.addEventListener(LOGOUT_EVENT, () => {
  tearDown();
  set(IDLE);
});
