// Browser half of Cloudflare Realtime SFU. The server owns the App Secret and authorizes every
// operation; this module only exchanges SDP and media tracks through the call-scoped proxy routes.

const TRACK_NAMES = ['audio', 'camera', 'screen'];
export const MAX_REMOTE_CAMERAS = 9;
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

const CAMERA_SIMULCAST_LAYERS = [
  // 720p, 360p and 180p targets. These sit inside Meet's published per-tile ranges while
  // leaving enough headroom for speech and retransmissions on an ordinary connection.
  { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 850_000, maxFramerate: 24, priority: 'low', networkPriority: 'low' },
  { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 320_000, maxFramerate: 20, priority: 'low', networkPriority: 'low' },
  { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 120_000, maxFramerate: 15, priority: 'very-low', networkPriority: 'low' },
];
const SIMULCAST_RID_ORDER = CAMERA_SIMULCAST_LAYERS.map(({ rid }) => rid);

export function selectSimulcastRid(availableRids, isPriority, quality = 'medium') {
  const available = SIMULCAST_RID_ORDER.filter((rid) => availableRids?.includes(rid));
  if (available.length < 2) return null;
  const desired = quality === 'low' ? 'q'
    : quality === 'adaptive' && isPriority ? 'f'
      : 'h';
  const desiredIndex = SIMULCAST_RID_ORDER.indexOf(desired);
  return available.find((rid) => SIMULCAST_RID_ORDER.indexOf(rid) >= desiredIndex)
    || available[available.length - 1];
}

export function mediaStatsDelta(reports, previous = new Map()) {
  const totals = new Map(previous);
  const delta = {
    receivedAudioBytes: 0,
    receivedVideoBytes: 0,
    sentAudioBytes: 0,
    sentVideoBytes: 0,
    videoFramesDecoded: 0,
    videoFramesDropped: 0,
    videoFreezeCount: 0,
    videoFreezeDurationMs: 0,
    videoDecodeTimeMs: 0,
    videoFps: 0,
    sentVideoFps: 0,
    videoWidth: 0,
    videoHeight: 0,
    sentVideoWidth: 0,
    sentVideoHeight: 0,
    jitterMs: 0,
    videoBufferMs: 0,
    qualityLimitationReason: '',
  };
  const receiveFps = [];
  for (const report of reports.values()) {
    if (!['inbound-rtp', 'outbound-rtp'].includes(report.type) || report.isRemote) continue;
    const kind = report.kind || report.mediaType;
    if (kind !== 'audio' && kind !== 'video') continue;
    if (!report.id) continue;
    const key = String(report.id);
    const old = previous.get(key);
    const bytes = Number(report.type === 'inbound-rtp' ? report.bytesReceived : report.bytesSent);
    const hasBytes = Number.isFinite(bytes) && bytes >= 0;
    const next = {
      ...old,
      bytes: hasBytes ? bytes : old?.bytes,
      type: report.type,
      kind,
      timestamp: Number.isFinite(Number(report.timestamp)) ? Number(report.timestamp) : old?.timestamp,
    };
    const counterDelta = (field) => {
      const current = Number(report[field]);
      if (!Number.isFinite(current) || current < 0) return 0;
      const before = Number(old?.[field]);
      return Number.isFinite(before) && current >= before ? current - before : current;
    };
    for (const field of ['framesDecoded', 'framesDropped', 'freezeCount', 'totalFreezesDuration', 'totalDecodeTime', 'jitterBufferEmittedCount', 'jitterBufferDelay']) {
      const value = Number(report[field]);
      if (Number.isFinite(value) && value >= 0) next[field] = value;
    }
    totals.set(key, next);
    if (hasBytes) {
      const amount = old?.type === report.type && old.kind === kind && Number.isFinite(old.bytes)
        ? Math.max(0, bytes - old.bytes)
        : bytes;
      const direction = report.type === 'inbound-rtp' ? 'received' : 'sent';
      delta[`${direction}${kind[0].toUpperCase()}${kind.slice(1)}Bytes`] += amount;
    }
    // RTP interarrival jitter is the network signal; audio is the steadiest stream to read it from.
    if (report.type === 'inbound-rtp' && Number(report.jitter) >= 0) {
      delta.jitterMs = Math.max(delta.jitterMs, Number(report.jitter) * 1000);
    }
    if (kind !== 'video') continue;

    const width = Number(report.frameWidth) || 0;
    const height = Number(report.frameHeight) || 0;
    if (report.type === 'inbound-rtp') {
      const decoded = counterDelta('framesDecoded');
      const dropped = counterDelta('framesDropped');
      delta.videoFramesDecoded += decoded;
      delta.videoFramesDropped += dropped;
      delta.videoFreezeCount += counterDelta('freezeCount');
      delta.videoFreezeDurationMs += counterDelta('totalFreezesDuration') * 1000;
      delta.videoDecodeTimeMs += counterDelta('totalDecodeTime') * 1000;
      delta.videoWidth = Math.max(delta.videoWidth, width);
      delta.videoHeight = Math.max(delta.videoHeight, height);
      // Playout buffering is intentional delay (often 100 ms+ for video), not network jitter, so it
      // is kept separate and never feeds the good/fair/poor rating.
      const emitted = counterDelta('jitterBufferEmittedCount');
      const bufferDelay = counterDelta('jitterBufferDelay');
      if (emitted > 0) delta.videoBufferMs = Math.max(delta.videoBufferMs, bufferDelay / emitted * 1000);
      const elapsedMs = Number(report.timestamp) - Number(old?.timestamp);
      const fps = Number(report.framesPerSecond);
      if (Number.isFinite(fps) && fps >= 0) receiveFps.push(fps);
      else if (elapsedMs > 0 && decoded > 0) receiveFps.push(decoded * 1000 / elapsedMs);
    } else {
      delta.sentVideoFps = Math.max(delta.sentVideoFps, Number(report.framesPerSecond) || 0);
      delta.sentVideoWidth = Math.max(delta.sentVideoWidth, width);
      delta.sentVideoHeight = Math.max(delta.sentVideoHeight, height);
      const reason = report.qualityLimitationReason;
      if (reason && reason !== 'none') delta.qualityLimitationReason = String(reason);
    }
  }
  if (receiveFps.length) delta.videoFps = receiveFps.reduce((sum, fps) => sum + fps, 0) / receiveFps.length;
  return { totals, delta };
}

