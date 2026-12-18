import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Customer Support — skeleton; replaced by the real implementation. */
export const supportDepartment: DepartmentModule = {
  id: 'support',
  name: 'Customer Support',
  description: '',
  features: [{ name: 'Customer Support', status: 'planned' }],
  dashboard: async () => emptyDashboard('support'),
};

export default supportDepartment;
