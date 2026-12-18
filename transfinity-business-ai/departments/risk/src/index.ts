import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Business Development, Quality & Risk — skeleton; replaced by the real implementation. */
export const riskDepartment: DepartmentModule = {
  id: 'risk',
  name: 'Business Development, Quality & Risk',
  description: '',
  features: [{ name: 'Business Development, Quality & Risk', status: 'planned' }],
  dashboard: async () => emptyDashboard('risk'),
};

export default riskDepartment;
