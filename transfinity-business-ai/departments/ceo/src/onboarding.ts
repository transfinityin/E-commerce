import { badRequest, type Actor, type Language } from '@transfinity/shared';
import { audit, enqueueJob, type TenantDb } from '@transfinity/database';
import { remember, rememberFact, updateProfile } from '@transfinity/company-memory';

/**
 * CONVERSATIONAL COMPANY ONBOARDING
 * The AI CEO interviews the Founder one question at a time. Which questions are asked
 * depends on the business type (a bakery is asked about wastage and delivery apps, a
 * manufacturer about capacity and raw materials...). Every answer is stored in the
 * company profile and in company memory as a Founder statement.
 */
export type BusinessCategory = 'retail' | 'food' | 'manufacturing' | 'ecommerce' | 'services' | 'logistics' | 'other';

type Answers = Record<string, any>;

export interface Question {
  id: string;
  section: string;
  text: Record<Language, string>;
  help?: string;
  type: 'text' | 'longtext' | 'number' | 'money' | 'choice' | 'multi' | 'list';
  options?: { value: string; label: string }[];
  optional?: boolean;
  when?: (a: Answers) => boolean;
  /** Title used when the answer is written to company memory. */
  memoryTitle: string;
}

const category = (a: Answers): BusinessCategory => a.business_category ?? 'other';
const isCat = (...cats: BusinessCategory[]) => (a: Answers) => cats.includes(category(a));

