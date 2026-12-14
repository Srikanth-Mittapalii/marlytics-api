import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ClientSession, Collection } from 'mongodb';
import { AuditPayload, PlatformRole, ProfileUpdatedPayload, Role, WorkspaceCreatedPayload } from '../../../libs/contracts/src';
import {
  AppConfig, AppError, BadRequest, CONFIG, Conflict, currentContext, DUMMY_PASSWORD_HASH, EventConsumer, Forbidden, hashPassword, JwtTokens,
  MONGO, MongoService, newId, NotFound, OutboxWriter, randomToken, sha256, TenantDoc, TenantRepository, Unauthorized, verifyPassword
} from '../../../libs/common/src';
import { ChangeRoleDto, CreateWorkspaceDto, InviteMemberDto, ProfileDto, RegisterDto, UpdateWorkspaceDto } from './dto';

export interface User {
  _id: string; email: string; name: string; passwordHash: string; failedLogins: number; lockedUntil: Date | null; createdAt: Date; lastLoginAt?: Date;
  /** Set only by the platform (never by self-registration). */
  platformRole?: PlatformRole; disabled?: boolean; createdBy?: string;
}
export interface Membership { _id: string; workspaceId: string; userId: string; role: Role; createdAt: Date }
interface Invitation { _id: string; workspaceId: string; emailHash: string; role: Role; createdAt: Date; invitedBy: string }
interface RefreshToken { _id: string; userId: string; familyId: string; expiresAt: Date; usedAt: Date | null; revokedAt: Date | null; createdAt: Date; replacedBy?: string; revokedReason?: 'superseded' | 'reuse' | 'logout' }
interface AuditEntry { _id: string; workspaceId: string; at: Date; actorId: string; actorName?: string; action: string; target: string; detail?: string; source: string }
export interface Workspace extends TenantDoc {
  name: string; customerType: string; industry: string; country: string; timezone: string; currency: string; languages: string[]; goals: string[];
  approvalRequired: boolean; autoApproveLowRisk: boolean; dataResidency: string; ownerId: string; extraIntents: WorkspaceCreatedPayload['extraIntents'];
  /** Organization this workspace was onboarded under by a platform admin (absent for self-created workspaces). */
  orgId?: string;
}
interface Profile extends TenantDoc { fields: Record<string, string>; confirmed: Record<string, boolean> }

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const normEmail = (e: string) => e.trim().toLowerCase();

@Injectable()
export class IdentityService implements OnModuleInit {
  private users: Collection<User>;
  private members: Collection<Membership>;
  private invites: Collection<Invitation>;
  private refresh: Collection<RefreshToken>;
  private audit: Collection<AuditEntry>;
  readonly workspaces: TenantRepository<Workspace>;
  private profiles: TenantRepository<Profile>;

  constructor(
    @Inject(MONGO) private readonly mongo: MongoService,
    @Inject(CONFIG) private readonly cfg: AppConfig,
    private readonly tokens: JwtTokens,
    private readonly outbox: OutboxWriter,
    consumer: EventConsumer
  ) {
    this.users = mongo.collection('users');
    this.members = mongo.collection('memberships');
    this.invites = mongo.collection('invitations');
    this.refresh = mongo.collection('refresh_tokens');
    this.audit = mongo.collection('audit_log');
    this.workspaces = new TenantRepository<Workspace>(mongo, 'workspaces', 'Workspace');
    this.profiles = new TenantRepository<Profile>(mongo, 'profiles', 'Business profile');
    // Other services report auditable actions as events; identity owns the audit log.
    consumer.on<AuditPayload>('audit.recorded', async (p, env, session) => {
      if (!env.workspaceId) return;
      await this.audit.insertOne({ _id: env.id, workspaceId: env.workspaceId, at: new Date(env.occurredAt), ...p, source: env.source }, { session });
    });
  }

