import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { Collection } from 'mongodb';
import { CHANNELS, ChannelKey, LATER_CHANNELS, MVP_CHANNELS, WorkspaceCreatedPayload } from '../../../libs/contracts/src';
import {
  AppConfig, AppError, BadRequest, breaker, CONFIG, Conflict, currentContext, decrypt, encrypt, EventConsumer, MONGO, MongoService, newId, NotFound,
  OutboxWriter, randomToken, sha256, TenantDoc, TenantRepository
} from '../../../libs/common/src';
import { ChannelProvider, ProviderError, PublishInput, SimulatedProvider } from './providers';
import { instagramConfig, instagramGraphBase, InstagramOAuth, SIM_ACCOUNTS } from './instagram-oauth';
import { InstagramPublisher } from './instagram-publisher';
import { isSocial, SocialOAuth } from './social-oauth';
import { MediaFetch, SocialPublisher } from './social-publisher';

export interface ChannelAccount extends TenantDoc {
  channel: ChannelKey; externalAccountId: string; displayName: string; status: 'connected' | 'expired' | 'disconnected';
  tokenCipher: string; tokenExpiresAt: Date; connectedBy: string;
}
interface OAuthState { _id: string; workspaceId: string; userId: string; channel: ChannelKey; expiresAt: Date }
interface WorkspaceRm { _id: string; industry: string }
interface SimConsent { _id: string; stateHash: string; username: string; displayName: string; expiresAt: Date }

@Injectable()
export class ChannelService implements OnModuleInit {
  readonly accounts: TenantRepository<ChannelAccount>;
  private states: Collection<OAuthState>;
  private workspaces: Collection<WorkspaceRm>;
  private provider: ChannelProvider;
  private consents: Collection<SimConsent>;
  private instagram = new InstagramOAuth(instagramConfig());
  private igPublisher: InstagramPublisher;
  private social = new SocialOAuth();
  private socialPublisher: SocialPublisher;

