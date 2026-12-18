'use strict';
/**
 * PERMITTED DESKTOP ACTIONS — the complete list of things the assistant may do on this computer.
 *
 * Nothing outside this table can be executed: there is no shell command, no file access and no
 * arbitrary URL. Every action can be switched off individually in Settings, every attempt
 * (allowed or refused) is written to the local action log, and parameters are validated here
 * before the main process touches any operating-system API.
 *
 * None of these actions is a business action. Approving or rejecting a Founder approval is NOT a
 * desktop action and can never be triggered through this module.
 */
const { isDepartmentId, departmentLabel } = require('./departments');
const { buildWebUrl } = require('./urls');

/** Paths of the web app (kept in one place; notification links from the server use the same /app/ prefix). */
const WEB_PATHS = {
  dashboard: '/app/dashboard',
  approvals: '/app/approvals',
  reports: '/app/reports',
  department: (id) => `/app/departments/${id}`,
};

const ACTIONS = {
  open_dashboard: {
    kind: 'open_web',
    label: { en: 'Open the web dashboard', ta: 'இணைய டாஷ்போர்டைத் திற' },
    description: { en: 'Opens the business dashboard in your default browser.', ta: 'வணிக டாஷ்போர்டை உங்கள் உலாவியில் திறக்கும்.' },
    defaultEnabled: true,
  },
  open_approvals: {
    kind: 'open_web',
    label: { en: 'Open the Approval Center', ta: 'அனுமதி மையத்தைத் திற' },
    description: { en: 'Opens the Approval Center in your default browser. It never approves anything.', ta: 'அனுமதி மையத்தை உலாவியில் திறக்கும். எதையும் தானாக அனுமதிக்காது.' },
    defaultEnabled: true,
  },
  open_reports: {
    kind: 'open_web',
    label: { en: 'Open reports', ta: 'அறிக்கைகளைத் திற' },
    description: { en: 'Opens the reports page in your default browser.', ta: 'அறிக்கைகள் பக்கத்தை உலாவியில் திறக்கும்.' },
    defaultEnabled: true,
  },
  open_department: {
    kind: 'open_web',
    label: { en: 'Open a department page', ta: 'துறைப் பக்கத்தைத் திற' },
    description: { en: 'Opens one department page (HR, Finance, Sales …) in your default browser.', ta: 'ஒரு துறைப் பக்கத்தை (HR, நிதி, விற்பனை …) உலாவியில் திறக்கும்.' },
    defaultEnabled: true,
  },
  show_notification: {
    kind: 'notification',
    label: { en: 'Show desktop notifications', ta: 'டெஸ்க்டாப் அறிவிப்புகளைக் காட்டு' },
    description: { en: 'Shows a Windows notification when the AI CEO has news or needs your decision.', ta: 'AI CEO-விடம் செய்தி இருக்கும்போது அல்லது உங்கள் முடிவு தேவைப்படும்போது அறிவிப்பைக் காட்டும்.' },
    defaultEnabled: true,
  },
  copy_last_answer: {
    kind: 'clipboard',
    label: { en: 'Copy the last answer', ta: 'கடைசி பதிலை நகலெடு' },
    description: { en: 'Copies the most recent AI CEO answer to the clipboard. Nothing is ever read from the clipboard.', ta: 'சமீபத்திய AI CEO பதிலை கிளிப்போர்டுக்கு நகலெடுக்கும். கிளிப்போர்டிலிருந்து எதுவும் படிக்கப்படாது.' },
    defaultEnabled: true,
  },
  open_downloads_folder: {
    kind: 'folder',
    label: { en: 'Open the Downloads folder', ta: 'பதிவிறக்கக் கோப்புறையைத் திற' },
    description: { en: 'Opens your Downloads folder (where exported reports are saved by the browser). No other folder can be opened.', ta: 'உங்கள் பதிவிறக்கக் கோப்புறையைத் திறக்கும் (ஏற்றுமதி செய்த அறிக்கைகள் அங்கே சேமிக்கப்படும்). வேறு எந்தக் கோப்புறையும் திறக்க முடியாது.' },
    defaultEnabled: true,
  },
};

const ACTION_IDS = Object.keys(ACTIONS);
const ACTION_SOURCES = ['ui', 'typed', 'voice', 'tray', 'hotkey', 'system'];

function defaultActionSettings() {
  return Object.fromEntries(ACTION_IDS.map((id) => [id, ACTIONS[id].defaultEnabled]));
}

