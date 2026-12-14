import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { SocialOAuth, socialConfig } from '../apps/channel-service/src/social-oauth';
import { escapeLinkedIn, PublishRecord, SocialPublisher } from '../apps/channel-service/src/social-publisher';

/** A tiny stand-in for Facebook, LinkedIn and Google. Records each request so the tests can check what Marlytics sent. */
let srv: Server; let base: string;
const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
let linkedinPostStatus = 201;

beforeAll(async () => {
  srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('latin1');
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    const json = (o: unknown, status = 200, h: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
    const u = req.url!;
    if (u.startsWith('/fb/oauth/access_token')) return json({ access_token: u.includes('fb_exchange_token') ? 'FB_LONG' : 'FB_SHORT' });
    if (u.startsWith('/fb/me/accounts')) return json({ data: [{ id: 'PAGE1', name: 'Sanofi Dupixent Page', access_token: 'PAGE_TOKEN' }] });
    if (u.startsWith('/fb/PAGE1/photos')) return json({ id: 'PHOTO1', post_id: 'PAGE1_POST9' });
    if (u.startsWith('/fb/PAGE1/feed')) return json({ id: 'PAGE1_TEXT7' });
    if (u.startsWith('/li-token')) return json({ access_token: 'LI_TOKEN', expires_in: 5184000 });
    if (u.startsWith('/li/v2/userinfo')) return json({ sub: 'abc123', name: 'Meera Shah' });
    if (u.startsWith('/li/rest/images?action=initializeUpload')) return json({ value: { uploadUrl: `${base}/li-upload`, image: 'urn:li:image:IMG1' } });
    if (u.startsWith('/li-upload')) { res.writeHead(201); return res.end(); }
    if (u.startsWith('/li/rest/posts')) { res.writeHead(linkedinPostStatus, { 'x-restli-id': 'urn:li:share:555' }); return res.end(); }
    if (u.startsWith('/gg-token')) return json({ access_token: 'GG_ACCESS', refresh_token: 'GG_REFRESH', expires_in: 3599 });
    if (u.startsWith('/yt/channels')) return json({ items: u.includes('mine=true') ? [{ id: 'UC123', snippet: { title: 'Dupixent TV' } }] : [] });
    json({ error: { message: 'not found' } }, 404);
  }).listen(0);
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    UI_ORIGIN: 'https://app.example.test', FACEBOOK_APP_ID: 'fbid', FACEBOOK_APP_SECRET: 'fbsecret', FACEBOOK_GRAPH_BASE: `${base}/fb`,
    LINKEDIN_CLIENT_ID: 'liid', LINKEDIN_CLIENT_SECRET: 'lisecret', LINKEDIN_TOKEN_URL: `${base}/li-token`, LINKEDIN_API_BASE: `${base}/li`,
    YOUTUBE_CLIENT_ID: 'ytid', YOUTUBE_CLIENT_SECRET: 'ytsecret', GOOGLE_TOKEN_URL: `${base}/gg-token`, YOUTUBE_API_BASE: `${base}/yt`
  });
});
afterAll(() => new Promise<void>((r) => srv.close(() => r())));
beforeEach(() => { seen.length = 0; linkedinPostStatus = 201; });

const memoryLog = () => { const m = new Map<string, PublishRecord>(); return { m, log: { get: async (r: string) => m.get(r) || null, put: async (r: string, v: PublishRecord) => { m.set(r, v); } } }; };
const media = async () => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]), contentType: 'image/jpeg' });

