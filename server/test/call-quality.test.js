import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_QUALITY_RETENTION_MS, MAX_CALL_QUALITY_SAMPLES, recordCallQuality,
  sanitizeCallQuality, summarizeCallQuality,
} from '../src/call-quality.js';

test('call quality telemetry keeps only bounded anonymous technical fields', () => {
  const sample = sanitizeCallQuality({
    transport: 'cloudflare-sfu', quality: 'poor', route: 'relay', protocol: 'udp',
    browser: 'chromium', device: 'mobile', senderLimit: 'cpu', cameraLayer: 'low',
    rttMs: 99_999, packetLossPercent: 12.345, jitterMs: -4, reconnects: 200,
    name: 'Must not survive', email: 'private@example.com', userAgent: 'raw agent',
  });

  assert.deepEqual(sample, {
    transport: 'cloudflare-sfu', quality: 'poor', route: 'relay', protocol: 'udp',
    browser: 'chromium', device: 'mobile', senderLimit: 'cpu', cameraLayer: 'low',
    rttMs: 5_000, packetLossPercent: 12.3, jitterMs: 0, freezeDurationMs: 0,
    videoDropPercent: 0, videoReceiveLimit: 0, reconnects: 100,
  });
  assert.equal('name' in sample, false);
  assert.equal('email' in sample, false);
  assert.equal('userAgent' in sample, false);
});

test('call quality telemetry expires old samples, caps storage, and produces an admin summary', () => {
  const now = Date.now();
  const data = { callQuality: [{ at: now - CALL_QUALITY_RETENTION_MS - 1, call: 'expired' }] };
  for (let index = 0; index < MAX_CALL_QUALITY_SAMPLES + 3; index += 1) {
    recordCallQuality(data, `call-${index % 2}`, {
      quality: index % 2 ? 'good' : 'fair', rttMs: 100, reconnects: index === 0 ? 1 : 0,
    }, now + index);
  }

  assert.equal(data.callQuality.length, MAX_CALL_QUALITY_SAMPLES);
  assert.equal(data.callQuality.some((item) => item.call === 'expired'), false);
  assert.ok(data.callQuality.every((item) => /^[a-f0-9]{16}$/.test(item.call)));
  const summary = summarizeCallQuality(data.callQuality);
  assert.equal(summary.samples, MAX_CALL_QUALITY_SAMPLES);
  assert.equal(summary.calls, 2);
  assert.equal(summary.averages.rttMs, 100);
});
