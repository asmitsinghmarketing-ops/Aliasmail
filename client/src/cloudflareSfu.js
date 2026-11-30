// Browser half of Cloudflare Realtime SFU. The server owns the App Secret and authorizes every
// operation; this module only exchanges SDP and media tracks through the call-scoped proxy routes.

const TRACK_NAMES = ['audio', 'camera', 'screen'];
// Cloudflare's SFU is ICE-lite: it learns this browser's address from the connectivity checks, so
// offers and answers go out immediately instead of waiting for every candidate (TURN relays over
// TCP/TLS can take seconds to gather, which used to add up to five seconds per negotiation).
const GATHER_TIMEOUT_MS = 0;
const CONNECT_TIMEOUT_MS = 12_000;

const waitForIce = (pc, timeout = GATHER_TIMEOUT_MS) => new Promise((resolve) => {
  if (pc.iceGatheringState === 'complete' || timeout <= 0) return resolve();
  let timer;
  const done = () => {
    clearTimeout(timer);
    pc.removeEventListener('icegatheringstatechange', changed);
    resolve();
  };
  const changed = () => pc.iceGatheringState === 'complete' && done();
  pc.addEventListener('icegatheringstatechange', changed);
  timer = setTimeout(done, timeout);
  return undefined;
});

const description = (value) => ({ type: value.type, sdp: value.sdp });
const waitForConnection = (pc, timeout = CONNECT_TIMEOUT_MS) => new Promise((resolve, reject) => {
  if (pc.connectionState === 'connected') return resolve();
  let timer;
  const done = (error) => {
    clearTimeout(timer);
    pc.removeEventListener('connectionstatechange', changed);
    if (error) reject(error);
    else resolve();
  };
  const changed = () => {
    if (pc.connectionState === 'connected') done();
    else if (['failed', 'closed'].includes(pc.connectionState)) done(new Error('Cloudflare SFU media connection failed'));
  };
  pc.addEventListener('connectionstatechange', changed);
  timer = setTimeout(() => done(new Error('Cloudflare SFU media connection timed out')), timeout);
  return undefined;
});
const trackName = (value) => (TRACK_NAMES.includes(value) ? value : null);
const requireTracks = (result, expected, action) => {
  const outcomes = Array.isArray(result?.tracks) ? result.tracks : [];
  const failed = outcomes.find((track) => track?.errorCode);
  if (failed) throw new Error(failed.errorDescription || `Cloudflare could not ${action} a media track`);
  if (outcomes.length < expected || outcomes.some((track) => track?.mid === undefined)) throw new Error(`Cloudflare did not ${action} every media track`);
  return outcomes;
};

// Bound each publication so larger rooms remain usable on ordinary connections and do not burn
// through Cloudflare's egress allowance with twelve independent full-bitrate 720p feeds.
// Speech gets network priority: when bandwidth runs short, video gives way before audio does.
const sendEncodings = (name) => [{
  maxBitrate: name === 'audio' ? 48_000 : name === 'screen' ? 1_500_000 : 550_000,
  ...(name !== 'audio' && { maxFramerate: name === 'screen' ? 20 : 24 }),
  ...(name === 'audio' && { priority: 'high', networkPriority: 'high' }),
}];


/** Under pressure a camera keeps moving (lower resolution); a shared screen keeps its text sharp. */
function preferSmoothness(name, sender) {
  if (name === 'audio' || !sender?.getParameters) return;
  try {
    const params = sender.getParameters();
    params.degradationPreference = name === 'screen' ? 'maintain-resolution' : 'maintain-framerate';
    sender.setParameters(params).catch(() => {});
  } catch {
    // Browsers without this setting choose for themselves.
  }
}
// The microphone and camera share one stream id (per person), so receivers treat them as one
// lip-synced pair instead of two unrelated tracks that drift apart. The screen stays separate.
const addSender = (pc, name, track, syncStream) => pc.addTransceiver(track, {
  direction: 'sendonly', sendEncodings: sendEncodings(name), ...(syncStream && name !== 'screen' && { streams: [syncStream] }),
});