  constructor(@Inject(MONGO) private readonly mongo: MongoService, @Inject(CONFIG) private readonly cfg: AppConfig, private readonly outbox: OutboxWriter, consumer: EventConsumer) {
    this.accounts = new TenantRepository<ChannelAccount>(mongo, 'channel_accounts', 'Channel account');
    this.states = mongo.collection('oauth_states');
    this.workspaces = mongo.collection('workspace_rm');
    this.consents = mongo.collection('sim_consents');
    this.igPublisher = new InstagramPublisher(mongo, instagramGraphBase(instagramConfig()));
    this.provider = new SimulatedProvider(mongo);
    const publishLog = mongo.collection<{ _id: string; platformPostId: string; url: string; at: Date }>('social_publish_log');
    // Image bytes come straight from the content service, so Facebook and LinkedIn uploads do not need a public address.
    const media: MediaFetch = async (id) => {
      const res = await fetch(`${cfg.serviceUrls.content}/media/files/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`media ${res.status}`);
      return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'image/jpeg' };
    };
    this.socialPublisher = new SocialPublisher({
      get: async (ref) => { const d = await publishLog.findOne({ _id: ref }); return d ? { platformPostId: d.platformPostId, url: d.url } : null; },
      put: async (ref, r) => { await publishLog.updateOne({ _id: ref }, { $set: { ...r, at: new Date() } }, { upsert: true }); }
    }, media);
    consumer.on<WorkspaceCreatedPayload>('workspace.created', async (p, _e, session) => {
      await this.workspaces.updateOne({ _id: p.workspaceId }, { $set: { industry: p.industry } }, { upsert: true, session });
    });
  }

  async onModuleInit() {
    await this.accounts.ensureIndexes([{ key: { workspaceId: 1, channel: 1, status: 1 } }]);
    await this.states.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await this.consents.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }

  capabilities() {
    return { mvp: MVP_CHANNELS.map((k) => CHANNELS[k]), later: LATER_CHANNELS };
  }

  async list(wsId: string) {
    const docs = await this.accounts.find(wsId, { status: { $ne: 'disconnected' } }, { sort: { createdAt: 1 } });
    return docs.map(({ tokenCipher, ...rest }) => ({ ...rest, tokenExpiresInDays: Math.max(0, Math.round((rest.tokenExpiresAt.getTime() - Date.now()) / 86_400_000)) }));
  }

  /** Step 1 of OAuth: a single-use, short-lived state value bound to this workspace and user prevents CSRF on the callback. */
  async startConnect(wsId: string, userId: string, channel: ChannelKey) {
    if (!MVP_CHANNELS.includes(channel)) throw BadRequest('channel_not_available', 'This channel is not available in the MVP.');
    const state = randomToken(24);
    await this.states.insertOne({ _id: sha256(state), workspaceId: wsId, userId, channel, expiresAt: new Date(Date.now() + 10 * 60_000) });
    // Interactive for every channel: the browser goes to the network's sign-in and permission screen, then back to /oauth/callback.
    if (channel === 'instagram' && this.instagram.enabled) return { channel, state, authorizeUrl: this.instagram.authorizeUrl(state), simulated: false, interactive: true };
    if (isSocial(channel) && this.social.enabled(channel)) return { channel, state, authorizeUrl: this.social.authorizeUrl(channel, state), simulated: false, interactive: true };
    return { channel, state, authorizeUrl: `${this.uiOrigin()}/oauth/consent/${channel}?state=${encodeURIComponent(state)}`, simulated: true, interactive: true };
  }

  private uiOrigin() { return (process.env.UI_ORIGIN || 'http://localhost:4900').replace(/\/$/, ''); }

  /**
   * Simulated Instagram sign-in + permission screen (only when no Meta app is configured).
   * Validates demo credentials, then issues a single-use code bound to the OAuth state, as the real redirect would.
   */
  async simulateConsent(wsId: string, userId: string, channel: string, state: string, username: string, password: string, allow: boolean) {
    if ((channel === 'instagram' && this.instagram.enabled) || this.social.enabled(channel)) throw BadRequest('simulation_disabled', `A real ${channel} app is configured; the simulated consent screen is disabled.`);
    const st = await this.states.findOne({ _id: sha256(state) });
    if (!st || st.workspaceId !== wsId || st.userId !== userId || st.channel !== channel || st.expiresAt < new Date()) throw new AppError(400, 'invalid_state', 'This connection attempt expired. Start again.');
    const acct = (SIM_ACCOUNTS[st.channel] || []).find((a) => a.username === username.trim().toLowerCase());
    if (!acct || acct.password !== password) throw new AppError(401, 'invalid_login', `Incorrect username or password for this demo ${CHANNELS[st.channel].name.split(' ')[0]} account.`);
    if (!allow) return { denied: true };
    const code = `sim_${randomToken(16).replace(/[^A-Za-z0-9]/g, 'x')}`;
    await this.consents.insertOne({ _id: sha256(code), stateHash: sha256(state), username: acct.username, displayName: acct.displayName, expiresAt: new Date(Date.now() + 5 * 60_000) });
    return { code, username: acct.username, displayName: acct.displayName };
  }

  private async exchange(st: OAuthState, state: string, code: string) {
    if (st.channel === 'instagram' && this.instagram.enabled) return this.instagram.exchangeCode(code);
    if (isSocial(st.channel) && this.social.enabled(st.channel)) return this.social.exchangeCode(st.channel, code);
    if (code.startsWith('sim_')) {
      const c = await this.consents.findOneAndDelete({ _id: sha256(code), stateHash: sha256(state) });
      if (c && c.expiresAt > new Date()) {
        return { accessToken: `simtok_${newId('t')}`, expiresAt: new Date(Date.now() + 60 * 24 * 3600 * 1000), externalAccountId: `${st.channel}_${c.username}`, displayName: c.displayName };
      }
    }
    return this.provider.exchangeCode(st.channel, code);
  }

  /** Step 2: exchange the code, encrypt the token at rest (bound to the account id) and emit channel.connected. */
  async completeConnect(wsId: string, userId: string, state: string, code: string) {
    const st = await this.states.findOneAndDelete({ _id: sha256(state) });
    if (!st || st.workspaceId !== wsId || st.userId !== userId || st.expiresAt < new Date()) throw new AppError(400, 'invalid_state', 'This connection attempt expired. Start again.');
    const grant = await this.exchange(st, state, code);
    return this.mongo.withTransaction(async (session) => {
      const existing = await this.accounts.findOne(wsId, { channel: st.channel, externalAccountId: grant.externalAccountId, status: { $ne: 'disconnected' } }, session);
      if (existing) throw Conflict('already_connected', 'This account is already connected.');
      const id = newId('acc');
      const acc = await this.accounts.insert(wsId, {
        _id: id, channel: st.channel, externalAccountId: grant.externalAccountId, displayName: grant.displayName, status: 'connected',
        tokenCipher: encrypt(grant.accessToken, this.cfg.encryptionKey, id), tokenExpiresAt: grant.expiresAt, connectedBy: userId
      } as any, session);
      await this.outbox.add(session, 'channel.connected', wsId, { accountId: id, channel: acc.channel, displayName: acc.displayName });
      await this.outbox.add(session, 'audit.recorded', wsId, { actorId: userId, actorName: currentContext()?.userName, action: 'channel.connected', target: CHANNELS[acc.channel].name });
      const { tokenCipher, ...safe } = acc;
      return safe;
    });
  }

  async disconnect(wsId: string, accountId: string) {
    await this.mongo.withTransaction(async (session) => {
      const acc = await this.accounts.update(wsId, accountId, undefined, { status: 'disconnected', tokenCipher: '' } as Partial<ChannelAccount>, session, {}, { status: { $ne: 'disconnected' } } as any);
      await this.outbox.add(session, 'channel.disconnected', wsId, { accountId, channel: acc.channel });
      await this.outbox.add(session, 'audit.recorded', wsId, { actorId: currentContext()?.userId || 'system', actorName: currentContext()?.userName, action: 'channel.disconnected', target: CHANNELS[acc.channel].name });
    });
  }

  // ----- Internal endpoints used by publishing, engagement and analytics. Tokens never leave this service. -----

  private async usable(wsId: string, accountId: string) {
    const acc = await this.accounts.get(wsId, accountId);
    if (acc.status !== 'connected') throw new ProviderError(false, 'account_disconnected', 'The channel account is disconnected. Reconnect it in Channels.');
    if (acc.tokenExpiresAt < new Date()) throw new ProviderError(false, 'token_expired', 'The channel connection expired. Reconnect it in Channels.');
    decrypt(acc.tokenCipher, this.cfg.encryptionKey, acc._id); // proves the token is intact; a real adapter passes it to the network
    return acc;
  }

  private guarded<T>(channel: ChannelKey, op: string, fn: () => Promise<T>): Promise<T> {
    // Separate breakers per network and operation: an Instagram outage must not block LinkedIn publishing.
    const b = breaker(`provider:${channel}:${op}`, (f: () => Promise<T>) => f(), { timeout: 15_000, errorFilter: (e: any) => e instanceof ProviderError && !e.transient });
    return b.fire(fn).catch((e: any) => {
      if (e?.code === 'EOPENBREAKER') throw new ProviderError(true, 'circuit_open', `${CHANNELS[channel].name} is failing right now; retrying later.`);
      if (e?.code === 'ETIMEDOUT') throw new ProviderError(true, 'provider_timeout', `${CHANNELS[channel].name} did not respond in time.`);
      throw e;
    });
  }

  async publish(wsId: string, accountId: string, input: PublishInput) {
    const acc = await this.usable(wsId, accountId);
    // A real connection (not a simulated token) publishes through that network's API; everything else uses the simulator.
    const token = decrypt(acc.tokenCipher, this.cfg.encryptionKey, acc._id);
    if (acc.channel === 'instagram' && !token.startsWith('simtok_')) {
      return this.guarded(acc.channel, 'publish', () => this.igPublisher.publish(acc.externalAccountId, token, input));
    }
    if (isSocial(acc.channel) && !token.startsWith('simtok_')) {
      const ch = acc.channel;
      return this.guarded(ch, 'publish', () => this.socialPublisher.publish(ch, acc.externalAccountId, token, input));
    }
    return this.guarded(acc.channel, 'publish', () => this.provider.publish(acc.channel, accountId, input));
  }

  async metrics(wsId: string, accountId: string, ids: string[]) {
    const acc = await this.usable(wsId, accountId);
    return this.guarded(acc.channel, 'metrics', () => this.provider.metrics(acc.channel, accountId, ids.slice(0, 100)));
  }

  async comments(wsId: string, accountId: string, platformPostId: string) {
    const acc = await this.usable(wsId, accountId);
    const ws = await this.workspaces.findOne({ _id: wsId });
    return this.guarded(acc.channel, 'comments', () => this.provider.comments(acc.channel, accountId, platformPostId, ws?.industry || 'general'));
  }

  async reply(wsId: string, accountId: string, commentId: string, text: string, ref: string) {
    if (!text.trim()) throw BadRequest('empty_reply', 'Reply text is empty.');
    const acc = await this.usable(wsId, accountId);
    return this.guarded(acc.channel, 'reply', () => this.provider.reply(acc.channel, accountId, commentId, text, ref));
  }

  async findAccount(wsId: string, accountId: string) {
    const a = await this.accounts.findOne(wsId, { _id: accountId });
    if (!a) throw NotFound('Channel account');
    return a;
  }
}