export const QUESTIONS: Question[] = [
  { id: 'business_category', section: 'Business basics', type: 'choice', memoryTitle: 'Business type',
    text: { en: 'To begin, which of these best describes your business?', ta: 'தொடங்குவதற்கு, உங்கள் வணிகத்தை எது சிறப்பாக விவரிக்கிறது?' },
    options: [
      { value: 'retail', label: 'Shop / supermarket / retail store' },
      { value: 'food', label: 'Bakery / restaurant / food business' },
      { value: 'manufacturing', label: 'Manufacturing / printing / production' },
      { value: 'ecommerce', label: 'E-commerce / online store' },
      { value: 'services', label: 'Agency / IT / services / startup' },
      { value: 'logistics', label: 'Logistics / transport / distribution' },
      { value: 'other', label: 'Something else' },
    ] },
  { id: 'industry', section: 'Business basics', type: 'text', memoryTitle: 'Industry',
    text: { en: 'In a few words, what exactly does the business do? (for example "women\'s clothing boutique" or "offset printing press")', ta: 'சுருக்கமாக, உங்கள் வணிகம் சரியாக என்ன செய்கிறது? (எ.கா. "பெண்கள் ஆடை கடை", "ஆஃப்செட் அச்சகம்")' } },
  { id: 'location', section: 'Business basics', type: 'text', memoryTitle: 'Location',
    text: { en: 'Where is the business located (city and state)?', ta: 'வணிகம் எங்கு அமைந்துள்ளது (நகரம், மாநிலம்)?' } },
  { id: 'operating_region', section: 'Business basics', type: 'text', memoryTitle: 'Operating region',
    text: { en: 'Which areas do you serve — a neighbourhood, a city, the whole country, or international?', ta: 'எந்தப் பகுதிகளுக்கு சேவை செய்கிறீர்கள் — ஒரு பகுதி, ஒரு நகரம், நாடு முழுவதும், அல்லது சர்வதேச அளவிலா?' } },
  { id: 'years_operating', section: 'Business basics', type: 'number', optional: true, memoryTitle: 'Years in operation',
    text: { en: 'How many years has the business been running? (0 if it has not started yet)', ta: 'வணிகம் எத்தனை ஆண்டுகளாக நடைபெறுகிறது? (இன்னும் தொடங்கவில்லை என்றால் 0)' } },

  { id: 'products_services', section: 'Products & customers', type: 'list', memoryTitle: 'Products and services',
    text: { en: 'What are your main products or services? List the most important ones, separated by commas.', ta: 'உங்கள் முக்கிய பொருட்கள் அல்லது சேவைகள் என்ன? முக்கியமானவற்றை காற்புள்ளியால் பிரித்து எழுதுங்கள்.' } },
  { id: 'target_customers', section: 'Products & customers', type: 'longtext', memoryTitle: 'Target customers',
    text: { en: 'Who are your customers? Describe your typical customer and target audience.', ta: 'உங்கள் வாடிக்கையாளர்கள் யார்? வழக்கமான வாடிக்கையாளரையும் இலக்கு மக்களையும் விவரியுங்கள்.' } },
  { id: 'sales_channels', section: 'Products & customers', type: 'multi', memoryTitle: 'Sales channels',
    text: { en: 'How do you sell today? Choose all that apply.', ta: 'இப்போது எப்படி விற்பனை செய்கிறீர்கள்? பொருந்தும் அனைத்தையும் தேர்ந்தெடுக்கவும்.' },
    options: [
      { value: 'physical_store', label: 'Physical store / counter' },
      { value: 'own_website', label: 'Own website' },
      { value: 'marketplaces', label: 'Marketplaces (Amazon, Flipkart, Meesho...)' },
      { value: 'social', label: 'Instagram / Facebook / WhatsApp' },
      { value: 'delivery_apps', label: 'Delivery apps (Swiggy, Zomato...)' },
      { value: 'direct_sales', label: 'Direct sales team / B2B' },
      { value: 'distributors', label: 'Distributors / wholesalers' },
      { value: 'referrals', label: 'Referrals / word of mouth' },
    ] },

  // ---- business-type specific ----
  { id: 'retail_store_count', section: 'Your business type', type: 'number', when: isCat('retail'), memoryTitle: 'Number of stores',
    text: { en: 'How many stores or outlets do you run?', ta: 'எத்தனை கடைகள் அல்லது கிளைகளை நடத்துகிறீர்கள்?' } },
  { id: 'retail_billing', section: 'Your business type', type: 'text', when: isCat('retail'), optional: true, memoryTitle: 'Billing / POS software',
    text: { en: 'Which billing or POS software do you use, if any? How do you count stock today?', ta: 'எந்த பில்லிங் / POS மென்பொருளைப் பயன்படுத்துகிறீர்கள்? இருப்பை இப்போது எப்படிக் கணக்கிடுகிறீர்கள்?' } },
  { id: 'food_wastage', section: 'Your business type', type: 'longtext', when: isCat('food'), optional: true, memoryTitle: 'Food wastage and freshness',
    text: { en: 'How much food or raw material is wasted in a typical week, and how do you plan daily production?', ta: 'வழக்கமான வாரத்தில் எவ்வளவு உணவு அல்லது மூலப்பொருள் வீணாகிறது? தினசரி உற்பத்தியை எப்படித் திட்டமிடுகிறீர்கள்?' } },
  { id: 'food_delivery_share', section: 'Your business type', type: 'text', when: isCat('food'), optional: true, memoryTitle: 'Delivery app share',
    text: { en: 'Roughly what share of orders comes through delivery apps versus walk-in or direct orders?', ta: 'டெலிவரி செயலிகள் மூலம் வரும் ஆர்டர்களின் பங்கு தோராயமாக எவ்வளவு?' } },
  { id: 'mfg_capacity', section: 'Your business type', type: 'longtext', when: isCat('manufacturing'), memoryTitle: 'Production capacity',
    text: { en: 'What is your production capacity (per day or month) and how much of it is used today?', ta: 'உங்கள் உற்பத்தித் திறன் (நாள் அல்லது மாதத்திற்கு) என்ன? அதில் இப்போது எவ்வளவு பயன்படுத்தப்படுகிறது?' } },
  { id: 'mfg_suppliers', section: 'Your business type', type: 'longtext', when: isCat('manufacturing'), optional: true, memoryTitle: 'Raw materials and suppliers',
    text: { en: 'What are your main raw materials, and who supplies them?', ta: 'உங்கள் முக்கிய மூலப்பொருட்கள் என்ன? யார் வழங்குகிறார்கள்?' } },
  { id: 'ecom_platforms', section: 'Your business type', type: 'text', when: isCat('ecommerce'), memoryTitle: 'Online platforms',
    text: { en: 'Which platforms do you sell on (own site, Amazon, Flipkart, Meesho, Instagram shop...)?', ta: 'எந்த தளங்களில் விற்கிறீர்கள் (சொந்த இணையதளம், Amazon, Flipkart, Meesho...)?' } },
  { id: 'ecom_returns', section: 'Your business type', type: 'text', when: isCat('ecommerce'), optional: true, memoryTitle: 'Return rate',
    text: { en: 'What is your approximate return or cancellation rate, and the main reason for returns?', ta: 'தோராயமான திருப்பி அனுப்புதல் / ரத்து விகிதம் என்ன? முக்கிய காரணம் என்ன?' } },
  { id: 'svc_billing_model', section: 'Your business type', type: 'choice', when: isCat('services'), memoryTitle: 'Billing model',
    text: { en: 'How do you charge clients?', ta: 'வாடிக்கையாளர்களிடம் எப்படிக் கட்டணம் வசூலிக்கிறீர்கள்?' },
    options: [
      { value: 'project', label: 'Fixed price per project' },
      { value: 'retainer', label: 'Monthly retainer' },
      { value: 'hourly', label: 'Hourly / time and material' },
      { value: 'subscription', label: 'Subscription / SaaS' },
      { value: 'mixed', label: 'A mix of these' },
    ] },
  { id: 'svc_client_concentration', section: 'Your business type', type: 'text', when: isCat('services'), optional: true, memoryTitle: 'Client concentration',
    text: { en: 'How many active clients do you have, and does one client make up a large share of revenue?', ta: 'எத்தனை செயலில் உள்ள வாடிக்கையாளர்கள் உள்ளனர்? ஒரு வாடிக்கையாளர் வருவாயில் பெரும் பங்கு வகிக்கிறாரா?' } },
  { id: 'logi_fleet', section: 'Your business type', type: 'longtext', when: isCat('logistics'), memoryTitle: 'Fleet and routes',
    text: { en: 'Describe your fleet (own or hired vehicles) and the main routes or regions you cover.', ta: 'உங்கள் வாகனங்களையும் (சொந்தம் / வாடகை) முக்கிய வழித்தடங்களையும் விவரியுங்கள்.' } },

  // ---- vision & money ----
  { id: 'vision', section: 'Vision & goals', type: 'longtext', memoryTitle: 'Founder vision',
    text: { en: 'What is your vision for this business? Where do you want it to be in three years?', ta: 'இந்த வணிகத்திற்கான உங்கள் தொலைநோக்கு என்ன? மூன்று ஆண்டுகளில் எங்கு இருக்க வேண்டும்?' } },
  { id: 'goals_12m', section: 'Vision & goals', type: 'list', memoryTitle: 'Goals for the next 12 months',
    text: { en: 'What are your top goals for the next 12 months? (comma separated)', ta: 'அடுத்த 12 மாதங்களுக்கான உங்கள் முக்கிய இலக்குகள் என்ன? (காற்புள்ளியால் பிரிக்கவும்)' } },
  { id: 'investment_total', section: 'Money', type: 'money', optional: true, memoryTitle: 'Total investment so far (Founder statement)',
    text: { en: 'How much has been invested in the business so far?', ta: 'இதுவரை வணிகத்தில் எவ்வளவு முதலீடு செய்யப்பட்டுள்ளது?' } },
  { id: 'available_budget', section: 'Money', type: 'money', memoryTitle: 'Available monthly budget (Founder statement)',
    text: { en: 'What budget is available each month for growth (marketing, hiring, tools)? I will never spend anything without your approval.', ta: 'வளர்ச்சிக்காக (விளம்பரம், ஆட்சேர்ப்பு, கருவிகள்) மாதந்தோறும் எவ்வளவு பட்ஜெட் உள்ளது? உங்கள் அனுமதி இல்லாமல் நான் எதையும் செலவிட மாட்டேன்.' } },
  { id: 'monthly_revenue', section: 'Money', type: 'money', optional: true, memoryTitle: 'Typical monthly revenue (Founder statement)',
    text: { en: 'What is your typical monthly revenue?', ta: 'உங்கள் வழக்கமான மாத வருவாய் எவ்வளவு?' } },
  { id: 'monthly_expenses', section: 'Money', type: 'money', optional: true, memoryTitle: 'Typical monthly expenses (Founder statement)',
    text: { en: 'And your typical monthly expenses (rent, salaries, stock, everything)?', ta: 'உங்கள் வழக்கமான மாத செலவுகள் (வாடகை, சம்பளம், சரக்கு, அனைத்தும்) எவ்வளவு?' } },
  { id: 'profit_status', section: 'Money', type: 'choice', memoryTitle: 'Current profit or loss (Founder statement)',
    text: { en: 'Is the business currently making a profit or a loss?', ta: 'வணிகம் தற்போது லாபத்தில் உள்ளதா, நஷ்டத்தில் உள்ளதா?' },
    options: [
      { value: 'profit', label: 'Profit' },
      { value: 'break_even', label: 'Roughly break-even' },
      { value: 'loss', label: 'Loss' },
      { value: 'unknown', label: "I don't know yet" },
    ] },

  // ---- people ----
  { id: 'employee_count', section: 'People', type: 'number', memoryTitle: 'Number of employees',
    text: { en: 'How many people work in the business, including you?', ta: 'உங்களையும் சேர்த்து வணிகத்தில் எத்தனை பேர் பணிபுரிகிறார்கள்?' } },
  { id: 'team_structure', section: 'People', type: 'longtext', optional: true, memoryTitle: 'Team and departments',
    text: { en: 'What roles or departments do they cover (sales, accounts, production, delivery...)?', ta: 'அவர்கள் எந்தப் பணிகள் / துறைகளைக் கவனிக்கிறார்கள் (விற்பனை, கணக்கு, உற்பத்தி, டெலிவரி...)?' } },

  // ---- market ----
  { id: 'competitors', section: 'Market', type: 'list', optional: true, memoryTitle: 'Known competitors',
    text: { en: 'Who are your main competitors? Names or websites, separated by commas. I will only research public information about them.', ta: 'உங்கள் முக்கிய போட்டியாளர்கள் யார்? பெயர்கள் அல்லது இணையதளங்கள் (காற்புள்ளியால் பிரிக்கவும்). பொதுவில் கிடைக்கும் தகவல்களை மட்டுமே நான் ஆராய்வேன்.' } },
  { id: 'differentiation', section: 'Market', type: 'longtext', optional: true, memoryTitle: 'Why customers choose us',
    text: { en: 'Why do customers choose you instead of them?', ta: 'வாடிக்கையாளர்கள் அவர்களுக்குப் பதிலாக உங்களை ஏன் தேர்வு செய்கிறார்கள்?' } },

  // ---- systems & rules ----
  { id: 'existing_software', section: 'Systems & rules', type: 'list', optional: true, memoryTitle: 'Existing software and accounts',
    text: { en: 'Which software and online accounts do you already use (Tally, Zoho, Excel, Instagram, Google Business Profile, WhatsApp Business...)?', ta: 'ஏற்கனவே எந்த மென்பொருள் / ஆன்லைன் கணக்குகளைப் பயன்படுத்துகிறீர்கள் (Tally, Zoho, Excel, Instagram, Google Business Profile, WhatsApp Business...)?' } },
  { id: 'company_policies', section: 'Systems & rules', type: 'longtext', optional: true, memoryTitle: 'Company policies and Founder rules',
    text: { en: 'Are there company policies or personal rules I must always follow? (for example "never discount more than 10%", "no calls to customers after 7 pm")', ta: 'நான் எப்போதும் பின்பற்ற வேண்டிய நிறுவனக் கொள்கைகள் அல்லது உங்கள் விதிகள் உள்ளனவா? (எ.கா. "10%க்கு மேல் தள்ளுபடி கூடாது")' } },
  { id: 'operational_problems', section: 'Challenges', type: 'longtext', memoryTitle: 'Current operational problems',
    text: { en: 'What are the biggest problems in the business right now?', ta: 'இப்போது வணிகத்தில் உள்ள மிகப்பெரிய பிரச்சினைகள் என்ன?' } },
  { id: 'expansion_goals', section: 'Challenges', type: 'longtext', optional: true, memoryTitle: 'Long-term expansion goals',
    text: { en: 'Finally, what are your long-term expansion plans (new branches, new products, new cities, exports)?', ta: 'கடைசியாக, உங்கள் நீண்டகால விரிவாக்கத் திட்டங்கள் என்ன (புதிய கிளைகள், புதிய பொருட்கள், புதிய நகரங்கள், ஏற்றுமதி)?' } },
];

