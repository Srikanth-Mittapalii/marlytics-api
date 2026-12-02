import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ClientSession, Collection } from 'mongodb';
import {
  ChannelKey, ChannelResultPayload, CHANNELS, PublishRequestedPayload, Role, validateForChannels, ValidationIssue, WorkspaceCreatedPayload, can
} from '../../../libs/contracts/src';
import {
  AppError, BadRequest, currentContext, EventConsumer, InternalHttp, Forbidden, logger, MONGO, MongoService, newId, OutboxWriter, runWithContext, TenantDoc, TenantRepository, Unprocessable
} from '../../../libs/common/src';
import { CreatePostDto, DecisionDto, ScheduleDto, UpdatePostDto } from './dto';

export type PostStatus = 'draft' | 'in_review' | 'changes_requested' | 'approved' | 'scheduled' | 'publishing' | 'published' | 'partially_published' | 'failed' | 'cancelled';
interface ChannelState { state: 'pending' | 'published' | 'failed' | 'cancelled'; platformPostId?: string; error?: string; attempts?: number; at?: string }
export interface Post extends TenantDoc {
  title: string; caption: string; category: string; channels: ChannelKey[]; variants: { channel: ChannelKey; caption: string }[];
  media: CreatePostDto['media']; link?: string; campaignId?: string; status: PostStatus; issues: ValidationIssue[];
  scheduledAt?: Date; publishStartedAt?: Date; createdBy: string; createdByName?: string;
  approval?: { decidedBy: string; decidedByName?: string; decidedAt: Date; decision: 'approved' | 'changes_requested'; note?: string };
  channelStatus: Partial<Record<ChannelKey, ChannelState>>;
  history: { at: Date; by: string; action: string; note?: string }[];
}
interface WorkspaceRm { _id: string; approvalRequired: boolean; timezone: string; industry: string }
interface AccountRm { _id: string; workspaceId: string; channel: ChannelKey; connected: boolean }

const EDITABLE: PostStatus[] = ['draft', 'changes_requested'];

