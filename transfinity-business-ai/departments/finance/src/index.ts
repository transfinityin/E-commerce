import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Finance & Accounting — skeleton; replaced by the real implementation. */
export const financeDepartment: DepartmentModule = {
  id: 'finance',
  name: 'Finance & Accounting',
  description: '',
  features: [{ name: 'Finance & Accounting', status: 'planned' }],
  dashboard: async () => emptyDashboard('finance'),
};

export default financeDepartment;
