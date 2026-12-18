import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** HR & Recruitment — skeleton; replaced by the real implementation. */
export const hrDepartment: DepartmentModule = {
  id: 'hr',
  name: 'HR & Recruitment',
  description: '',
  features: [{ name: 'HR & Recruitment', status: 'planned' }],
  dashboard: async () => emptyDashboard('hr'),
};

export default hrDepartment;
