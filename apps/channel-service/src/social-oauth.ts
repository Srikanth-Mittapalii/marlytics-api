import { ProviderError } from './providers';

/**
 * Real sign-in for Facebook Pages, LinkedIn and YouTube. Each network turns on when its credentials are set; without them the
 * channel service keeps using the simulated sign-in and permission screens, so nothing breaks in development.
 *
 *   Facebook:  FACEBOOK_APP_ID / FACEBOOK_APP_SECRET (may be the same Meta app as Instagram, but must be set explicitly), optional FACEBOOK_CONFIG_ID, FACEBOOK_SCOPES
 *   LinkedIn:  LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET, optional LINKEDIN_SCOPES
 *   YouTube:   YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET (or GOOGLE_CLIENT_*), optional YOUTUBE_SCOPES
 * The redirect URI to register at each network is <UI_ORIGIN>/oauth/callback (override with <CHANNEL>_REDIRECT_URI).
 */
export type SocialChannel = 'facebook' | 'linkedin' | 'youtube';
export const SOCIAL_CHANNELS: readonly SocialChannel[] = ['facebook', 'linkedin', 'youtube'];
export const isSocial = (c: string): c is SocialChannel => (SOCIAL_CHANNELS as readonly string[]).includes(c);

export interface SocialConfig { channel: SocialChannel; clientId: string; clientSecret: string; redirectUri: string; scopes: string; configId?: string }
export interface Grant { accessToken: string; expiresAt: Date; externalAccountId: string; displayName: string }

const env = (k: string) => process.env[k] || undefined;

/** Endpoints, overridable from the environment so tests can point at a local mock. */
export const endpoints = () => ({
  fbDialog: env('FACEBOOK_DIALOG_URL') || 'https://www.facebook.com/v21.0/dialog/oauth',
  fbGraph: env('FACEBOOK_GRAPH_BASE') || 'https://graph.facebook.com/v21.0',
  liAuth: env('LINKEDIN_AUTH_URL') || 'https://www.linkedin.com/oauth/v2/authorization',
  liToken: env('LINKEDIN_TOKEN_URL') || 'https://www.linkedin.com/oauth/v2/accessToken',
  liApi: env('LINKEDIN_API_BASE') || 'https://api.linkedin.com',
  ggAuth: env('GOOGLE_AUTH_URL') || 'https://accounts.google.com/o/oauth2/v2/auth',
  ggToken: env('GOOGLE_TOKEN_URL') || 'https://oauth2.googleapis.com/token',
  ytApi: env('YOUTUBE_API_BASE') || 'https://www.googleapis.com/youtube/v3'
});

