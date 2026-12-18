'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { clampToArea, panelPositionFor, defaultOrbPosition, ORB_SIZE, PANEL_SIZE } = require('../../src/main/geometry');

const area = { x: 0, y: 0, width: 1920, height: 1040 };
const inside = (pos, size, a) => pos.x >= a.x && pos.y >= a.y && pos.x + size.width <= a.x + a.width && pos.y + size.height <= a.y + a.height;

test('the orb starts in the bottom-right corner and is always clamped on screen', () => {
  const d = defaultOrbPosition(area);
  assert.ok(inside(d, { width: ORB_SIZE, height: ORB_SIZE }, area));
  assert.ok(d.x > area.width - 200 && d.y > area.height - 200);
  assert.deepEqual(clampToArea({ x: -500, y: 99999 }, { width: ORB_SIZE, height: ORB_SIZE }, area), { x: 0, y: 1040 - ORB_SIZE });
  const second = { x: 1920, y: 0, width: 1280, height: 984 };
  assert.ok(inside(clampToArea({ x: 5000, y: -30 }, { width: ORB_SIZE, height: ORB_SIZE }, second), { width: ORB_SIZE, height: ORB_SIZE }, second));
});

test('the panel opens beside the orb and never leaves the screen', () => {
  const orbAt = (x, y) => ({ x, y, width: ORB_SIZE, height: ORB_SIZE });
  const br = panelPositionFor(orbAt(1812, 932), PANEL_SIZE, area);
  assert.ok(inside(br, PANEL_SIZE, area));
  assert.ok(br.x + PANEL_SIZE.width <= 1812, 'left of the orb when there is room');
  const tl = panelPositionFor(orbAt(10, 10), PANEL_SIZE, area);
  assert.ok(inside(tl, PANEL_SIZE, area));
  assert.ok(tl.x >= 10 + ORB_SIZE, 'right of the orb at the left edge');
  for (const [x, y] of [[0, 0], [900, 500], [1836, 0], [0, 956], [1836, 956]]) assert.ok(inside(panelPositionFor(orbAt(x, y), PANEL_SIZE, area), PANEL_SIZE, area), `${x},${y}`);
  const small = { x: 0, y: 0, width: 460, height: 700 };
  assert.ok(inside(panelPositionFor(orbAt(300, 600), PANEL_SIZE, small), PANEL_SIZE, small));
});
