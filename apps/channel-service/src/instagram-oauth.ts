import { ProviderError } from './providers';

/**
 * Instagram API with Instagram Login (Meta). Real mode turns on when INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET are set.
 * Redirect URI (register it in the Meta app dashboard) defaults to <UI_ORIGIN>/oauth/callback.
 * Without credentials the channel service uses the simulated sign-in and consent screen instead.
 */
export interface InstagramConfig { appId: string; appSecret: string; redirectUri: string; scopes: string[] }

export function instagramConfig(): InstagramConfig | null {
  const appId = process.env.INSTAGRAM_APP_ID, appSecret = process.env.INSTAGRAM_APP_SECRET;
  if (!appId || !appSecret) return null;
  const ui = (process.env.UI_ORIGIN || 'http://localhost:4900').replace(/\/$/, '');
  return {
    appId, appSecret, redirectUri: process.env.INSTAGRAM_REDIRECT_URI || `${ui}/oauth/callback`,
    scopes: (process.env.INSTAGRAM_SCOPES || 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_insights').split(',')
  };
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
    const q = new URLSearchParams({ client_id: c.appId, redirect_uri: c.redirectUri, response_type: 'code', scope: c.scopes.join(','), state });
    return `https://www.instagram.com/oauth/authorize?${q}`;
  }

  async exchangeCode(code: string) {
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
    if (!res.ok) throw new ProviderError(res.status >= 500, 'instagram_auth_failed', 'Instagram did not accept the authorisation. Start the connection again.');
    return body;
  }
}