export function socialConfig(channel: SocialChannel): SocialConfig | null {
  const ui = (env('UI_ORIGIN') || 'http://localhost:4900').replace(/\/$/, '');
  const redirectUri = env(`${channel.toUpperCase()}_REDIRECT_URI`) || `${ui}/oauth/callback`;
  if (channel === 'facebook') {
    const clientId = env('FACEBOOK_APP_ID'), clientSecret = env('FACEBOOK_APP_SECRET'); // explicit on purpose: the Instagram app's credentials do not switch Facebook to real login
    if (!clientId || !clientSecret) return null;
    return { channel, clientId, clientSecret, redirectUri, configId: env('FACEBOOK_CONFIG_ID'), scopes: env('FACEBOOK_SCOPES') || 'public_profile,pages_show_list,pages_manage_posts,pages_read_engagement' };
  }
  if (channel === 'linkedin') {
    const clientId = env('LINKEDIN_CLIENT_ID'), clientSecret = env('LINKEDIN_CLIENT_SECRET');
    if (!clientId || !clientSecret) return null;
    return { channel, clientId, clientSecret, redirectUri, scopes: env('LINKEDIN_SCOPES') || 'openid profile w_member_social' };
  }
  const clientId = env('YOUTUBE_CLIENT_ID') || env('GOOGLE_CLIENT_ID'), clientSecret = env('YOUTUBE_CLIENT_SECRET') || env('GOOGLE_CLIENT_SECRET');
  if (!clientId || !clientSecret) return null;
  return { channel, clientId, clientSecret, redirectUri, scopes: env('YOUTUBE_SCOPES') || 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly' };
}

const NAME: Record<SocialChannel, string> = { facebook: 'Facebook', linkedin: 'LinkedIn', youtube: 'YouTube' };

export class SocialOAuth {
  /** Read on each call so a restart is not needed after editing the environment in tests. */
  private cfg(channel: SocialChannel) { return socialConfig(channel); }
  enabled(channel: string): boolean { return isSocial(channel) && !!this.cfg(channel); }

  authorizeUrl(channel: SocialChannel, state: string): string {
    const c = this.cfg(channel)!;
    const e = endpoints();
    if (channel === 'facebook') {
      const q = new URLSearchParams({ client_id: c.clientId, redirect_uri: c.redirectUri, response_type: 'code', state, ...(c.configId ? { config_id: c.configId, override_default_response_type: 'true' } : { scope: c.scopes }) });
      return `${e.fbDialog}?${q}`;
    }
    if (channel === 'linkedin') {
      return `${e.liAuth}?${new URLSearchParams({ response_type: 'code', client_id: c.clientId, redirect_uri: c.redirectUri, state, scope: c.scopes })}`;
    }
    // access_type=offline + prompt=consent make Google return a refresh token, which is what keeps the connection alive past one hour.
    return `${e.ggAuth}?${new URLSearchParams({ response_type: 'code', client_id: c.clientId, redirect_uri: c.redirectUri, state, scope: c.scopes, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' })}`;
  }

  exchangeCode(channel: SocialChannel, code: string): Promise<Grant> {
    return channel === 'facebook' ? this.facebook(code) : channel === 'linkedin' ? this.linkedin(code) : this.youtube(code);
  }

  /** Facebook: code -> user token -> long-lived user token -> the Page the person granted, with its (non-expiring) Page token. */
  private async facebook(code: string): Promise<Grant> {
    const c = this.cfg('facebook')!, g = endpoints().fbGraph;
    const tok = await this.json('facebook', `${g}/oauth/access_token?${new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri, code })}`);
    let userToken = String(tok.access_token);
    if (!c.configId) { // a long-lived user token makes the Page token it yields permanent
      try { userToken = String((await this.json('facebook', `${g}/oauth/access_token?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: c.clientId, client_secret: c.clientSecret, fb_exchange_token: userToken })}`)).access_token || userToken); } catch { /* keep the short-lived token */ }
    }
    const auth = { headers: { authorization: `Bearer ${userToken}` } };
    const tried: string[] = [];
    let page: { id?: string; name?: string; access_token?: string } | undefined;
    for (const [label, path] of [['me.accounts', '/me/accounts?fields=id,name,access_token'], ['me.assigned_pages', '/me/assigned_pages?fields=id,name,access_token']] as const) {
      if (page?.id) break;
      try { page = (await this.json('facebook', `${g}${path}`, auth)).data?.find((p: any) => p?.id && p?.access_token); tried.push(`${label}:${page ? 'ok' : 'empty'}`); }
      catch (e: any) { tried.push(`${label}:${String(e?.message || 'error').slice(0, 60)}`); }
    }
    if (!page?.id || !page.access_token) {
      throw new ProviderError(false, 'facebook_page_missing', `No Facebook Page was granted. Sign in again and select a Page you manage (lookups: ${tried.join(' | ')}).`);
    }
    return { accessToken: page.access_token, expiresAt: new Date(Date.now() + 365 * 86_400_000), externalAccountId: String(page.id), displayName: String(page.name || `Page ${page.id}`) };
  }

  /** LinkedIn: posts are made as the signed-in member (self-serve "Share on LinkedIn"). Company Pages need LinkedIn's Community Management approval. */
  private async linkedin(code: string): Promise<Grant> {
    const c = this.cfg('linkedin')!, e = endpoints();
    const tok = await this.json('linkedin', e.liToken, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: c.redirectUri, client_id: c.clientId, client_secret: c.clientSecret })
    });
    const me = await this.json('linkedin', `${e.liApi}/v2/userinfo`, { headers: { authorization: `Bearer ${tok.access_token}` } });
    if (!me.sub) throw new ProviderError(false, 'linkedin_profile_missing', 'LinkedIn did not return your profile. Make sure the "Sign In with LinkedIn using OpenID Connect" product is added to the app.');
    return {
      accessToken: String(tok.access_token), expiresAt: new Date(Date.now() + (Number(tok.expires_in) > 0 ? Number(tok.expires_in) : 60 * 86_400) * 1000),
      externalAccountId: String(me.sub), displayName: String(me.name || [me.given_name, me.family_name].filter(Boolean).join(' ') || `LinkedIn ${me.sub}`)
    };
  }

  /** YouTube: the refresh token is stored (as "rt:<token>") so uploads can mint fresh one-hour access tokens later. */
  private async youtube(code: string): Promise<Grant> {
    const c = this.cfg('youtube')!, e = endpoints();
    const tok = await this.json('youtube', e.ggToken, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: c.redirectUri, client_id: c.clientId, client_secret: c.clientSecret })
    });
    const ch = await this.json('youtube', `${e.ytApi}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${tok.access_token}` } });
    const item = ch.items?.[0];
    if (!item?.id) throw new ProviderError(false, 'youtube_channel_missing', 'This Google account has no YouTube channel. Create one at youtube.com, then connect again.');
    const refresh = tok.refresh_token ? `rt:${tok.refresh_token}` : undefined;
    return {
      accessToken: refresh || String(tok.access_token),
      expiresAt: new Date(Date.now() + (refresh ? 180 * 86_400 : Math.max(60, Number(tok.expires_in) || 3600)) * 1000),
      externalAccountId: String(item.id), displayName: String(item.snippet?.title || `YouTube ${item.id}`)
    };
  }

  private async json(channel: SocialChannel, url: string, init?: RequestInit): Promise<any> {
    let res: Response;
    try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }); }
    catch { throw new ProviderError(true, `${channel}_unreachable`, `${NAME[channel]} could not be reached. Try again.`); }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = String(body?.error?.message || body?.error_description || body?.message || (typeof body?.error === 'string' ? body.error : '') || '').slice(0, 160);
      throw new ProviderError(res.status >= 500, `${channel}_auth_failed`, `${NAME[channel]} did not accept the authorisation${detail ? ` (${detail})` : ''}. Start the connection again.`);
    }
    return body;
  }
}
