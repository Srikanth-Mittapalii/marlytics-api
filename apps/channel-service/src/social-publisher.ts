import { ProviderError, PublishInput } from './providers';
import { endpoints, SocialChannel } from './social-oauth';

export interface PublishRecord { platformPostId: string; url: string }
/** Remembers finished posts by job id, so a retry never posts twice. */
export interface PublishLog { get(ref: string): Promise<PublishRecord | null>; put(ref: string, r: PublishRecord): Promise<void> }
/** Fetches an uploaded image's bytes (from the content service, so no public address is needed). */
export type MediaFetch = (mediaId: string) => Promise<{ bytes: Uint8Array; contentType: string }>;

const NAME: Record<SocialChannel, string> = { facebook: 'Facebook', linkedin: 'LinkedIn', youtube: 'YouTube' };
const imageOf = (media: unknown[]) => (media as any[]).find((m) => m?.type === 'image' && m?.mediaId) as { mediaId: string; name?: string } | undefined;

/** LinkedIn's post text format treats these characters as markup; a backslash makes them literal. */
export const escapeLinkedIn = (s: string) => s.replace(/[\\|{}@\[\]()<>#*_~]/g, (m) => `\\${m}`);

/** Publishes to a real Facebook Page or LinkedIn member profile. YouTube needs a video, which Marlytics cannot upload yet. */
export class SocialPublisher {
  constructor(private readonly log: PublishLog, private readonly media: MediaFetch) {}

  async publish(channel: SocialChannel, accountId: string, token: string, input: PublishInput): Promise<{ platformPostId: string; url: string; duplicate: boolean }> {
    const done = await this.log.get(input.externalRef);
    if (done) return { ...done, duplicate: true };
    if (channel === 'youtube') {
      throw new ProviderError(false, 'video_required', 'YouTube posts are videos. Video upload is not available in Marlytics yet, so this channel can be connected but not published to.');
    }
    const r = channel === 'facebook' ? await this.facebook(accountId, token, input) : await this.linkedin(accountId, token, input);
    await this.log.put(input.externalRef, r);
    return { ...r, duplicate: false };
  }

  // ----- Facebook Page: photo post (image bytes uploaded directly) or text post -----
  private async facebook(pageId: string, token: string, input: PublishInput): Promise<PublishRecord> {
    const g = endpoints().fbGraph;
    const img = imageOf(input.media);
    const message = input.caption.slice(0, 60_000);
    let body: any;
    if (img) {
      const f = await this.fetchMedia(img.mediaId);
      const form = new FormData();
      form.set('caption', message); form.set('published', 'true');
      form.set('source', new Blob([f.bytes as any], { type: f.contentType }), img.name || 'image');
      body = await this.call('facebook', `${g}/${pageId}/photos`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
    } else {
      if (!message.trim()) throw new ProviderError(false, 'content_required', 'Facebook needs a caption or an image.');
      body = await this.call('facebook', `${g}/${pageId}/feed`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ message }) });
    }
    const id = String(body.post_id || body.id || '');
    if (!id) throw new ProviderError(true, 'facebook_no_id', 'Facebook accepted the post but returned no id. Retrying will not duplicate it.');
    return { platformPostId: id, url: `https://www.facebook.com/${id}` };
  }

  // ----- LinkedIn member post: optional image (initialise upload, PUT bytes), then the post -----
  private async linkedin(personId: string, token: string, input: PublishInput): Promise<PublishRecord> {
    const api = endpoints().liApi, author = `urn:li:person:${personId}`;
    const headers = { authorization: `Bearer ${token}`, 'linkedin-version': process.env.LINKEDIN_API_VERSION || '202506', 'x-restli-protocol-version': '2.0.0', 'content-type': 'application/json' };
    const text = input.caption.slice(0, 3000);
    const img = imageOf(input.media);
    if (!img && !text.trim()) throw new ProviderError(false, 'content_required', 'LinkedIn needs a caption or an image.');
    let imageUrn: string | undefined;
    if (img) {
      const f = await this.fetchMedia(img.mediaId);
      const init = await this.call('linkedin', `${api}/rest/images?action=initializeUpload`, { method: 'POST', headers, body: JSON.stringify({ initializeUploadRequest: { owner: author } }) });
      const uploadUrl = init?.value?.uploadUrl, urn = init?.value?.image;
      if (!uploadUrl || !urn) throw new ProviderError(true, 'linkedin_upload_init', 'LinkedIn did not return an upload address. Retrying.');
      await this.call('linkedin', uploadUrl, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': f.contentType }, body: f.bytes as any }, true);
      imageUrn = String(urn);
    }
    const res = await this.call('linkedin', `${api}/rest/posts`, {
      method: 'POST', headers,
      body: JSON.stringify({
        author, commentary: escapeLinkedIn(text), visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        ...(imageUrn ? { content: { media: { id: imageUrn, altText: (input.title || 'Image').slice(0, 120) } } } : {}),
        lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false
      })
    }, false, true);
    const urn = String(res.__headers?.get('x-restli-id') || '');
    if (!urn) throw new ProviderError(true, 'linkedin_no_id', 'LinkedIn accepted the post but returned no id. Retrying will not duplicate it.');
    return { platformPostId: urn, url: `https://www.linkedin.com/feed/update/${urn}` };
  }

  private async fetchMedia(id: string) {
    try { return await this.media(id); }
    catch (e: any) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError(false, 'media_missing', 'The uploaded image could not be read. Upload it again in Content Studio.');
    }
  }

  /** `empty` allows an empty body (binary PUT); `withHeaders` returns the response headers too (LinkedIn puts the post id in one). */
  private async call(channel: SocialChannel, url: string, init: RequestInit, empty = false, withHeaders = false): Promise<any> {
    let res: Response;
    try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }); }
    catch { throw new ProviderError(true, `${channel}_unreachable`, `${NAME[channel]} could not be reached. Retrying.`); }
    const text = await res.text();
    let body: any = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
    if (res.ok) { if (withHeaders) Object.defineProperty(body, '__headers', { value: res.headers, enumerable: false }); return empty ? {} : body; }
    const err = body?.error || {};
    const msg = String(err.error_user_msg || err.message || body?.message || `request failed (${res.status})`).slice(0, 240);
    if (res.status === 401 || err.code === 190) throw new ProviderError(false, 'token_invalid', `${NAME[channel]} rejected the saved connection. Reconnect ${NAME[channel]} in Channels.`);
    if (res.status === 403 || err.code === 200 || err.code === 10) throw new ProviderError(false, `${channel}_permission`, `${NAME[channel]} did not allow this post: ${msg}. Reconnect and grant the posting permission.`);
    const transient = res.status >= 500 || res.status === 429 || err.is_transient === true || err.code === 1 || err.code === 2 || err.code === 4;
    throw new ProviderError(transient, `${channel}_error`, `${NAME[channel]}: ${msg}`);
  }
}
