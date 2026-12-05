import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { sendBoard } from '../calls.js';
import {
  applyBoardOp, BOARD_COLORS, BOARD_HEIGHT, BOARD_WIDTH, boardImage, boardStrokes, paintStroke,
  setBoardOpen, strokesAt, subscribeBoard,
} from '../meetingBoard.js';
import Icon from './Icon.jsx';

const SIZES = [['Thin', 3], ['Medium', 6], ['Thick', 12]];
const TOOLS = [['pen', 'edit', 'Pen'], ['highlighter', 'highlighter', 'Highlighter'], ['eraser', 'eraser', 'Eraser']];
const COLOR_NAMES = ['Black', 'Red', 'Blue', 'Green', 'Orange', 'Purple', 'Yellow'];
const FLUSH_MS = 200; // how often a stroke in progress is sent, so others watch it being drawn
const MAX_POINTS = 4000;
const ERASER_RADIUS = 14;

const strokeId = () => `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const isEmpty = () => boardStrokes().length === 0;
const typing = (target) => target?.closest?.('input, textarea, select, [contenteditable="true"]');

/** Fit a 16:9 board inside the available space. */
function fitBoard(width, height) {
  if (!width || !height) return { w: 0, h: 0 };
  const w = Math.min(width, height * (BOARD_WIDTH / BOARD_HEIGHT));
  return { w: Math.floor(w), h: Math.floor(w * (BOARD_HEIGHT / BOARD_WIDTH)) };
}

function prepare(canvas, box) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(box.w * ratio);
  const height = Math.round(box.h * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(width / BOARD_WIDTH, 0, 0, height / BOARD_HEIGHT, 0, 0);
  return ctx;
}

async function saveImage(title) {
  const blob = await boardImage();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const name = `${(title || 'Meeting').replace(/[^\w\- ]+/g, '').trim() || 'Meeting'} whiteboard ${stamp}.png`;
  const file = typeof File === 'function' ? new File([blob], name, { type: 'image/png' }) : null;
  // Phones: the share sheet saves to the gallery or files, where a download link often goes nowhere.
  if (file && window.matchMedia?.('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** The shared meeting whiteboard: everyone in the call draws on the same board, live. */
export default function Whiteboard({ title, onClose }) {
  const area = useRef(null);
  const base = useRef(null);
  const live = useRef(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [tool, setTool] = useState('pen');
  const [color, setColor] = useState(BOARD_COLORS[0]);
  const [size, setSize] = useState(SIZES[0][1]);
  const [error, setError] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [saving, setSaving] = useState(false);
  const empty = useSyncExternalStore(subscribeBoard, isEmpty);
  const mine = useRef([]); // ids of strokes drawn here, newest last, for undo
  const action = useRef(null); // the stroke or erase in progress
  const frame = useRef(0);

  useEffect(() => {
    setBoardOpen(true);
    return () => setBoardOpen(false);
  }, []);

  // Size the board to the space it has, keeping its 16:9 shape.
  useEffect(() => {
    const element = area.current;
    if (!element || !window.ResizeObserver) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = fitBoard(entry.contentRect.width, entry.contentRect.height);
      setBox((current) => (current.w === next.w && current.h === next.h ? current : next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Everything already on the board: drawn again, at most once a frame, whenever it changes.
  useEffect(() => {
    if (!box.w) return undefined;
    const paint = () => {
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => {
        const canvas = base.current;
        if (!canvas) return;
        const ctx = prepare(canvas, box);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
        boardStrokes().forEach((stroke) => paintStroke(ctx, stroke));
      });
    };
    paint();
    if (live.current) prepare(live.current, box);
    const stop = subscribeBoard(paint);
    return () => {
      stop();
      cancelAnimationFrame(frame.current);
    };
  }, [box]);

  const failed = useCallback((err) => {
    setError(err?.message || 'Couldn’t update the whiteboard. Check your connection.');
  }, []);

  const send = useCallback((op) => {
    sendBoard(op).then((ok) => { if (ok) setError(''); }, failed);
  }, [failed]);

  const pointFrom = (event) => {
    const rect = live.current.getBoundingClientRect();
    return [
      Math.max(0, Math.min(BOARD_WIDTH, ((event.clientX - rect.left) / rect.width) * BOARD_WIDTH)),
      Math.max(0, Math.min(BOARD_HEIGHT, ((event.clientY - rect.top) / rect.height) * BOARD_HEIGHT)),
    ].map((value) => Math.round(value * 10) / 10);
  };

  const paintLive = () => {
    const current = action.current;
    const canvas = live.current;
    if (!canvas || !box.w) return;
    const ctx = prepare(canvas, box);
    ctx.clearRect(0, 0, BOARD_WIDTH, BOARD_HEIGHT);
    if (current?.stroke) paintStroke(ctx, current.stroke);
  };

  // Send what has been drawn (or erased) since the last time.
  const flush = () => {
    const current = action.current;
    if (!current) return;
    if (current.stroke) {
      const fresh = current.stroke.points.slice(current.sent);
      if (!fresh.length) return;
      current.sent = current.stroke.points.length;
      const { id, tool: kind, color: ink, size: width } = current.stroke;
      send({ op: 'draw', stroke: { id, tool: kind, color: ink, size: width, points: fresh } });
    } else if (current.erase?.size) {
      send({ op: 'erase', ids: [...current.erase] });
      current.erase = new Set();
    }
  };

  const eraseAt = ([x, y]) => {
    const hits = strokesAt(boardStrokes(), x, y, ERASER_RADIUS).map((stroke) => stroke.id);
    if (!hits.length) return;
    hits.forEach((id) => action.current.erase.add(id));
    applyBoardOp({ op: 'erase', ids: hits });
  };

  const onPointerDown = (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setConfirmClear(false);
    const point = pointFrom(event);
    if (tool === 'eraser') {
      action.current = { pointer: event.pointerId, erase: new Set() };
      eraseAt(point);
    } else {
      action.current = {
        pointer: event.pointerId,
        sent: 0,
        stroke: { id: strokeId(), tool, color, size, points: point },
      };
      paintLive();
    }
    action.current.timer = setInterval(flush, FLUSH_MS);
  };

  const onPointerMove = (event) => {
    const current = action.current;
    if (!current || current.pointer !== event.pointerId) return;
    const events = event.nativeEvent.getCoalescedEvents?.() || [event.nativeEvent];
    for (const each of events.length ? events : [event.nativeEvent]) {
      const point = pointFrom(each);
      if (current.erase) {
        eraseAt(point);
        continue;
      }
      const { points } = current.stroke;
      if (points.length >= MAX_POINTS * 2) break;
      const lastX = points[points.length - 2];
      const lastY = points[points.length - 1];
      if (Math.hypot(point[0] - lastX, point[1] - lastY) < 1.5) continue;
      points.push(point[0], point[1]);
    }
    if (current.stroke) {
      cancelAnimationFrame(current.liveFrame);
      current.liveFrame = requestAnimationFrame(paintLive);
    }
  };

  const onPointerUp = (event) => {
    const current = action.current;
    if (!current || current.pointer !== event.pointerId) return;
    clearInterval(current.timer);
    cancelAnimationFrame(current.liveFrame);
    flush();
    action.current = null;
    if (current.stroke) {
      applyBoardOp({ op: 'draw', stroke: current.stroke, full: true });
      mine.current.push(current.stroke.id);
      paintLive();
    }
  };

  // A stroke still being drawn when the board closes is finished, not lost.
  useEffect(() => () => {
    const current = action.current;
    if (!current) return;
    clearInterval(current.timer);
    flush();
    if (current.stroke) applyBoardOp({ op: 'draw', stroke: current.stroke, full: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const undo = useCallback(() => {
    const present = new Set(boardStrokes().map((stroke) => stroke.id));
    while (mine.current.length) {
      const id = mine.current.pop();
      if (!present.has(id)) continue;
      applyBoardOp({ op: 'erase', ids: [id] });
      send({ op: 'erase', ids: [id] });
      return;
    }
  }, [send]);

  const clear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    mine.current = [];
    applyBoardOp({ op: 'clear' });
    send({ op: 'clear' });
  };

  const save = async () => {
    setSaving(true);
    try {
      await saveImage(title);
    } catch {
      setError('Couldn’t save the whiteboard image.');
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const onKey = (event) => {
      if (typing(event.target)) return;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.shiftKey && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo]);

  const showColors = tool !== 'eraser';

  return (
    <div className="nx-board">
      <div className="nx-board-bar" role="toolbar" aria-label="Whiteboard tools">
        <div className="nx-board-group">
          {TOOLS.map(([value, icon, label]) => (
            <button key={value} type="button" className={`nx-board-btn ${tool === value ? 'on' : ''}`} aria-pressed={tool === value} aria-label={label} title={label} onClick={() => setTool(value)}>
              <Icon name={icon} size={19} />
            </button>
          ))}
        </div>
        {showColors && (
          <div className="nx-board-group" role="radiogroup" aria-label="Colour">
            {BOARD_COLORS.map((value, index) => (
              <button key={value} type="button" role="radio" aria-checked={color === value} aria-label={COLOR_NAMES[index]} title={COLOR_NAMES[index]} className={`nx-board-swatch ${color === value ? 'on' : ''}`} style={{ '--swatch': value }} onClick={() => setColor(value)} />
            ))}
          </div>
        )}
        {showColors && (
          <div className="nx-board-group" role="radiogroup" aria-label="Line width">
            {SIZES.map(([label, value]) => (
              <button key={value} type="button" role="radio" aria-checked={size === value} aria-label={label} title={label} className={`nx-board-btn nx-board-size ${size === value ? 'on' : ''}`} onClick={() => setSize(value)}>
                <i style={{ width: value + 2, height: value + 2 }} />
              </button>
            ))}
          </div>
        )}
        <div className="nx-board-group">
          <button type="button" className="nx-board-btn" aria-label="Undo my last line (Ctrl + Z)" title="Undo my last line (Ctrl + Z)" onClick={undo}><Icon name="undo" size={19} /></button>
          <button type="button" className={`nx-board-btn ${confirmClear ? 'danger' : ''}`} disabled={empty} aria-label={confirmClear ? 'Click again to clear for everyone' : 'Clear the board for everyone'} title={confirmClear ? 'Click again to clear for everyone' : 'Clear the board for everyone'} onClick={clear}>
            <Icon name="trash" size={19} />{confirmClear && <span>Clear for everyone?</span>}
          </button>
        </div>
        <span className="nx-board-spacer" />
        <div className="nx-board-group">
          <button type="button" className="nx-board-btn text" disabled={empty || saving} onClick={save} title="Save the whiteboard as a PNG image">
            <Icon name="download" size={18} /><span>{saving ? 'Saving…' : 'Save'}</span>
          </button>
          <button type="button" className="nx-board-btn" aria-label="Close the whiteboard" title="Close the whiteboard (it stays as it is for everyone)" onClick={onClose}><Icon name="close" size={19} /></button>
        </div>
      </div>
      <div className="nx-board-area" ref={area}>
        <div className="nx-board-paper" style={{ width: box.w, height: box.h }}>
          <canvas ref={base} className="nx-board-canvas" aria-hidden="true" />
          <canvas
            ref={live}
            className={`nx-board-canvas nx-board-input ${tool === 'eraser' ? 'erasing' : ''}`}
            role="img"
            aria-label="Shared whiteboard. Draw with the mouse, a pen or your finger."
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onLostPointerCapture={onPointerUp}
          />
          {empty && <p className="nx-board-hint">Draw here. Everyone in the call sees it live.</p>}
        </div>
        {error && (
          <div className="nx-board-error" role="alert">
            <Icon name="info" size={16} /><span>{error}</span>
            <button type="button" className="nx-icon-btn" aria-label="Dismiss" onClick={() => setError('')}><Icon name="close" size={15} /></button>
          </div>
        )}
      </div>
    </div>
  );
}
