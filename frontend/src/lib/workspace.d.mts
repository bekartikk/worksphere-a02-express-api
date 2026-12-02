export interface WorkspaceNavigationItem {
  label: string;
  href: string | null;
  available: boolean;
}

export function getRoleLabel(role: string): string | null;
export function getRoleNavigation(role: string): WorkspaceNavigationItem[];
export function safeReturnTo(value: unknown, fallback?: string): string;
