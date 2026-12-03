import 'reflect-metadata';
import { Controller, Get, HttpCode, Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Collection } from 'mongodb';
import { ChannelKey, ChannelResultPayload, PostPublishedPayload, PublishRequestedPayload } from '../../../libs/contracts/src';
import {
  AppError, backoffMs, bootstrapService, CommonModule, EventConsumer, InternalHttp, loadConfig, logger, MONGO, MongoService, NotFound, OutboxWriter,
  RequirePermission, runWithContext, UpstreamError, WorkspaceId, WorkspaceScoped
} from '../../../libs/common/src';

const cfg = loadConfig('publishing');
const MAX_ATTEMPTS = Number(process.env.PUBLISH_MAX_ATTEMPTS || 5);

type JobState = 'queued' | 'running' | 'published' | 'failed' | 'cancelled';
interface Job {
  _id: string; // `${postId}:${channel}` - one job per post and channel, so a duplicate request cannot double-publish
  workspaceId: string; postId: string; channel: ChannelKey; accountId: string;
  payload: { title: string; caption: string; media: unknown[]; category: string };
  state: JobState; attempts: number; nextAttemptAt: Date; leaseUntil?: Date;
  platformPostId?: string; url?: string; lastError?: string; errorKind?: 'transient' | 'permanent';
  createdAt: Date; updatedAt: Date; finishedAt?: Date;
}

