import 'reflect-metadata';
import { Controller, Get, HttpCode, Inject, Injectable, Module, OnApplicationBootstrap, OnApplicationShutdown, OnModuleInit, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Collection } from 'mongodb';
import { ChannelKey, CHANNELS, getPack, PostPublishedPayload, WorkspaceCreatedPayload } from '../../../libs/contracts/src';
import {
  bootstrapService, CommonModule, EventConsumer, InternalHttp, loadConfig, logger, MONGO, MongoService, RequirePermission, runWithContext, WorkspaceId, WorkspaceScoped
} from '../../../libs/common/src';

const cfg = loadConfig('analytics');
const METRICS = ['views', 'reach', 'likes', 'comments', 'shares', 'saves', 'clicks', 'linkClicks'] as const;
type Metrics = Partial<Record<(typeof METRICS)[number], number | null>>;
const MIN_POSTS = 5;

interface WorkspaceRm { _id: string; timezone: string; currency: string; industry: string }
interface PostMetrics { _id: string; workspaceId: string; postId: string; title: string; category: string; channel: ChannelKey; accountId: string; platformPostId: string; publishedAt: Date; metrics: Metrics; updatedAt?: Date }
interface ReplyStat { _id: string; workspaceId: string; lead: boolean; responseMinutes: number; at: Date }

/** Engagement = interactions the channel actually reports. Rate uses reach, or views where reach is not provided (YouTube). */
export function engagementOf(m: Metrics) {
  const interactions = ['likes', 'comments', 'shares', 'saves'].reduce((s, k) => s + ((m as any)[k] ?? 0), 0);
  const denom = m.reach ?? m.views ?? 0;
  return { interactions, rate: denom > 0 ? interactions / denom : null };
}

const confidence = (n: number) => (n >= 30 ? 'high' : n >= 12 ? 'medium' : 'low');
const pct = (x: number) => Math.round(x * 1000) / 10;

