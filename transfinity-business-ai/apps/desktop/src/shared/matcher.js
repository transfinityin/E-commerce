'use strict';
/**
 * Deterministic phrase → intent matcher (English + Tamil). No model, no guessing.
 *
 * A typed or spoken phrase is checked here BEFORE it is sent to the AI CEO. Only short, explicit
 * commands match; questions ("what needs my approval?") fall through to the chat.
 *
 * Results:
 *   { type: 'action', id, params }      one of the permitted desktop actions (shared/actions.js)
 *   { type: 'ui', id, ... }             navigation inside the assistant panel (approvals, briefing, settings, stop)
 *   { type: 'review', decision }        the user said "approve"/"reject": this NEVER decides anything —
 *                                       it only opens the approval for review; the decision needs the
 *                                       Yes/No button and the confirmation dialog.
 *   null                                not a command → goes to the AI CEO chat
 */
const { DEPARTMENTS } = require('./departments');

const TAMIL = /[\u0B80-\u0BFF]/;
const MAX_COMMAND_WORDS = 8;

function normalize(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// English
// ---------------------------------------------------------------------------------------------
const EN_POLITE = /^(?:(?:hey|hi|hello|ok|okay)\s+(?:ceo|assistant|transfinity)\s+|please\s+|can you\s+|could you\s+|would you\s+|kindly\s+)+/;
const EN_OPEN = /^(open|launch|go to|take me to|bring up|show|display|view|list)\s+(.+)$/;
const EN_FILLER = new Set(['the', 'my', 'me', 'our', 'web', 'page', 'please', 'up', 'now', 'in', 'browser', 'screen', 'for']);

const EN_TARGETS = {
  dashboard: ['dashboard', 'main dashboard', 'business dashboard', 'home', 'home dashboard'],
  approvals: ['approvals', 'approval', 'approval center', 'approval centre', 'approvals center', 'approvals centre', 'pending approvals', 'approval queue'],
  reports: ['reports', 'report', 'business reports'],
  downloads: ['downloads', 'download', 'downloads folder', 'download folder', 'exported report', 'exported reports', 'export folder', 'exports'],
  settings: ['settings', 'assistant settings', 'preferences'],
  briefing: ['briefing', 'todays briefing', 'daily briefing', 'brief', 'todays brief', 'daily brief'],
};
const EN_DEPT_SUFFIX = ['department', 'dept', 'dashboard', 'team', 'department dashboard'];
/** Keywords that are ordinary English words and therefore need an explicit suffix ("open it" must not open IT). */
const EN_NEEDS_SUFFIX = new Set(['it', 'lead', 'stock', 'quality', 'risk', 'support', 'research', 'strategy', 'accounts', 'ads', 'hiring']);

function matchEnglishDepartment(rest) {
  for (const d of DEPARTMENTS) {
    for (const kw of d.en) {
      for (const suffix of EN_DEPT_SUFFIX) if (rest === `${kw} ${suffix}`) return d.id;
      if (rest === kw && !EN_NEEDS_SUFFIX.has(kw)) return d.id;
    }
  }
  return null;
}

function matchEnglish(text) {
  const t = text.replace(EN_POLITE, '').trim();
  const words = t.split(' ');
  if (!t || words.length > MAX_COMMAND_WORDS) return null;

  // stop / be quiet
  if (/^(stop|stop listening|stop talking|stop speaking|be quiet|quiet|silence|cancel listening)$/.test(t)) return { type: 'ui', id: 'stop' };

  // approve / reject: opens the review only
  const rv = /^(?:yes\s+|ok\s+|okay\s+|no\s+)?(approve|approved|accept|reject|rejected|decline|deny)(?:\s+.*)?$/.exec(t);
  if (rv) return { type: 'review', decision: /^(approve|approved|accept)$/.test(rv[1]) ? 'approve' : 'reject' };

  // copy the last answer
  if (/^copy(?: (?:the|that|this|last|it|answer|reply|response|to|clipboard))*$/.test(t) && t !== 'copy to clipboard to') return { type: 'action', id: 'copy_last_answer', params: {} };

  // read the briefing
  const br = /^(read|play|tell me|give me|whats|what is)\s+(?:me\s+)?(?:out\s+)?(?:the\s+|my\s+|todays\s+|daily\s+)*(briefing|brief)(?:\s+aloud|\s+out loud|\s+today)?$/.exec(t);
  if (br) return { type: 'ui', id: 'briefing', read: br[1] === 'read' || br[1] === 'play' || br[1] === 'tell me' };

  const m = EN_OPEN.exec(t);
  if (!m) return null;
  const verb = m[1];
  const rest = m[2]
    .split(' ')
    .filter((w) => !EN_FILLER.has(w))
    .join(' ');
  if (!rest) return null;
  const showVerb = verb === 'show' || verb === 'display' || verb === 'view' || verb === 'list';

  const dept = matchEnglishDepartment(rest);
  if (dept) return { type: 'action', id: 'open_department', params: { department: dept } };
  if (EN_TARGETS.dashboard.includes(rest)) return { type: 'action', id: 'open_dashboard', params: {} };
  if (EN_TARGETS.approvals.includes(rest)) {
    // "show approvals" lists them inside the panel; "open the approval center" opens the web page.
    return showVerb ? { type: 'ui', id: 'approvals' } : { type: 'action', id: 'open_approvals', params: {} };
  }
  if (EN_TARGETS.reports.includes(rest)) return { type: 'action', id: 'open_reports', params: {} };
  if (EN_TARGETS.downloads.includes(rest)) return { type: 'action', id: 'open_downloads_folder', params: {} };
  if (EN_TARGETS.settings.includes(rest)) return { type: 'ui', id: 'settings' };
  if (EN_TARGETS.briefing.includes(rest)) return { type: 'ui', id: 'briefing', read: false };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Tamil (verb-final, nouns carry case endings → stems are matched at the start of a word)
// ---------------------------------------------------------------------------------------------
const TA_OPEN_STEMS = ['திற']; // திற, திறக்கவும், திறங்கள், திறந்து காட்டு
const TA_SHOW_STEMS = ['காட்டு', 'காட்ட', 'காண்பி'];
const TA_READ_STEMS = ['படி', 'வாசி', 'சொல்'];
const TA_COPY_STEMS = ['நகலெடு', 'நகல்', 'காப்பி'];
const TA_STOP = ['நிறுத்து', 'நிறுத்துங்கள்', 'நிறுத்தவும்', 'அமைதி', 'போதும்'];
const TA_APPROVE = ['அனுமதி கொடு', 'அனுமதி அளி', 'அனுமதிக்கிறேன்', 'அனுமதி வழங்கு', 'ஒப்புதல் கொடு', 'ஒப்புதல் அளி', 'ஒப்புக்கொள்', 'ஏற்றுக்கொள்'];
const TA_REJECT = ['நிராகரி', 'மறுக்கிறேன்', 'மறுத்துவிடு', 'அனுமதி வேண்டாம்', 'அனுமதிக்க வேண்டாம்'];

const startsWithAny = (words, stems) => words.some((w) => stems.some((s) => w.startsWith(s)));

function matchTamilDepartment(text, words) {
  for (const d of DEPARTMENTS) {
    for (const kw of d.ta) {
      if (kw.includes(' ') ? text.includes(kw) : words.some((w) => w.startsWith(kw))) return d.id;
    }
    // Mixed speech is common: "HR பக்கத்தை திற"
    for (const kw of d.en) {
      if (EN_NEEDS_SUFFIX.has(kw)) continue;
      if (kw.includes(' ') ? text.includes(kw) : words.includes(kw)) return d.id;
    }
  }
  return null;
}

function matchTamil(text) {
  const words = text.split(' ');
  if (words.length > MAX_COMMAND_WORDS) return null;

  if (TA_STOP.some((s) => text === s || text === `கேட்பதை ${s}` || text === `பேசுவதை ${s}`)) return { type: 'ui', id: 'stop' };

  // Reject is checked first: "அனுமதிக்க வேண்டாம்" (do not approve) contains the approval stem.
  if (TA_REJECT.some((p) => text.includes(p))) return { type: 'review', decision: 'reject' };
  if (TA_APPROVE.some((p) => text.includes(p))) return { type: 'review', decision: 'approve' };

  const open = startsWithAny(words, TA_OPEN_STEMS);
  const show = startsWithAny(words, TA_SHOW_STEMS);
  const read = startsWithAny(words, TA_READ_STEMS);
  const has = (...stems) => words.some((w) => stems.some((s) => w.startsWith(s)));

  if (has(...TA_COPY_STEMS) && (has('பதில்', 'பதிலை') || words.length <= 3)) return { type: 'action', id: 'copy_last_answer', params: {} };

  if ((read || show || open) && has('அறிக்கை', 'சுருக்க') && (read || has('இன்றைய', 'இன்று', 'தினசரி'))) {
    return { type: 'ui', id: 'briefing', read };
  }

  if (!open && !show) return null;

  const dept = matchTamilDepartment(text, words);
  if (dept && dept !== 'ceo') return { type: 'action', id: 'open_department', params: { department: dept } };
  if (has('டாஷ்போர்', 'முகப்பு')) return { type: 'action', id: 'open_dashboard', params: {} };
  if (has('அனுமதி', 'ஒப்புதல்')) return open ? { type: 'action', id: 'open_approvals', params: {} } : { type: 'ui', id: 'approvals' };
  if (has('அறிக்கை')) return { type: 'action', id: 'open_reports', params: {} };
  if (has('பதிவிறக்க', 'டவுன்லோ')) return { type: 'action', id: 'open_downloads_folder', params: {} };
  if (has('அமைப்பு', 'செட்டிங்')) return { type: 'ui', id: 'settings' };
  if (dept === 'ceo') return { type: 'action', id: 'open_department', params: { department: 'ceo' } };
  return null;
}

/**
 * @param {string} input what the user typed or said
 * @returns {null | {type:'action', id:string, params:object} | {type:'ui', id:string, read?:boolean} | {type:'review', decision:'approve'|'reject'}}
 */
function matchPhrase(input) {
  const text = normalize(input);
  if (!text || text.length > 200) return null;
  return TAMIL.test(text) ? matchTamil(text) : matchEnglish(text);
}

module.exports = { matchPhrase, normalize };
