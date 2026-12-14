import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { Collection } from 'mongodb';
import { PlatformRole } from '../../../libs/contracts/src';
import { Conflict, hashPassword, logger, MONGO, MongoService, newId, NotFound, randomToken } from '../../../libs/common/src';
import { IdentityService, Membership, User, Workspace } from './identity.service';
import { CreateAdminDto, CreateOrgDto, OnboardWorkspaceDto } from './platform.dto';

interface Organization {
  _id: string; name: string; nameKey: string; type: string; contactName?: string; contactEmail?: string; notes?: string;
  createdBy: string; createdByName: string; createdAt: Date;
}
interface PlatformAudit { _id: string; workspaceId: string; at: Date; actorId: string; actorName?: string; action: string; target: string; detail?: string; source: string }

const PLATFORM_AUDIT = 'platform'; // audit_log rows with this workspaceId are platform-level events
const normEmail = (e: string) => e.trim().toLowerCase();
const generatedPassword = () => `${randomToken(9)}Qz7`; // always has a letter and a digit, 15+ chars

/**
 * Platform administration. Two roles:
 *  - superadmin: sees everything, creates and disables admins.
 *  - admin: onboards organizations and workspaces, and sees only what they onboarded.
 * Every call re-reads the caller from the database, so disabling an admin or removing the role takes effect immediately
 * (the token claim alone is never trusted for these actions).
 */
@Injectable()
export class PlatformService implements OnModuleInit {
  private users: Collection<User>;
  private members: Collection<Membership>;
  private orgs: Collection<Organization>;
  private workspaces: Collection<Workspace>;
  private audit: Collection<PlatformAudit>;
  private refresh: Collection<{ _id: string; userId: string; revokedAt: Date | null }>;

  constructor(@Inject(MONGO) private readonly mongo: MongoService, private readonly identity: IdentityService) {
    this.users = mongo.collection('users');
    this.members = mongo.collection('memberships');
    this.orgs = mongo.collection('organizations');
    this.workspaces = mongo.collection('workspaces');
    this.audit = mongo.collection('audit_log');
    this.refresh = mongo.collection('refresh_tokens');
  }

  async onModuleInit() {
    await Promise.all([this.orgs.createIndex({ nameKey: 1 }, { unique: true }), this.orgs.createIndex({ createdBy: 1 }), this.workspaces.createIndex({ orgId: 1 }, { sparse: true })]);
    if (process.env.NODE_ENV !== 'production' || process.env.SEED_PLATFORM_DEMO === '1') await this.seedDemoUsers();
  }

  /** Demo accounts for local development and demos. Never created when NODE_ENV=production unless SEED_PLATFORM_DEMO=1. */
  private async seedDemoUsers() {
    const demo: { email: string; name: string; password: string; role: PlatformRole }[] = [
      { email: process.env.DEMO_SUPERADMIN_EMAIL || 'superadmin@marlytics.example', name: 'Demo Super Admin', password: process.env.DEMO_SUPERADMIN_PASSWORD || 'SuperAdmin#2026', role: 'superadmin' },
      { email: process.env.DEMO_ADMIN_EMAIL || 'admin@marlytics.example', name: 'Demo Admin', password: process.env.DEMO_ADMIN_PASSWORD || 'PlatformAdmin#2026', role: 'admin' }
    ];
    for (const d of demo) {
      const email = normEmail(d.email);
      const existing = await this.users.findOne({ email });
      if (existing) {
        if (existing.platformRole !== d.role) await this.users.updateOne({ _id: existing._id }, { $set: { platformRole: d.role, disabled: false } });
        continue;
      }
      await this.users.insertOne({ _id: newId('usr'), email, name: d.name, passwordHash: await hashPassword(d.password), failedLogins: 0, lockedUntil: null, createdAt: new Date(), platformRole: d.role });
      logger().info({ email, role: d.role }, 'seeded demo platform user');
    }
  }

  // ---------- Access ----------

  /** Loads the caller from the database and checks the role. Anything else is a 404, same as the route guard. */
  private async actor(userId: string, allowed: PlatformRole[]): Promise<User> {
    const u = await this.users.findOne({ _id: userId });
    if (!u || u.disabled || !u.platformRole || !allowed.includes(u.platformRole)) throw NotFound('Page');
    return u;
  }

  private async log(actor: User, action: string, target: string, detail?: string) {
    await this.audit.insertOne({ _id: newId('aud'), workspaceId: PLATFORM_AUDIT, at: new Date(), actorId: actor._id, actorName: actor.name, action, target, detail, source: 'platform' });
  }

  /** Organizations this caller may see: all for a super admin, only the ones they created for an admin. */
  private async visibleOrgIds(actor: User): Promise<string[] | null> {
    if (actor.platformRole === 'superadmin') return null; // null = no restriction
    return (await this.orgs.find({ createdBy: actor._id }, { projection: { _id: 1 } }).toArray()).map((o) => o._id);
  }

