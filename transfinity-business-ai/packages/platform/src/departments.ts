import { onApprovalEvent } from '@transfinity/approval-engine';
import { recordApprovalInMemory } from '@transfinity/company-memory';
import { installDepartment, type DepartmentModule } from '@transfinity/department-kit';
import { DEPARTMENT_IDS, type DepartmentId } from '@transfinity/shared';

/**
 * DEPARTMENT REGISTRY — the only place that knows which department packages exist.
 * To add a department: create departments/<id> exporting a DepartmentModule as default,
 * add a loader here, add its id to packages/shared/src/departments.ts and its prompt to
 * prompts/departments/. Departments are loaded lazily so one can be developed or tested in
 * isolation with TF_ONLY_DEPARTMENTS=ceo,<id>.
 */
const LOADERS: Record<DepartmentId, () => Promise<{ default: DepartmentModule }>> = {
  ceo: () => import('@transfinity/dept-ceo'),
  hr: () => import('@transfinity/dept-hr'),
  finance: () => import('@transfinity/dept-finance'),
  sales: () => import('@transfinity/dept-sales'),
  crm: () => import('@transfinity/dept-crm'),
  marketing: () => import('@transfinity/dept-marketing'),
  seo: () => import('@transfinity/dept-seo'),
  ecommerce: () => import('@transfinity/dept-ecommerce'),
  operations: () => import('@transfinity/dept-operations'),
  research: () => import('@transfinity/dept-research'),
  strategy: () => import('@transfinity/dept-strategy'),
  legal: () => import('@transfinity/dept-legal'),
  tax: () => import('@transfinity/dept-tax'),
  support: () => import('@transfinity/dept-support'),
  it: () => import('@transfinity/dept-it'),
  risk: () => import('@transfinity/dept-risk'),
};

/** Department ids that will be loaded in this process (all, unless TF_ONLY_DEPARTMENTS narrows it). */
export function activeDepartmentIds(): DepartmentId[] {
  const only = process.env.TF_ONLY_DEPARTMENTS?.split(',').map((x) => x.trim()).filter(Boolean);
  return only ? DEPARTMENT_IDS.filter((id) => id === 'ceo' || only.includes(id)) : DEPARTMENT_IDS;
}

let loading: Promise<DepartmentModule[]> | undefined;
export function installAllDepartments(): Promise<DepartmentModule[]> {
  loading ??= (async () => {
    const mods: DepartmentModule[] = [];
    for (const id of activeDepartmentIds()) {
      const mod = (await LOADERS[id]()).default;
      if (mod.id !== id) throw new Error(`Department package for "${id}" exports a module with id "${mod.id}"`);
      installDepartment(mod);
      mods.push(mod);
    }
    // Every Founder decision and executed action becomes part of company memory.
    onApprovalEvent(recordApprovalInMemory);
    return mods;
  })();
  return loading;
}