const CATEGORY_KEYWORDS: [BusinessCategory, RegExp][] = [
  ['food', /bakery|restaurant|cafe|café|hotel|food|sweet|catering|kitchen|tea|juice/i],
  ['ecommerce', /e-?commerce|online store|d2c|dropship|marketplace seller/i],
  ['manufacturing', /manufactur|printing|press|factory|production|fabricat|textile mill|garment unit/i],
  ['logistics', /logistic|transport|courier|delivery service|fleet|distribution|warehouse/i],
  ['services', /agency|software|it compan|consult|startup|saas|service|studio|clinic|salon|education|training/i],
  ['retail', /shop|store|supermarket|retail|boutique|clothing|mart|showroom|pharmacy|grocery/i],
];
export function guessCategory(industry: string): BusinessCategory {
  for (const [cat, re] of CATEGORY_KEYWORDS) if (re.test(industry)) return cat;
  return 'other';
}

function applicable(answers: Answers): Question[] {
  return QUESTIONS.filter((q) => !q.when || q.when(answers));
}

function parseMoney(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  const s = String(raw).toLowerCase().replace(/[,₹$\s]|rs\.?|inr/g, '');
  const m = s.match(/^(\d+(?:\.\d+)?)(k|l|lakh|lakhs|lac|cr|crore|crores|m)?$/);
  if (!m) throw badRequest('Please enter an amount, for example 250000 or "2.5 lakh"');
  const mult: Record<string, number> = { k: 1e3, l: 1e5, lakh: 1e5, lakhs: 1e5, lac: 1e5, cr: 1e7, crore: 1e7, crores: 1e7, m: 1e6 };
  return Number(m[1]) * (m[2] ? mult[m[2]] : 1);
}

