'use strict';
/**
 * The platform's departments (mirrors packages/shared/src/departments.ts — the desktop app is a
 * separate npm project on purpose, so the list is repeated here and checked by a unit test when
 * the monorepo file is present).
 *
 * `en` / `ta` are the spoken/typed keywords the phrase matcher understands for each department.
 */
const DEPARTMENTS = [
  { id: 'ceo', short: 'AI CEO', en: ['ceo', 'executive'], ta: ['சிஇஓ', 'நிர்வாக'] },
  { id: 'hr', short: 'HR', en: ['hr', 'human resources', 'recruitment', 'hiring'], ta: ['எச்ஆர்', 'மனிதவள', 'பணியாளர்', 'ஆட்சேர்ப்பு'] },
  { id: 'finance', short: 'Finance', en: ['finance', 'accounts', 'accounting'], ta: ['நிதி', 'கணக்கு'] },
  { id: 'sales', short: 'Sales', en: ['sales'], ta: ['விற்பனை'] },
  { id: 'crm', short: 'CRM & Leads', en: ['crm', 'leads', 'lead'], ta: ['சிஆர்எம்', 'லீட்'] },
  { id: 'marketing', short: 'Marketing', en: ['marketing', 'ads', 'advertising'], ta: ['மார்க்கெட்டிங்', 'சந்தைப்படுத்தல்', 'விளம்பர'] },
  { id: 'seo', short: 'SEO', en: ['seo'], ta: ['எஸ்இஓ'] },
  { id: 'ecommerce', short: 'E-commerce', en: ['ecommerce', 'e-commerce', 'online store'], ta: ['இ-காமர்ஸ்', 'இகாமர்ஸ்', 'ஆன்லைன் கடை'] },
  { id: 'operations', short: 'Operations', en: ['operations', 'inventory', 'stock'], ta: ['செயல்பாடு', 'சரக்கு', 'இருப்பு'] },
  { id: 'research', short: 'Research', en: ['research', 'competitor', 'competitors'], ta: ['ஆராய்ச்சி', 'போட்டியாளர்'] },
  { id: 'strategy', short: 'Strategy', en: ['strategy'], ta: ['உத்தி', 'வியூகம்'] },
  { id: 'legal', short: 'Legal', en: ['legal', 'compliance'], ta: ['சட்ட'] },
  { id: 'tax', short: 'GST & Tax', en: ['tax', 'gst'], ta: ['வரி', 'ஜிஎஸ்டி'] },
  { id: 'support', short: 'Support', en: ['support', 'customer support', 'helpdesk'], ta: ['வாடிக்கையாளர் சேவை', 'ஆதரவு'] },
  { id: 'it', short: 'IT', en: ['it', 'automation'], ta: ['ஐடி', 'தானியங்கி'] },
  { id: 'risk', short: 'BD, Quality & Risk', en: ['risk', 'quality', 'business development'], ta: ['இடர்', 'தரம்'] },
];

const DEPARTMENT_IDS = DEPARTMENTS.map((d) => d.id);

function isDepartmentId(value) {
  return typeof value === 'string' && DEPARTMENT_IDS.includes(value);
}

function departmentLabel(id) {
  const d = DEPARTMENTS.find((x) => x.id === id);
  return d ? d.short : id;
}

module.exports = { DEPARTMENTS, DEPARTMENT_IDS, isDepartmentId, departmentLabel };
