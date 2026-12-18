/**
 * The 16 departments of the platform. `tier` drives Simple Mode (core only)
 * versus Advanced Mode (everything). Adding a department = adding an entry here
 * plus a `departments/<id>` workspace package (see docs/ARCHITECTURE.md).
 */
export const DEPARTMENTS = [
  { id: 'ceo', name: 'AI CEO / Executive Management', short: 'AI CEO', tier: 'core' },
  { id: 'hr', name: 'HR & Recruitment', short: 'HR', tier: 'core' },
  { id: 'finance', name: 'Finance & Accounting', short: 'Finance', tier: 'core' },
  { id: 'sales', name: 'Sales', short: 'Sales', tier: 'core' },
  { id: 'crm', name: 'CRM & Lead Generation', short: 'CRM & Leads', tier: 'core' },
  { id: 'marketing', name: 'Digital Marketing', short: 'Marketing', tier: 'core' },
  { id: 'seo', name: 'SEO & Organic Growth', short: 'SEO', tier: 'advanced' },
  { id: 'ecommerce', name: 'E-commerce Management', short: 'E-commerce', tier: 'advanced' },
  { id: 'operations', name: 'Operations & Inventory', short: 'Operations', tier: 'core' },
  { id: 'research', name: 'Market Research & Competitor Intelligence', short: 'Research', tier: 'core' },
  { id: 'strategy', name: 'Business Strategy & Innovation', short: 'Strategy', tier: 'advanced' },
  { id: 'legal', name: 'Legal & Compliance', short: 'Legal', tier: 'advanced' },
  { id: 'tax', name: 'GST, Tax & Accounting Compliance', short: 'GST & Tax', tier: 'advanced' },
  { id: 'support', name: 'Customer Support', short: 'Support', tier: 'core' },
  { id: 'it', name: 'IT & Automation', short: 'IT', tier: 'advanced' },
  { id: 'risk', name: 'Business Development, Quality & Risk', short: 'BD, Quality & Risk', tier: 'advanced' },
] as const;

export type DepartmentId = (typeof DEPARTMENTS)[number]['id'];
export const DEPARTMENT_IDS = DEPARTMENTS.map((d) => d.id) as DepartmentId[];
export function isDepartmentId(v: string): v is DepartmentId {
  return (DEPARTMENT_IDS as string[]).includes(v);
}