@Injectable()
class PublishingService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly jobs: Collection<Job>;
  private running = false;
  private workers: Promise<void>[] = [];

  constructor(@Inject(MONGO) private readonly mongo: MongoService, private readonly outbox: OutboxWriter, private readonly http: InternalHttp, consumer: EventConsumer) {
    this.jobs = mongo.collection('publish_jobs');
    consumer.on<PublishRequestedPayload>('post.publish-requested', async (p, e, session) => {
      const now = new Date();
      for (const c of p.channels) {
        await this.jobs.updateOne(
          { _id: `${p.postId}:${c.channel}` },
          { $setOnInsert: { workspaceId: e.workspaceId!, postId: p.postId, channel: c.channel, accountId: c.accountId, payload: { title: c.title, caption: c.caption, media: c.media, category: p.category }, state: 'queued', attempts: 0, nextAttemptAt: now, createdAt: now, updatedAt: now } },
          { upsert: true, session }
        );
      }
    });
  }

  async onModuleInit() {
    await this.jobs.createIndexes([{ key: { state: 1, nextAttemptAt: 1 } }, { key: { state: 1, leaseUntil: 1 } }, { key: { workspaceId: 1, postId: 1 } }, { key: { workspaceId: 1, state: 1, updatedAt: -1 } }]);
  }

  onApplicationBootstrap() {
    this.running = true;
    for (let i = 0; i < Number(process.env.PUBLISH_CONCURRENCY || 4); i++) this.workers.push(this.loop());
  }

  async onApplicationShutdown() { this.running = false; await Promise.allSettled(this.workers); }

  private async loop() {
    while (this.running) {
      const now = new Date();
      let job: Job | null = null;
      try {
        job = await this.jobs.findOneAndUpdate(
          { $or: [{ state: 'queued', nextAttemptAt: { $lte: now } }, { state: 'running', leaseUntil: { $lt: now } }] },
          { $set: { state: 'running', leaseUntil: new Date(now.getTime() + 60_000), updatedAt: now }, $inc: { attempts: 1 } },
          { sort: { nextAttemptAt: 1 }, returnDocument: 'after' }
        );
      } catch (e) { logger().warn({ err: e }, 'job claim failed'); }
      if (!job) { await new Promise((r) => setTimeout(r, 300 + Math.random() * 200)); continue; }
      await runWithContext({ correlationId: `pub-${job._id}`, workspaceId: job.workspaceId }, () => this.run(job!));
    }
  }

  private async run(job: Job) {
    try {
      // The job id is the idempotency key end to end: if we crash after the network accepted the post,
      // the retry finds the existing post instead of creating a second one.
      const res = await this.http.call<{ platformPostId: string; url: string; duplicate: boolean }>('channels', 'POST', `/internal/channels/${job.accountId}/publish`,
        { workspaceId: job.workspaceId, externalRef: job._id, caption: job.payload.caption, title: job.payload.title, media: job.payload.media },
        { idempotencyKey: job._id.replace(/[^A-Za-z0-9_-]/g, '-'), timeoutMs: 20_000, retries: 0 });
      await this.finish(job, 'published', { platformPostId: res.platformPostId, url: res.url });
    } catch (e: any) {
      // "request_in_progress" means an earlier attempt of this same job is still running at the network; retry later, never fail it.
      const transient = e instanceof UpstreamError ? e.status >= 500 || e.body?.transient === true || e.body?.code === 'request_in_progress' : !(e instanceof AppError && e.status < 500);
      const message = String(e?.message || e).slice(0, 300);
      if (transient && job.attempts < MAX_ATTEMPTS) {
        logger().warn({ job: job._id, attempts: job.attempts, err: message }, 'publish failed; will retry');
        await this.jobs.updateOne({ _id: job._id, state: 'running' }, { $set: { state: 'queued', lastError: message, errorKind: 'transient', nextAttemptAt: new Date(Date.now() + backoffMs(job.attempts, 2000, 5 * 60_000)), updatedAt: new Date() }, $unset: { leaseUntil: '' } });
      } else {
        await this.finish(job, 'failed', { lastError: message, errorKind: transient ? 'transient' : 'permanent' });
      }
    }
  }

  private async finish(job: Job, state: 'published' | 'failed' | 'cancelled', extra: Partial<Job>) {
    await this.mongo.withTransaction(async (session) => {
      const r = await this.jobs.updateOne({ _id: job._id, state: { $in: ['running', 'queued'] } }, { $set: { ...extra, state, finishedAt: new Date(), updatedAt: new Date() }, $unset: { leaseUntil: '' } }, { session });
      if (!r.modifiedCount) return; // someone else finished or cancelled it
      const at = new Date().toISOString();
      await this.outbox.add<ChannelResultPayload>(session, 'post.channel-result', job.workspaceId, { postId: job.postId, channel: job.channel, state, platformPostId: extra.platformPostId, error: extra.lastError, at, attempts: job.attempts });
      if (state === 'published') {
        await this.outbox.add<PostPublishedPayload & { url?: string }>(session, 'post.published', job.workspaceId, {
          postId: job.postId, title: job.payload.title, category: job.payload.category, channel: job.channel, accountId: job.accountId, platformPostId: extra.platformPostId!, publishedAt: at, url: extra.url
        });
      }
    });
  }

  list(wsId: string, postId?: string, state?: string) {
    return this.jobs.find({ workspaceId: wsId, ...(postId ? { postId } : {}), ...(state ? { state: state as JobState } : {}) }, { projection: { payload: 0 } }).sort({ updatedAt: -1 }).limit(200).toArray();
  }

  async retry(wsId: string, id: string) {
    const r = await this.jobs.findOneAndUpdate({ _id: id, workspaceId: wsId, state: 'failed' }, { $set: { state: 'queued', attempts: 0, nextAttemptAt: new Date(), updatedAt: new Date() }, $unset: { lastError: '', errorKind: '' } }, { returnDocument: 'after', projection: { payload: 0 } });
    if (!r) throw new AppError(409, 'invalid_state', 'Only failed jobs can be retried.');
    return r;
  }

  async cancel(wsId: string, id: string) {
    const job = await this.jobs.findOne({ _id: id, workspaceId: wsId });
    if (!job) throw NotFound('Publishing job');
    if (job.state !== 'queued') throw new AppError(409, 'invalid_state', 'Only queued jobs can be cancelled.');
    await this.finish(job, 'cancelled', {});
    return { id, state: 'cancelled' };
  }
}

@ApiTags('publishing')
@ApiBearerAuth()
@ApiSecurity('workspace')
@Controller('publishing')
class PublishingController {
  constructor(private readonly svc: PublishingService) {}

  @WorkspaceScoped() @Get('jobs')
  list(@WorkspaceId() ws: string, @Query('postId') postId?: string, @Query('state') state?: string) { return this.svc.list(ws, postId, state); }

  @RequirePermission('content.write') @Post('jobs/:id/retry') @HttpCode(200)
  retry(@WorkspaceId() ws: string, @Param('id') id: string) { return this.svc.retry(ws, id); }

  @RequirePermission('content.write') @Post('jobs/:id/cancel') @HttpCode(200)
  cancel(@WorkspaceId() ws: string, @Param('id') id: string) { return this.svc.cancel(ws, id); }
}

@Module({ imports: [CommonModule.forRoot(cfg, 'publishing')], controllers: [PublishingController], providers: [PublishingService] })
class PublishingModule {}

bootstrapService(PublishingModule, cfg, 'Publishing Service').catch((e) => { console.error(e); process.exit(1); });
