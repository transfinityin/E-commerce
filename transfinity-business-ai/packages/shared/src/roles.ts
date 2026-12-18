/** Company roles, most to least privileged. Only `founder` can decide approvals. */
export const ROLES = ['founder', 'admin', 'manager', 'employee', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_SETS = {
  founder: ['founder'] as Role[],
  admins: ['founder', 'admin'] as Role[],
  managers: ['founder', 'admin', 'manager'] as Role[],
  staff: ['founder', 'admin', 'manager', 'employee'] as Role[],
  everyone: ['founder', 'admin', 'manager', 'employee', 'viewer'] as Role[],
};

export function roleAtLeast(role: Role, min: Role): boolean {
  return ROLES.indexOf(role) <= ROLES.indexOf(min);
}