@Injectable()
class AnalyticsService implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private workspaces: Collection<WorkspaceRm>;
  private posts: Collection<PostMetrics>;
  private snapshots: Collection<{ postKey: string; workspaceId: string; at: Date; metrics: Metrics }>;
  private replies: Collection<ReplyStat>;
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(@Inject(MONGO) mongo: MongoService, private readonly http: InternalHttp, consumer: EventConsumer) {
    this.workspaces = mongo.collection('workspace_rm');
    this.posts = mongo.collection('post_metrics');
    this.snapshots = mongo.collection('metric_snapshots');
    this.replies = mongo.collection('reply_stats');
    const upsertWs = async (p: WorkspaceCreatedPayload, _e: unknown, session: any) => {
      await this.workspaces.updateOne({ _id: p.workspaceId }, { $set: { timezone: p.timezone, currency: p.currency, industry: p.industry } }, { upsert: true, session });
    };
    consumer.on('workspace.created', upsertWs);
    consumer.on('workspace.updated', upsertWs);
    consumer.on<PostPublishedPayload>('post.published', async (p, e, session) => {
      await this.posts.updateOne({ _id: `${p.postId}:${p.channel}` }, { $setOnInsert: { workspaceId: e.workspaceId!, postId: p.postId, title: p.title, category: p.category || 'Uncategorised', channel: p.channel, accountId: p.accountId, platformPostId: p.platformPostId, publishedAt: new Date(p.publishedAt), metrics: {} } }, { upsert: true, session });
    });
    consumer.on<{ commentId: string; lead: boolean; responseMinutes: number }>('comment.reply-sent', async (p, e, session) => {
      await this.replies.updateOne({ _id: p.commentId }, { $setOnInsert: { workspaceId: e.workspaceId!, lead: p.lead, responseMinutes: p.responseMinutes, at: new Date(e.occurredAt) } }, { upsert: true, session });
    });
  }

  async onModuleInit() {
    await this.posts.createIndex({ workspaceId: 1, publishedAt: -1 });
    await this.snapshots.createIndex({ at: 1 }, { expireAfterSeconds: 90 * 86_400 });
    await this.snapshots.createIndex({ postKey: 1, at: -1 });
    await this.replies.createIndex({ workspaceId: 1, at: -1 });
  }

  onApplicationBootstrap() { this.timer = setInterval(() => void this.refresh(), Number(process.env.METRICS_INTERVAL_MS || 60_000)); }
  onApplicationShutdown() { clearInterval(this.timer); }

  /** Polls metrics per channel account in batches. A failing account is skipped and retried on the next pass. */
  async refresh(wsId?: string) {
    if (this.busy) return { updated: 0, errors: 0 };
    this.busy = true;
    let updated = 0, errors = 0;
    try {
      const recent = await this.posts.find({ publishedAt: { $gt: new Date(Date.now() - 30 * 86_400_000) }, ...(wsId ? { workspaceId: wsId } : {}) }).limit(2000).toArray();
      const byAccount = new Map<string, PostMetrics[]>();
      for (const p of recent) byAccount.set(`${p.workspaceId}|${p.accountId}`, [...(byAccount.get(`${p.workspaceId}|${p.accountId}`) || []), p]);
      for (const [key, list] of byAccount) {
        const [ws, acc] = key.split('|');
        try {
          await runWithContext({ correlationId: `metrics-${acc}`, workspaceId: ws }, async () => {
            const data = await this.http.call<Record<string, Metrics>>('channels', 'GET', `/internal/channels/${acc}/metrics?workspaceId=${ws}&ids=${list.map((p) => encodeURIComponent(p.platformPostId)).join(',')}`);
            for (const p of list) {
              const m = data[p.platformPostId];
              if (!m) continue;
              await this.posts.updateOne({ _id: p._id }, { $set: { metrics: m, updatedAt: new Date() } });
              await this.snapshots.insertOne({ postKey: p._id, workspaceId: ws, at: new Date(), metrics: m });
              updated++;
            }
          });
        } catch (e: any) { errors++; logger().warn({ account: acc, err: e?.message }, 'metrics refresh failed'); }
      }
    } finally { this.busy = false; }
    return { updated, errors };
  }

  private async window(wsId: string, days: number) {
    return this.posts.find({ workspaceId: wsId, publishedAt: { $gt: new Date(Date.now() - days * 86_400_000) } }).toArray();
  }

  async overview(wsId: string, days: number) {
    const ws = await this.workspaces.findOne({ _id: wsId });
    const posts = await this.window(wsId, days);
    const totals: Record<string, number | null> = Object.fromEntries(METRICS.map((k) => [k, null]));
    const byChannel: Record<string, any> = {};
    for (const p of posts) {
      const ch = (byChannel[p.channel] ||= { channel: p.channel, name: CHANNELS[p.channel].name, posts: 0, ...Object.fromEntries(METRICS.map((k) => [k, null])), notProvided: METRICS.filter((k) => !(CHANNELS[p.channel].metrics as any)[k]) });
      ch.posts++;
      for (const k of METRICS) {
        const v = p.metrics?.[k];
        // null means "not provided by this channel" and is never counted as zero.
        if (v === null || v === undefined) continue;
        totals[k] = (totals[k] ?? 0) + v;
        ch[k] = (ch[k] ?? 0) + v;
      }
    }
    for (const ch of Object.values(byChannel)) { const e = engagementOf(ch); ch.engagement = e.interactions; ch.engagementRate = e.rate === null ? null : pct(e.rate); }
    const e = engagementOf(totals as Metrics);
    const replies = await this.replies.find({ workspaceId: wsId, at: { $gt: new Date(Date.now() - days * 86_400_000) } }).toArray();
    const sorted = replies.map((r) => r.responseMinutes).sort((a, b) => a - b);
    return {
      days, timezone: ws?.timezone, currency: ws?.currency, leadLabel: getPack(ws?.industry || 'general').leadLabel, posts: posts.length,
      totals: { ...totals, engagement: e.interactions, engagementRate: e.rate === null ? null : pct(e.rate) },
      replies: { count: replies.length, leadReplies: replies.filter((r) => r.lead).length, medianResponseMinutes: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null },
      byChannel: Object.values(byChannel)
    };
  }

  async topPosts(wsId: string, days: number) {
    const posts = await this.window(wsId, days);
    return posts.map((p) => { const e = engagementOf(p.metrics || {}); return { postId: p.postId, title: p.title, channel: p.channel, category: p.category, publishedAt: p.publishedAt, metrics: p.metrics, engagement: e.interactions, engagementRate: e.rate === null ? null : pct(e.rate) }; })
      .sort((a, b) => (b.engagementRate ?? -1) - (a.engagementRate ?? -1)).slice(0, 50);
  }

  private slot(d: Date, tz: string) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(d);
    return { day: parts.find((x) => x.type === 'weekday')!.value, hour: Number(parts.find((x) => x.type === 'hour')!.value) };
  }

  async heatmap(wsId: string, days: number) {
    const ws = await this.workspaces.findOne({ _id: wsId });
    const tz = ws?.timezone || 'UTC';
    const cells = new Map<string, { day: string; hour: number; n: number; sum: number }>();
    for (const p of await this.window(wsId, days)) {
      const r = engagementOf(p.metrics || {}).rate;
      if (r === null) continue;
      const s = this.slot(p.publishedAt, tz);
      const c = cells.get(`${s.day}-${s.hour}`) || { ...s, n: 0, sum: 0 };
      c.n++; c.sum += r; cells.set(`${s.day}-${s.hour}`, c);
    }
    return { timezone: tz, cells: [...cells.values()].map((c) => ({ day: c.day, hour: c.hour, posts: c.n, avgEngagementRate: pct(c.sum / c.n) })) };
  }

  /** Recommendations always show their evidence (sample size, baseline, lift) and are withheld until there is enough data. */
  async recommendations(wsId: string, days: number) {
    const ws = await this.workspaces.findOne({ _id: wsId });
    const rated = (await this.window(wsId, days)).map((p) => ({ p, r: engagementOf(p.metrics || {}).rate })).filter((x) => x.r !== null) as { p: PostMetrics; r: number }[];
    if (rated.length < MIN_POSTS) return { status: 'insufficient_data', have: rated.length, needed: MIN_POSTS, message: `Recommendations appear after ${MIN_POSTS} published posts with metrics (you have ${rated.length}).`, items: [] };
    const baseline = rated.reduce((s, x) => s + x.r, 0) / rated.length;
    const best = (key: (x: { p: PostMetrics; r: number }) => string) => {
      const g = new Map<string, number[]>();
      for (const x of rated) g.set(key(x), [...(g.get(key(x)) || []), x.r]);
      return [...g].filter(([, v]) => v.length >= 2).map(([k, v]) => ({ k, n: v.length, avg: v.reduce((a, b) => a + b, 0) / v.length })).sort((a, b) => b.avg - a.avg)[0];
    };
    const tz = ws?.timezone || 'UTC';
    const items = [];
    const bands = (h: number) => (h < 6 ? 'Night (0–6)' : h < 12 ? 'Morning (6–12)' : h < 17 ? 'Afternoon (12–17)' : 'Evening (17–24)');
    for (const [kind, fn, phrase] of [
      ['best_time', (x: any) => bands(this.slot(x.p.publishedAt, tz).hour), (k: string) => `Post in the ${k.toLowerCase()} (${tz})`],
      ['best_category', (x: any) => x.p.category, (k: string) => `Make more "${k}" posts`],
      ['best_channel', (x: any) => CHANNELS[x.p.channel as ChannelKey].name, (k: string) => `Prioritise ${k}`]
    ] as const) {
      const b = best(fn);
      if (!b || b.avg <= baseline) continue;
      items.push({
        kind, title: phrase(b.k), detail: `${b.k} posts averaged ${pct(b.avg)}% engagement rate vs ${pct(baseline)}% across all posts.`,
        evidence: { sampleSize: b.n, totalPosts: rated.length, metric: 'engagementRate', value: pct(b.avg), baseline: pct(baseline), liftPercent: Math.round(((b.avg - baseline) / baseline) * 100), periodDays: days },
        confidence: confidence(b.n)
      });
    }
    return { status: 'ok', items };
  }
}

