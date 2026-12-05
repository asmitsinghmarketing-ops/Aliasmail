import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloudflareSfu, cloudflareSfuInternals } from '../../client/src/cloudflareSfu.js';

class PeerConnection {
  static instances = [];

  constructor() {
    this.transceivers = [];
    this.iceGatheringState = 'complete';
    this.connectionState = 'new';
    PeerConnection.instances.push(this);
  }

  addTransceiver(track, options) {
    const sender = {
      track,
      parameters: { encodings: (options.sendEncodings || [{}]).map((encoding) => ({ ...encoding })) },
      replaceTrack: async (next) => { sender.track = next; },
      getParameters: () => sender.parameters,
      setParameters: async (parameters) => { sender.parameters = parameters; },
    };
    const transceiver = {
      mid: String(this.transceivers.length),
      sender,
      options,
    };
    this.transceivers.push(transceiver);
    return transceiver;
  }

  async createOffer() { return { type: 'offer', sdp: `offer-${this.transceivers.length}` }; }
  async createAnswer() { return { type: 'answer', sdp: 'answer' }; }
  async setLocalDescription(value) { this.localDescription = value; }
  async setRemoteDescription(value) {
    this.remoteDescription = value;
    this.connectionState = 'connected';
  }
  addEventListener() {}
  removeEventListener() {}
  close() { this.connectionState = 'closed'; }
}

test('the browser SFU publishes, adds screen media, subscribes, and renegotiates', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = PeerConnection;
  PeerConnection.instances = [];
  const requests = [];
  let sessions = 0;
  const post = async (path, body) => {
    requests.push({ path, body });
    if (path === '/sfu/session') return { sessionId: body.role === 'publish' ? `publisher-${++sessions}` : `subscriber-${++sessions}` };
    if (path.endsWith('/ready')) return { id: 'call', peers: [] };
    if (path.endsWith('/renegotiate')) return { ok: true };
    if (path.endsWith('/tracks')) {
      if (body.tracks[0].location === 'local') {
        return { tracks: body.tracks.map((track) => ({ mid: track.mid })), sessionDescription: { type: 'answer', sdp: 'sfu-answer' } };
      }
      return { tracks: body.tracks.map((track, index) => ({ mid: String(index) })), sessionDescription: { type: 'offer', sdp: 'sfu-offer' } };
    }
    throw new Error(`Unexpected request ${path}`);
  };

  try {
    const calls = [];
    const media = [];
    const errors = [];
    const sfu = createCloudflareSfu({
      post,
      peerId: 'me',
      onCall: (call) => calls.push(call),
      onMedia: (...args) => media.push(args),
      onError: (...args) => errors.push(args),
    });
    await sfu.start({ audio: { kind: 'audio' }, camera: { kind: 'video' }, screen: null });
    await sfu.replace('screen', { kind: 'video' });
    await sfu.sync({ peers: [{ id: 'other', camera: true, sfu: { sessionId: 'remote-publisher', tracks: ['audio', 'camera'] } }] });

    const local = requests.filter(({ path, body }) => path.endsWith('/tracks') && body.tracks[0].location === 'local');
    assert.deepEqual(local[0].body.tracks.map((track) => track.trackName), ['audio', 'camera']);
    assert.deepEqual(local[1].body.tracks.map((track) => track.trackName), ['screen']);
    const remote = requests.find(({ path, body }) => path.endsWith('/tracks') && body.tracks[0].location === 'remote');
    assert.deepEqual(remote.body.tracks.map((track) => track.trackName), ['audio', 'camera']);
    assert.ok(requests.some(({ path, body }) => path.endsWith('/renegotiate') && body.sessionDescription.type === 'answer'));
    assert.equal(calls.length, 2);
    const subscriber = PeerConnection.instances.at(-1);
    subscriber.ontrack({ track: { kind: 'audio' }, transceiver: { mid: '0' } });
    assert.deepEqual(media[0].slice(0, 2), ['other', 'audio']);
    assert.equal(media[0][3], 'remote-publisher');
    subscriber.connectionState = 'failed';
    subscriber.onconnectionstatechange();
    assert.equal(errors[0][1], 'subscriber');
    sfu.tunePublisher('poor', {});
    assert.equal(PeerConnection.instances[0].transceivers[1].sender.parameters.encodings[0].active, false);
    assert.deepEqual(sfu.mediaConnections().map(({ role }) => role), ['publisher', 'subscriber']);
    sfu.restart('subscriber');
    assert.deepEqual(sfu.mediaConnections().map(({ role }) => role), ['publisher']);
    sfu.restart('publisher');
    assert.deepEqual(sfu.mediaConnections(), []);
    sfu.close();
  } finally {
    globalThis.RTCPeerConnection = previous;
  }
});

