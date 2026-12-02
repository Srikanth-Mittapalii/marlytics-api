import 'reflect-metadata';
import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { Collection } from 'mongodb';
import { ChannelKey, getPack, PostPublishedPayload, ProfileUpdatedPayload, WorkspaceCreatedPayload } from '../../../libs/contracts/src';
import {
  AppError, bootstrapService, CommonModule, currentContext, EventConsumer, InternalHttp, loadConfig, logger, MONGO, MongoService, newId, OutboxWriter,
  RequirePermission, runWithContext, TenantDoc, TenantRepository, Unprocessable, WorkspaceId, WorkspaceScoped
} from '../../../libs/common/src';
import { classify, Classification, draftReply } from './classifier';

const cfg = loadConfig('engagement');

interface WorkspaceRm { _id: string; name: string; industry: string; extraIntents: NonNullable<WorkspaceCreatedPayload['extraIntents']>; fields: Record<string, string>; confirmed: Record<string, boolean> }
interface TrackedPost { _id: string; workspaceId: string; postId: string; title: string; channel: ChannelKey; accountId: string; platformPostId: string; publishedAt: Date; lastSyncAt?: Date }
interface Comment extends TenantDoc, Classification {
  platformCommentId: string; postId: string; postTitle: string; channel: ChannelKey; accountId: string; author: string; text: string; at: Date;
  status: 'new' | 'drafted' | 'replied' | 'resolved'; assignedTo?: string; correctedIntent?: string;
  draft?: { text: string; by: 'template' | 'human'; byUser: string; usedFacts: string[]; missingFacts: string[]; at: Date };
  reply?: { text: string; replyId: string; sentBy: string; sentAt: Date; responseMinutes: number };
}

class DraftDto { @ApiPropertyOptional({ description: 'Write the reply yourself. Required for sensitive comments.' }) @IsOptional() @IsString() @MinLength(2) @MaxLength(2000) text?: string }
class SendDto { @ApiProperty() @IsInt() @Min(1) version: number }
class TriageDto {
  @ApiProperty() @IsInt() @Min(1) version: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) assignedTo?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() resolved?: boolean;
  @ApiPropertyOptional({ description: 'Correct the detected intent; recorded as a learning signal' }) @IsOptional() @IsString() @MaxLength(40) correctedIntent?: string;
}

