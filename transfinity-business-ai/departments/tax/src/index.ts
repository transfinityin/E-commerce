import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** GST, Tax & Accounting Compliance — skeleton; replaced by the real implementation. */
export const taxDepartment: DepartmentModule = {
  id: 'tax',
  name: 'GST, Tax & Accounting Compliance',
  description: '',
  features: [{ name: 'GST, Tax & Accounting Compliance', status: 'planned' }],
  dashboard: async () => emptyDashboard('tax'),
};

export default taxDepartment;