test('large rooms keep every audio track and only nine prioritized camera subscriptions', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = PeerConnection;
  PeerConnection.instances = [];
  const requests = [];
  const allocated = new Map();
  let mid = 0;
  const post = async (path, body, method = 'POST') => {
    requests.push({ path, body, method });
    if (path === '/sfu/session') return { sessionId: 'subscriber-large-room' };
    if (path.endsWith('/tracks') && method === 'POST') {
      return {
        tracks: body.tracks.map((track) => {
          const value = String(mid++);
          allocated.set(`${track.sessionId}:${track.trackName}`, value);
          return { mid: value };
        }),
        sessionDescription: { type: 'offer', sdp: 'sfu-offer' },
      };
    }
    if (path.endsWith('/tracks/update')) return { tracks: body.tracks.map(({ mid: trackMid }) => ({ mid: trackMid })) };
    if (path.endsWith('/tracks/close')) return { tracks: body.tracks.map(({ mid: trackMid }) => ({ mid: trackMid })) };
    if (path.endsWith('/renegotiate')) return { ok: true };
    throw new Error(`Unexpected request ${path}`);
  };
  const peers = Array.from({ length: 12 }, (_, index) => ({
    id: `peer-${index + 1}`,
    camera: true,
    sfu: { sessionId: `publisher-${String(index + 1).padStart(4, '0')}`, tracks: ['audio', 'camera'] },
  }));
  const sfu = createCloudflareSfu({ post, peerId: 'me' });

  try {
    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, ['peer-12']);
    const firstRequest = requests.find(({ path }) => path.endsWith('/tracks') && !path.includes('/renegotiate'));
    const initial = firstRequest.body.tracks;
    assert.equal(initial.filter(({ trackName }) => trackName === 'audio').length, 12);
    assert.equal(initial.filter(({ trackName }) => trackName === 'camera').length, 9);
    assert.ok(initial.some(({ sessionId, trackName }) => sessionId === 'publisher-0012' && trackName === 'camera'));

    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, ['peer-11']);
    const update = requests.find(({ path }) => path.endsWith('/tracks/update'));
    assert.deepEqual(update.body.tracks.map(({ sessionId, trackName }) => [sessionId, trackName]), [['publisher-0011', 'camera']]);
    assert.equal(update.method, 'PUT');

    const sharingPeers = peers.map((peer) => peer.id === 'peer-1' ? {
      ...peer, sharing: true, sfu: { ...peer.sfu, tracks: [...peer.sfu.tracks, 'screen'] },
    } : peer);
    await sfu.sync({ peers: [{ id: 'me' }, ...sharingPeers] }, ['peer-11']);
    const screenMid = allocated.get('publisher-0001:screen');
    assert.ok(screenMid);
    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, ['peer-11']);
    const close = requests.find(({ path }) => path.endsWith('/tracks/close'));
    assert.equal(close.method, 'PUT');
    assert.ok(close.body.tracks.some(({ mid: closedMid }) => closedMid === screenMid));
  } finally {
    sfu.close();
    globalThis.RTCPeerConnection = previous;
  }
});