@Injectable()
class EngagementService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly comments: TenantRepository<Comment>;
  private workspaces: Collection<WorkspaceRm>;
  private tracked: Collection<TrackedPost>;
  private timer?: NodeJS.Timeout;
  private syncing = false;

  constructor(@Inject(MONGO) private readonly mongo: MongoService, private readonly outbox: OutboxWriter, private readonly http: InternalHttp, consumer: EventConsumer) {
    this.comments = new TenantRepository<Comment>(mongo, 'comments', 'Comment');
    this.workspaces = mongo.collection('workspace_rm');
    this.tracked = mongo.collection('tracked_posts');
    const upsertWs = async (p: WorkspaceCreatedPayload, _e: unknown, session: any) => {
      await this.workspaces.updateOne({ _id: p.workspaceId }, { $set: { name: p.name, industry: p.industry, extraIntents: p.extraIntents || [] }, $setOnInsert: { fields: {}, confirmed: {} } }, { upsert: true, session });
    };
    consumer.on('workspace.created', upsertWs);
    consumer.on('workspace.updated', upsertWs);
    consumer.on<ProfileUpdatedPayload>('profile.updated', async (p, _e, session) => {
      await this.workspaces.updateOne({ _id: p.workspaceId }, { $set: { fields: p.fields, confirmed: p.confirmed } }, { upsert: true, session });
    });
    consumer.on<PostPublishedPayload>('post.published', async (p, e, session) => {
      await this.tracked.updateOne({ _id: `${p.postId}:${p.channel}` }, { $setOnInsert: { workspaceId: e.workspaceId!, postId: p.postId, title: p.title, channel: p.channel, accountId: p.accountId, platformPostId: p.platformPostId, publishedAt: new Date(p.publishedAt) } }, { upsert: true, session });
    });
  }

  async onModuleInit() {
    await this.comments.ensureIndexes([{ key: { platformCommentId: 1 }, unique: true }, { key: { workspaceId: 1, status: 1, at: -1 } }, { key: { workspaceId: 1, lead: 1 } }]);
    await this.tracked.createIndex({ publishedAt: -1 });
  }

  onApplicationBootstrap() { this.timer = setInterval(() => void this.syncAll(), Number(process.env.COMMENT_SYNC_INTERVAL_MS || 30_000)); }
  onApplicationShutdown() { clearInterval(this.timer); }

  private async pack(wsId: string) {
    const ws = await this.workspaces.findOne({ _id: wsId });
    return { ws, pack: getPack(ws?.industry || 'general', (ws?.extraIntents || []).map((i) => ({ ...i, keywords: i.keywords.map((k) => k.toLowerCase()) }))) };
  }

  /** Pulls new comments for posts published in the last 14 days. One failing channel does not stop the others. */
  async syncAll(wsId?: string): Promise<{ posts: number; newComments: number; errors: number }> {
    if (this.syncing) return { posts: 0, newComments: 0, errors: 0 };
    this.syncing = true;
    let newComments = 0, errors = 0;
    try {
      const posts = await this.tracked.find({ publishedAt: { $gt: new Date(Date.now() - 14 * 86_400_000) }, ...(wsId ? { workspaceId: wsId } : {}) }).limit(500).toArray();
      for (const tp of posts) {
        try {
          await runWithContext({ correlationId: `sync-${tp._id}`, workspaceId: tp.workspaceId }, async () => { newComments += await this.syncPost(tp); });
        } catch (e: any) {
          errors++;
          logger().warn({ post: tp._id, err: e?.message }, 'comment sync failed for post');
        }
      }
      return { posts: posts.length, newComments, errors };
    } finally { this.syncing = false; }
  }

  private async syncPost(tp: TrackedPost): Promise<number> {
    const list = await this.http.call<{ id: string; author: string; text: string; at: string }[]>('channels', 'GET', `/internal/channels/${tp.accountId}/posts/${encodeURIComponent(tp.platformPostId)}/comments?workspaceId=${tp.workspaceId}`);
    const { pack } = await this.pack(tp.workspaceId);
    let n = 0;
    for (const c of list) {
      const cls = classify(c.text, pack);
      const now = new Date();
      const r = await this.comments.col.updateOne({ platformCommentId: c.id }, {
        $setOnInsert: {
          _id: newId('cmt'), workspaceId: tp.workspaceId, version: 1, createdAt: now, updatedAt: now, platformCommentId: c.id, postId: tp.postId, postTitle: tp.title,
          channel: tp.channel, accountId: tp.accountId, author: c.author, text: c.text.slice(0, 5000), at: new Date(c.at), status: 'new', ...cls
        }
      }, { upsert: true });
      if (r.upsertedCount) n++;
    }
    await this.tracked.updateOne({ _id: tp._id }, { $set: { lastSyncAt: new Date() } });
    return n;
  }

  list(wsId: string, q: { status?: string; lead?: string; intent?: string; urgent?: string }) {
    const f: any = {};
    if (q.status) f.status = { $in: q.status.split(',').slice(0, 5) };
    if (q.lead === 'true') f.lead = true;
    if (q.urgent === 'true') f.urgent = true;
    if (q.intent) f.intent = q.intent;
    return this.comments.find(wsId, f, { sort: { urgent: -1, at: -1 }, limit: 300 });
  }

  async summary(wsId: string) {
    const rows = await this.comments.col.aggregate([{ $match: { workspaceId: wsId } }, { $group: { _id: null, total: { $sum: 1 }, open: { $sum: { $cond: [{ $in: ['$status', ['new', 'drafted']] }, 1, 0] } }, leads: { $sum: { $cond: ['$lead', 1, 0] } }, urgent: { $sum: { $cond: [{ $and: ['$urgent', { $ne: ['$status', 'replied'] }, { $ne: ['$status', 'resolved'] }] }, 1, 0] } }, sensitive: { $sum: { $cond: ['$sensitive', 1, 0] } }, avgResponse: { $avg: '$reply.responseMinutes' } } }]).toArray();
    const byIntent = await this.comments.col.aggregate([{ $match: { workspaceId: wsId } }, { $group: { _id: '$intentLabel', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray();
    const { pack } = await this.pack(wsId);
    const r = rows[0] || { total: 0, open: 0, leads: 0, urgent: 0, sensitive: 0, avgResponse: null };
    return { total: r.total, open: r.open, leads: r.leads, leadLabel: pack.leadLabel, urgent: r.urgent, sensitive: r.sensitive, avgResponseMinutes: r.avgResponse === null ? null : Math.round(r.avgResponse), byIntent: byIntent.map((b) => ({ intent: b._id, count: b.n })) };
  }

  async draft(wsId: string, id: string, dto: DraftDto) {
    const c = await this.comments.get(wsId, id);
    if (['replied', 'resolved'].includes(c.status)) throw new AppError(409, 'invalid_state', 'This comment is already handled.');
    const user = currentContext()?.userName || currentContext()?.userId || 'unknown';
    let draft: Comment['draft'];
    if (dto.text) {
      draft = { text: dto.text.trim(), by: 'human', byUser: user, usedFacts: [], missingFacts: [], at: new Date() };
    } else {
      // Sensitive comments (medical, financial, allergy...) are never drafted automatically.
      if (c.sensitive) throw Unprocessable('human_reply_required', 'This is a sensitive question. A person must write the reply (or ask them to contact you directly).');
      const { ws } = await this.pack(wsId);
      const d = draftReply(c, ws?.fields || {}, ws?.confirmed || {}, ws?.name || 'our');
      draft = { ...d, by: 'template', byUser: user, at: new Date() };
    }
    return this.comments.update(wsId, id, undefined, { draft, status: 'drafted' } as Partial<Comment>);
  }

  /** Sending is a separate, permissioned step. A reply is never posted without a person approving it. */
  async send(wsId: string, id: string, dto: SendDto) {
    const c = await this.comments.get(wsId, id);
    if (c.status !== 'drafted' || !c.draft) throw new AppError(409, 'invalid_state', 'Draft a reply first.');
    if (c.version !== dto.version) throw new AppError(409, 'version_conflict', 'The draft changed since you reviewed it. Reload and check it again.', { currentVersion: c.version });
    if (c.sensitive && c.draft.by !== 'human') throw Unprocessable('human_reply_required', 'Sensitive comments need a reply written by a person.');
    if (c.draft.missingFacts.length && /\[add /.test(c.draft.text)) throw Unprocessable('missing_facts', 'Fill in the placeholders (or confirm those facts in the Business Profile) before sending.', { missingFacts: c.draft.missingFacts });
    const ctx = currentContext();
    const res = await this.http.call<{ replyId: string }>('channels', 'POST', `/internal/channels/${c.accountId}/comments/${encodeURIComponent(c.platformCommentId)}/reply`,
      { workspaceId: wsId, text: c.draft.text, ref: `reply_${c._id}` }, { idempotencyKey: `reply_${c._id}` });
    const responseMinutes = Math.max(0, Math.round((Date.now() - c.at.getTime()) / 60_000));
    return this.mongo.withTransaction(async (session) => {
      const updated = await this.comments.update(wsId, id, dto.version, { status: 'replied', reply: { text: c.draft!.text, replyId: res.replyId, sentBy: ctx?.userName || ctx?.userId || '', sentAt: new Date(), responseMinutes } } as Partial<Comment>, session);
      await this.outbox.add(session, 'comment.reply-sent', wsId, { commentId: id, channel: c.channel, intent: c.intent, lead: c.lead, responseMinutes });
      await this.outbox.add(session, 'audit.recorded', wsId, { actorId: ctx?.userId || 'system', actorName: ctx?.userName, action: 'comment.reply_sent', target: `${c.intentLabel} on ${c.channel}`, detail: c.draft!.by === 'human' ? 'written by a person' : 'template draft approved' });
      return updated;
    });
  }

  async triage(wsId: string, id: string, dto: TriageDto) {
    const set: Partial<Comment> = {};
    if (dto.assignedTo !== undefined) set.assignedTo = dto.assignedTo;
    if (dto.resolved) set.status = 'resolved';
    if (dto.correctedIntent) {
      const { pack } = await this.pack(wsId);
      const intent = pack.intents.find((i) => i.key === dto.correctedIntent);
      if (!intent) throw Unprocessable('unknown_intent', 'Pick one of the intents in this workspace’s industry pack.');
      Object.assign(set, { correctedIntent: intent.key, intent: intent.key, intentLabel: intent.label, lead: !!intent.lead, sensitive: !!intent.sensitive, humanRequired: !!(intent.humanRequired || intent.sensitive) });
    }
    return this.comments.update(wsId, id, dto.version, set);
  }
}

@ApiTags('engagement')
@ApiBearerAuth()
@ApiSecurity('workspace')
@Controller('engagement')
class EngagementController {
  constructor(private readonly svc: EngagementService) {}

  @WorkspaceScoped() @Get('comments')
  list(@WorkspaceId() ws: string, @Query('status') status?: string, @Query('lead') lead?: string, @Query('intent') intent?: string, @Query('urgent') urgent?: string) { return this.svc.list(ws, { status, lead, intent, urgent }); }

  @WorkspaceScoped() @Get('summary')
  summary(@WorkspaceId() ws: string) { return this.svc.summary(ws); }

  @RequirePermission('engagement.reply') @Post('sync') @HttpCode(200)
  sync(@WorkspaceId() ws: string) { return this.svc.syncAll(ws); }

  @RequirePermission('engagement.reply') @Post('comments/:id/draft') @HttpCode(200)
  draft(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: DraftDto) { return this.svc.draft(ws, id, dto); }

  @RequirePermission('engagement.send') @Post('comments/:id/send') @HttpCode(200)
  send(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: SendDto) { return this.svc.send(ws, id, dto); }

  @RequirePermission('engagement.reply') @Patch('comments/:id')
  triage(@WorkspaceId() ws: string, @Param('id') id: string, @Body() dto: TriageDto) { return this.svc.triage(ws, id, dto); }
}

@Module({ imports: [CommonModule.forRoot(cfg, 'engagement')], controllers: [EngagementController], providers: [EngagementService] })
class EngagementModule {}

bootstrapService(EngagementModule, cfg, 'Engagement Service').catch((e) => { console.error(e); process.exit(1); });
