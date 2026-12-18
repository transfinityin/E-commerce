import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Digital Marketing — skeleton; replaced by the real implementation. */
export const marketingDepartment: DepartmentModule = {
  id: 'marketing',
  name: 'Digital Marketing',
  description: '',
  features: [{ name: 'Digital Marketing', status: 'planned' }],
  dashboard: async () => emptyDashboard('marketing'),
};

export default marketingDepartment;