export function hasVideoPressure(diagnostics) {
  const enoughFrames = diagnostics.videoFramesDecoded + diagnostics.videoFramesDropped >= 30;
  return (enoughFrames && diagnostics.videoDropPercent >= 20)
    || (diagnostics.videoFramesDecoded >= 30 && diagnostics.videoDecodeMsPerFrame >= 25)
    || diagnostics.videoFreezeCount > 0
    || diagnostics.videoFreezeDurationMs >= 1_000;
}

export function adaptiveCameraLimit(current, quality, diagnostics, stressSamples = 0, healthyForMs = 0) {
  const limit = Math.max(3, Math.min(MAX_REMOTE_CAMERAS, Math.floor(current)));
  if (quality === 'poor') return Math.min(limit, 4);
  if (hasVideoPressure(diagnostics)) {
    // First lower one background feed and put every camera on its low layer. Continued pressure
    // removes three more feeds per sample. This reacts quickly without a jarring 9 -> 3 jump.
    return Math.max(3, limit - (stressSamples >= 2
      || diagnostics.videoFreezeCount > 0 || diagnostics.videoFreezeDurationMs >= 1_000 ? 3 : 1));
  }
  if (quality === 'fair') return Math.min(limit, 6);
  if (quality === 'good' && healthyForMs >= 30_000) return Math.min(MAX_REMOTE_CAMERAS, limit + 1);
  return limit;
}

/**
 * Layer changes are cheaper than renegotiation, but switching back to a large layer immediately
 * after one healthy sample can recreate the congestion that caused the downshift. Keep the low
 * layer through a few consecutive healthy samples, then recover normally.
 */
export function adaptiveCameraQuality(current, networkQuality, diagnostics, healthySamples = 0) {
  if (networkQuality === 'poor' || hasVideoPressure(diagnostics)) return 'low';
  // Five samples is twenty seconds at the call sampler's cadence. Only a genuinely good path may
  // move back up; a merely fair connection remains stable instead of bouncing between layers.
  if (current === 'low' && (networkQuality !== 'good' || healthySamples < 5)) return 'low';
  return networkQuality === 'good' ? 'adaptive' : 'medium';
}

