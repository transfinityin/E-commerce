'use strict';
/**
 * The two windows of the companion:
 *   - the ORB: a small frameless, transparent, always-on-top, draggable circle;
 *   - the PANEL: the assistant itself, shown next to the orb when the orb is clicked.
 */
const path = require('node:path');
const { BrowserWindow, screen } = require('electron');
const { UI_ORIGIN, secureWebPreferences } = require('./security');

const { ORB_SIZE, PANEL_SIZE, PANEL_MIN, CLICK_TOLERANCE, clampToArea, panelPositionFor, defaultOrbPosition } = require('./geometry');

/**
 * @param {{uiSession:Electron.Session, icon:string, devTools:boolean, getSavedOrbPosition:()=>({x:number,y:number}|null), saveOrbPosition:(p:{x:number,y:number})=>void, isQuitting:()=>boolean}} opts
 */
function createWindows(opts) {
  const prefs = (preload) => ({ ...secureWebPreferences(path.join(__dirname, '..', 'preload', preload), opts.uiSession), devTools: Boolean(opts.devTools) });

  // ---------------------------------------------------------------- orb
  const primary = screen.getPrimaryDisplay().workArea;
  const saved = opts.getSavedOrbPosition();
  const startDisplay = saved ? screen.getDisplayNearestPoint(saved).workArea : primary;
  const start = clampToArea(saved || defaultOrbPosition(primary), { width: ORB_SIZE, height: ORB_SIZE }, startDisplay);

  const orb = new BrowserWindow({
    x: start.x,
    y: start.y,
    width: ORB_SIZE,
    height: ORB_SIZE,
    useContentSize: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    title: 'Transfinity Assistant',
    icon: opts.icon,
    webPreferences: prefs('orb-preload.js'),
  });
  orb.setAlwaysOnTop(true, 'floating');
  orb.setMenuBarVisibility(false);
  if (typeof orb.setVisibleOnAllWorkspaces === 'function' && process.platform !== 'win32') orb.setVisibleOnAllWorkspaces(true);

  // ---------------------------------------------------------------- panel
  const panel = new BrowserWindow({
    width: PANEL_SIZE.width,
    height: PANEL_SIZE.height,
    minWidth: PANEL_MIN.width,
    minHeight: PANEL_MIN.height,
    frame: false,
    transparent: false,
    backgroundColor: '#0b1020',
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: 'Transfinity Assistant',
    icon: opts.icon,
    webPreferences: prefs('panel-preload.js'),
  });
  panel.setMenuBarVisibility(false);

  // The app lives in the tray: closing a window only hides it.
  for (const win of [orb, panel]) {
    win.on('close', (event) => {
      if (!opts.isQuitting()) {
        event.preventDefault();
        if (win === panel) panel.hide();
      }
    });
  }

  function placePanel() {
    const orbBounds = orb.getBounds();
    const area = screen.getDisplayMatching(orbBounds).workArea;
    const size = panel.getBounds();
    const pos = panelPositionFor(orbBounds, { width: Math.min(size.width, area.width), height: Math.min(size.height, area.height) }, area);
    panel.setBounds({ x: pos.x, y: pos.y, width: Math.min(size.width, area.width), height: Math.min(size.height, area.height) });
  }

  function showPanel() {
    if (panel.isDestroyed()) return;
    if (!panel.isVisible()) placePanel();
    if (panel.isMinimized()) panel.restore();
    panel.show();
    panel.focus();
  }
  function hidePanel() {
    if (!panel.isDestroyed()) panel.hide();
  }
  function togglePanel() {
    if (panel.isVisible() && panel.isFocused()) hidePanel();
    else showPanel();
  }

  // ---------------------------------------------------------------- dragging the orb
  // The renderer only says "start / move / end"; positions come from the OS cursor, never from the page.
  let drag = null;
  function orbDrag(phase) {
    const cursor = screen.getCursorScreenPoint();
    if (phase === 'start') {
      const b = orb.getBounds();
      drag = { offsetX: cursor.x - b.x, offsetY: cursor.y - b.y, startX: cursor.x, startY: cursor.y, moved: false };
      return { moved: false };
    }
    if (!drag) return { moved: false };
    const distance = Math.hypot(cursor.x - drag.startX, cursor.y - drag.startY);
    if (distance > CLICK_TOLERANCE) drag.moved = true;
    if (drag.moved) {
      const area = screen.getDisplayNearestPoint(cursor).workArea;
      const pos = clampToArea({ x: cursor.x - drag.offsetX, y: cursor.y - drag.offsetY }, { width: ORB_SIZE, height: ORB_SIZE }, area);
      // setBounds (not setPosition) keeps the size stable on scaled displays.
      orb.setBounds({ x: pos.x, y: pos.y, width: ORB_SIZE, height: ORB_SIZE });
    }
    if (phase === 'end') {
      const moved = drag.moved;
      drag = null;
      if (moved) {
        const b = orb.getBounds();
        opts.saveOrbPosition({ x: b.x, y: b.y });
        if (panel.isVisible()) placePanel();
      }
      return { moved };
    }
    return { moved: drag.moved };
  }

  /** Bring the orb back on screen when a monitor is unplugged or the resolution changes. */
  function ensureOrbOnScreen() {
    if (orb.isDestroyed()) return;
    const b = orb.getBounds();
    const area = screen.getDisplayMatching(b).workArea;
    const pos = clampToArea({ x: b.x, y: b.y }, { width: ORB_SIZE, height: ORB_SIZE }, area);
    if (pos.x !== b.x || pos.y !== b.y) orb.setBounds({ x: pos.x, y: pos.y, width: ORB_SIZE, height: ORB_SIZE });
  }
  screen.on('display-removed', ensureOrbOnScreen);
  screen.on('display-metrics-changed', ensureOrbOnScreen);

  async function load() {
    await Promise.all([orb.loadURL(`${UI_ORIGIN}/orb.html`), panel.loadURL(`${UI_ORIGIN}/panel.html`)]);
  }

  return { orb, panel, load, showPanel, hidePanel, togglePanel, placePanel, orbDrag };
}

module.exports = { createWindows };
