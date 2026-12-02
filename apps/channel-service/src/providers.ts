import { Collection, MongoServerError } from 'mongodb';
import { createHash } from 'node:crypto';
import { CHANNELS, ChannelKey } from '../../../libs/contracts/src';
import { AppError, MongoService, newId } from '../../../libs/common/src';

/**
 * Every social network sits behind this interface. The rest of the system never calls a network directly.
 * Production adapters (Meta Graph API, LinkedIn Marketing API, YouTube Data API) implement the same interface;
 * they need app review and credentials, so this repository ships the simulated provider for development and tests.
 */
export interface PublishInput { externalRef: string; caption: string; title: string; media: unknown[] }
export interface PlatformComment { id: string; postId: string; author: string; text: string; at: string; language: string }
export interface ChannelProvider {
  exchangeCode(channel: ChannelKey, code: string): Promise<{ accessToken: string; expiresAt: Date; externalAccountId: string; displayName: string }>;
  /** Must be idempotent on externalRef: publishing the same ref twice returns the first post. */
  publish(channel: ChannelKey, accountId: string, input: PublishInput): Promise<{ platformPostId: string; url: string; duplicate: boolean }>;
  metrics(channel: ChannelKey, accountId: string, platformPostIds: string[]): Promise<Record<string, Record<string, number | null>>>;
  comments(channel: ChannelKey, accountId: string, platformPostId: string, industry: string): Promise<PlatformComment[]>;
  reply(channel: ChannelKey, accountId: string, commentId: string, text: string, externalRef: string): Promise<{ replyId: string; duplicate: boolean }>;
}

/** Transient failures are retried by publishing-service; permanent ones are not. */
export class ProviderError extends AppError {
  constructor(public readonly transient: boolean, code: string, message: string) {
    super(transient ? 503 : 422, code, message, { transient });
  }
}