/** Pick a safe decode budget before live WebRTC statistics are available. */
export function recommendedCameraLimit({ mobile = false, cores, memory, saveData = false } = {}) {
  const cpu = Number.isFinite(Number(cores)) ? Number(cores) : 8;
  const ram = Number.isFinite(Number(memory)) ? Number(memory) : 8;
  if (saveData) return 3;
  // Three simultaneous camera decoders is a safer ceiling for Android WebView/iOS Safari. The
  // active speaker is always first, and switching subscriptions is cheaper than dropping UI frames.
  if (mobile) return 3;
  if (cpu <= 4 || ram <= 4) return 6;
  return MAX_REMOTE_CAMERAS;
}

/** Keep audio and screen sharing live while reducing camera decode work for constrained views. */
export function cameraPolicyLimit(deviceLimit, { presenting = false, compact = false, hidden = false } = {}) {
  const limit = Math.max(1, Math.min(MAX_REMOTE_CAMERAS, Math.floor(deviceLimit || MAX_REMOTE_CAMERAS)));
  if (hidden) return 0;
  if (compact) return Math.min(limit, 1);
  if (presenting) return Math.min(limit, 3);
  return limit;
}

export function senderVideoProfile(networkQuality, diagnostics = {}) {
  const limitedByCpu = diagnostics.qualityLimitationReason === 'cpu';
  if (networkQuality === 'poor' || limitedByCpu) return 'constrained';
  if (networkQuality === 'fair' || diagnostics.qualityLimitationReason === 'bandwidth') return 'balanced';
  return 'full';
}

// Bound each publication so larger rooms remain usable on ordinary connections and do not burn
// through Cloudflare's egress allowance with twelve independent full-bitrate 720p feeds.
// Speech gets network priority: when bandwidth runs short, video gives way before audio does.
const sendEncodings = (name) => {
  if (name === 'camera') return CAMERA_SIMULCAST_LAYERS.map((layer) => ({ ...layer }));
  return [{
    maxBitrate: name === 'audio' ? 48_000 : 1_500_000,
    ...(name === 'screen' && { maxFramerate: 20 }),
    ...(name === 'audio' && { priority: 'high', networkPriority: 'high' }),
    ...(name === 'screen' && { priority: 'medium', networkPriority: 'medium' }),
  }];
};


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

/** Tell the encoder whether detail or continuous motion matters most for this track. */
function setTrackHint(name, track) {
  if (!track || name === 'audio' || !('contentHint' in track)) return;
  try {
    track.contentHint = name === 'screen' ? 'detail' : 'motion';
  } catch {
    // Older WebViews expose the property but reject assignments.
  }
}
// The microphone and camera share one stream id (per person), so receivers treat them as one
// lip-synced pair instead of two unrelated tracks that drift apart. The screen stays separate.
function addSender(pc, name, track, syncStream) {
  setTrackHint(name, track);
  const options = {
    direction: 'sendonly',
    sendEncodings: sendEncodings(name),
    ...(syncStream && name !== 'screen' && { streams: [syncStream] }),
  };
  try {
    return pc.addTransceiver(track, options);
  } catch (error) {
    // Some WebViews implement addTransceiver but reject multiple send encodings. Keep calling
    // usable there with a single camera encoding; errors unrelated to simulcast still surface.
    if (name !== 'camera' || !['TypeError', 'NotSupportedError'].includes(error?.name)) throw error;
    return pc.addTransceiver(track, {
      ...options,
      sendEncodings: [{ maxBitrate: 550_000, maxFramerate: 24 }],
    });
  }
}

