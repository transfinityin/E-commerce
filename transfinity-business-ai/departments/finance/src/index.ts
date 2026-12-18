import { emptyDashboard, type DepartmentModule } from '@transfinity/department-kit';
import { actions } from './actions';
import { routes } from './routes';

export const financeDepartment: DepartmentModule = {
  id: 'finance',
  name: 'Finance & Accounting',
  description: 'Ledger, profit and loss, cash flow, budgets, invoices, bills and the payment / refund approval queues.',
  features: [],
  actions,
  routes,
  dashboard: async () => emptyDashboard('finance'),
};

export default financeDepartment;