@Injectable()
export class ContentService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly posts: TenantRepository<Post>;
  private workspaces: Collection<WorkspaceRm>;
  private accounts: Collection<AccountRm>;
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(@Inject(MONGO) private readonly mongo: MongoService, private readonly outbox: OutboxWriter, private readonly http: InternalHttp, consumer: EventConsumer) {
    this.posts = new TenantRepository<Post>(mongo, 'posts', 'Post');
    this.workspaces = mongo.collection('workspace_rm');
    this.accounts = mongo.collection('account_rm');

    // Read models: content-service keeps the few workspace/channel facts it needs, so it keeps working if identity or channels are down.
    const upsertWs = async (p: WorkspaceCreatedPayload, _e: unknown, s: ClientSession) => {
      await this.workspaces.updateOne({ _id: p.workspaceId }, { $set: { approvalRequired: p.approvalRequired, timezone: p.timezone, industry: p.industry } }, { upsert: true, session: s });
    };
    consumer.on('workspace.created', upsertWs);
    consumer.on('workspace.updated', upsertWs);
    consumer.on<{ accountId: string; channel: ChannelKey }>('channel.connected', async (p, e, s) => {
      await this.accounts.updateOne({ _id: p.accountId }, { $set: { workspaceId: e.workspaceId!, channel: p.channel, connected: true } }, { upsert: true, session: s });
    });
    consumer.on<{ accountId: string }>('channel.disconnected', async (p, _e, s) => {
      await this.accounts.updateOne({ _id: p.accountId }, { $set: { connected: false } }, { session: s });
    });
    consumer.on<ChannelResultPayload>('post.channel-result', (p, e, s) => this.applyChannelResult(e.workspaceId!, p, s));
  }

  async onModuleInit() {
    await this.posts.ensureIndexes([{ key: { workspaceId: 1, status: 1, scheduledAt: 1 } }, { key: { status: 1, scheduledAt: 1 } }]);
  }

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), Number(process.env.SCHEDULER_INTERVAL_MS || 2000));
  }

  onApplicationShutdown() { clearInterval(this.timer); }

  private actor() { const c = currentContext(); return { id: c?.userId || 'system', name: c?.userName }; }

  private normalise(dto: CreatePostDto) {
    const channels = [...new Set(dto.channels)] as ChannelKey[];
    const variants = (dto.variants || []).filter((v) => channels.includes(v.channel as ChannelKey)) as Post['variants'];
    const issues = validateForChannels({ title: dto.title, caption: dto.caption, channels, variants, media: dto.media, link: dto.link });
    return { title: dto.title.trim(), caption: dto.caption, category: dto.category, channels, variants, media: dto.media, link: dto.link, campaignId: dto.campaignId, issues };
  }

  async create(wsId: string, dto: CreatePostDto) {
    const a = this.actor();
    return this.posts.insert(wsId, {
      _id: newId('post'), ...this.normalise(dto), status: 'draft', createdBy: a.id, createdByName: a.name, channelStatus: {},
      history: [{ at: new Date(), by: a.name || a.id, action: 'created' }]
    } as any);
  }

  list(wsId: string, q: { status?: string; from?: string; to?: string; limit?: number }) {
    const filter: any = {};
    if (q.status) filter.status = { $in: q.status.split(',').slice(0, 10) };
    if (q.from || q.to) filter.scheduledAt = { ...(q.from ? { $gte: new Date(q.from) } : {}), ...(q.to ? { $lte: new Date(q.to) } : {}) };
    return this.posts.find(wsId, filter, { sort: { updatedAt: -1 }, limit: Math.min(q.limit || 100, 500), projection: { history: 0 } });
  }

  get(wsId: string, id: string) { return this.posts.get(wsId, id); }

  async update(wsId: string, id: string, dto: UpdatePostDto) {
    const a = this.actor();
    return this.posts.update(wsId, id, dto.version, { ...this.normalise(dto), status: 'draft' } as Partial<Post>, undefined,
      { $push: { history: { at: new Date(), by: a.name || a.id, action: 'edited' } } } as any, { status: { $in: EDITABLE } } as any);
  }

  async remove(wsId: string, id: string) {
    const p = await this.posts.get(wsId, id);
    if (!['draft', 'changes_requested', 'cancelled'].includes(p.status)) throw new AppError(409, 'invalid_state', 'Only drafts and cancelled posts can be deleted.');
    await this.posts.delete(wsId, id);
  }

  /** Draft -> in review (or straight to approved when approval is off, or the author may publish without approval). */
  async submit(wsId: string, id: string, version: number, role: Role) {
    const p = await this.posts.get(wsId, id);
    const errors = p.issues.filter((i) => i.level === 'error');
    if (errors.length) throw Unprocessable('validation_errors', 'Fix the highlighted problems before submitting.', { issues: errors });
    const ws = await this.workspaces.findOne({ _id: wsId });
    const needsApproval = (ws?.approvalRequired ?? true) && !can(role, 'content.publishWithoutApproval');
    const a = this.actor();
    return this.posts.update(wsId, id, version, { status: needsApproval ? 'in_review' : 'approved' } as Partial<Post>, undefined,
      { $push: { history: { at: new Date(), by: a.name || a.id, action: needsApproval ? 'submitted for approval' : 'approved (no approval required)' } } } as any,
      { status: { $in: EDITABLE } } as any);
  }

  async decide(wsId: string, id: string, dto: DecisionDto, decision: 'approved' | 'changes_requested', role: Role) {
    const p = await this.posts.get(wsId, id);
    const a = this.actor();
    // Separation of duties: an Approver cannot approve their own post.
    if (decision === 'approved' && p.createdBy === a.id && !can(role, 'content.publishWithoutApproval')) throw Forbidden('You cannot approve your own post. Ask another approver.');
    if (decision === 'changes_requested' && !dto.note?.trim()) throw BadRequest('note_required', 'Say what needs to change.');
    return this.mongo.withTransaction(async (session) => {
      const updated = await this.posts.update(wsId, id, dto.version, {
        status: decision, approval: { decidedBy: a.id, decidedByName: a.name, decidedAt: new Date(), decision, note: dto.note }
      } as Partial<Post>, session, { $push: { history: { at: new Date(), by: a.name || a.id, action: decision.replace('_', ' '), note: dto.note } } } as any, { status: 'in_review' } as any);
      await this.outbox.add(session, 'audit.recorded', wsId, { actorId: a.id, actorName: a.name, action: `post.${decision}`, target: p.title, detail: dto.note });
      return updated;
    });
  }

  async schedule(wsId: string, id: string, dto: ScheduleDto) {
    const when = dto.scheduledAt ? new Date(dto.scheduledAt) : new Date();
    if (when.getTime() < Date.now() - 60_000) throw BadRequest('in_the_past', 'Choose a time in the future, or publish now.');
    if (when.getTime() > Date.now() + 365 * 86_400_000) throw BadRequest('too_far', 'You can schedule up to a year ahead.');
    const p = await this.posts.get(wsId, id);
    let connected = await this.accounts.find({ workspaceId: wsId, connected: true, channel: { $in: p.channels } }).toArray();
    let missing = p.channels.filter((c) => !connected.some((a) => a.channel === c));
    if (missing.length) {
      // The local read model is eventually consistent (a just-connected channel may be milliseconds behind).
      // Before rejecting, confirm with the channel service, which is the source of truth, and refresh the read model.
      const live = await this.http.call<{ _id: string; channel: ChannelKey; status: string }[]>('channels', 'GET', `/internal/channels/accounts?workspaceId=${wsId}`);
      for (const a of live) await this.accounts.updateOne({ _id: a._id }, { $set: { workspaceId: wsId, channel: a.channel, connected: a.status === 'connected' } }, { upsert: true });
      connected = await this.accounts.find({ workspaceId: wsId, connected: true, channel: { $in: p.channels } }).toArray();
      missing = p.channels.filter((c) => !connected.some((a) => a.channel === c));
    }
    if (missing.length) throw Unprocessable('channel_not_connected', `Connect ${missing.map((m) => CHANNELS[m].name).join(', ')} before scheduling.`, { missing });
    const a = this.actor();
    return this.posts.update(wsId, id, dto.version, { status: 'scheduled', scheduledAt: when } as Partial<Post>, undefined,
      { $push: { history: { at: new Date(), by: a.name || a.id, action: `scheduled for ${when.toISOString()}` } } } as any, { status: { $in: ['approved', 'scheduled'] } } as any);
  }

  async cancel(wsId: string, id: string, version: number) {
    const a = this.actor();
    return this.posts.update(wsId, id, version, { status: 'approved', scheduledAt: undefined } as Partial<Post>, undefined,
      { $push: { history: { at: new Date(), by: a.name || a.id, action: 'unscheduled' } } } as any, { status: 'scheduled' } as any);
  }

  approvals(wsId: string) { return this.posts.find(wsId, { status: 'in_review' }, { sort: { updatedAt: 1 }, projection: { history: 0 } }); }

  calendar(wsId: string, from: Date, to: Date) {
    return this.posts.find(wsId, { status: { $in: ['scheduled', 'publishing', 'published', 'partially_published', 'failed'] }, scheduledAt: { $gte: from, $lte: to } },
      { sort: { scheduledAt: 1 }, projection: { title: 1, channels: 1, status: 1, scheduledAt: 1, category: 1, channelStatus: 1 } });
  }

  /**
   * Scheduler: claims due posts one at a time with an atomic status change (scheduled -> publishing),
   * so two instances never publish the same post. The publish request goes out through the outbox.
   */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let n = 0;
    try {
      for (let i = 0; i < 50; i++) {
        const claimed = await this.posts.col.findOneAndUpdate(
          { status: 'scheduled', scheduledAt: { $lte: new Date() } },
          { $set: { status: 'publishing', publishStartedAt: new Date(), updatedAt: new Date() }, $inc: { version: 1 } },
          { sort: { scheduledAt: 1 }, returnDocument: 'after' }
        );
        if (!claimed) {
          // Recovery: an instance that crashed between claiming and dispatching leaves a post in "publishing" with no channel state.
          // Re-dispatching is safe because publishing jobs are keyed by post and channel.
          const stuck = await this.posts.col.findOneAndUpdate(
            { status: 'publishing', channelStatus: {}, publishStartedAt: { $lt: new Date(Date.now() - 120_000) } },
            { $set: { publishStartedAt: new Date() } }, { returnDocument: 'after' }
          );
          if (!stuck) break;
          await runWithContext({ correlationId: `sched-retry-${stuck._id}`, workspaceId: stuck.workspaceId }, () => this.dispatch(stuck));
          n++;
          continue;
        }
        await runWithContext({ correlationId: `sched-${claimed._id}`, workspaceId: claimed.workspaceId }, () => this.dispatch(claimed));
        n++;
      }
    } catch (e) {
      logger().error({ err: e }, 'scheduler tick failed');
    } finally {
      this.ticking = false;
    }
    return n;
  }

  private async dispatch(p: Post) {
    const accounts = await this.accounts.find({ workspaceId: p.workspaceId, connected: true, channel: { $in: p.channels } }).toArray();
    const channelStatus: Post['channelStatus'] = {};
    const targets: PublishRequestedPayload['channels'] = [];
    for (const ch of p.channels) {
      const acc = accounts.find((a) => a.channel === ch);
      if (!acc) { channelStatus[ch] = { state: 'failed', error: 'Channel was disconnected before publishing.', at: new Date().toISOString() }; continue; }
      channelStatus[ch] = { state: 'pending' };
      targets.push({ channel: ch, accountId: acc._id, title: p.title, caption: p.variants.find((v) => v.channel === ch)?.caption ?? p.caption, media: p.media });
    }
    await this.mongo.withTransaction(async (session) => {
      await this.posts.col.updateOne({ _id: p._id }, { $set: { channelStatus, status: targets.length ? 'publishing' : 'failed' } }, { session });
      if (targets.length) await this.outbox.add<PublishRequestedPayload>(session, 'post.publish-requested', p.workspaceId, { postId: p._id, category: p.category, channels: targets });
    });
  }

  /** Each channel finishes independently; the post's overall status is derived once every channel is final. */
  private async applyChannelResult(wsId: string, r: ChannelResultPayload, session: ClientSession) {
    const p = await this.posts.findOne(wsId, { _id: r.postId }, session);
    if (!p) return;
    const channelStatus = { ...p.channelStatus, [r.channel]: { state: r.state, platformPostId: r.platformPostId, error: r.error, attempts: r.attempts, at: r.at } };
    const states = p.channels.map((c) => channelStatus[c]?.state);
    let status: PostStatus = p.status;
    if (states.every((s) => s && s !== 'pending')) {
      const ok = states.filter((s) => s === 'published').length;
      status = ok === states.length ? 'published' : ok > 0 ? 'partially_published' : states.every((s) => s === 'cancelled') ? 'cancelled' : 'failed';
    } else if (['failed', 'partially_published', 'published'].includes(p.status)) {
      status = 'publishing'; // a retry is under way
    }
    await this.posts.col.updateOne({ _id: p._id, workspaceId: wsId }, {
      $set: { channelStatus, status, updatedAt: new Date() }, $inc: { version: 1 },
      $push: { history: { at: new Date(), by: 'system', action: `${CHANNELS[r.channel].name}: ${r.state}`, note: r.error } }
    } as any, { session });
  }
}
