import type { RouteKit } from '@transfinity/department-kit';
import { recruitmentRoutes } from './routes-recruitment';
import { publicRoutes } from './routes-public';

/** All HR endpoints, mounted under /api/v1/hr. */
export function routes(kit: RouteKit): void {
  publicRoutes(kit);
  recruitmentRoutes(kit);
}
