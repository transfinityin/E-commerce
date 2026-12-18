import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Sales — skeleton; replaced by the real implementation. */
export const salesDepartment: DepartmentModule = {
  id: 'sales',
  name: 'Sales',
  description: '',
  features: [{ name: 'Sales', status: 'planned' }],
  dashboard: async () => emptyDashboard('sales'),
};

export default salesDepartment;
