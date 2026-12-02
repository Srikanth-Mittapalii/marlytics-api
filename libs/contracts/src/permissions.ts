/** Workspace roles (PRD): customer type is separate from role. */
export const ROLES = ['Owner', 'Admin', 'Editor', 'Approver', 'Viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = {
  'content.write': ['Owner', 'Admin', 'Editor'],
  'content.publishWithoutApproval': ['Owner', 'Admin'],
  'approvals.decide': ['Owner', 'Admin', 'Approver'],
  'engagement.reply': ['Owner', 'Admin', 'Editor'],
  'engagement.send': ['Owner', 'Admin', 'Approver'],
  'channels.manage': ['Owner', 'Admin'],
  'members.manage': ['Owner', 'Admin'],
  'profile.write': ['Owner', 'Admin', 'Editor'],
  'settings.write': ['Owner', 'Admin'],
  'billing.residency': ['Owner'],
  'workspace.read': ['Owner', 'Admin', 'Editor', 'Approver', 'Viewer']
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role | undefined, perm: Permission): boolean {
  return !!role && (PERMISSIONS[perm] as readonly string[]).includes(role);
}