  async onModuleInit() {
    await Promise.all([
      this.users.createIndex({ email: 1 }, { unique: true }),
      this.members.createIndex({ workspaceId: 1, userId: 1 }, { unique: true }),
      this.members.createIndex({ userId: 1 }),
      this.invites.createIndex({ workspaceId: 1, emailHash: 1 }, { unique: true }),
      this.invites.createIndex({ emailHash: 1 }),
      this.refresh.createIndex({ familyId: 1 }),
      this.refresh.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.audit.createIndex({ workspaceId: 1, at: -1 }),
      this.workspaces.ensureIndexes(),
      this.profiles.ensureIndexes([{ key: { workspaceId: 1 }, unique: true, name: 'one_profile_per_workspace' }])
    ]);
  }

  // ---------- Authentication ----------

  async register(dto: RegisterDto) {
    const email = normEmail(dto.email);
    const user: User = { _id: newId('usr'), email, name: dto.name.trim(), passwordHash: await hashPassword(dto.password), failedLogins: 0, lockedUntil: null, createdAt: new Date() };
    await this.mongo.withTransaction(async (session) => {
      if (await this.users.findOne({ email }, { session })) throw Conflict('email_taken', 'An account with this email already exists. Sign in instead.');
      await this.users.insertOne(user, { session });
      // Pending invitations become memberships when the invited person signs up.
      const pending = await this.invites.find({ emailHash: sha256(email) }, { session }).toArray();
      for (const inv of pending) {
        await this.members.insertOne({ _id: newId('mem'), workspaceId: inv.workspaceId, userId: user._id, role: inv.role, createdAt: new Date() }, { session });
        await this.writeAudit(session, inv.workspaceId, 'member.joined', user.name, `Accepted invitation as ${inv.role}`, user);
      }
      await this.invites.deleteMany({ emailHash: sha256(email) }, { session });
    });
    return this.issueSession(user);
  }

  async login(emailRaw: string, password: string) {
    const email = normEmail(emailRaw);
    const user = await this.users.findOne({ email });
    if (user?.lockedUntil && user.lockedUntil > new Date()) {
      throw new AppError(423, 'account_locked', `Too many failed attempts. Try again after ${LOCK_MINUTES} minutes or reset your password.`);
    }
    // Always run the hash so response time does not reveal whether the email is registered.
    const ok = await verifyPassword(password, user?.passwordHash || DUMMY_PASSWORD_HASH);
    if (!user || !ok) {
      if (user) {
        const failed = user.failedLogins + 1;
        await this.users.updateOne({ _id: user._id }, { $set: { failedLogins: failed >= MAX_FAILED ? 0 : failed, lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null } });
      }
      throw new AppError(401, 'invalid_credentials', 'Email or password is incorrect.');
    }
    if (user.disabled) throw new AppError(403, 'account_disabled', 'This account has been disabled. Contact your platform administrator.');
    await this.users.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
    return this.issueSession(user);
  }

  /**
   * Refresh-token rotation. Reusing an already-used token revokes the whole family (likely theft),
   * except within a short grace window: two tabs or a quick double reload can race on the same token.
   * In that window the unused replacement is revoked and a new one issued, so only one valid token ever exists.
   */
  async rotate(refreshToken: string) {
    const GRACE_MS = 15_000;
    const id = sha256(refreshToken);
    const now = new Date();
    const claimed = await this.refresh.findOneAndUpdate({ _id: id, usedAt: null, revokedAt: null, expiresAt: { $gt: now } }, { $set: { usedAt: now } }, { returnDocument: 'after' });
    if (!claimed) {
      const existing = await this.refresh.findOne({ _id: id });
      if (existing?.usedAt && !existing.revokedAt && existing.expiresAt > now && now.getTime() - existing.usedAt.getTime() < GRACE_MS && existing.replacedBy) {
        const sibling = await this.refresh.findOneAndUpdate({ _id: existing.replacedBy, usedAt: null, revokedAt: null }, { $set: { revokedAt: now, revokedReason: 'superseded' } });
        if (sibling) {
          const user = await this.users.findOne({ _id: existing.userId });
          if (user) return this.issueSession(user, existing.familyId, existing._id);
        }
      }
      // The losing token of a grace-window race is simply dead; it does not end the session that won the race.
      if (existing?.revokedReason === 'superseded') throw Unauthorized();
      if (existing && (existing.usedAt || existing.revokedAt)) {
        await this.refresh.updateMany({ familyId: existing.familyId, revokedAt: null }, { $set: { revokedAt: now, revokedReason: 'reuse' } });
        throw new AppError(401, 'refresh_reused', 'This session was ended for your security. Sign in again.');
      }
      throw Unauthorized();
    }
    const user = await this.users.findOne({ _id: claimed.userId });
    if (!user || user.disabled) throw Unauthorized();
    return this.issueSession(user, claimed.familyId, claimed._id);
  }