function normalise(q: Question, raw: unknown): unknown {
  switch (q.type) {
    case 'number': {
      const n = Number(String(raw).replace(/[^\d.]/g, ''));
      if (!Number.isFinite(n) || String(raw).trim() === '') throw badRequest('Please answer with a number');
      return n;
    }
    case 'money':
      return parseMoney(raw);
    case 'choice': {
      const v = String(raw);
      const opt = q.options!.find((o) => o.value === v || o.label.toLowerCase() === v.toLowerCase());
      if (!opt) throw badRequest('Please choose one of the options');
      return opt.value;
    }
    case 'multi': {
      const arr = Array.isArray(raw) ? raw.map(String) : String(raw).split(',').map((s) => s.trim());
      const vals = arr.map((v) => q.options!.find((o) => o.value === v || o.label.toLowerCase() === v.toLowerCase())?.value).filter(Boolean);
      if (vals.length === 0) throw badRequest('Please choose at least one option');
      return vals;
    }
    case 'list': {
      const arr = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[,\n;]/);
      const vals = arr.map((s) => s.trim()).filter(Boolean);
      if (vals.length === 0) throw badRequest('Please give at least one item');
      return vals.slice(0, 40);
    }
    default: {
      const s = String(raw ?? '').trim();
      if (s.length < 2) throw badRequest('Please give a short answer (or skip the question if it is optional)');
      return s.slice(0, 4000);
    }
  }
}

