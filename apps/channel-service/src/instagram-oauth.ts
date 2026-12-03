import { ProviderError } from './providers';

/**
 * Real Instagram login (Meta). Turns on when INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET are set. Two modes:
 *  - Unified login (newer Meta apps): set INSTAGRAM_CONFIG_ID too. Facebook Login for Business with a configuration; the
 *    Instagram accounts the user picked are read from the token, and everything is called on graph.facebook.com.
 *  - Instagram login (older apps): no config id; instagram.com/oauth/authorize and graph.instagram.com.
 * The redirect URI (register it in the Meta app) defaults to <UI_ORIGIN>/oauth/callback. Without credentials the channel service
 * uses the simulated sign-in and consent screen instead.
 */
export interface InstagramConfig { appId: string; appSecret: string; redirectUri: string; scopes: string[]; configId?: string }

const FB = 'https://graph.facebook.com/v21.0';

export function instagramConfig(): InstagramConfig | null {
  const appId = process.env.INSTAGRAM_APP_ID, appSecret = process.env.INSTAGRAM_APP_SECRET;
  if (!appId || !appSecret) return null;
  const ui = (process.env.UI_ORIGIN || 'http://localhost:4900').replace(/\/$/, '');
  return {
    appId, appSecret, redirectUri: process.env.INSTAGRAM_REDIRECT_URI || `${ui}/oauth/callback`, configId: process.env.INSTAGRAM_CONFIG_ID || undefined,
    scopes: (process.env.INSTAGRAM_SCOPES || 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_insights').split(',')
  };
}

/** Graph API base used for calls made with the token: Facebook's host in unified mode, Instagram's host otherwise. */
export function instagramGraphBase(cfg: InstagramConfig | null): string {
  return process.env.INSTAGRAM_GRAPH_BASE || (cfg?.configId ? FB : 'https://graph.instagram.com/v21.0'); // env override only in tests
}

/** Demo accounts for the simulated sign-in screens (one list per network). Never use real passwords. */
export const SIM_ACCOUNTS: Record<string, { username: string; password: string; displayName: string }[]> = {
  instagram: [
    { username: 'abc_hospital', password: 'DemoInsta#1', displayName: '@abc_hospital' },
    { username: 'tones_tshirts', password: 'DemoInsta#1', displayName: '@tones_tshirts' },
    { username: 'riya_creates', password: 'DemoInsta#1', displayName: '@riya_creates' }
  ],
  facebook: [
    { username: 'abc_hospital_page', password: 'DemoSocial#1', displayName: 'ABC Hospital (Page)' },
    { username: 'tones_page', password: 'DemoSocial#1', displayName: 'Tones T-shirts (Page)' }
  ],
  linkedin: [
    { username: 'abc_hospital_co', password: 'DemoSocial#1', displayName: 'ABC Hospital (Company Page)' },
    { username: 'tones_co', password: 'DemoSocial#1', displayName: 'Tones T-shirts (Company Page)' }
  ],
  youtube: [
    { username: 'abc_hospital_tv', password: 'DemoSocial#1', displayName: 'ABC Hospital (YouTube channel)' },
    { username: 'tones_channel', password: 'DemoSocial#1', displayName: 'Tones T-shirts (YouTube channel)' }
  ]
};

export class InstagramOAuth {
  constructor(private readonly cfg: InstagramConfig | null) {}
  get enabled() { return !!this.cfg; }

  authorizeUrl(state: string) {
    const c = this.cfg!;
    if (c.configId) {
      const q = new URLSearchParams({ client_id: c.appId, config_id: c.configId, redirect_uri: c.redirectUri, response_type: 'code', override_default_response_type: 'true', state });
      return `https://www.facebook.com/dialog/oauth?${q}`;
    }
    const q = new URLSearchParams({ client_id: c.appId, redirect_uri: c.redirectUri, response_type: 'code', scope: c.scopes.join(','), state });
    return `https://www.instagram.com/oauth/authorize?${q}`;
  }

  async exchangeCode(code: string) {
    return this.cfg!.configId ? this.exchangeUnified(code) : this.exchangeInstagramLogin(code);
  }

  /** Unified login: exchange the code, then find which Instagram account the user granted from the token's granular scopes. */
  private async exchangeUnified(code: string) {
    const c = this.cfg!;
    const tok = await this.json(`${FB}/oauth/access_token?${new URLSearchParams({ client_id: c.appId, client_secret: c.appSecret, redirect_uri: c.redirectUri, code })}`);
    const token = String(tok.access_token);
    const dbg = await this.json(`${FB}/debug_token?${new URLSearchParams({ input_token: token, access_token: `${c.appId}|${c.appSecret}` })}`);
    const scopes: { scope: string; target_ids?: string[] }[] = dbg.data?.granular_scopes || [];
    const pick = (name: string) => scopes.find((s) => s.scope === name)?.target_ids?.[0];
    const auth = { headers: { authorization: `Bearer ${token}` } };
    let igId = pick('instagram_content_publish') || pick('instagram_basic') || pick('instagram_business_content_publish') || pick('instagram_business_basic');
    let username: string | undefined;
    const tried: string[] = [];
    // Fallbacks when the token does not list the Instagram account directly: ask the Graph API which accounts the token can reach.
    const attempt = async (label: string, path: string, pickFn: (b: any) => { id?: string; username?: string } | undefined) => {
      if (igId) return;
      try {
        const r = pickFn(await this.json(`${FB}${path}`, auth));
        if (r?.id) { igId = String(r.id); username = r.username; tried.push(`${label}:ok`); } else tried.push(`${label}:empty`);
      } catch (e: any) { tried.push(`${label}:${String(e?.message || 'error').slice(0, 60)}`); }
    };
    // A system-user token (unified login) lists the Instagram accounts assigned to it here, not in granular_scopes.
    await attempt('me.assigned_ig', '/me/assigned_instagram_accounts?fields=id,username', (b) => b.data?.[0]);
    for (const biz of scopes.filter((s) => s.scope === 'business_management').flatMap((s) => s.target_ids || []).slice(0, 2)) {
      await attempt('business.owned_ig', `/${biz}/owned_instagram_accounts?fields=id,username`, (b) => b.data?.[0]);
      await attempt('business.ig_business', `/${biz}/instagram_business_accounts?fields=id,username`, (b) => b.data?.[0]);
    }
    await attempt('me.accounts', '/me/accounts?fields=instagram_business_account{id,username}', (b) => b.data?.find((p: any) => p.instagram_business_account)?.instagram_business_account);
    await attempt('me.ig_accounts', '/me/instagram_accounts?fields=id,username', (b) => b.data?.[0]);
    if (!igId) {
      if (process.env.INSTAGRAM_DEBUG_DUMP === '1') { // local debugging only: keys/ is gitignored; delete the file afterwards
        const { writeFileSync } = await import('node:fs');
        writeFileSync('keys/last-unified-token.json', JSON.stringify({ at: new Date().toISOString(), token, debug: dbg.data }, null, 2));
      }
      const seen = scopes.map((s) => `${s.scope}(${s.target_ids?.length || 0})`).join(', ') || 'none';
      throw new ProviderError(false, 'instagram_account_missing', `No Instagram account could be found for this login. Token type: ${dbg.data?.type || 'unknown'}; granted scopes: ${seen}; lookups: ${tried.join(' | ') || 'none'}.`);
    }
    if (!username) { try { username = (await this.json(`${FB}/${igId}?fields=username`, auth)).username; } catch { /* name is cosmetic */ } }
    const expiresIn = Number(tok.expires_in);
    return {
      accessToken: token, expiresAt: new Date(Date.now() + (expiresIn > 0 ? expiresIn : 365 * 86_400) * 1000), // system-user tokens do not expire
      externalAccountId: String(igId), displayName: username ? `@${username}` : `Instagram ${igId}`
    };
  }

  private async exchangeInstagramLogin(code: string) {
    const c = this.cfg!;
    const short = await this.json('https://api.instagram.com/oauth/access_token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.appId, client_secret: c.appSecret, grant_type: 'authorization_code', redirect_uri: c.redirectUri, code: code.replace(/#_$/, '') })
    });
    const long = await this.json(`https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: c.appSecret, access_token: short.access_token })}`);
    const me = await this.json(`https://graph.instagram.com/me?${new URLSearchParams({ fields: 'user_id,username', access_token: long.access_token })}`);
    return {
      accessToken: long.access_token as string, expiresAt: new Date(Date.now() + Number(long.expires_in || 5_184_000) * 1000),
      externalAccountId: String(me.user_id || me.id), displayName: `@${me.username}`
    };
  }

  private async json(url: string, init?: RequestInit): Promise<any> {
    let res: Response;
    try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }); }
    catch { throw new ProviderError(true, 'instagram_unreachable', 'Instagram could not be reached. Try again.'); }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = String(body?.error?.message || body?.error_message || '').slice(0, 160);
      throw new ProviderError(res.status >= 500, 'instagram_auth_failed', `Instagram did not accept the authorisation${detail ? ` (${detail})` : ''}. Start the connection again.`);
    }
    return body;
  }
}
