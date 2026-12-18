import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Operations & Inventory — skeleton; replaced by the real implementation. */
export const operationsDepartment: DepartmentModule = {
  id: 'operations',
  name: 'Operations & Inventory',
  description: '',
  features: [{ name: 'Operations & Inventory', status: 'planned' }],
  dashboard: async () => emptyDashboard('operations'),
};

export default operationsDepartment;