export function createCloudflareSfu({ post, peerId, iceServers = [], onCall, onMedia, onState, onError }) {
  const servers = [{ urls: 'stun:stun.cloudflare.com:3478' }, ...iceServers];
  const syncStream = typeof MediaStream === 'function' ? new MediaStream() : null;
  let closed = false;
  let publisher = null;
  let subscriber = null;
  let publishWork = Promise.resolve();
  let subscribeWork = Promise.resolve();

  const fail = (err) => {
    if (!closed) onError?.(err);
    throw err;
  };

  const makePeer = () => new RTCPeerConnection({ iceServers: servers, bundlePolicy: 'max-bundle' });

  async function createSession(role) {
    const result = await post('/sfu/session', { peerId, role });
    if (!result?.sessionId) throw new Error('Cloudflare did not create an SFU session');
    return result.sessionId;
  }

  async function publishInitial(local) {
    const available = TRACK_NAMES.filter((name) => local[name]);
    if (!available.length || closed) return;
    const pc = makePeer();
    const transceivers = new Map();
    for (const name of available) transceivers.set(name, addSender(pc, name, local[name], syncStream));
    const value = { pc, sessionId: null, transceivers, published: new Set(), connected: false };
    publisher = value;
    pc.onconnectionstatechange = () => {
      value.connected = pc.connectionState === 'connected';
      if (!closed) onState?.();
    };
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc);
    const sessionId = await createSession('publish');
    if (closed || publisher?.pc !== pc) return pc.close();
    publisher.sessionId = sessionId;
    const result = await post(`/sfu/${encodeURIComponent(sessionId)}/tracks`, {
      peerId,
      sessionDescription: description(pc.localDescription),
      tracks: available.map((name) => ({ location: 'local', mid: transceivers.get(name).mid, trackName: name })),
    });
    if (closed || publisher?.pc !== pc) return pc.close();
    if (!result?.sessionDescription) throw new Error('Cloudflare did not answer the publishing offer');
    requireTracks(result, available.length, 'publish');
    await pc.setRemoteDescription(result.sessionDescription);
    transceivers.forEach((transceiver, name) => preferSmoothness(name, transceiver.sender));
    await waitForConnection(pc);
    if (closed || publisher !== value) return pc.close();
    available.forEach((name) => value.published.add(name));
    const call = await post(`/sfu/${encodeURIComponent(sessionId)}/ready`, { peerId, tracks: available });
    if (!closed && publisher === value) onCall?.(call);
  }

  async function addPublication(name, mediaTrack) {
    if (closed) return undefined;
    if (!publisher) return publishInitial({ [name]: mediaTrack });
    const value = publisher;
    const current = value.transceivers.get(name);
    if (current) return current.sender.replaceTrack(mediaTrack || null);
    if (!mediaTrack || !value.sessionId) return undefined;
    const transceiver = addSender(value.pc, name, mediaTrack, syncStream);
    value.transceivers.set(name, transceiver);
    await value.pc.setLocalDescription(await value.pc.createOffer());
    await waitForIce(value.pc);
    if (closed || publisher !== value) return undefined;
    const result = await post(`/sfu/${encodeURIComponent(value.sessionId)}/tracks`, {
      peerId,
      sessionDescription: description(value.pc.localDescription),
      tracks: [{ location: 'local', mid: transceiver.mid, trackName: name }],
    });
    if (closed || publisher !== value) return undefined;
    if (!result?.sessionDescription) throw new Error(`Cloudflare did not add the ${name} track`);
    requireTracks(result, 1, 'publish');
    await value.pc.setRemoteDescription(result.sessionDescription);
    preferSmoothness(name, transceiver.sender);
    value.published.add(name);
    const call = await post(`/sfu/${encodeURIComponent(value.sessionId)}/ready`, { peerId, tracks: [name] });
    if (!closed && publisher === value) onCall?.(call);
    return undefined;
  }

  async function ensureSubscriber() {
    if (subscriber) return subscriber;
    const pc = makePeer();
    const sessionId = await createSession('subscribe');
    const value = { pc, sessionId, mids: new Map(), subscriptions: new Set(), connected: false };
    subscriber = value;
    pc.ontrack = ({ track, transceiver }) => {
      const locator = value.mids.get(transceiver.mid);
      if (locator) onMedia?.(locator.peerId, locator.name, track, locator.sessionId);
    };
    pc.onconnectionstatechange = () => {
      value.connected = pc.connectionState === 'connected';
      if (!closed) onState?.();
    };
    return value;
  }

  async function subscribe(call) {
    if (closed) return;
    const wanted = [];
    for (const peer of call?.peers || []) {
      if (peer.id === peerId || !peer.sfu?.sessionId) continue;
      for (const raw of peer.sfu.tracks || []) {
        const name = trackName(raw);
        if (!name) continue;
        const key = `${peer.sfu.sessionId}:${name}`;
        if (!subscriber?.subscriptions.has(key)) wanted.push({ key, peerId: peer.id, name, sessionId: peer.sfu.sessionId });
      }
    }
    if (!wanted.length) return;
    const receiving = await ensureSubscriber();
    if (closed || subscriber !== receiving) return;
    const fresh = wanted.filter(({ key }) => !receiving.subscriptions.has(key));
    if (!fresh.length) return;
    let successful = 0;
    const BATCH_SIZE = 64;
    for (let start = 0; start < fresh.length; start += BATCH_SIZE) {
      const batch = fresh.slice(start, start + BATCH_SIZE);
      let result;
      try {
        result = await post(`/sfu/${encodeURIComponent(receiving.sessionId)}/tracks`, {
          peerId,
          tracks: batch.map(({ sessionId, name }) => ({ location: 'remote', sessionId, trackName: name })),
        });
      } catch (err) {
        // 403 means a publication was replaced after the room update. Leave that batch for the
        // next room update rather than treating the working subscriber as a media failure.
        if (err?.status === 403) continue;
        throw err;
      }
      if (closed || subscriber !== receiving) return;
      const results = requireTracks(result, batch.length, 'subscribe to');
      batch.forEach((item, index) => {
        const mid = results[index]?.mid;
        if (mid !== undefined && !results[index]?.errorCode) {
          receiving.mids.set(String(mid), item);
          receiving.subscriptions.add(item.key);
          successful += 1;
        }
      });
      if (result?.sessionDescription) {
        await receiving.pc.setRemoteDescription(result.sessionDescription);
        await receiving.pc.setLocalDescription(await receiving.pc.createAnswer());
        await waitForIce(receiving.pc);
        await post(`/sfu/${encodeURIComponent(receiving.sessionId)}/renegotiate`, {
          peerId,
          sessionDescription: description(receiving.pc.localDescription),
        });
      }
    }
    if (!successful) return;
  }

  return {
    start(local) {
      // `.catch(() => {})` first: one failed step must not make every later step fail at once.
      publishWork = publishWork.catch(() => {}).then(() => publishInitial(local)).catch(fail);
      return publishWork;
    },
    replace(name, mediaTrack) {
      if (!trackName(name)) return Promise.resolve();
      publishWork = publishWork.catch(() => {}).then(() => addPublication(name, mediaTrack)).catch(fail);
      return publishWork;
    },
    sync(call) {
      subscribeWork = subscribeWork.catch(() => {}).then(() => subscribe(call)).catch(fail);
      return subscribeWork;
    },
    peerConnections() {
      return [publisher?.pc, subscriber?.pc].filter(Boolean);
    },
    close() {
      closed = true;
      publisher?.pc.close();
      subscriber?.pc.close();
      publisher = subscriber = null;
    },
  };
}

export const cloudflareSfuInternals = { waitForIce, waitForConnection, trackName, sendEncodings };
