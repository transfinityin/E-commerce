import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** CRM & Lead Generation — skeleton; replaced by the real implementation. */
export const crmDepartment: DepartmentModule = {
  id: 'crm',
  name: 'CRM & Lead Generation',
  description: '',
  features: [{ name: 'CRM & Lead Generation', status: 'planned' }],
  dashboard: async () => emptyDashboard('crm'),
};

export default crmDepartment;
