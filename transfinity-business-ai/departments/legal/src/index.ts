import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Legal & Compliance — skeleton; replaced by the real implementation. */
export const legalDepartment: DepartmentModule = {
  id: 'legal',
  name: 'Legal & Compliance',
  description: '',
  features: [{ name: 'Legal & Compliance', status: 'planned' }],
  dashboard: async () => emptyDashboard('legal'),
};

export default legalDepartment;
