'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Language } from '@transfinity/shared/client';

/**
 * Small UI dictionary for navigation and common labels (English / தமிழ்).
 * Business content — answers, briefings, records — is shown exactly as the API returns it.
 */
const en = {
  'brand.tagline': 'Your AI CEO. Your decision.',
  'nav.home': 'Home',
  'nav.dashboard': 'Dashboard',
  'nav.ceo': 'AI CEO',
  'nav.approvals': 'Approval Center',
  'nav.notifications': 'Notifications',
  'nav.departments': 'Departments',
  'nav.allDepartments': 'All departments',
  'nav.reports': 'Reports',
  'nav.memory': 'Company memory',
  'nav.settings': 'Settings',
  'nav.integrations': 'Integrations',
  'nav.admin': 'Platform admin',
  'nav.more': 'More',
  'nav.command': 'Command',
  'nav.knowledge': 'Knowledge',
  'nav.system': 'System',
  'nav.menu': 'Menu',
  'nav.skip': 'Skip to main content',
  'common.yes': 'Yes',
  'common.no': 'No',
  'common.save': 'Save',
  'common.saveChanges': 'Save changes',
  'common.cancel': 'Cancel',
  'common.close': 'Close',
  'common.delete': 'Delete',
  'common.search': 'Search',
  'common.loading': 'Loading…',
  'common.retry': 'Try again',
  'common.signOut': 'Sign out',
  'common.signIn': 'Sign in',
  'common.createAccount': 'Create account',
  'common.send': 'Send',
  'common.skip': 'Skip',
  'common.refresh': 'Refresh',
  'common.add': 'Add',
  'common.upload': 'Upload',
  'common.download': 'Download',
  'common.pending': 'Pending',
  'common.history': 'History',
  'common.language': 'Language',
  'common.theme': 'Theme',
  'common.viewAll': 'View all',
  'common.details': 'Details',
  'common.confirm': 'Confirm',
  'common.back': 'Back',
  'common.print': 'Print',
  'common.email': 'Email',
  'common.password': 'Password',
  'common.name': 'Name',
  'common.role': 'Role',
  'common.status': 'Status',
  'common.actions': 'Actions',
  'common.noAccess': 'Your role does not have access to this.',
  'theme.light': 'Light',
  'theme.dark': 'Dark',
  'theme.system': 'System',
  'mode.simple': 'Simple Mode',
  'mode.advanced': 'Advanced Mode',
  'emergency.active': 'Emergency Stop is active',
  'emergency.detail': 'All AI runs, approved-action execution and outbound messages are halted.',
  'emergency.manage': 'Manage',
  'approvals.title': 'Approval Center',
  'approvals.waiting': 'Waiting for the Founder',
  'approvals.approve': 'Yes, approve',
  'approvals.reject': 'No, reject',
  'approvals.yes': 'Yes',
  'approvals.no': 'No',
  'approvals.note': 'Note (optional)',
  'approvals.nonePending': 'Nothing is waiting for a decision.',
  'approvals.sent': 'Sent to the Founder for approval',
  'approvals.done': 'Done',
  'dashboard.title': 'Founder dashboard',
  'dashboard.briefing': "Today's briefing",
  'dashboard.pending': 'Waiting for your decision',
  'dashboard.insights': 'Insights',
  'dashboard.gaps': 'Data the AI CEO does not have yet',
  'dashboard.quick': 'Ask your AI CEO',
  'chat.placeholder': 'Ask your AI CEO a question…',
  'chat.new': 'New conversation',
  'chat.history': 'Conversations',
  'chat.listening': 'Listening…',
  'chat.stop': 'Stop',
  'chat.speak': 'Speak a question',
  'chat.readAloud': 'Read replies aloud',
  'onboarding.title': 'Company onboarding',
  'onboarding.progress': 'Progress',
  'onboarding.answer': 'Your answer',
  'memory.title': 'Company memory',
  'reports.title': 'Reports',
  'settings.title': 'Settings',
  'notifications.title': 'Notifications',
  'notifications.markAll': 'Mark all as read',
  'notifications.empty': 'You are all caught up.',
  'integrations.title': 'Integrations',
  'status.working': 'Working',
  'status.partial': 'Partial',
  'status.planned': 'Planned',
  'role.founder': 'Founder',
  'role.admin': 'Admin',
  'role.manager': 'Manager',
  'role.employee': 'Employee',
  'role.viewer': 'Viewer',
} as const;