  // ---------- Overview ----------

  async overview(userId: string) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const orgIds = await this.visibleOrgIds(a);
    const orgFilter = orgIds ? { _id: { $in: orgIds } } : {};
    const wsFilter = orgIds ? { orgId: { $in: orgIds } } : {};
    const [orgs, workspaces, admins, users, recent] = await Promise.all([
      this.orgs.countDocuments(orgFilter),
      this.workspaces.countDocuments(wsFilter),
      a.platformRole === 'superadmin' ? this.users.countDocuments({ platformRole: 'admin' }) : Promise.resolve(null),
      a.platformRole === 'superadmin' ? this.users.countDocuments({}) : Promise.resolve(null),
      this.audit.find({ workspaceId: PLATFORM_AUDIT, ...(a.platformRole === 'admin' ? { actorId: a._id } : {}) }).sort({ at: -1 }).limit(8).toArray()
    ]);
    const byType = await this.orgs.aggregate<{ _id: string; n: number }>([{ $match: orgFilter }, { $group: { _id: '$type', n: { $sum: 1 } } }]).toArray();
    return {
      role: a.platformRole, organizations: orgs, workspaces, admins, users,
      organizationsByType: Object.fromEntries(byType.map((t) => [t._id, t.n])),
      recent: recent.map(({ workspaceId, ...r }) => r)
    };
  }

  // ---------- Admins (super admin only) ----------

  async listAdmins(userId: string) {
    await this.actor(userId, ['superadmin']);
    const admins = await this.users.find({ platformRole: { $in: ['admin', 'superadmin'] } }).sort({ createdAt: 1 }).toArray();
    const counts = await this.orgs.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$createdBy', n: { $sum: 1 } } }]).toArray();
    return admins.map((u) => ({
      id: u._id, name: u.name, email: u.email, role: u.platformRole, disabled: !!u.disabled, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null,
      organizations: counts.find((c) => c._id === u._id)?.n || 0
    }));
  }

  async createAdmin(userId: string, dto: CreateAdminDto) {
    const a = await this.actor(userId, ['superadmin']);
    const email = normEmail(dto.email);
    if (await this.users.findOne({ email })) throw Conflict('email_taken', 'An account with this email already exists.');
    const password = dto.password || generatedPassword();
    const u: User = { _id: newId('usr'), email, name: dto.name.trim(), passwordHash: await hashPassword(password), failedLogins: 0, lockedUntil: null, createdAt: new Date(), platformRole: 'admin', createdBy: a._id };
    await this.users.insertOne(u);
    await this.log(a, 'admin.created', u.name, email);
    return { id: u._id, name: u.name, email, role: 'admin' as const, ...(dto.password ? {} : { temporaryPassword: password }) };
  }

  async setAdminDisabled(userId: string, targetId: string, disabled: boolean) {
    const a = await this.actor(userId, ['superadmin']);
    const t = await this.users.findOne({ _id: targetId, platformRole: 'admin' });
    if (!t) throw NotFound('Admin'); // super admins cannot be disabled here, so nobody can lock the platform out
    await this.users.updateOne({ _id: t._id }, { $set: { disabled } });
    if (disabled) await this.refresh.updateMany({ userId: t._id, revokedAt: null }, { $set: { revokedAt: new Date() } }); // ends their sessions now
    await this.log(a, disabled ? 'admin.disabled' : 'admin.enabled', t.name, t.email);
    return { id: t._id, disabled };
  }

  // ---------- Organizations ----------

  async listOrgs(userId: string) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const ids = await this.visibleOrgIds(a);
    const orgs = await this.orgs.find(ids ? { _id: { $in: ids } } : {}).sort({ createdAt: -1 }).limit(500).toArray();
    const counts = await this.workspaces.aggregate<{ _id: string; n: number }>([{ $match: { orgId: { $in: orgs.map((o) => o._id) } } }, { $group: { _id: '$orgId', n: { $sum: 1 } } }]).toArray();
    return orgs.map(({ nameKey, ...o }) => ({ ...o, workspaces: counts.find((c) => c._id === o._id)?.n || 0 }));
  }

  async createOrg(userId: string, dto: CreateOrgDto) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const name = dto.name.trim();
    const org: Organization = {
      _id: newId('org'), name, nameKey: name.toLowerCase(), type: dto.type, contactName: dto.contactName?.trim() || undefined, contactEmail: dto.contactEmail ? normEmail(dto.contactEmail) : undefined,
      notes: dto.notes?.trim() || undefined, createdBy: a._id, createdByName: a.name, createdAt: new Date()
    };
    try { await this.orgs.insertOne(org); } catch (e: any) { if (e?.code === 11000) throw Conflict('org_exists', 'An organization with this name already exists.'); throw e; }
    await this.log(a, 'organization.created', name, dto.type);
    const { nameKey, ...out } = org;
    return { ...out, workspaces: 0 };
  }

  private async ownedOrg(a: User, orgId: string) {
    const org = await this.orgs.findOne({ _id: orgId, ...(a.platformRole === 'admin' ? { createdBy: a._id } : {}) });
    if (!org) throw NotFound('Organization'); // an admin asking for someone else's organization gets the same 404 as a missing one
    return org;
  }

  async getOrg(userId: string, orgId: string) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const { nameKey, ...org } = await this.ownedOrg(a, orgId);
    return { ...org, workspaces: await this.workspaceRows({ orgId }) };
  }

  // ---------- Workspaces ----------

  async listWorkspaces(userId: string) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const ids = await this.visibleOrgIds(a);
    return this.workspaceRows(ids ? { orgId: { $in: ids } } : {});
  }

  private async workspaceRows(filter: Record<string, unknown>) {
    const wss = await this.workspaces.find(filter).sort({ createdAt: -1 }).limit(500).toArray();
    const ids = wss.map((w) => w._id);
    const [ms, orgs] = await Promise.all([
      this.members.find({ workspaceId: { $in: ids } }).toArray(),
      this.orgs.find({ _id: { $in: [...new Set(wss.map((w) => w.orgId).filter(Boolean) as string[])] } }).toArray()
    ]);
    const users = await this.users.find({ _id: { $in: [...new Set(ms.map((m) => m.userId))] } }, { projection: { name: 1, email: 1 } }).toArray();
    return wss.map((w) => {
      const mine = ms.filter((m) => m.workspaceId === w._id);
      const owner = users.find((u) => u._id === w.ownerId);
      return {
        id: w._id, name: w.name, industry: w.industry, customerType: w.customerType, country: w.country, createdAt: (w as any).createdAt,
        organization: orgs.find((o) => o._id === w.orgId)?.name || null, orgId: w.orgId || null,
        owner: owner ? { name: owner.name, email: owner.email } : null,
        members: mine.map((m) => { const u = users.find((x) => x._id === m.userId); return { name: u?.name, email: u?.email, role: m.role }; })
      };
    });
  }

  /** Creates the workspace under an organization and gives it an Owner (an existing account, or a new one with a one-time password). */
  async onboardWorkspace(userId: string, orgId: string, dto: OnboardWorkspaceDto) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const org = await this.ownedOrg(a, orgId);
    const email = normEmail(dto.ownerEmail);
    let temporaryPassword: string | undefined;
    const result = await this.mongo.withTransaction(async (session) => {
      let owner = await this.users.findOne({ email }, { session });
      if (owner?.platformRole) throw Conflict('platform_user', 'Platform accounts cannot own a workspace. Use a different email for the workspace owner.');
      if (!owner) {
        const password = dto.ownerPassword || (temporaryPassword = generatedPassword());
        owner = { _id: newId('usr'), email, name: dto.ownerName.trim(), passwordHash: await hashPassword(password), failedLogins: 0, lockedUntil: null, createdAt: new Date(), createdBy: a._id };
        await this.users.insertOne(owner, { session });
      }
      const ws = await this.identity.provisionWorkspace(owner, {
        name: dto.name, customerType: dto.customerType, industry: dto.industry, country: dto.country, timezone: dto.timezone, currency: dto.currency,
        languages: ['en'], goals: [], approvalRequired: true, dataResidency: 'US'
      }, session, org._id);
      await this.audit.insertOne({ _id: newId('aud'), workspaceId: PLATFORM_AUDIT, at: new Date(), actorId: a._id, actorName: a.name, action: 'workspace.onboarded', target: ws.name, detail: `${org.name} · owner ${email}`, source: 'platform' }, { session });
      return { ws, ownerCreated: !!temporaryPassword || !!dto.ownerPassword };
    });
    return { workspaceId: result.ws._id, name: result.ws.name, organization: org.name, owner: { name: dto.ownerName.trim(), email, accountCreated: result.ownerCreated }, ...(temporaryPassword ? { temporaryPassword } : {}) };
  }

  // ---------- Everyone (super admin) and audit ----------

  async listUsers(userId: string) {
    await this.actor(userId, ['superadmin']);
    const users = await this.users.find({}, { projection: { passwordHash: 0 } }).sort({ createdAt: -1 }).limit(500).toArray();
    const counts = await this.members.aggregate<{ _id: string; n: number }>([{ $group: { _id: '$userId', n: { $sum: 1 } } }]).toArray();
    return users.map((u) => ({ id: u._id, name: u.name, email: u.email, platformRole: u.platformRole || null, disabled: !!u.disabled, workspaces: counts.find((c) => c._id === u._id)?.n || 0, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null }));
  }

  async listAudit(userId: string) {
    const a = await this.actor(userId, ['superadmin', 'admin']);
    const rows = await this.audit.find({ workspaceId: PLATFORM_AUDIT, ...(a.platformRole === 'admin' ? { actorId: a._id } : {}) }).sort({ at: -1 }).limit(200).toArray();
    return rows.map(({ workspaceId, ...r }) => r);
  }
}
