import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { recruitmentActions } from './actions-recruitment';
import { routes } from './routes';

/**
 * HR & Recruitment.
 * Recruitment pipeline (vacancy → applications → transparent screening → assessments →
 * interviews → shortlist → Founder-approved offer / hire / rejection → appeal) and employee
 * management (profiles, attendance, leave, tasks, escalations, reviews).
 */
export const hrDepartment: DepartmentModule = {
  id: 'hr',
  name: 'HR & Recruitment',
  description: 'Hiring pipeline with transparent scoring and Founder-approved decisions, plus employees, attendance, leave, tasks and escalations.',
  features: [],
  actions: [...recruitmentActions],
  dashboard: async () => emptyDashboard('hr'),
  routes,
};

export default hrDepartment;
