import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSimulcastRids, simulcastOptionsForTrack } from '../src/call-simulcast.js';

test('parse only the send simulcast RIDs advertised by the requested video MID', () => {
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=mid:0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=mid:1',
    'a=rid:f send',
    'a=rid:h send max-width=640',
    'a=rid:q send',
    'a=rid:recvOnly recv',
    'a=simulcast:send f;h;q',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=mid:2',
    'a=rid:z send',
    'a=simulcast:send z',
  ].join('\r\n');

  assert.deepEqual(parseSimulcastRids(sdp, '1'), ['f', 'h', 'q']);
  assert.deepEqual(parseSimulcastRids(sdp, '2'), ['z']);
  assert.deepEqual(parseSimulcastRids(sdp, '0'), []);
  assert.deepEqual(parseSimulcastRids(sdp, 'missing'), []);
});

test('sanitize layer selection and reject unpublished or invalid RIDs', () => {
  assert.deepEqual(simulcastOptionsForTrack({
    trackName: 'camera',
    simulcast: { preferredRid: 'h', priorityOrdering: 'none' },
  }, ['f', 'h', 'q']), {
    preferredRid: 'h',
    priorityOrdering: 'asciibetical',
    ridNotAvailable: 'asciibetical',
  });
  assert.equal(simulcastOptionsForTrack({ trackName: 'camera' }, ['f', 'h', 'q']), null);
  assert.throws(
    () => simulcastOptionsForTrack({ trackName: 'camera', simulcast: { preferredRid: 'x' } }, ['f', 'h', 'q']),
    (error) => error.status === 400,
  );
  assert.throws(
    () => simulcastOptionsForTrack({ trackName: 'audio', simulcast: { preferredRid: 'f' } }, ['f', 'h', 'q']),
    (error) => error.status === 400,
  );
});