test('lower and zero camera limits retain every audio subscription and active screen share', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = PeerConnection;
  PeerConnection.instances = [];
  const requests = [];
  const allocated = new Map();
  let mid = 0;
  const post = async (path, body, method = 'POST') => {
    requests.push({ path, body, method });
    if (path === '/sfu/session') return { sessionId: 'subscriber-adaptive' };
    if (path.endsWith('/tracks') && method === 'POST') {
      return {
        tracks: body.tracks.map((track) => {
          const value = String(mid++);
          allocated.set(`${track.sessionId}:${track.trackName}`, value);
          return { mid: value };
        }),
        sessionDescription: { type: 'offer', sdp: 'sfu-offer' },
      };
    }
    if (path.endsWith('/tracks/update')) return { tracks: body.tracks.map(({ mid: trackMid }) => ({ mid: trackMid })) };
    if (path.endsWith('/tracks/close')) return { tracks: body.tracks.map(({ mid: trackMid }) => ({ mid: trackMid })) };
    if (path.endsWith('/renegotiate')) return { ok: true };
    throw new Error(`Unexpected request ${path}`);
  };
  const peers = Array.from({ length: 8 }, (_, index) => ({
    id: `adaptive-${index}`,
    camera: true,
    sharing: index === 0,
    sfu: {
      sessionId: `adaptive-publisher-${index}`,
      tracks: ['audio', 'camera', ...(index === 0 ? ['screen'] : [])],
      rids: { camera: ['f', 'h', 'q'] },
    },
  }));
  const sfu = createCloudflareSfu({ post, peerId: 'me' });

  try {
    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, ['adaptive-7'], 4, 'adaptive');
    const first = requests.find(({ path }) => path.endsWith('/tracks') && !path.includes('/renegotiate'));
    assert.equal(first.body.tracks.filter(({ trackName }) => trackName === 'audio').length, 8);
    assert.equal(first.body.tracks.filter(({ trackName }) => trackName === 'camera').length, 4);
    assert.equal(first.body.tracks.filter(({ trackName }) => trackName === 'screen').length, 1);
    const priority = first.body.tracks.find(({ sessionId, trackName }) => sessionId === 'adaptive-publisher-7' && trackName === 'camera');
    const gallery = first.body.tracks.find(({ sessionId, trackName }) => sessionId === 'adaptive-publisher-0' && trackName === 'camera');
    assert.equal(priority.simulcast.preferredRid, 'f');
    assert.equal(gallery.simulcast.preferredRid, 'h');

    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, ['adaptive-6'], 2, 'low');
    const updates = requests.filter(({ path }) => path.endsWith('/tracks/update'));
    assert.ok(updates.some(({ body }) => body.tracks.some(({ simulcast }) => simulcast?.preferredRid === 'q')));
    const close = requests.find(({ path }) => path.endsWith('/tracks/close'));
    assert.equal(close.body.tracks.length, 2);
    assert.equal(close.method, 'PUT');

    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, [], 8, 'low', ['adaptive-3']);
    const visibleUpdate = requests.filter(({ path }) => path.endsWith('/tracks/update')).at(-1);
    assert.ok(visibleUpdate.body.tracks.some(({ sessionId }) => sessionId === 'adaptive-publisher-3'));

    await sfu.sync({ peers: [{ id: 'me' }, ...peers] }, [], 0, 'low');
    const closedMids = requests
      .filter(({ path }) => path.endsWith('/tracks/close'))
      .flatMap(({ body }) => body.tracks.map(({ mid: closedMid }) => closedMid));
    const protectedMids = [
      ...peers.map((peer) => allocated.get(`${peer.sfu.sessionId}:audio`)),
      allocated.get('adaptive-publisher-0:screen'),
    ];
    assert.ok(protectedMids.every((protectedMid) => protectedMid && !closedMids.includes(protectedMid)));
    assert.equal(requests.filter(({ path }) => path.endsWith('/tracks/close')).at(-1).body.tracks.length, 1);
  } finally {
    sfu.close();
    globalThis.RTCPeerConnection = previous;
  }
});


test('ten-user gallery gives every participant nine audio and adaptive camera subscriptions', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = PeerConnection;
  PeerConnection.instances = [];
  const requests = [];
  let session = 0;
  let mid = 0;
  const post = async (path, body, method = 'POST') => {
    if (path === '/sfu/session') return { sessionId: `ten-user-subscriber-${session++}` };
    requests.push({ path, body, method });
    if (path.endsWith('/tracks') && method === 'POST') {
      return {
        tracks: body.tracks.map(() => ({ mid: String(mid++) })),
        sessionDescription: { type: 'offer', sdp: 'sfu-offer' },
      };
    }
    if (path.endsWith('/renegotiate')) return { ok: true };
    throw new Error(`Unexpected request ${path}`);
  };
  const peers = Array.from({ length: 10 }, (_, index) => ({
    id: `person-${index}`,
    camera: true,
    sfu: {
      sessionId: `ten-user-publisher-${index}`,
      tracks: ['audio', 'camera'],
      rids: { camera: ['f', 'h', 'q'] },
    },
  }));
  const clients = peers.map((peer) => createCloudflareSfu({ post, peerId: peer.id }));

  try {
    await Promise.all(clients.map((client, index) => client.sync(
      { peers }, [1, 2, 3].map((offset) => peers[(index + offset) % peers.length].id), 9, 'adaptive',
    )));
    const subscriptions = requests.filter(({ path }) => path.endsWith('/tracks'));
    assert.equal(subscriptions.length, 10);
    subscriptions.forEach(({ body }) => {
      const audio = body.tracks.filter(({ trackName }) => trackName === 'audio');
      const camera = body.tracks.filter(({ trackName }) => trackName === 'camera');
      assert.equal(audio.length, 9);
      assert.equal(camera.length, 9);
      assert.equal(camera.filter(({ simulcast }) => simulcast?.preferredRid === 'f').length, 2);
      assert.equal(camera.filter(({ simulcast }) => simulcast?.preferredRid === 'h').length, 7);
    });
  } finally {
    clients.forEach((client) => client.close());
    globalThis.RTCPeerConnection = previous;
  }
});

