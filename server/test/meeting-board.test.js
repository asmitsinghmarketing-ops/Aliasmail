import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBoardOp, boardMeta, boardStrokes, replaceBoard, resetBoard, setBoardOpen, strokesAt, subscribeBoard,
} from '../../client/src/meetingBoard.js';

// The meeting whiteboard as one window sees it: pieces of strokes arriving live, erasing, clearing,
// and telling the room when someone draws while the board is closed.

test('strokes grow in pieces, and a finished local stroke replaces rather than repeats', () => {
  resetBoard();
  let changes = 0;
  const stop = subscribeBoard(() => { changes += 1; });
  applyBoardOp({ op: 'draw', stroke: { id: 'a', tool: 'pen', color: '#202124', size: 3, points: [0, 0, 10, 10] } });
  applyBoardOp({ op: 'draw', stroke: { id: 'a', points: [20, 20] } });
  assert.deepEqual(boardStrokes()[0].points, [0, 0, 10, 10, 20, 20]);
  applyBoardOp({ op: 'draw', stroke: { id: 'a', tool: 'pen', color: '#202124', size: 3, points: [0, 0, 10, 10, 20, 20, 30, 30] }, full: true });
  assert.deepEqual(boardStrokes()[0].points, [0, 0, 10, 10, 20, 20, 30, 30]);
  assert.equal(changes, 3);
  stop();
});

test('erase and clear remove strokes; nothing changes when there is nothing to remove', () => {
  replaceBoard([
    { id: 'a', tool: 'pen', color: '#202124', size: 3, points: [0, 0, 100, 0] },
    { id: 'b', tool: 'pen', color: '#e53935', size: 3, points: [0, 500, 100, 500] },
  ]);
  let changes = 0;
  const stop = subscribeBoard(() => { changes += 1; });
  applyBoardOp({ op: 'erase', ids: ['missing'] });
  assert.equal(changes, 0);
  applyBoardOp({ op: 'erase', ids: ['a'] });
  assert.deepEqual(boardStrokes().map((stroke) => stroke.id), ['b']);
  applyBoardOp({ op: 'clear' });
  applyBoardOp({ op: 'clear' });
  assert.deepEqual(boardStrokes(), []);
  assert.equal(changes, 2);
  stop();
});

test('the eraser finds lines near the pointer, allowing for their width', () => {
  const list = [
    { id: 'thin', tool: 'pen', size: 2, points: [0, 0, 100, 0] },
    { id: 'marker', tool: 'highlighter', size: 10, points: [0, 40, 100, 40] },
    { id: 'dot', tool: 'pen', size: 4, points: [300, 300] },
  ];
  assert.deepEqual(strokesAt(list, 50, 10, 10).map((stroke) => stroke.id), ['thin']);
  // A highlighter is drawn three times wider, so it is easier to hit.
  assert.deepEqual(strokesAt(list, 50, 20, 10).map((stroke) => stroke.id), ['marker']);
  assert.deepEqual(strokesAt(list, 305, 300, 4).map((stroke) => stroke.id), ['dot']);
  assert.deepEqual(strokesAt(list, 600, 600, 10), []);
});

test('drawing by someone else while the board is closed is flagged, with their name', () => {
  resetBoard();
  applyBoardOp({ op: 'draw', stroke: { id: 'mine', points: [1, 1] } });
  assert.equal(boardMeta().unseen, false);
  applyBoardOp({ op: 'draw', stroke: { id: 'theirs', points: [2, 2] } }, { remote: true, byName: 'Mary' });
  assert.deepEqual([boardMeta().unseen, boardMeta().lastBy], [true, 'Mary']);
  setBoardOpen(true);
  assert.equal(boardMeta().unseen, false);
  applyBoardOp({ op: 'draw', stroke: { id: 'more', points: [3, 3] } }, { remote: true, byName: 'Mary' });
  assert.equal(boardMeta().unseen, false);
  const before = boardMeta();
  setBoardOpen(true);
  assert.equal(boardMeta(), before, 'an unchanged state keeps the same snapshot');
  resetBoard();
  assert.deepEqual([boardMeta().open, boardStrokes().length], [false, 0]);
});
