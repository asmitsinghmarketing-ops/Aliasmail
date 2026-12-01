import { HttpError } from './errors.js';

const RID = /^[a-zA-Z0-9_-]{1,16}$/;

export function parseSimulcastRids(sdp, mid) {
  const sections = String(sdp || '').split(/(?=^m=)/m);
  const section = sections.find((part) => /^m=video(?:\s|$)/.test(part)
    && part.split(/\r?\n/).some((line) => line === `a=mid:${mid}`));
  if (!section) return [];

  const lines = section.split(/\r?\n/);
  const simulcast = lines.find((line) => line.startsWith('a=simulcast:send '));
  if (!simulcast) return [];
  const sentRids = new Set(lines.flatMap((line) => {
    const match = line.match(/^a=rid:([a-zA-Z0-9_-]{1,16})\s+send(?:\s|$)/);
    return match ? [match[1]] : [];
  }));
  const listedRids = simulcast.slice('a=simulcast:send '.length).split(/\s/, 1)[0]
    .split(';')
    .flatMap((entry) => entry.split(','))
    .map((rid) => rid.replace(/^~/, ''))
    .filter((rid) => RID.test(rid) && sentRids.has(rid));
  return [...new Set(listedRids)];
}

export function simulcastOptionsForTrack(track, availableRids = []) {
  if (track?.simulcast === undefined) return null;
  const preferredRid = track.simulcast?.preferredRid;
  if (track.trackName !== 'camera' || !RID.test(String(preferredRid || ''))) {
    throw new HttpError(400, 'Invalid SFU simulcast layer');
  }
  if (!availableRids.includes(preferredRid)) {
    throw new HttpError(400, 'The requested SFU simulcast layer is not available');
  }
  return {
    preferredRid,
    priorityOrdering: 'asciibetical',
    ridNotAvailable: 'asciibetical',
  };
}