export type DictKey = keyof typeof en;

const ta: Partial<Record<DictKey, string>> = {
  'brand.tagline': 'உங்கள் AI CEO. முடிவு உங்களுடையது.',
  'nav.home': 'முகப்பு',
  'nav.dashboard': 'முகப்புப் பலகை',
  'nav.ceo': 'AI CEO',
  'nav.approvals': 'அனுமதி மையம்',
  'nav.notifications': 'அறிவிப்புகள்',
  'nav.departments': 'துறைகள்',
  'nav.allDepartments': 'அனைத்துத் துறைகள்',
  'nav.reports': 'அறிக்கைகள்',
  'nav.memory': 'நிறுவன நினைவகம்',
  'nav.settings': 'அமைப்புகள்',
  'nav.integrations': 'இணைப்புகள்',
  'nav.admin': 'தள நிர்வாகம்',
  'nav.more': 'மேலும்',
  'nav.command': 'கட்டுப்பாடு',
  'nav.knowledge': 'அறிவு',
  'nav.system': 'அமைப்பு',
  'nav.menu': 'பட்டி',
  'nav.skip': 'முக்கிய உள்ளடக்கத்திற்குச் செல்',
  'common.yes': 'ஆம்',
  'common.no': 'இல்லை',
  'common.save': 'சேமி',
  'common.saveChanges': 'மாற்றங்களைச் சேமி',
  'common.cancel': 'ரத்து செய்',
  'common.close': 'மூடு',
  'common.delete': 'நீக்கு',
  'common.search': 'தேடு',
  'common.loading': 'ஏற்றுகிறது…',
  'common.retry': 'மீண்டும் முயற்சி செய்',
  'common.signOut': 'வெளியேறு',
  'common.signIn': 'உள்நுழை',
  'common.createAccount': 'கணக்கை உருவாக்கு',
  'common.send': 'அனுப்பு',
  'common.skip': 'தவிர்',
  'common.refresh': 'புதுப்பி',
  'common.add': 'சேர்',
  'common.upload': 'பதிவேற்று',
  'common.download': 'பதிவிறக்கு',
  'common.pending': 'நிலுவையில்',
  'common.history': 'வரலாறு',
  'common.language': 'மொழி',
  'common.theme': 'தோற்றம்',
  'common.viewAll': 'அனைத்தையும் பார்',
  'common.details': 'விவரங்கள்',
  'common.confirm': 'உறுதிசெய்',
  'common.back': 'பின்செல்',
  'common.print': 'அச்சிடு',
  'common.email': 'மின்னஞ்சல்',
  'common.password': 'கடவுச்சொல்',
  'common.name': 'பெயர்',
  'common.role': 'பங்கு',
  'common.status': 'நிலை',
  'common.actions': 'செயல்கள்',
  'common.noAccess': 'உங்கள் பங்கிற்கு இதற்கான அணுகல் இல்லை.',
  'theme.light': 'ஒளி',
  'theme.dark': 'இருள்',
  'theme.system': 'கணினி',
  'mode.simple': 'எளிய முறை',
  'mode.advanced': 'மேம்பட்ட முறை',
  'emergency.active': 'அவசர நிறுத்தம் செயலில் உள்ளது',
  'emergency.detail': 'அனைத்து AI செயல்பாடுகளும், அனுமதிக்கப்பட்ட நடவடிக்கைகளும், வெளிச்செல்லும் செய்திகளும் நிறுத்தப்பட்டுள்ளன.',
  'emergency.manage': 'நிர்வகி',
  'approvals.title': 'அனுமதி மையம்',
  'approvals.waiting': 'நிறுவனரின் முடிவுக்காகக் காத்திருக்கிறது',
  'approvals.approve': 'ஆம், அனுமதி',
  'approvals.reject': 'இல்லை, நிராகரி',
  'approvals.yes': 'ஆம்',
  'approvals.no': 'இல்லை',
  'approvals.note': 'குறிப்பு (விருப்பம்)',
  'approvals.nonePending': 'முடிவுக்காக எதுவும் காத்திருக்கவில்லை.',
  'approvals.sent': 'நிறுவனரின் அனுமதிக்கு அனுப்பப்பட்டது',
  'approvals.done': 'முடிந்தது',
  'dashboard.title': 'நிறுவனர் முகப்புப் பலகை',
  'dashboard.briefing': 'இன்றைய அறிக்கை',
  'dashboard.pending': 'உங்கள் முடிவுக்காகக் காத்திருப்பவை',
  'dashboard.insights': 'நுண்ணறிவுகள்',
  'dashboard.gaps': 'AI CEO-விடம் இன்னும் இல்லாத தரவு',
  'dashboard.quick': 'உங்கள் AI CEO-விடம் கேளுங்கள்',
  'chat.placeholder': 'உங்கள் AI CEO-விடம் ஒரு கேள்வி கேளுங்கள்…',
  'chat.new': 'புதிய உரையாடல்',
  'chat.history': 'உரையாடல்கள்',
  'chat.listening': 'கேட்கிறது…',
  'chat.stop': 'நிறுத்து',
  'chat.speak': 'கேள்வியைப் பேசுங்கள்',
  'chat.readAloud': 'பதில்களை உரக்கப் படி',
  'onboarding.title': 'நிறுவன அறிமுகம்',
  'onboarding.progress': 'முன்னேற்றம்',
  'onboarding.answer': 'உங்கள் பதில்',
  'memory.title': 'நிறுவன நினைவகம்',
  'reports.title': 'அறிக்கைகள்',
  'settings.title': 'அமைப்புகள்',
  'notifications.title': 'அறிவிப்புகள்',
  'notifications.markAll': 'அனைத்தையும் படித்ததாகக் குறி',
  'notifications.empty': 'புதிய அறிவிப்புகள் இல்லை.',
  'integrations.title': 'இணைப்புகள்',
  'status.working': 'செயல்படுகிறது',
  'status.partial': 'பகுதியளவு',
  'status.planned': 'திட்டமிடப்பட்டது',
  'role.founder': 'நிறுவனர்',
  'role.admin': 'நிர்வாகி',
  'role.manager': 'மேலாளர்',
  'role.employee': 'பணியாளர்',
  'role.viewer': 'பார்வையாளர்',
};

const DICTS: Record<Language, Partial<Record<DictKey, string>>> = { en, ta };
const STORAGE_KEY = 'tf_lang';

interface I18nValue {
  lang: Language;
  setLang: (lang: Language) => void;
  /** True once the user has explicitly chosen a UI language on this device. */
  chosen: boolean;
  t: (key: DictKey) => string;
}

const I18nContext = createContext<I18nValue>({ lang: 'en', setLang: () => undefined, chosen: false, t: (k) => en[k] });

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Language>('en');
  const [chosen, setChosen] = useState(false);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === 'en' || stored === 'ta') {
        setLangState(stored);
        setChosen(true);
      }
    } catch {
      /* storage unavailable — stay in English */
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const setLang = useCallback((next: Language) => {
    setLangState(next);
    setChosen(true);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  }, []);

  const value = useMemo<I18nValue>(() => ({ lang, setLang, chosen, t: (key) => DICTS[lang][key] ?? en[key] ?? key }), [lang, setLang, chosen]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