  async logout(refreshToken: string) {
    const t = await this.refresh.findOne({ _id: sha256(refreshToken) });
    if (t) await this.refresh.updateMany({ familyId: t.familyId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'logout' } });
  }

  private async issueSession(user: User, familyId = newId('fam'), parentId?: string) {
    const ws = await this.claimsFor(user._id);
    const refreshToken = randomToken(32);
    const hash = sha256(refreshToken);
    await this.refresh.insertOne({ _id: hash, userId: user._id, familyId, expiresAt: new Date(Date.now() + this.cfg.refreshTtlSec * 1000), usedAt: null, revokedAt: null, createdAt: new Date() });
    if (parentId) await this.refresh.updateOne({ _id: parentId }, { $set: { replacedBy: hash } });
    return { accessToken: this.tokens.signAccess({ id: user._id, name: user.name }, ws, user.platformRole), refreshToken, expiresIn: this.cfg.accessTtlSec, user: this.publicUser(user) };
  }

  private async claimsFor(userId: string): Promise<Record<string, Role>> {
    const ms = await this.members.find({ userId }).limit(200).toArray();
    return Object.fromEntries(ms.map((m) => [m.workspaceId, m.role]));
  }

  private publicUser(u: User) { return { id: u._id, name: u.name, email: u.email, ...(u.platformRole ? { platformRole: u.platformRole } : {}) }; }

  async me(userId: string) {
    const user = await this.users.findOne({ _id: userId });
    if (!user) throw NotFound('User');
    const ms = await this.members.find({ userId }).toArray();
    const wss = await this.workspaces.col.find({ _id: { $in: ms.map((m) => m.workspaceId) } }).toArray();
    return {
      user: this.publicUser(user),
      workspaces: wss.map((w) => ({ id: w._id, name: w.name, industry: w.industry, customerType: w.customerType, role: ms.find((m) => m.workspaceId === w._id)!.role }))
    };
  }

  // ---------- Workspaces (onboarding) ----------

  async createWorkspace(userId: string, dto: CreateWorkspaceDto) {
    const user = await this.users.findOne({ _id: userId });
    if (!user) throw Unauthorized();
    if ((await this.members.countDocuments({ userId, role: 'Owner' })) >= 20) throw BadRequest('workspace_limit', 'You can own up to 20 workspaces.');
    const ws = await this.mongo.withTransaction((session) => this.provisionWorkspace(user, dto, session));
    // Membership changed, so hand back a fresh access token that includes the new workspace.
    return { workspace: ws, accessToken: this.tokens.signAccess({ id: user._id, name: user.name }, await this.claimsFor(userId), user.platformRole) };
  }

  /** Creates a workspace owned by `owner` inside the caller's transaction and announces it to the other services. Used by self-service onboarding and by platform admins. */
  async provisionWorkspace(owner: User, dto: CreateWorkspaceDto, session: ClientSession, orgId?: string): Promise<Workspace> {
    const id = newId('ws');
    const doc = await this.workspaces.insert(id, {
      _id: id, name: dto.name.trim(), customerType: dto.customerType, industry: dto.industry, country: dto.country, timezone: dto.timezone,
      currency: dto.currency, languages: dto.languages, goals: dto.goals, approvalRequired: dto.approvalRequired, autoApproveLowRisk: false,
      dataResidency: dto.dataResidency || 'US', ownerId: owner._id, extraIntents: dto.extraIntents || [], ...(orgId ? { orgId } : {})
    } as any, session);
    await this.members.insertOne({ _id: newId('mem'), workspaceId: id, userId: owner._id, role: 'Owner', createdAt: new Date() }, { session });
    const payload: WorkspaceCreatedPayload = {
      workspaceId: id, name: doc.name, industry: doc.industry, customerType: doc.customerType, timezone: doc.timezone, currency: doc.currency,
      languages: doc.languages, approvalRequired: doc.approvalRequired, extraIntents: doc.extraIntents
    };
    await this.outbox.add(session, 'workspace.created', id, payload);
    await this.writeAudit(session, id, 'workspace.created', doc.name, `${doc.industry} · ${doc.customerType}${orgId ? ' · onboarded by platform' : ''}`, owner);
    return doc;
  }

  getWorkspace(wsId: string) { return this.workspaces.get(wsId, wsId); }

  async updateWorkspace(wsId: string, dto: UpdateWorkspaceDto) {
    const { version, ...set } = dto;
    return this.mongo.withTransaction(async (session) => {
      const ws = await this.workspaces.update(wsId, wsId, version, set as Partial<Workspace>, session);
      await this.outbox.add(session, 'workspace.updated', wsId, {
        workspaceId: wsId, name: ws.name, industry: ws.industry, customerType: ws.customerType, timezone: ws.timezone, currency: ws.currency,
        languages: ws.languages, approvalRequired: ws.approvalRequired, autoApproveLowRisk: ws.autoApproveLowRisk, extraIntents: ws.extraIntents
      });
      await this.writeAudit(session, wsId, 'workspace.settings_changed', ws.name, Object.keys(set).join(', '));
      return ws;
    });
  }

  // ---------- Members ----------

  async listMembers(wsId: string) {
    const ms = await this.members.find({ workspaceId: wsId }).toArray();
    const us = await this.users.find({ _id: { $in: ms.map((m) => m.userId) } }, { projection: { name: 1, email: 1 } }).toArray();
    const pending = await this.invites.countDocuments({ workspaceId: wsId });
    return {
      members: ms.map((m) => { const u = us.find((x) => x._id === m.userId); return { userId: m.userId, name: u?.name, email: u?.email, role: m.role, since: m.createdAt }; }),
      pendingInvitations: pending
    };
  }

  async invite(wsId: string, actorRole: Role, dto: InviteMemberDto) {
    const role = dto.role as Role;
    if (role === 'Owner' && actorRole !== 'Owner') throw Forbidden('Only an Owner can add another Owner.');
    const email = normEmail(dto.email);
    return this.mongo.withTransaction(async (session) => {
      const user = await this.users.findOne({ email }, { session });
      if (user) {
        if (await this.members.findOne({ workspaceId: wsId, userId: user._id }, { session })) throw Conflict('already_member', 'This person is already a member.');
        await this.members.insertOne({ _id: newId('mem'), workspaceId: wsId, userId: user._id, role, createdAt: new Date() }, { session });
        await this.writeAudit(session, wsId, 'member.added', user.name, role);
        return { status: 'added' as const, role };
      }
      // Only a hash of the address is stored for pending invitations. Email delivery is done by the notification provider (not part of MVP).
      await this.invites.updateOne({ workspaceId: wsId, emailHash: sha256(email) }, { $set: { role, createdAt: new Date(), invitedBy: currentContext()?.userId || '' }, $setOnInsert: { _id: newId('inv') } }, { upsert: true, session });
      await this.writeAudit(session, wsId, 'member.invited', 'pending invitation', role);
      return { status: 'invited' as const, role };
    });
  }

  async changeRole(wsId: string, actorRole: Role, userId: string, dto: ChangeRoleDto) {
    const role = dto.role as Role;
    return this.mongo.withTransaction(async (session) => {
      const m = await this.members.findOne({ workspaceId: wsId, userId }, { session });
      if (!m) throw NotFound('Member');
      if ((m.role === 'Owner' || role === 'Owner') && actorRole !== 'Owner') throw Forbidden('Only an Owner can change Owner roles.');
      if (m.role === 'Owner' && role !== 'Owner' && (await this.members.countDocuments({ workspaceId: wsId, role: 'Owner' }, { session })) <= 1) {
        throw Conflict('last_owner', 'A workspace must keep at least one Owner.');
      }
      await this.members.updateOne({ _id: m._id }, { $set: { role } }, { session });
      await this.writeAudit(session, wsId, 'member.role_changed', userId, `${m.role} → ${role}`);
      return { userId, role };
    });
  }

  async removeMember(wsId: string, actorRole: Role, userId: string) {
    await this.mongo.withTransaction(async (session) => {
      const m = await this.members.findOne({ workspaceId: wsId, userId }, { session });
      if (!m) throw NotFound('Member');
      if (m.role === 'Owner' && actorRole !== 'Owner') throw Forbidden('Only an Owner can remove an Owner.');
      if (m.role === 'Owner' && (await this.members.countDocuments({ workspaceId: wsId, role: 'Owner' }, { session })) <= 1) throw Conflict('last_owner', 'A workspace must keep at least one Owner.');
      await this.members.deleteOne({ _id: m._id }, { session });
      await this.writeAudit(session, wsId, 'member.removed', userId, m.role);
    });
  }

  // ---------- Business profile (FR-1) ----------

  async getProfile(wsId: string) {
    return (await this.profiles.findOne(wsId, {})) || { workspaceId: wsId, version: 0, fields: {}, confirmed: {} };
  }

  async saveProfile(wsId: string, dto: ProfileDto) {
    const fields = Object.fromEntries(Object.entries(dto.fields).filter(([k, v]) => /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(k) && typeof v === 'string').map(([k, v]) => [k, v.slice(0, 2000)]));
    if (Object.keys(fields).length > 30) throw BadRequest('too_many_fields', 'A profile can have up to 30 fields.');
    const confirmed = Object.fromEntries(Object.entries(dto.confirmed).filter(([k, v]) => k in fields && typeof v === 'boolean'));
    return this.mongo.withTransaction(async (session) => {
      const existing = await this.profiles.findOne(wsId, {}, session);
      const saved = existing
        ? await this.profiles.update(wsId, existing._id, dto.version, { fields, confirmed } as Partial<Profile>, session)
        : dto.version === 0 ? await this.profiles.insert(wsId, { _id: newId('prof'), fields, confirmed } as any, session) : (() => { throw Conflict('version_conflict', 'Profile was changed by someone else. Reload and try again.'); })();
      const payload: ProfileUpdatedPayload = { workspaceId: wsId, fields, confirmed };
      await this.outbox.add(session, 'profile.updated', wsId, payload);
      await this.writeAudit(session, wsId, 'profile.updated', 'Business profile', `${Object.values(confirmed).filter(Boolean).length}/${Object.keys(fields).length} fields confirmed`);
      return saved;
    });
  }

  // ---------- Audit ----------

  listAudit(wsId: string, limit = 100) {
    return this.audit.find({ workspaceId: wsId }, { projection: { workspaceId: 0 } }).sort({ at: -1 }).limit(Math.min(limit, 500)).toArray();
  }

  async writeAudit(session: ClientSession, wsId: string, action: string, target: string, detail?: string, actor?: User) {
    const c = currentContext();
    await this.audit.insertOne({ _id: newId('aud'), workspaceId: wsId, at: new Date(), actorId: actor?._id || c?.userId || 'system', actorName: actor?.name || c?.userName, action, target, detail, source: 'identity' }, { session });
  }
}
