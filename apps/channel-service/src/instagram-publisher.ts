import { Collection } from 'mongodb';
import { MongoService } from '../../../libs/common/src';
import { ProviderError, PublishInput } from './providers';


interface PublishLog { _id: string; creationId?: string; mediaId?: string; permalink?: string; createdAt: Date; updatedAt: Date }

/** Public HTTPS address of this deployment. Instagram downloads the image from <base>/api/media/files/<id>. */
export function publicBaseUrl() { return (process.env.PUBLIC_BASE_URL || process.env.UI_ORIGIN || 'http://localhost:4900').replace(/\/$/, ''); }

/**
 * Publishes a single image to a real Instagram professional account using the Instagram API with Instagram Login:
 * 1) create a media container from a public image URL, 2) wait until it is ready, 3) publish it.
 * The job id (externalRef) is the idempotency key: the container id and the final media id are recorded, so a retry after a crash
 * reuses the container and never publishes twice once the media id is stored.
 */
export class InstagramPublisher {
  private log: Collection<PublishLog>;
  private graphBase: string;
  /** graphBase: graph.facebook.com for unified-login tokens, graph.instagram.com for Instagram-login tokens (see instagramGraphBase). */
  constructor(mongo: MongoService, graphBase?: string) {
    this.log = mongo.collection('ig_publish_log');
    this.graphBase = graphBase || process.env.INSTAGRAM_GRAPH_BASE || 'https://graph.instagram.com/v21.0';
  }

  async publish(igUserId: string, token: string, input: PublishInput): Promise<{ platformPostId: string; url: string; duplicate: boolean }> {
    const done = await this.log.findOne({ _id: input.externalRef });
    if (done?.mediaId) return { platformPostId: done.mediaId, url: done.permalink || `https://www.instagram.com/`, duplicate: true };

    const img = (input.media as any[]).find((m) => m?.type === 'image' && m?.mediaId);
    if (!img) throw new ProviderError(false, 'media_required', 'Instagram needs an image. Upload one in Content Studio.');
    const base = publicBaseUrl();
    if (!base.startsWith('https://')) {
      throw new ProviderError(false, 'public_url_required', 'Instagram must download the image from a public HTTPS address. Set PUBLIC_BASE_URL to your tunnel URL (https://...) and restart the API.');
    }

    let creationId = done?.creationId;
    if (!creationId) {
      const created = await this.graph('POST', `/${igUserId}/media`, token, { image_url: `${base}/api/media/files/${img.mediaId}`, caption: input.caption.slice(0, 2200) });
      creationId = String(created.id);
      await this.log.updateOne({ _id: input.externalRef }, { $set: { creationId, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    }
    await this.waitReady(creationId, token);
    const published = await this.graph('POST', `/${igUserId}/media_publish`, token, { creation_id: creationId });
    const mediaId = String(published.id);
    let permalink = '';
    try { permalink = String((await this.graph('GET', `/${mediaId}?fields=permalink`, token)).permalink || ''); } catch { /* the post is live even if the link lookup fails */ }
    await this.log.updateOne({ _id: input.externalRef }, { $set: { mediaId, permalink, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    return { platformPostId: mediaId, url: permalink || 'https://www.instagram.com/', duplicate: false };
  }

  private async waitReady(creationId: string, token: string) {
    for (let i = 0; i < 5; i++) { // stays inside the 15 s circuit-breaker timeout; a slow image is retried by the publishing job and reuses the container
      const s = await this.graph('GET', `/${creationId}?fields=status_code`, token);
      if (s.status_code === 'FINISHED') return;
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new ProviderError(false, 'instagram_media_rejected', 'Instagram could not process this image. Use a JPEG with a supported size and aspect ratio (4:5 to 1.91:1).');
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new ProviderError(true, 'instagram_media_pending', 'Instagram is still processing the image. Retrying.');
  }

  private async graph(method: 'GET' | 'POST', path: string, token: string, form?: Record<string, string>): Promise<any> {
    let res: Response;
    try {
      res = await fetch(this.graphBase + path, {
        method, headers: { authorization: `Bearer ${token}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        body: form ? new URLSearchParams(form) : undefined, signal: AbortSignal.timeout(15_000)
      });
    } catch { throw new ProviderError(true, 'instagram_unreachable', 'Instagram could not be reached. Retrying.'); }
    const body: any = await res.json().catch(() => ({}));
    if (res.ok) return body;
    const err = body?.error || {};
    if (err.code === 190) throw new ProviderError(false, 'token_invalid', 'Instagram rejected the saved connection. Reconnect Instagram in Channels.');
    const transient = res.status >= 500 || err.is_transient === true || err.code === 1 || err.code === 2 || err.code === 4;
    throw new ProviderError(transient, 'instagram_error', `Instagram: ${String(err.error_user_msg || err.message || `request failed (${res.status})`).slice(0, 240)}`);
  }
}
