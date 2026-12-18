import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Business Strategy & Innovation — skeleton; replaced by the real implementation. */
export const strategyDepartment: DepartmentModule = {
  id: 'strategy',
  name: 'Business Strategy & Innovation',
  description: '',
  features: [{ name: 'Business Strategy & Innovation', status: 'planned' }],
  dashboard: async () => emptyDashboard('strategy'),
};

export default strategyDepartment;
