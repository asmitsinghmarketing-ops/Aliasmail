/* The meeting whiteboard's strokes, kept apart from the main call state so drawing never redraws
   the whole meeting. The server keeps the shared copy; this mirrors it for one window. */

export const BOARD_WIDTH = 1600;
export const BOARD_HEIGHT = 900;
export const BOARD_COLORS = ['#202124', '#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa', '#fdd835'];

let strokes = [];
let version = 0;
let meta = { open: false, unseen: false, lastBy: '' };
const listeners = new Set();
const metaListeners = new Set();

const emit = () => {
  version += 1;
  listeners.forEach((listener) => listener());
};
const setMeta = (patch) => {
  const next = { ...meta, ...patch };
  if (Object.keys(next).every((key) => next[key] === meta[key])) return;
  meta = next;
  metaListeners.forEach((listener) => listener());
};

export const boardStrokes = () => strokes;
export const boardVersion = () => version;
export const boardMeta = () => meta;

export function subscribeBoard(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeBoardMeta(listener) {
  metaListeners.add(listener);
  return () => metaListeners.delete(listener);
}

/** Apply one change (from this window, another window, or history). `remote` marks it unseen if the board is closed. */
export function applyBoardOp(op, { remote = false, byName = '' } = {}) {
  if (!op) return;
  if (op.op === 'draw' && op.stroke?.id) {
    const index = strokes.findIndex((stroke) => stroke.id === op.stroke.id);
    if (index >= 0) {
      const existing = strokes[index];
      strokes = [...strokes];
      // `full` carries the whole line (this window finishing its own stroke); otherwise it's the next piece.
      strokes[index] = { ...existing, points: op.full ? [...(op.stroke.points || [])] : [...existing.points, ...(op.stroke.points || [])] };
    } else {
      strokes = [...strokes, { ...op.stroke, points: [...(op.stroke.points || [])] }];
    }
  } else if (op.op === 'erase' && Array.isArray(op.ids)) {
    const ids = new Set(op.ids);
    const next = strokes.filter((stroke) => !ids.has(stroke.id));
    if (next.length === strokes.length) return;
    strokes = next;
  } else if (op.op === 'clear') {
    if (!strokes.length) return;
    strokes = [];
  } else {
    return;
  }
  emit();
  if (remote && !meta.open) setMeta({ unseen: true, lastBy: byName || meta.lastBy });
}

/** Everything on the board, e.g. after joining or reconnecting. */
export function replaceBoard(next) {
  strokes = Array.isArray(next) ? next.map((stroke) => ({ ...stroke, points: [...(stroke.points || [])] })) : [];
  emit();
}

export function setBoardOpen(open) {
  setMeta(open ? { open: true, unseen: false } : { open: false });
}

export function markBoardSeen() {
  setMeta({ unseen: false });
}

export function resetBoard() {
  strokes = [];
  emit();
  setMeta({ open: false, unseen: false, lastBy: '' });
}

/* ---------------------------------- drawing ---------------------------------- */

/** Draw one stroke onto a 2D context already scaled to the 1600×900 board. */
export function paintStroke(ctx, stroke) {
  const points = stroke.points || [];
  if (points.length < 2) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  const highlighter = stroke.tool === 'highlighter';
  ctx.globalAlpha = highlighter ? 0.35 : 1;
  ctx.lineWidth = highlighter ? stroke.size * 3 : stroke.size;
  if (points.length === 2) {
    ctx.beginPath();
    ctx.arc(points[0], points[1], ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  // Smooth curves through the midpoints, so fast strokes don't look like polylines.
  ctx.beginPath();
  ctx.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length - 2; i += 2) {
    const midX = (points[i] + points[i + 2]) / 2;
    const midY = (points[i + 1] + points[i + 3]) / 2;
    ctx.quadraticCurveTo(points[i], points[i + 1], midX, midY);
  }
  ctx.lineTo(points[points.length - 2], points[points.length - 1]);
  ctx.stroke();
  ctx.restore();
}

/** Distance from (x, y) to a stroke's line, in board units. */
function distanceTo(stroke, x, y) {
  const points = stroke.points || [];
  let best = Infinity;
  if (points.length === 2) return Math.hypot(points[0] - x, points[1] - y);
  for (let i = 0; i < points.length - 2; i += 2) {
    const ax = points[i];
    const ay = points[i + 1];
    const dx = points[i + 2] - ax;
    const dy = points[i + 3] - ay;
    const length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx - x, ay + t * dy - y));
  }
  return best;
}

/** Strokes the eraser at (x, y) with `radius` touches, topmost first. */
export function strokesAt(list, x, y, radius) {
  return list.filter((stroke) => {
    const width = stroke.tool === 'highlighter' ? stroke.size * 3 : stroke.size;
    return distanceTo(stroke, x, y) <= radius + width / 2;
  });
}

/** The board as a PNG with a white background. */
export function boardImage(list = strokes) {
  const canvas = document.createElement('canvas');
  canvas.width = BOARD_WIDTH;
  canvas.height = BOARD_HEIGHT;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
  list.forEach((stroke) => paintStroke(ctx, stroke));
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Couldn’t make the image'))), 'image/png'));
}