@ApiTags('analytics')
@ApiBearerAuth()
@ApiSecurity('workspace')
@Controller('analytics')
class AnalyticsController {
  constructor(private readonly svc: AnalyticsService) {}
  private days(d?: string) { return Math.min(Math.max(Number(d) || 30, 1), 90); }

  @WorkspaceScoped() @Get('overview') overview(@WorkspaceId() ws: string, @Query('days') d?: string) { return this.svc.overview(ws, this.days(d)); }
  @WorkspaceScoped() @Get('posts') posts(@WorkspaceId() ws: string, @Query('days') d?: string) { return this.svc.topPosts(ws, this.days(d)); }
  @WorkspaceScoped() @Get('heatmap') heatmap(@WorkspaceId() ws: string, @Query('days') d?: string) { return this.svc.heatmap(ws, this.days(d)); }
  @WorkspaceScoped() @Get('recommendations') recs(@WorkspaceId() ws: string, @Query('days') d?: string) { return this.svc.recommendations(ws, this.days(d)); }
  @RequirePermission('content.write') @Post('refresh') @HttpCode(200) refresh(@WorkspaceId() ws: string) { return this.svc.refresh(ws); }
}

@Module({ imports: [CommonModule.forRoot(cfg, 'analytics')], controllers: [AnalyticsController], providers: [AnalyticsService] })
class AnalyticsModule {}

bootstrapService(AnalyticsModule, cfg, 'Analytics Service').catch((e) => { console.error(e); process.exit(1); });