function display(q: Question, value: unknown): string {
  if (value === null || value === undefined) return '(skipped)';
  if (q.type === 'choice') return q.options!.find((o) => o.value === value)?.label ?? String(value);
  if (q.type === 'multi') return (value as string[]).map((v) => q.options!.find((o) => o.value === v)?.label ?? v).join(', ');
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

export interface OnboardingState {
  status: 'in_progress' | 'completed';
  progress: { answered: number; total: number };
  question: (Omit<Question, 'when' | 'text' | 'memoryTitle'> & { text: string }) | null;
  transcript: { role: 'assistant' | 'user'; text: string; questionId?: string; at: string }[];
  answers: Answers;
}

async function loadSession(db: TenantDb, userId?: string) {
  let s = await db.maybeOne<any>('SELECT * FROM onboarding_sessions ORDER BY created_at DESC LIMIT 1');
  if (!s) {
    s = await db.one<any>('INSERT INTO onboarding_sessions (company_id, started_by) VALUES ($1, $2) RETURNING *', [db.companyId, userId ?? null]);
    await db.exec("UPDATE companies SET onboarding_status = 'in_progress' WHERE id = $1 AND onboarding_status = 'pending'", [db.companyId]);
  }
  return s;
}

function nextQuestion(answers: Answers): Question | null {
  return applicable(answers).find((q) => !(q.id in answers)) ?? null;
}

function toState(s: any, lang: Language): OnboardingState {
  const answers: Answers = s.answers ?? {};
  const qs = applicable(answers);
  const q = s.status === 'completed' ? null : nextQuestion(answers);
  return {
    status: s.status,
    progress: { answered: qs.filter((x) => x.id in answers).length, total: qs.length },
    question: q ? { id: q.id, section: q.section, type: q.type, options: q.options, optional: q.optional, help: q.help, text: q.text[lang] ?? q.text.en } : null,
    transcript: s.transcript ?? [],
    answers,
  };
}

export async function getOnboarding(db: TenantDb, lang: Language, userId?: string): Promise<OnboardingState> {
  const s = await loadSession(db, userId);
  if ((s.transcript ?? []).length === 0 && s.status !== 'completed') {
    const company = await db.one<{ name: string }>('SELECT name FROM companies WHERE id = $1', [db.companyId]);
    const hello =
      lang === 'ta'
        ? `வணக்கம்! நான் ${company.name} நிறுவனத்தின் AI CEO. உங்கள் வணிகத்தைப் புரிந்துகொள்ள சில கேள்விகள் கேட்கிறேன். உங்கள் பதில்கள் உங்கள் நிறுவனத்தின் தனிப்பட்ட நினைவகத்தில் மட்டுமே சேமிக்கப்படும். எந்த முக்கிய நடவடிக்கையையும் உங்கள் அனுமதி இல்லாமல் நான் எடுக்க மாட்டேன்.`
        : `Hello! I am the AI CEO for ${company.name}. I'll ask a few questions to understand your business. Your answers are stored only in your company's private memory, and I will never take a consequential action without your approval.`;
    const transcript = [{ role: 'assistant', text: hello, at: new Date().toISOString() }];
    await db.exec('UPDATE onboarding_sessions SET transcript = $2 WHERE id = $1', [s.id, JSON.stringify(transcript)]);
    s.transcript = transcript;
  }
  return toState(s, lang);
}

export async function answerOnboarding(db: TenantDb, actor: Actor, input: { questionId: string; answer?: unknown; skip?: boolean }, lang: Language): Promise<OnboardingState & { acknowledgement: string }> {
  const s = await loadSession(db);
  if (s.status === 'completed') throw badRequest('Onboarding is already complete. You can update details in Company Memory.');
  const answers: Answers = { ...(s.answers ?? {}) };
  const q = nextQuestion(answers);
  if (!q || q.id !== input.questionId) throw badRequest('That is not the current onboarding question. Reload the page to continue.');

  let value: unknown = null;
  if (input.skip) {
    if (!q.optional) throw badRequest('This question is needed to set up your AI CEO — please answer it.');
  } else {
    value = normalise(q, input.answer);
  }
  answers[q.id] = value;
  if (q.id === 'industry' && typeof value === 'string' && answers.business_category === 'other') {
    const guess = guessCategory(value);
    if (guess !== 'other') answers.business_category = guess;
  }

  if (value !== null) {
    await updateProfile(db, { [q.id]: value });
    const isRule = q.id === 'company_policies';
    await rememberFact(db, actor, `onboarding:${q.id}`, {
      kind: isRule ? 'rule' : 'profile',
      title: q.memoryTitle,
      content: display(q, value),
      sourceType: 'onboarding',
      importance: isRule || q.id === 'vision' ? 5 : 3,
      confidentiality: ['monthly_revenue', 'monthly_expenses', 'investment_total', 'available_budget', 'profit_status', 'company_policies'].includes(q.id) ? 'restricted' : 'normal',
      tags: ['onboarding', q.section.toLowerCase()],
    });
    if (q.id === 'business_category') await db.exec('UPDATE companies SET business_type = $2 WHERE id = $1', [db.companyId, value]);
    if (q.id === 'industry') await db.exec('UPDATE companies SET industry = $2, business_type = $3 WHERE id = $1', [db.companyId, value, answers.business_category]);
    if (q.id === 'location') await db.exec('UPDATE companies SET region = $2 WHERE id = $1', [db.companyId, value]);
  }

  const next = nextQuestion(answers);
  const ack = input.skip ? (lang === 'ta' ? 'சரி, இதைப் பின்னர் சேர்க்கலாம்.' : "No problem — we can add that later.") : lang === 'ta' ? 'நன்றி, பதிவு செய்துவிட்டேன்.' : 'Thank you, noted.';
  const now = new Date().toISOString();
  const transcript = [
    ...(s.transcript ?? []),
    { role: 'assistant', text: q.text[lang] ?? q.text.en, questionId: q.id, at: now },
    { role: 'user', text: input.skip ? '(skipped)' : display(q, value), questionId: q.id, at: now },
  ];

  let status: 'in_progress' | 'completed' = 'in_progress';
  let closing = '';
  if (!next) {
    status = 'completed';
    closing = await completeOnboarding(db, actor, answers, lang);
    transcript.push({ role: 'assistant', text: closing, at: now });
  }
  const row = await db.one<any>(
    'UPDATE onboarding_sessions SET answers = $2, transcript = $3, status = $4, current_question = $5, completed_at = CASE WHEN $4 = \'completed\' THEN now() ELSE NULL END WHERE id = $1 RETURNING *',
    [s.id, JSON.stringify(answers), JSON.stringify(transcript), status, next?.id ?? null],
  );
  return { ...toState(row, lang), acknowledgement: closing || ack };
}

async function completeOnboarding(db: TenantDb, actor: Actor, answers: Answers, lang: Language): Promise<string> {
  const company = await db.one<any>('SELECT * FROM companies WHERE id = $1', [db.companyId]);
  const employees = Number(answers.employee_count ?? 0);
  const uiMode = employees > 50 ? 'advanced' : 'simple';
  await db.exec("UPDATE companies SET onboarding_status = 'completed', ui_mode = $2 WHERE id = $1", [db.companyId, uiMode]);

  const skipped = applicable(answers).filter((q) => answers[q.id] === null).map((q) => q.memoryTitle);
  const lines = applicable(answers)
    .filter((q) => answers[q.id] !== null && answers[q.id] !== undefined)
    .map((q) => `${q.memoryTitle}: ${display(q, answers[q.id])}`);
  await remember(db, actor, {
    kind: 'profile',
    title: `Company profile summary — ${company.name}`,
    content: lines.join('\n'),
    sourceType: 'onboarding',
    importance: 5,
    tags: ['onboarding', 'summary'],
  });
  await audit(db, actor, { action: 'onboarding.completed', entityType: 'company', entityId: db.companyId, summary: `Onboarding completed (${lines.length} answers, ${skipped.length} skipped)` });
  await enqueueJob(db, 'ceo.daily_cycle', { reason: 'onboarding_completed' }, { dedupeKey: `ceo.daily_cycle:${db.companyId}:onboarding` });

  const gaps = skipped.length ? (lang === 'ta' ? `\nதவிர்க்கப்பட்டவை (பின்னர் சேர்க்கலாம்): ${skipped.join(', ')}.` : `\nSkipped for now (you can add them later in Company Memory): ${skipped.join(', ')}.`) : '';
  return lang === 'ta'
    ? `நன்றி! ${company.name} பற்றிய அடிப்படைத் தகவல்கள் உங்கள் நிறுவனத்தின் தனிப்பட்ட நினைவகத்தில் சேமிக்கப்பட்டன.${gaps}\nஅடுத்து: உண்மையான விற்பனை, செலவு, இருப்பு மற்றும் பணியாளர் விவரங்களைச் சேர்த்தால் (அல்லது CSV / ஆவணங்களைப் பதிவேற்றினால்) சரியான அறிக்கைகளை வழங்க முடியும். உங்கள் டாஷ்போர்டு ${uiMode === 'simple' ? 'எளிய' : 'மேம்பட்ட'} முறையில் அமைக்கப்பட்டுள்ளது.`
    : `Thank you! I have stored what you told me about ${company.name} in your company's private memory.${gaps}\nNext: add real sales, expenses, stock and staff records (or upload CSV files and documents) so my reports use actual data rather than estimates. I have set your dashboard to ${uiMode === 'simple' ? 'Simple' : 'Advanced'} Mode — you can switch any time in Settings.`;
}