describe('social sign-in', () => {
  it('stays off (simulated screens) until credentials are set', () => {
    const keep = { ...process.env };
    for (const k of ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET']) delete process.env[k];
    expect(new SocialOAuth().enabled('linkedin')).toBe(false);
    expect(socialConfig('linkedin')).toBeNull();
    Object.assign(process.env, keep);
    expect(new SocialOAuth().enabled('linkedin')).toBe(true);
    expect(new SocialOAuth().enabled('instagram')).toBe(false);
  });

  it('builds each network’s authorize URL with the state and the callback address', () => {
    const o = new SocialOAuth();
    const fb = new URL(o.authorizeUrl('facebook', 'STATE1')); expect(fb.hostname).toBe('www.facebook.com');
    expect(fb.searchParams.get('redirect_uri')).toBe('https://app.example.test/oauth/callback'); expect(fb.searchParams.get('state')).toBe('STATE1');
    expect(fb.searchParams.get('scope')).toContain('pages_manage_posts');
    const li = new URL(o.authorizeUrl('linkedin', 'STATE2')); expect(li.hostname).toBe('www.linkedin.com'); expect(li.searchParams.get('scope')).toContain('w_member_social');
    const yt = new URL(o.authorizeUrl('youtube', 'STATE3')); expect(yt.hostname).toBe('accounts.google.com');
    expect(yt.searchParams.get('access_type')).toBe('offline'); expect(yt.searchParams.get('scope')).toContain('youtube.upload');
  });

  it('Facebook: code -> long-lived token -> the granted Page and its Page token', async () => {
    const g = await new SocialOAuth().exchangeCode('facebook', 'CODE');
    expect(g).toMatchObject({ accessToken: 'PAGE_TOKEN', externalAccountId: 'PAGE1', displayName: 'Sanofi Dupixent Page' });
    expect(seen.some((r) => r.url.includes('fb_exchange_token'))).toBe(true);
    expect(seen.find((r) => r.url.startsWith('/fb/me/accounts'))!.headers.authorization).toBe('Bearer FB_LONG');
  });

  it('LinkedIn: code -> member profile and token expiry', async () => {
    const g = await new SocialOAuth().exchangeCode('linkedin', 'CODE');
    expect(g).toMatchObject({ accessToken: 'LI_TOKEN', externalAccountId: 'abc123', displayName: 'Meera Shah' });
    expect(g.expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 86_400_000);
    expect(seen.find((r) => r.url === '/li-token')!.body).toContain('client_secret=lisecret');
  });

  it('YouTube: keeps the refresh token and names the channel', async () => {
    const g = await new SocialOAuth().exchangeCode('youtube', 'CODE');
    expect(g).toMatchObject({ accessToken: 'rt:GG_REFRESH', externalAccountId: 'UC123', displayName: 'Dupixent TV' });
  });
});

describe('social publishing', () => {
  const input = (extra: Partial<{ media: unknown[]; caption: string }> = {}) => ({ externalRef: 'post1:facebook', caption: 'Hello world', title: 'T', media: [{ type: 'image', name: 'a.jpg', mediaId: 'med_abcdefghijklmnopqrstuv' }], ...extra });

  it('Facebook posts a photo to the Page and is idempotent per job', async () => {
    const { log } = memoryLog(); const p = new SocialPublisher(log, media);
    const a = await p.publish('facebook', 'PAGE1', 'PAGE_TOKEN', input());
    expect(a).toEqual({ platformPostId: 'PAGE1_POST9', url: 'https://www.facebook.com/PAGE1_POST9', duplicate: false });
    const req = seen.find((r) => r.url.startsWith('/fb/PAGE1/photos'))!;
    expect(req.headers.authorization).toBe('Bearer PAGE_TOKEN'); expect(req.headers['content-type']).toContain('multipart/form-data'); expect(req.body).toContain('Hello world');
    const n = seen.length;
    const b = await p.publish('facebook', 'PAGE1', 'PAGE_TOKEN', input());
    expect(b.duplicate).toBe(true); expect(b.platformPostId).toBe('PAGE1_POST9'); expect(seen.length).toBe(n); // no second network call
  });

  it('Facebook text-only post uses the feed', async () => {
    const r = await new SocialPublisher(memoryLog().log, media).publish('facebook', 'PAGE1', 'T', input({ media: [] }));
    expect(r.platformPostId).toBe('PAGE1_TEXT7'); expect(seen.some((s) => s.url.startsWith('/fb/PAGE1/feed'))).toBe(true);
  });

  it('LinkedIn uploads the image, then posts as the member', async () => {
    const r = await new SocialPublisher(memoryLog().log, media).publish('linkedin', 'abc123', 'LI_TOKEN', input({ caption: 'Launch (beta) #1' }));
    expect(r).toEqual({ platformPostId: 'urn:li:share:555', url: 'https://www.linkedin.com/feed/update/urn:li:share:555', duplicate: false });
    expect(seen.map((s) => s.url.split('?')[0])).toEqual(['/li/rest/images', '/li-upload', '/li/rest/posts']);
    const post = JSON.parse(seen[2].body);
    expect(post.author).toBe('urn:li:person:abc123'); expect(post.content.media.id).toBe('urn:li:image:IMG1');
    expect(post.commentary).toBe('Launch \\(beta\\) \\#1'); // markup characters are escaped
    expect(seen[2].headers['linkedin-version']).toBeTruthy();
  });

  it('LinkedIn: a rejected token is permanent; a server error is transient', async () => {
    linkedinPostStatus = 401;
    await expect(new SocialPublisher(memoryLog().log, media).publish('linkedin', 'abc123', 'bad', input({ media: [] }))).rejects.toMatchObject({ code: 'token_invalid', transient: false });
    linkedinPostStatus = 503;
    await expect(new SocialPublisher(memoryLog().log, media).publish('linkedin', 'abc123', 'T', input({ media: [] }))).rejects.toMatchObject({ transient: true });
  });

  it('YouTube explains that a video is needed instead of pretending to post', async () => {
    await expect(new SocialPublisher(memoryLog().log, media).publish('youtube', 'UC123', 'rt:x', input())).rejects.toMatchObject({ code: 'video_required', transient: false });
  });

  it('escapes LinkedIn markup characters', () => { expect(escapeLinkedIn('a_b *c* [d] @e')).toBe('a\\_b \\*c\\* \\[d\\] \\@e'); });
});
