import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** IT & Automation — skeleton; replaced by the real implementation. */
export const itDepartment: DepartmentModule = {
  id: 'it',
  name: 'IT & Automation',
  description: '',
  features: [{ name: 'IT & Automation', status: 'planned' }],
  dashboard: async () => emptyDashboard('it'),
};

export default itDepartment;
