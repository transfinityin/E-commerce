/**
 * Integration catalogue. `implementation` is the honest status shown in the UI:
 *   working            – implemented and exercised by automated tests in this repository
 *   adapter_untested   – adapter code exists but has NOT been run against the live service
 *   not_implemented    – reserved extension point; no adapter yet
 */
export type ImplementationStatus = 'working' | 'adapter_untested' | 'not_implemented';

export interface IntegrationDefinition {
  id: string;
  name: string;
  category: 'communication' | 'ai' | 'marketing' | 'recruitment' | 'payments' | 'research' | 'voice' | 'commerce';
  implementation: ImplementationStatus;
  /** 'server' = configured through environment variables by the operator; 'company' = connected per company in Settings. */
  configuredBy: 'server' | 'company';
  fields: { key: string; label: string; secret?: boolean; placeholder?: string }[];
  envVars?: string[];
  notes: string;
  usedBy: string[];
}

export const INTEGRATIONS: IntegrationDefinition[] = [
  {
    id: 'local_outbox',
    name: 'Local outbox (simulated delivery)',
    category: 'communication',
    implementation: 'working',
    configuredBy: 'server',
    fields: [],
    notes: 'Default when no email/WhatsApp provider is configured. Approved messages are stored in the outbox and marked "simulated" — nothing leaves the machine.',
    usedBy: ['hr', 'sales', 'crm', 'support', 'marketing'],
  },
  {
    id: 'smtp',
    name: 'Email via SMTP',
    category: 'communication',
    implementation: 'adapter_untested',
    configuredBy: 'server',
    fields: [],
    envVars: ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'],
    notes: 'Uses nodemailer. Works with any SMTP server (Gmail app password, Zoho, SES SMTP...). Not exercised against a live mail server in this build.',
    usedBy: ['hr', 'sales', 'crm', 'support'],
  },
  {
    id: 'whatsapp_cloud',
    name: 'WhatsApp Business Cloud API',
    category: 'communication',
    implementation: 'adapter_untested',
    configuredBy: 'server',
    fields: [],
    envVars: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'],
    notes: 'Sends text messages through Meta Graph API. Requires a verified WhatsApp Business account; outside the 24-hour window Meta only allows pre-approved templates (template sending is not implemented).',
    usedBy: ['hr', 'sales', 'support'],
  },
  {
    id: 'ollama',
    name: 'Ollama (local AI models)',
    category: 'ai',
    implementation: 'adapter_untested',
    configuredBy: 'server',
    fields: [],
    envVars: ['AI_PROVIDER=ollama', 'OLLAMA_BASE_URL', 'AI_MODEL'],
    notes: 'Local LLM through the Ollama chat API with tool calling. Requires Ollama running with a tool-capable model (e.g. llama3.1, qwen2.5).',
    usedBy: ['ceo'],
  },
  {
    id: 'anthropic',
    name: 'Claude (Anthropic API)',
    category: 'ai',
    implementation: 'adapter_untested',
    configuredBy: 'server',
    fields: [],
    envVars: ['AI_PROVIDER=anthropic', 'ANTHROPIC_API_KEY', 'AI_MODEL'],
    notes: 'Uses the official Anthropic SDK with tool use. The key stays on the server and is never sent to the browser.',
    usedBy: ['ceo'],
  },
  {
    id: 'openai_compatible',
    name: 'OpenAI-compatible chat API',
    category: 'ai',
    implementation: 'adapter_untested',
    configuredBy: 'server',
    fields: [],
    envVars: ['AI_PROVIDER=openai-compatible', 'OPENAI_COMPAT_BASE_URL', 'OPENAI_COMPAT_API_KEY', 'AI_MODEL'],
    notes: 'Any server that implements /chat/completions with tools (LM Studio, vLLM, OpenRouter...).',
    usedBy: ['ceo'],
  },
  {
    id: 'web_research',
    name: 'Public web page research',
    category: 'research',
    implementation: 'working',
    configuredBy: 'company',
    fields: [],
    notes: 'Fetches only the public URLs the Founder adds as authorised sources. Honours robots.txt, rate limits itself and blocks private network addresses.',
    usedBy: ['research', 'seo'],
  },
  {
    id: 'web_search',
    name: 'Web search API',
    category: 'research',
    implementation: 'not_implemented',
    configuredBy: 'server',
    fields: [],
    notes: 'Extension point for a search provider (e.g. Brave, SerpAPI). Until then research works from sources the Founder authorises.',
    usedBy: ['research'],
  },
  {
    id: 'stt_openai_compatible',
    name: 'Speech-to-text (Whisper-compatible)',
    category: 'voice',
    implementation: 'adapter_untested',
    configuredBy: 'server',
    fields: [],
    envVars: ['STT_BASE_URL', 'STT_API_KEY', 'STT_MODEL'],
    notes: 'Used by the Windows desktop companion for voice input (Electron has no built-in speech recognition). Works with any /audio/transcriptions endpoint such as a local faster-whisper server.',
    usedBy: ['ceo'],
  },
  {
    id: 'meta_graph',
    name: 'Instagram & Facebook insights (Meta Graph API)',
    category: 'marketing',
    implementation: 'not_implemented',
    configuredBy: 'company',
    fields: [],
    notes: 'Requires a Meta app, business verification and page/instagram permissions. Until connected, marketing metrics are entered manually or imported from CSV exports.',
    usedBy: ['marketing'],
  },
  {
    id: 'google_business_profile',
    name: 'Google Business Profile',
    category: 'marketing',
    implementation: 'not_implemented',
    configuredBy: 'company',
    fields: [],
    notes: 'Requires Google API access approval for the Business Profile APIs. Local SEO checks currently run from manually entered profile data.',
    usedBy: ['seo'],
  },
  {
    id: 'linkedin_jobs',
    name: 'LinkedIn job posting',
    category: 'recruitment',
    implementation: 'not_implemented',
    configuredBy: 'company',
    fields: [],
    notes: 'LinkedIn job posting APIs are limited to approved partners. The supported workflow: HR generates the posting text, the Founder approves it, a person posts it on LinkedIn and pastes the listing URL; applicants are directed to the built-in careers page.',
    usedBy: ['hr'],
  },
  {
    id: 'payments_manual',
    name: 'Manual payment recording',
    category: 'payments',
    implementation: 'working',
    configuredBy: 'server',
    fields: [],
    notes: 'After Founder approval the payment is recorded as authorised; the money movement itself is done by a person in the bank/UPI app and confirmed with a reference number.',
    usedBy: ['finance'],
  },
  {
    id: 'razorpay',
    name: 'Razorpay payouts / refunds',
    category: 'payments',
    implementation: 'not_implemented',
    configuredBy: 'company',
    fields: [],
    notes: 'Extension point. No automatic money movement exists in this build.',
    usedBy: ['finance'],
  },
  {
    id: 'marketplaces',
    name: 'Marketplace seller APIs (Amazon, Flipkart, Shopify)',
    category: 'commerce',
    implementation: 'not_implemented',
    configuredBy: 'company',
    fields: [],
    notes: 'Extension point. Product, price and order data are entered manually or imported from CSV.',
    usedBy: ['ecommerce'],
  },
];

export function getIntegrationDefinition(id: string): IntegrationDefinition | undefined {
  return INTEGRATIONS.find((i) => i.id === id);
}

/** Which server-configured integrations are active in this process (never returns secret values). */
export function serverIntegrationStatus(): Record<string, boolean> {
  const env = process.env;
  return {
    local_outbox: true,
    smtp: Boolean(env.SMTP_HOST),
    whatsapp_cloud: Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID),
    ollama: env.AI_PROVIDER === 'ollama',
    anthropic: env.AI_PROVIDER === 'anthropic',
    openai_compatible: env.AI_PROVIDER === 'openai-compatible',
    web_research: true,
    stt_openai_compatible: Boolean(env.STT_BASE_URL),
    payments_manual: true,
  };
}