test('closing an SFU abandons a publishing request that finishes late', async () => {
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = PeerConnection;
  PeerConnection.instances = [];
  let finishTracks;
  let tracksStarted;
  const waiting = new Promise((resolve) => { tracksStarted = resolve; });
  const calls = [];
  const post = async (path) => {
    if (path === '/sfu/session') return { sessionId: 'publisher-late' };
    if (path.endsWith('/tracks')) {
      tracksStarted();
      return new Promise((resolve) => { finishTracks = resolve; });
    }
    if (path.endsWith('/ready')) throw new Error('A closed SFU must not become ready');
    throw new Error(`Unexpected request ${path}`);
  };

  try {
    const sfu = createCloudflareSfu({ post, peerId: 'me', onCall: (call) => calls.push(call) });
    const starting = sfu.start({ audio: { kind: 'audio' }, camera: null, screen: null });
    await waiting;
    sfu.close();
    finishTracks({ tracks: [{ mid: '0' }], sessionDescription: { type: 'answer', sdp: 'late-answer' } });
    await starting;
    assert.equal(calls.length, 0);
    assert.equal(PeerConnection.instances[0].connectionState, 'closed');
  } finally {
    globalThis.RTCPeerConnection = previous;
  }
});

test('SFU helper only accepts known publication names', () => {
  assert.equal(cloudflareSfuInternals.trackName('camera'), 'camera');
  assert.equal(cloudflareSfuInternals.trackName('screen'), 'screen');
  assert.equal(cloudflareSfuInternals.trackName('../secret'), null);
  assert.equal(cloudflareSfuInternals.sendEncodings('audio')[0].maxBitrate, 48_000);
  assert.deepEqual(cloudflareSfuInternals.sendEncodings('camera'), [
    { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 850_000, maxFramerate: 24, priority: 'low', networkPriority: 'low' },
    { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 320_000, maxFramerate: 20, priority: 'low', networkPriority: 'low' },
    { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 120_000, maxFramerate: 15, priority: 'very-low', networkPriority: 'low' },
  ]);
  assert.equal(cloudflareSfuInternals.sendEncodings('screen')[0].maxBitrate, 1_500_000);
  assert.equal(cloudflareSfuInternals.selectSimulcastRid(['f', 'h', 'q'], true, 'adaptive'), 'f');
  assert.equal(cloudflareSfuInternals.selectSimulcastRid(['f', 'h', 'q'], false, 'adaptive'), 'h');
  assert.equal(cloudflareSfuInternals.selectSimulcastRid(['f', 'h', 'q'], true, 'low'), 'q');
  assert.equal(cloudflareSfuInternals.selectSimulcastRid(['f'], true, 'adaptive'), null);
});

