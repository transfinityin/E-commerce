import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';

/** SEO & Organic Growth — skeleton; replaced by the real implementation. */
export const seoDepartment: DepartmentModule = {
  id: 'seo',
  name: 'SEO & Organic Growth',
  description: '',
  features: [{ name: 'SEO & Organic Growth', status: 'planned' }],
  dashboard: async () => emptyDashboard('seo'),
};

export default seoDepartment;
