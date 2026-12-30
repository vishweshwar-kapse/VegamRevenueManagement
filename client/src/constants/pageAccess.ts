import type { UserRole } from '@/types';

const ALL_ROLES: UserRole[] = ['finance_admin', 'management', 'am_pm', 'account_manager', 'project_manager', 'read_only_pm'];

/**
 * Which roles may open each page. The menu, the route guard and links into pages
 * (e.g. dashboard tiles) all read this, so they never disagree.
 */
export const PAGE_ROLES: Record<string, UserRole[]> = {
  '/dashboard':    ALL_ROLES,
  '/forecast':     ['finance_admin', 'account_manager', 'project_manager', 'am_pm'],
  '/sow':          ALL_ROLES,
  '/po':           ALL_ROLES,
  '/invoices':     ALL_ROLES,
  '/payments':     ['finance_admin', 'management', 'am_pm', 'account_manager', 'project_manager'],
  '/expenditure':  ['finance_admin', 'management'],
  '/cashflow':     ['finance_admin', 'management'],
  '/repository':   ALL_ROLES,
  '/reports':      ALL_ROLES,
  '/activity-log': ALL_ROLES,
  '/bulk-upload':  ['finance_admin'],
  '/admin':        ['finance_admin'],
};

/** The page a path (with or without ?query) belongs to, if it is one in PAGE_ROLES. */
function pageOf(path: string): string | undefined {
  const pathname = path.split('?')[0];
  return Object.keys(PAGE_ROLES).find((page) => pathname === page || pathname.startsWith(`${page}/`));
}

/** True if a user with this role may open the path. Paths not listed (e.g. /profile) are open to all. */
export function canOpen(path: string, role: UserRole | undefined): boolean {
  const page = pageOf(path);
  if (!page) return true;
  return !!role && PAGE_ROLES[page].includes(role);
}