function isActionId(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(ACTIONS, id);
}

function isActionEnabled(id, settings) {
  if (!isActionId(id)) return false;
  const map = settings && typeof settings.actions === 'object' && settings.actions ? settings.actions : {};
  return map[id] === true;
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/**
 * Decide whether an action may run and normalise its parameters.
 *
 * @param {string} id action id
 * @param {object} params untrusted parameters
 * @param {{actions?:Record<string,boolean>, webUrl?:string}} settings current settings
 * @returns {{ok:true, id:string, kind:string, params:object, url?:string} | {ok:false, code:'unknown_action'|'disabled'|'bad_params', message:string}}
 */
function authorizeAction(id, params, settings) {
  if (!isActionId(id)) return { ok: false, code: 'unknown_action', message: 'That is not something the desktop assistant is allowed to do.' };
  const def = ACTIONS[id];
  if (!isActionEnabled(id, settings)) {
    return { ok: false, code: 'disabled', message: `"${def.label.en}" is switched off in Settings → Permitted actions.` };
  }
  const p = params && typeof params === 'object' ? params : {};
  const extra = Object.keys(p);

  if (def.kind === 'open_web') {
    let path;
    if (id === 'open_dashboard') path = WEB_PATHS.dashboard;
    else if (id === 'open_approvals') path = WEB_PATHS.approvals;
    else if (id === 'open_reports') path = WEB_PATHS.reports;
    else if (id === 'open_department') {
      if (!isDepartmentId(p.department)) return { ok: false, code: 'bad_params', message: 'Unknown department.' };
      path = WEB_PATHS.department(p.department);
    }
    const allowedKeys = id === 'open_department' ? ['department'] : [];
    if (extra.some((k) => !allowedKeys.includes(k))) return { ok: false, code: 'bad_params', message: 'Unexpected parameters.' };
    const url = buildWebUrl(settings && settings.webUrl, path);
    if (!url) return { ok: false, code: 'bad_params', message: 'The web address in Settings is not valid.' };
    return { ok: true, id, kind: def.kind, params: id === 'open_department' ? { department: p.department } : {}, url };
  }

  if (id === 'show_notification') {
    if (extra.some((k) => !['title', 'body'].includes(k))) return { ok: false, code: 'bad_params', message: 'Unexpected parameters.' };
    const title = cleanText(p.title, 120);
    if (!title) return { ok: false, code: 'bad_params', message: 'A notification needs a title.' };
    return { ok: true, id, kind: def.kind, params: { title, body: cleanText(p.body, 400) } };
  }

  // copy_last_answer and open_downloads_folder take no parameters at all: the text that is copied
  // and the folder that is opened are decided by the main process, never by the caller.
  if (extra.length) return { ok: false, code: 'bad_params', message: 'This action takes no parameters.' };
  return { ok: true, id, kind: def.kind, params: {} };
}

/** Human description of what happened, for the chat transcript. */
function describeAction(id, params, lang) {
  const ta = lang === 'ta';
  switch (id) {
    case 'open_dashboard':
      return ta ? 'டாஷ்போர்டை உலாவியில் திறந்தேன்.' : 'Opened the dashboard in your browser.';
    case 'open_approvals':
      return ta ? 'அனுமதி மையத்தை உலாவியில் திறந்தேன். முடிவு உங்களுடையது.' : 'Opened the Approval Center in your browser. The decision stays with you.';
    case 'open_reports':
      return ta ? 'அறிக்கைகளை உலாவியில் திறந்தேன்.' : 'Opened the reports in your browser.';
    case 'open_department': {
      const name = departmentLabel(params && params.department);
      return ta ? `${name} துறைப் பக்கத்தை உலாவியில் திறந்தேன்.` : `Opened the ${name} page in your browser.`;
    }
    case 'copy_last_answer':
      return ta ? 'கடைசி பதிலை கிளிப்போர்டுக்கு நகலெடுத்தேன்.' : 'Copied the last answer to the clipboard.';
    case 'open_downloads_folder':
      return ta ? 'பதிவிறக்கக் கோப்புறையைத் திறந்தேன்.' : 'Opened your Downloads folder.';
    case 'show_notification':
      return ta ? 'அறிவிப்பைக் காட்டினேன்.' : 'Showed the notification.';
    default:
      return '';
  }
}

module.exports = { ACTIONS, ACTION_IDS, ACTION_SOURCES, WEB_PATHS, defaultActionSettings, isActionId, isActionEnabled, authorizeAction, describeAction };
