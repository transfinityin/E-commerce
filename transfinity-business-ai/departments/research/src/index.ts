import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** Market Research & Competitor Intelligence — skeleton; replaced by the real implementation. */
export const researchDepartment: DepartmentModule = {
  id: 'research',
  name: 'Market Research & Competitor Intelligence',
  description: '',
  features: [{ name: 'Market Research & Competitor Intelligence', status: 'planned' }],
  dashboard: async () => emptyDashboard('research'),
};

export default researchDepartment;