test('media usage deltas separate audio and video and tolerate counter resets', () => {
  const deltaOf = cloudflareSfuInternals.mediaStatsDelta;
  const usage = (delta) => Object.fromEntries([
    'receivedAudioBytes', 'receivedVideoBytes', 'sentAudioBytes', 'sentVideoBytes',
  ].map((key) => [key, delta[key]]));
  const first = deltaOf(new Map([
    ['audio-in', { id: 'audio-in', type: 'inbound-rtp', kind: 'audio', bytesReceived: 120 }],
    ['video-in', { id: 'video-in', type: 'inbound-rtp', kind: 'video', bytesReceived: 300 }],
    ['video-out', { id: 'video-out', type: 'outbound-rtp', kind: 'video', bytesSent: 80 }],
    ['remote', { id: 'remote', type: 'inbound-rtp', kind: 'video', bytesReceived: 900, isRemote: true }],
  ]));
  assert.deepEqual(usage(first.delta), {
    receivedAudioBytes: 120, receivedVideoBytes: 300, sentAudioBytes: 0, sentVideoBytes: 80,
  });

  const next = deltaOf(new Map([
    ['audio-in', { id: 'audio-in', type: 'inbound-rtp', kind: 'audio', bytesReceived: 150 }],
    ['video-in', { id: 'video-in', type: 'inbound-rtp', kind: 'video', bytesReceived: 330 }],
    ['video-out', { id: 'video-out', type: 'outbound-rtp', kind: 'video', bytesSent: 95 }],
  ]), first.totals);
  assert.deepEqual(usage(next.delta), {
    receivedAudioBytes: 30, receivedVideoBytes: 30, sentAudioBytes: 0, sentVideoBytes: 15,
  });

  const reset = deltaOf(new Map([
    ['video-in', { id: 'video-in', type: 'inbound-rtp', kind: 'video', bytesReceived: 5 }],
  ]), next.totals);
  assert.equal(reset.delta.receivedVideoBytes, 0);
  const afterReset = deltaOf(new Map([
    ['video-in', { id: 'video-in', type: 'inbound-rtp', kind: 'video', bytesReceived: 17 }],
  ]), reset.totals);
  assert.equal(afterReset.delta.receivedVideoBytes, 12);
});

test('video diagnostics calculate frame, freeze, decode, and jitter deltas', () => {
  const deltaOf = cloudflareSfuInternals.mediaStatsDelta;
  const first = deltaOf(new Map([
    ['video-in', {
      id: 'video-in', type: 'inbound-rtp', kind: 'video', timestamp: 1000, bytesReceived: 100,
      framesDecoded: 60, framesDropped: 4, freezeCount: 0, totalFreezesDuration: 0,
      totalDecodeTime: 0.3, jitter: 0.02, jitterBufferEmittedCount: 60, jitterBufferDelay: 0.06,
      frameWidth: 640, frameHeight: 360, framesPerSecond: 20,
    }],
    ['video-out', {
      id: 'video-out', type: 'outbound-rtp', kind: 'video', bytesSent: 100,
      framesPerSecond: 24, frameWidth: 1280, frameHeight: 720, qualityLimitationReason: 'cpu',
    }],
  ]));
  const next = deltaOf(new Map([
    ['video-in', {
      id: 'video-in', type: 'inbound-rtp', kind: 'video', timestamp: 5000, bytesReceived: 200,
      framesDecoded: 90, framesDropped: 10, freezeCount: 1, totalFreezesDuration: 0.5,
      totalDecodeTime: 0.9, jitter: 0.03, jitterBufferEmittedCount: 90, jitterBufferDelay: 0.12,
      frameWidth: 1280, frameHeight: 720, framesPerSecond: 25,
    }],
    ['video-out', {
      id: 'video-out', type: 'outbound-rtp', kind: 'video', bytesSent: 200,
      framesPerSecond: 15, frameWidth: 640, frameHeight: 360, qualityLimitationReason: 'bandwidth',
    }],
  ]), first.totals);

  assert.equal(next.delta.videoFramesDecoded, 30);
  assert.equal(next.delta.videoFramesDropped, 6);
  assert.equal(next.delta.videoFreezeCount, 1);
  assert.equal(next.delta.videoFreezeDurationMs, 500);
  assert.ok(Math.abs(next.delta.videoDecodeTimeMs - 600) < 0.001);
  assert.equal(next.delta.videoFps, 25);
  assert.equal(next.delta.jitterMs, 30);
  assert.equal(next.delta.videoWidth, 1280);
  assert.equal(next.delta.videoHeight, 720);
  assert.equal(next.delta.sentVideoFps, 15);
  assert.equal(next.delta.qualityLimitationReason, 'bandwidth');
});

test('video playout buffering is reported separately and never counted as network jitter', () => {
  const deltaOf = cloudflareSfuInternals.mediaStatsDelta;
  const report = (emitted, delay, jitter) => new Map([
    ['video-in', {
      id: 'video-in', type: 'inbound-rtp', kind: 'video', timestamp: emitted * 100, bytesReceived: emitted,
      framesDecoded: emitted, jitter, jitterBufferEmittedCount: emitted, jitterBufferDelay: delay,
    }],
    ['audio-in', {
      id: 'audio-in', type: 'inbound-rtp', kind: 'audio', timestamp: emitted * 100, bytesReceived: emitted,
      jitter: 0.008,
    }],
  ]);
  const first = deltaOf(report(100, 15, 0.004));
  // 100 frames held for 18 s in total: 180 ms of intentional buffering on a calm network.
  const next = deltaOf(report(200, 33, 0.005), first.totals);

  assert.equal(next.delta.videoBufferMs, 180);
  assert.equal(next.delta.jitterMs, 8);
});

