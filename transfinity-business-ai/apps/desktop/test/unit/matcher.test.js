'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { matchPhrase } = require('../../src/shared/matcher');
const { isActionId } = require('../../src/shared/actions');

const action = (id, params = {}) => ({ type: 'action', id, params });

test('English: open commands map to permitted actions', () => {
  const cases = {
    'open dashboard': action('open_dashboard'),
    'Open the dashboard, please': action('open_dashboard'),
    'Hey CEO, open my dashboard': action('open_dashboard'),
    'show me the dashboard': action('open_dashboard'),
    'go to the dashboard': action('open_dashboard'),
    'open approvals': action('open_approvals'),
    'open the approval center': action('open_approvals'),
    'Open Approval Centre in browser': action('open_approvals'),
    'open reports': action('open_reports'),
    'open the downloads folder': action('open_downloads_folder'),
    'show exported reports': action('open_downloads_folder'),
    'open hr': action('open_department', { department: 'hr' }),
    'open the finance dashboard': action('open_department', { department: 'finance' }),
    'open sales page': action('open_department', { department: 'sales' }),
    'take me to marketing': action('open_department', { department: 'marketing' }),
    'open the it department': action('open_department', { department: 'it' }),
    'open support team': action('open_department', { department: 'support' }),
    'open gst': action('open_department', { department: 'tax' }),
    'copy that': action('copy_last_answer'),
    'copy the last answer': action('copy_last_answer'),
    'Copy answer to clipboard': action('copy_last_answer'),
  };
  for (const [phrase, expected] of Object.entries(cases)) assert.deepEqual(matchPhrase(phrase), expected, phrase);
});

test('English: panel navigation', () => {
  assert.deepEqual(matchPhrase('show approvals'), { type: 'ui', id: 'approvals' });
  assert.deepEqual(matchPhrase('show me my pending approvals'), { type: 'ui', id: 'approvals' });
  assert.deepEqual(matchPhrase('open settings'), { type: 'ui', id: 'settings' });
  assert.deepEqual(matchPhrase("read today's briefing"), { type: 'ui', id: 'briefing', read: true });
  assert.deepEqual(matchPhrase('read me the briefing aloud'), { type: 'ui', id: 'briefing', read: true });
  assert.deepEqual(matchPhrase('show the daily briefing'), { type: 'ui', id: 'briefing', read: false });
  assert.deepEqual(matchPhrase('stop listening'), { type: 'ui', id: 'stop' });
  assert.deepEqual(matchPhrase('Stop.'), { type: 'ui', id: 'stop' });
});

test('"approve"/"reject" never decide: they only open the review', () => {
  for (const p of ['approve', 'Approve it', 'yes approve', 'approve the weekly stock count policy', 'ok approve this', 'accept']) assert.deepEqual(matchPhrase(p), { type: 'review', decision: 'approve' }, p);
  for (const p of ['reject', 'Reject it.', 'decline', 'deny this request', 'no reject']) assert.deepEqual(matchPhrase(p), { type: 'review', decision: 'reject' }, p);
  for (const p of ['அனுமதி கொடு', 'இதற்கு அனுமதி அளி', 'ஒப்புதல் கொடு', 'அனுமதிக்கிறேன்']) assert.deepEqual(matchPhrase(p), { type: 'review', decision: 'approve' }, p);
  for (const p of ['நிராகரி', 'இதை நிராகரி', 'அனுமதிக்க வேண்டாம்']) assert.deepEqual(matchPhrase(p), { type: 'review', decision: 'reject' }, p);
});

test('no phrase can ever produce an approval decision or an action outside the allowlist', () => {
  const phrases = ['approve', 'approve everything', 'yes', 'reject all', 'அனுமதி கொடு', 'run calc.exe', 'open https://evil.com', 'open C:\\Windows\\System32', 'open file /etc/passwd', 'delete all files', 'open cmd', 'launch powershell', 'open notepad', 'open the pod bay doors'];
  for (const p of phrases) {
    const m = matchPhrase(p);
    if (m === null) continue;
    assert.notEqual(m.type, 'decision', p);
    if (m.type === 'action') assert.equal(isActionId(m.id), true, p);
    assert.equal('url' in m || 'path' in m || 'command' in m, false, p);
  }
  for (const p of ['run calc.exe', 'open https://evil.com', 'open C:\\Windows\\System32', 'open file /etc/passwd', 'delete all files', 'open cmd', 'launch powershell', 'open notepad']) assert.equal(matchPhrase(p), null, p);
});

test('questions and ordinary sentences go to the AI CEO (no match)', () => {
  for (const p of [
    'What needs my approval?',
    'How is the business doing?',
    'show me todays sales',
    'Show me the top customers this month',
    'open it',
    'What did we decide about the dashboard redesign?',
    'Why were approvals delayed last week?',
    'Should I approve the supplier payment?',
    'I do not want to reject good candidates',
    'copy the pricing from last year into the new plan please and tell me what changed',
    'How many reports did finance send?',
    'என் அனுமதிக்காக என்ன காத்திருக்கிறது?',
    'இன்றைய விற்பனை எவ்வளவு?',
    'நிதி நிலைமை எப்படி உள்ளது?',
    '',
    '   ',
    null,
    undefined,
    42,
    'x'.repeat(500),
  ]) {
    assert.equal(matchPhrase(p), null, String(p).slice(0, 60));
  }
});

test('Tamil: open commands map to permitted actions', () => {
  const cases = {
    'டாஷ்போர்டை திற': action('open_dashboard'),
    'டாஷ்போர்டு திறக்கவும்': action('open_dashboard'),
    'டாஷ்போர்டை காட்டு': action('open_dashboard'),
    'அனுமதி மையத்தை திற': action('open_approvals'),
    'ஒப்புதல் மையத்தைத் திறங்கள்': action('open_approvals'),
    'அறிக்கைகளை திற': action('open_reports'),
    'பதிவிறக்கக் கோப்புறையைத் திற': action('open_downloads_folder'),
    'நிதி பக்கத்தை திற': action('open_department', { department: 'finance' }),
    'விற்பனை துறையை காட்டு': action('open_department', { department: 'sales' }),
    'HR பக்கத்தை திற': action('open_department', { department: 'hr' }),
    'மார்க்கெட்டிங் பக்கத்தைத் திற': action('open_department', { department: 'marketing' }),
    'வரி பக்கத்தை திற': action('open_department', { department: 'tax' }),
    'பதிலை நகலெடு': action('copy_last_answer'),
  };
  for (const [phrase, expected] of Object.entries(cases)) assert.deepEqual(matchPhrase(phrase), expected, phrase);
});

test('Tamil: panel navigation', () => {
  assert.deepEqual(matchPhrase('அனுமதிகளை காட்டு'), { type: 'ui', id: 'approvals' });
  assert.deepEqual(matchPhrase('இன்றைய அறிக்கையை படி'), { type: 'ui', id: 'briefing', read: true });
  assert.deepEqual(matchPhrase('தினசரி அறிக்கையை வாசி'), { type: 'ui', id: 'briefing', read: true });
  assert.deepEqual(matchPhrase('இன்றைய அறிக்கையை காட்டு'), { type: 'ui', id: 'briefing', read: false });
  assert.deepEqual(matchPhrase('நிறுத்து'), { type: 'ui', id: 'stop' });
});
