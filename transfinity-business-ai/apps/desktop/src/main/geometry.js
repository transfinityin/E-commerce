'use strict';
/** Window geometry (pure, unit tested): keeping the orb on screen and anchoring the panel next to it. */
const ORB_SIZE = 84;
const PANEL_SIZE = { width: 440, height: 680 };
const PANEL_MIN = { width: 380, height: 520 };
const GAP = 12;
const CLICK_TOLERANCE = 5;

function clampToArea(pos, size, area) {
  return {
    x: Math.round(Math.min(Math.max(pos.x, area.x), area.x + area.width - size.width)),
    y: Math.round(Math.min(Math.max(pos.y, area.y), area.y + area.height - size.height)),
  };
}

/** Where the panel goes: beside the orb (left if there is room, else right), kept on screen. */
function panelPositionFor(orbBounds, panelSize, area) {
  const left = orbBounds.x - GAP - panelSize.width;
  const right = orbBounds.x + orbBounds.width + GAP;
  let x = left >= area.x ? left : right + panelSize.width <= area.x + area.width ? right : area.x + area.width - panelSize.width - GAP;
  let y = orbBounds.y + orbBounds.height - panelSize.height;
  ({ x, y } = clampToArea({ x, y }, panelSize, area));
  return { x, y };
}

function defaultOrbPosition(area) {
  return { x: area.x + area.width - ORB_SIZE - 24, y: area.y + area.height - ORB_SIZE - 24 };
}

module.exports = { ORB_SIZE, PANEL_SIZE, PANEL_MIN, GAP, CLICK_TOLERANCE, clampToArea, panelPositionFor, defaultOrbPosition };
