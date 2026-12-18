import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** E-commerce Management — skeleton; replaced by the real implementation. */
export const ecommerceDepartment: DepartmentModule = {
  id: 'ecommerce',
  name: 'E-commerce Management',
  description: '',
  features: [{ name: 'E-commerce Management', status: 'planned' }],
  dashboard: async () => emptyDashboard('ecommerce'),
};

export default ecommerceDepartment;