test('adaptive camera limits downshift for poor conditions and recover slowly', () => {
  const { adaptiveCameraLimit } = cloudflareSfuInternals;
  const healthy = {
    videoFramesDecoded: 0,
    videoFramesDropped: 0,
    videoDropPercent: 0,
    videoDecodeMsPerFrame: 0,
    videoFreezeCount: 0,
    videoFreezeDurationMs: 0,
  };
  const pressure = {
    ...healthy,
    videoFramesDecoded: 100,
    videoFramesDropped: 30,
    videoDropPercent: 23,
  };

  assert.equal(adaptiveCameraLimit(9, 'poor', healthy), 4);
  assert.equal(adaptiveCameraLimit(9, 'fair', healthy), 6);
  assert.equal(adaptiveCameraLimit(9, 'good', pressure, 1), 8);
  assert.equal(adaptiveCameraLimit(8, 'good', pressure, 2), 5);
  assert.equal(adaptiveCameraLimit(3, 'good', healthy, 0, 29_999), 3);
  assert.equal(adaptiveCameraLimit(3, 'good', healthy, 0, 30_000), 4);
});

test('simulcast camera quality waits for sustained recovery before increasing', () => {
  const choose = cloudflareSfuInternals.adaptiveCameraQuality;
  const healthy = {
    videoFramesDecoded: 60, videoFramesDropped: 0, videoDropPercent: 0,
    videoDecodeMsPerFrame: 4, videoFreezeCount: 0, videoFreezeDurationMs: 0,
  };
  const frozen = { ...healthy, videoFreezeCount: 1 };

  assert.equal(choose('adaptive', 'good', frozen, 0), 'low');
  assert.equal(choose('low', 'good', healthy, 1), 'low');
  assert.equal(choose('low', 'good', healthy, 2), 'low');
  assert.equal(choose('low', 'good', healthy, 3), 'low');
  assert.equal(choose('low', 'good', healthy, 4), 'low');
  assert.equal(choose('low', 'good', healthy, 5), 'adaptive');
  assert.equal(choose('low', 'fair', healthy, 5), 'low');
  assert.equal(choose('adaptive', 'poor', healthy, 0), 'low');
});

test('media tracks hint for smooth camera motion and sharp shared text', () => {
  const camera = { contentHint: '' };
  const screen = { contentHint: '' };
  const audio = { contentHint: '' };

  cloudflareSfuInternals.setTrackHint('camera', camera);
  cloudflareSfuInternals.setTrackHint('screen', screen);
  cloudflareSfuInternals.setTrackHint('audio', audio);

  assert.equal(camera.contentHint, 'motion');
  assert.equal(screen.contentHint, 'detail');
  assert.equal(audio.contentHint, '');
});

test('camera budget accounts for device capacity and data saver', () => {
  const choose = cloudflareSfuInternals.recommendedCameraLimit;

  assert.equal(choose({ cores: 12, memory: 16 }), 9);
  assert.equal(choose({ cores: 4, memory: 8 }), 6);
  assert.equal(choose({ mobile: true, cores: 8, memory: 8 }), 3);
  assert.equal(choose({ mobile: true, cores: 4, memory: 4 }), 3);
  assert.equal(choose({ cores: 12, memory: 16, saveData: true }), 3);
});

test('camera policy preserves capacity for presentation, compact, and hidden views', () => {
  const choose = cloudflareSfuInternals.cameraPolicyLimit;

  assert.equal(choose(9), 9);
  assert.equal(choose(9, { presenting: true }), 3);
  assert.equal(choose(6, { compact: true }), 1);
  assert.equal(choose(9, { presenting: true, hidden: true }), 0);
});

test('publisher video profiles shed the expensive layer under CPU or bandwidth pressure', () => {
  const choose = cloudflareSfuInternals.senderVideoProfile;

  assert.equal(choose('good', {}), 'full');
  assert.equal(choose('fair', {}), 'balanced');
  assert.equal(choose('good', { qualityLimitationReason: 'bandwidth' }), 'balanced');
  assert.equal(choose('good', { qualityLimitationReason: 'cpu' }), 'constrained');
  assert.equal(choose('poor', {}), 'constrained');
});