export function createCloudflareSfu({ post, peerId, iceServers = [], onCall, onMedia, onState, onError }) {
  const servers = [{ urls: 'stun:stun.cloudflare.com:3478' }, ...iceServers];
  const syncStream = typeof MediaStream === 'function' ? new MediaStream() : null;
  let closed = false;
  let publisher = null;
  let subscriber = null;
  let publishWork = Promise.resolve();
  let subscribeWork = Promise.resolve();

  const fail = (role) => (err) => {
    if (!closed) onError?.(err, role);
    throw err;
  };

  const makePeer = () => new RTCPeerConnection({ iceServers: servers, bundlePolicy: 'max-bundle' });

  function watchConnection(value, role) {
    const { pc } = value;
    pc.onconnectionstatechange = () => {
      value.connected = pc.connectionState === 'connected';
      if (pc.connectionState !== 'disconnected') {
        clearTimeout(value.disconnectTimer);
        value.disconnectTimer = null;
      }
      if (!closed && pc.connectionState === 'failed') {
        onError?.(new Error(`Cloudflare SFU ${role} connection failed`), role);
      } else if (!closed && pc.connectionState === 'disconnected' && !value.disconnectTimer) {
        value.disconnectTimer = setTimeout(() => {
          value.disconnectTimer = null;
          if (!closed && pc.connectionState === 'disconnected') {
            onError?.(new Error(`Cloudflare SFU ${role} connection stayed disconnected`), role);
          }
        }, 5_000);
      }
      if (!closed) onState?.();
    };
  }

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
    const value = { pc, sessionId: null, transceivers, published: new Set(), connected: false, disconnectTimer: null };
    publisher = value;
    watchConnection(value, 'publisher');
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
    const value = { pc, sessionId, mids: new Map(), subscriptions: new Set(), connected: false, disconnectTimer: null };
    subscriber = value;
    pc.ontrack = ({ track, transceiver }) => {
      const locator = value.mids.get(transceiver.mid);
      if (locator) onMedia?.(locator.peerId, locator.name, track, locator.sessionId);
    };
    watchConnection(value, 'subscriber');
    return value;
  }

  function selectedCameras(call, priorityIds, maxCameras = MAX_REMOTE_CAMERAS, cameraQuality = 'medium', visibleIds = null) {
    const visible = Array.isArray(visibleIds) ? new Set(visibleIds) : null;
    const priority = new Set(priorityIds || []);
    const cameras = (call?.peers || []).filter((peer) => peer.id !== peerId
      && peer.media !== 'p2p' && peer.camera && peer.sfu?.sessionId
      && (peer.sfu.tracks || []).includes('camera')
      && (!visible || visible.has(peer.id) || priority.has(peer.id)));
    const byId = new Map(cameras.map((peer) => [peer.id, peer]));
    const ordered = [...new Set([
      ...(priorityIds || []).map((id) => byId.get(id)).filter(Boolean),
      ...cameras,
    ])];
    const limit = Math.max(0, Math.min(MAX_REMOTE_CAMERAS, Math.floor(Number(maxCameras) || 0)));
    return ordered.slice(0, limit).map((peer) => {
      const item = { key: `${peer.sfu.sessionId}:camera`, peerId: peer.id, name: 'camera', sessionId: peer.sfu.sessionId };
      const preferredRid = selectSimulcastRid(
        peer.sfu.rids?.camera,
        (priorityIds || []).indexOf(peer.id) >= 0 && (priorityIds || []).indexOf(peer.id) < 2,
        cameraQuality,
      );
      if (preferredRid) {
        item.simulcast = {
          preferredRid,
          priorityOrdering: 'asciibetical',
          ridNotAvailable: 'asciibetical',
        };
      }
      return item;
    });
  }

  async function closeRemote(receiving, items) {
    for (let start = 0; start < items.length; start += 64) {
      const batch = items.slice(start, start + 64);
      const result = await post(`/sfu/${encodeURIComponent(receiving.sessionId)}/tracks/close`, {
        peerId,
        tracks: batch.map(([mid]) => ({ mid })),
        force: true,
      }, 'PUT');
      if (closed || subscriber !== receiving) return;
      const outcomes = Array.isArray(result?.tracks) ? result.tracks : [];
      if (outcomes.length < batch.length) throw new Error('Cloudflare did not close every unused media track');
      outcomes.forEach((outcome, index) => {
        if (outcome?.errorCode && outcome.errorCode !== 'close_track_error') {
          throw new Error(outcome.errorDescription || 'Cloudflare could not close an unused media track');
        }
        const [mid] = batch[index];
        if (!outcome?.errorCode && String(outcome?.mid) !== mid) throw new Error('Cloudflare closed an unexpected media track');
        const item = receiving.mids.get(mid);
        if (!item) return;
        onMedia?.(item.peerId, item.name, null, item.sessionId);
        receiving.mids.delete(mid);
        receiving.subscriptions.delete(item.key);
      });
    }
  }

  async function subscribe(call, priorityIds = [], maxCameras = MAX_REMOTE_CAMERAS, cameraQuality = 'medium', visibleIds = null) {
    if (closed) return;
    const wanted = [];
    for (const peer of call?.peers || []) {
      if (peer.id === peerId || peer.media === 'p2p' || !peer.sfu?.sessionId) continue;
      if ((peer.sfu.tracks || []).includes('audio')) {
        wanted.push({ key: `${peer.sfu.sessionId}:audio`, peerId: peer.id, name: 'audio', sessionId: peer.sfu.sessionId });
      }
      if (peer.sharing && (peer.sfu.tracks || []).includes('screen')) {
        wanted.push({ key: `${peer.sfu.sessionId}:screen`, peerId: peer.id, name: 'screen', sessionId: peer.sfu.sessionId });
      }
    }
    wanted.push(...selectedCameras(call, priorityIds, maxCameras, cameraQuality, visibleIds));
    const desired = new Map(wanted.map((item) => [item.key, item]));
    let receiving = subscriber;
    if (!receiving && wanted.length) receiving = await ensureSubscriber();
    if (!receiving) return;
    if (closed || subscriber !== receiving) return;

    const layerChanges = [...receiving.mids.entries()].flatMap(([mid, current]) => {
      const next = desired.get(current.key);
      if (!next?.simulcast || current.simulcast?.preferredRid === next.simulcast.preferredRid) return [];
      return [{ mid, item: next }];
    });
    for (let start = 0; start < layerChanges.length; start += 64) {
      const batch = layerChanges.slice(start, start + 64);
      const result = await post(`/sfu/${encodeURIComponent(receiving.sessionId)}/tracks/update`, {
        peerId,
        tracks: batch.map(({ mid, item }) => ({
          location: 'remote', sessionId: item.sessionId, trackName: item.name, mid, simulcast: item.simulcast,
        })),
      }, 'PUT');
      if (closed || subscriber !== receiving) return;
      const outcomes = Array.isArray(result?.tracks) ? result.tracks : [];
      if (outcomes.length < batch.length || outcomes.some((outcome, index) => (
        outcome?.errorCode || String(outcome?.mid) !== batch[index].mid
      ))) throw new Error('Cloudflare could not change a camera quality layer');
      batch.forEach(({ mid, item }) => receiving.mids.set(mid, item));
    }

    const stale = [...receiving.mids.entries()].filter(([, item]) => !desired.has(item.key));
    const reusableCameras = stale.filter(([, item]) => item.name === 'camera');
    const replacements = [...desired.values()].filter((item) => item.name === 'camera'
      && !receiving.subscriptions.has(item.key)).slice(0, reusableCameras.length);
    const reusedMids = new Set();
    for (let start = 0; start < replacements.length; start += 64) {
      const batch = replacements.slice(start, start + 64);
      const slots = reusableCameras.slice(start, start + batch.length);
      let result;
      try {
        result = await post(`/sfu/${encodeURIComponent(receiving.sessionId)}/tracks/update`, {
          peerId,
          tracks: batch.map((item, index) => ({
            location: 'remote', sessionId: item.sessionId, trackName: item.name, mid: slots[index][0],
            ...(item.simulcast && { simulcast: item.simulcast }),
          })),
        }, 'PUT');
      } catch (err) {
        if (err?.status === 403) continue;
        throw err;
      }
      if (closed || subscriber !== receiving) return;
      const outcomes = Array.isArray(result?.tracks) ? result.tracks : [];
      if (outcomes.length < batch.length) throw new Error('Cloudflare did not update every selected camera');
      outcomes.forEach((outcome, index) => {
        if (outcome?.errorCode || String(outcome?.mid) !== slots[index][0]) {
          throw new Error(outcome?.errorDescription || 'Cloudflare could not update a selected camera');
        }
        const [mid] = slots[index];
        reusedMids.add(mid);
        const previous = receiving.mids.get(mid);
        if (previous) {
          receiving.subscriptions.delete(previous.key);
          onMedia?.(previous.peerId, previous.name, null, previous.sessionId, { stopTrack: false });
        }
        receiving.mids.set(mid, batch[index]);
        receiving.subscriptions.add(batch[index].key);
        const receiverTrack = receiving.pc.getTransceivers?.()
          .find((transceiver) => transceiver.mid === mid)?.receiver?.track;
        if (receiverTrack) {
          const current = receiving.mids.get(mid);
          onMedia?.(current.peerId, current.name, receiverTrack, current.sessionId);
        }
      });
    }

    await closeRemote(receiving, stale.filter(([mid]) => !reusedMids.has(mid)));
    if (closed || subscriber !== receiving) return;

    const fresh = [...desired.values()].filter(({ key }) => !receiving.subscriptions.has(key));
    if (!fresh.length) return;
    let successful = 0;
    const BATCH_SIZE = 64;
    for (let start = 0; start < fresh.length; start += BATCH_SIZE) {
      const batch = fresh.slice(start, start + BATCH_SIZE);
      let result;
      try {
        result = await post(`/sfu/${encodeURIComponent(receiving.sessionId)}/tracks`, {
          peerId,
          tracks: batch.map((item) => ({
            location: 'remote',
            sessionId: item.sessionId,
            trackName: item.name,
            ...(item.simulcast && { simulcast: item.simulcast }),
          })),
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
      publishWork = publishWork.catch(() => {}).then(() => publishInitial(local)).catch(fail('publisher'));
      return publishWork;
    },
    replace(name, mediaTrack) {
      if (!trackName(name)) return Promise.resolve();
      publishWork = publishWork.catch(() => {}).then(() => addPublication(name, mediaTrack)).catch(fail('publisher'));
      return publishWork;
    },
    sync(call, priorityIds = [], maxCameras = MAX_REMOTE_CAMERAS, cameraQuality = 'medium', visibleIds = null) {
      subscribeWork = subscribeWork.catch(() => {}).then(() => subscribe(call, priorityIds, maxCameras, cameraQuality, visibleIds)).catch(fail('subscriber'));
      return subscribeWork;
    },
    restart(role) {
      if (role === 'publisher') {
        const previous = publisher;
        publisher = null;
        clearTimeout(previous?.disconnectTimer);
        previous?.pc.close();
        publishWork = Promise.resolve();
        return;
      }
      const previous = subscriber;
      subscriber = null;
      clearTimeout(previous?.disconnectTimer);
      for (const item of previous?.mids.values() || []) onMedia?.(item.peerId, item.name, null, item.sessionId);
      previous?.pc.close();
      subscribeWork = Promise.resolve();
    },
    tunePublisher(networkQuality, diagnostics) {
      const sender = publisher?.transceivers.get('camera')?.sender;
      if (!sender?.getParameters) return;
      try {
        const params = sender.getParameters();
        if (!params.encodings?.length) return;
        const profile = senderVideoProfile(networkQuality, diagnostics);
        const targets = profile === 'constrained'
          ? [{ active: false, maxFramerate: 15 }, { active: true, maxBitrate: 140_000, maxFramerate: 15 }, { active: true, maxBitrate: 60_000, maxFramerate: 12 }]
          : profile === 'balanced'
            ? [{ active: true, maxBitrate: 350_000, maxFramerate: 20 }, { active: true, maxBitrate: 160_000, maxFramerate: 18 }, { active: true, maxBitrate: 65_000, maxFramerate: 12 }]
            : CAMERA_SIMULCAST_LAYERS.map(({ maxBitrate, maxFramerate }) => ({ active: true, maxBitrate, maxFramerate }));
        let changed = false;
        params.encodings.forEach((encoding, index) => {
          const target = targets[index] || targets[targets.length - 1];
          for (const [key, value] of Object.entries(target)) {
            if (encoding[key] !== value) {
              encoding[key] = value;
              changed = true;
            }
          }
        });
        if (changed) sender.setParameters(params).catch(() => {});
      } catch {
        // Older WebViews expose sender parameters incompletely; their congestion controller remains active.
      }
    },
    peerConnections() {
      return [publisher?.pc, subscriber?.pc].filter(Boolean);
    },
    mediaConnections() {
      return [
        { pc: publisher?.pc, role: 'publisher' },
        { pc: subscriber?.pc, role: 'subscriber' },
      ].filter(({ pc }) => pc);
    },
    close() {
      closed = true;
      clearTimeout(publisher?.disconnectTimer);
      clearTimeout(subscriber?.disconnectTimer);
      publisher?.pc.close();
      subscriber?.pc.close();
      publisher = subscriber = null;
    },
  };
}

export const cloudflareSfuInternals = {
  waitForIce, waitForConnection, trackName, sendEncodings, setTrackHint, MAX_REMOTE_CAMERAS,
  mediaStatsDelta, hasVideoPressure, adaptiveCameraLimit, adaptiveCameraQuality, recommendedCameraLimit,
  cameraPolicyLimit, senderVideoProfile, selectSimulcastRid,
};
