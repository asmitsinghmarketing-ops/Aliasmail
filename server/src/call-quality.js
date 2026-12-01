import crypto from 'node:crypto';

export const CALL_QUALITY_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const MAX_CALL_QUALITY_SAMPLES = 5_000;

const oneOf = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;
const number = (value, min, max, digits = 0) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  const bounded = Math.max(min, Math.min(max, numeric));
  const scale = 10 ** digits;
  return Math.round(bounded * scale) / scale;
};

/** Only coarse WebRTC health data; never names, addresses, IPs, media, chat, or a raw user agent. */
export function sanitizeCallQuality(input = {}) {
  return {
    transport: oneOf(input.transport, ['cloudflare-sfu', 'p2p'], 'p2p'),
    quality: oneOf(input.quality, ['good', 'fair', 'poor', 'unknown'], 'unknown'),
    route: oneOf(input.route, ['direct', 'relay', 'unknown'], 'unknown'),
    protocol: oneOf(input.protocol, ['udp', 'tcp', 'tls', 'mixed', 'unknown'], 'unknown'),
    browser: oneOf(input.browser, ['chromium', 'firefox', 'safari', 'other'], 'other'),
    device: oneOf(input.device, ['desktop', 'mobile', 'tablet'], 'desktop'),
    senderLimit: oneOf(input.senderLimit, ['cpu', 'bandwidth', 'other', 'none'], 'none'),
    cameraLayer: oneOf(input.cameraLayer, ['adaptive', 'medium', 'low', 'unknown'], 'unknown'),
    rttMs: number(input.rttMs, 0, 5_000),
    packetLossPercent: number(input.packetLossPercent, 0, 100, 1),
    jitterMs: number(input.jitterMs, 0, 2_000),
    freezeDurationMs: number(input.freezeDurationMs, 0, 60_000),
    videoDropPercent: number(input.videoDropPercent, 0, 100, 1),
    videoReceiveLimit: number(input.videoReceiveLimit, 0, 9),
    reconnects: number(input.reconnects, 0, 100),
  };
}

export function recordCallQuality(data, callId, input, now = Date.now()) {
  const list = (data.callQuality ||= []);
  const oldest = now - CALL_QUALITY_RETENTION_MS;
  const retained = list.filter((item) => Number(item.at) >= oldest);
  retained.push({
    at: now,
    call: crypto.createHash('sha256').update(String(callId)).digest('hex').slice(0, 16),
    ...sanitizeCallQuality(input),
  });
  data.callQuality = retained.slice(-MAX_CALL_QUALITY_SAMPLES);
  return data.callQuality.at(-1);
}

export function summarizeCallQuality(items = []) {
  const valid = items.filter((item) => item && Number.isFinite(Number(item.at)));
  const average = (field) => valid.length
    ? Math.round(valid.reduce((sum, item) => sum + (Number(item[field]) || 0), 0) / valid.length * 10) / 10
    : 0;
  const countBy = (field) => valid.reduce((counts, item) => {
    const key = String(item[field] || 'unknown');
    counts[key] = (counts[key] || 0) + 1;
    return counts;
  }, {});
  return {
    samples: valid.length,
    calls: new Set(valid.map((item) => item.call)).size,
    averages: {
      rttMs: average('rttMs'),
      packetLossPercent: average('packetLossPercent'),
      jitterMs: average('jitterMs'),
      freezeDurationMs: average('freezeDurationMs'),
      videoDropPercent: average('videoDropPercent'),
    },
    reconnects: valid.reduce((sum, item) => sum + (Number(item.reconnects) || 0), 0),
    quality: countBy('quality'),
    transport: countBy('transport'),
    route: countBy('route'),
    browser: countBy('browser'),
    device: countBy('device'),
    senderLimit: countBy('senderLimit'),
  };
}