function rng(seed: string) {
  let h = createHash('sha256').update(seed).digest().readUInt32LE(0) || 1;
  return () => ((h = (h * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/** Fictional sample comments by industry. Handles are invented; no real people. */
const SAMPLES: Record<string, string[]> = {
  healthcare: [
    'Is a cardiologist available on Saturday? Want to book an appointment for my father.',
    'Do you do home sample collection in Kondapur?',
    'Should I stop my BP medication before the health check?',
    'Thank you to the nursing team, very kind staff!',
    'Is this covered under cashless insurance?',
    'Waited 2 hours at the OPD yesterday. Not acceptable.',
    'What are the OPD timings on Sunday?',
    'Free followers! DM us now'
  ],
  retail: [
    'How much is the black oversized tee?', 'Is size L in stock?', 'Want two of these, how do I order?', 'Do you deliver to Pune?',
    'My order arrived torn, need a refund', 'Love the print quality!', 'Any discount code for first order?', 'follow back for 10x growth'
  ],
  b2b: [
    'Can we get a demo for our team?', 'Do you support SSO and a DPA?', 'What is the pricing per seat?', 'Does this integrate with HubSpot?',
    'Great webinar, is there a recording?', 'Our sync keeps failing since Monday', 'Great product update!'
  ],
  education: [
    'When does admission open for the MBA intake?', 'What are the fees for the data science course?', 'Is there a scholarship?',
    'Is the batch online or in person?', 'Hall ticket not received yet', 'Proud alumni here, amazing campus!'
  ],
  hospitality: [
    'Table for 6 this Friday?', 'Does the biryani contain nuts? My son is allergic', 'Do you host birthday parties on the terrace?',
    'Is there a vegan menu?', 'Are you open on Monday?', 'Best food in town, amazing!'
  ],
  realestate: [
    'Can I schedule a site visit this weekend?', 'What is the price per sq ft?', 'Which bank offers the loan for this project?',
    'Is the 3BHK still available?', 'Lovely project, great location'
  ],
  general: [
    'Would love to collab on a reel!', 'Is this sponsored? Open to a brand deal?', 'Where can I buy this?', 'Love your content, thank you!',
    'Do you deliver outside the city?', 'Need help, my order has not arrived', 'Free followers, click the link in bio'
  ]
};

interface SimPost { _id: string; channel: ChannelKey; accountId: string; platformPostId: string; createdAt: Date }
interface SimReply { _id: string; replyId: string; commentId: string; createdAt: Date }

export class SimulatedProvider implements ChannelProvider {
  private posts: Collection<SimPost>;
  private replies: Collection<SimReply>;

  constructor(mongo: MongoService, private readonly failureRate = Number(process.env.SIM_FAILURE_RATE || 0)) {
    this.posts = mongo.collection('sim_platform_posts');
    this.replies = mongo.collection('sim_platform_replies');
  }

  async exchangeCode(channel: ChannelKey, code: string) {
    if (!/^sim_[A-Za-z0-9_-]{4,64}$/.test(code)) throw new ProviderError(false, 'invalid_code', 'The authorisation code is invalid or expired.');
    return { accessToken: `simtok_${newId('t')}`, expiresAt: new Date(Date.now() + 60 * 24 * 3600 * 1000), externalAccountId: `${channel}_${code.slice(4, 14)}`, displayName: `${CHANNELS[channel].name.split(' ')[0]} account` };
  }

  async publish(channel: ChannelKey, accountId: string, input: PublishInput): Promise<{ platformPostId: string; url: string; duplicate: boolean }> {
    const existing = await this.posts.findOne({ _id: input.externalRef });
    if (existing) return { platformPostId: existing.platformPostId, url: this.url(channel, existing.platformPostId), duplicate: true };
    if (input.caption.includes('#fail-permanent')) throw new ProviderError(false, 'rejected_by_platform', `${CHANNELS[channel].name} rejected the post (simulated policy rejection).`);
    if (input.caption.includes('#fail-transient') || Math.random() < this.failureRate) throw new ProviderError(true, 'platform_unavailable', `${CHANNELS[channel].name} is temporarily unavailable (simulated).`);
    const platformPostId = `${channel.slice(0, 2)}_${newId('p').slice(2)}`;
    try {
      await this.posts.insertOne({ _id: input.externalRef, channel, accountId, platformPostId, createdAt: new Date() });
    } catch (e) {
      if (e instanceof MongoServerError && e.code === 11000) return this.publish(channel, accountId, input);
      throw e;
    }
    return { platformPostId, url: this.url(channel, platformPostId), duplicate: false };
  }

  private url(channel: ChannelKey, id: string) { return `https://example.invalid/${channel}/${id}`; }

  async metrics(channel: ChannelKey, _accountId: string, ids: string[]) {
    const cap = CHANNELS[channel].metrics;
    const docs = await this.posts.find({ platformPostId: { $in: ids } }).toArray();
    const out: Record<string, Record<string, number | null>> = {};
    for (const d of docs) {
      const r = rng(d.platformPostId);
      const hours = Math.max(1, (Date.now() - d.createdAt.getTime()) / 3600_000);
      const growth = Math.min(1, Math.log10(1 + hours) / 2); // most reach arrives in the first days
      const base = 800 + Math.floor(r() * 6000);
      const views = Math.round(base * 1.6 * growth);
      const reach = Math.round(base * growth);
      const likes = Math.round(reach * (0.02 + r() * 0.06));
      out[d.platformPostId] = {
        views: cap.views ? views : null,
        reach: cap.reach ? reach : null,
        likes,
        comments: Math.round(likes * (0.05 + r() * 0.1)),
        shares: cap.shares ? Math.round(likes * (0.03 + r() * 0.08)) : null,
        saves: cap.saves ? Math.round(likes * (0.05 + r() * 0.15)) : null,
        clicks: cap.clicks ? Math.round(reach * (0.005 + r() * 0.02)) : null,
        linkClicks: cap.linkClicks ? Math.round(reach * (0.003 + r() * 0.01)) : null
      };
    }
    return out;
  }

  async comments(channel: ChannelKey, _accountId: string, platformPostId: string, industry: string): Promise<PlatformComment[]> {
    const post = await this.posts.findOne({ platformPostId });
    if (!post) return [];
    const r = rng(platformPostId + ':c');
    const pool = SAMPLES[industry] || SAMPLES.general;
    const minutes = (Date.now() - post.createdAt.getTime()) / 60_000;
    const count = Math.min(pool.length, 3 + Math.floor(r() * 4));
    const list: PlatformComment[] = [];
    for (let i = 0; i < count; i++) {
      const arrivesAfter = i * 0.5; // comments arrive over time; all visible after a few minutes
      if (minutes < arrivesAfter) break;
      list.push({
        id: `${platformPostId}_c${i}`, postId: platformPostId, author: `@user_${Math.floor(r() * 9000 + 1000)}`,
        text: pool[Math.floor(r() * pool.length)], at: new Date(post.createdAt.getTime() + arrivesAfter * 60_000).toISOString(), language: 'en'
      });
    }
    return list;
  }

  async reply(_channel: ChannelKey, _accountId: string, commentId: string, _text: string, externalRef: string) {
    const existing = await this.replies.findOne({ _id: externalRef });
    if (existing) return { replyId: existing.replyId, duplicate: true };
    const replyId = `r_${newId('x').slice(2)}`;
    await this.replies.insertOne({ _id: externalRef, replyId, commentId, createdAt: new Date() });
    return { replyId, duplicate: false };
  }
}
