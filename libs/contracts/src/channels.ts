/**
 * Channel capability matrix (PRD §6), maintained as data. Phase 2/3 channels are listed but cannot be connected.
 * A metric marked false is "Not provided by this channel" and must never be reported as zero.
 */
export type ChannelKey = 'instagram' | 'facebook' | 'linkedin' | 'youtube';
export const MVP_CHANNELS: ChannelKey[] = ['instagram', 'facebook', 'linkedin', 'youtube'];

export interface ChannelCapability {
  key: ChannelKey;
  name: string;
  phase: 'MVP';
  publish: string;
  metrics: { views: boolean; reach: boolean; likes: boolean; comments: boolean; shares: boolean; saves: boolean; clicks: boolean; linkClicks: boolean; demographics: boolean };
  rules: { captionMax: number; titleMax?: number; needsMedia?: boolean; needsVideo?: boolean; hashtagsMax?: number; maxImageMB?: number; unsupportedImageRatios?: string[] };
  note: string;
}

export const CHANNELS: Record<ChannelKey, ChannelCapability> = {
  instagram: {
    key: 'instagram', name: 'Instagram Business / Creator', phase: 'MVP', publish: 'Yes',
    metrics: { views: true, reach: true, likes: true, comments: true, shares: true, saves: true, clicks: false, linkClicks: false, demographics: true },
    rules: { captionMax: 2200, hashtagsMax: 30, needsMedia: true, maxImageMB: 8 },
    note: 'Links in captions are not clickable; link clicks are not provided.'
  },
  facebook: {
    key: 'facebook', name: 'Facebook Pages', phase: 'MVP', publish: 'Yes',
    metrics: { views: true, reach: true, likes: true, comments: true, shares: true, saves: false, clicks: true, linkClicks: true, demographics: true },
    rules: { captionMax: 63206, maxImageMB: 10 },
    note: 'Saves are not provided by this channel.'
  },
  linkedin: {
    key: 'linkedin', name: 'LinkedIn Company Pages', phase: 'MVP', publish: 'Yes (subject to API access approval)',
    metrics: { views: true, reach: true, likes: true, comments: true, shares: true, saves: false, clicks: true, linkClicks: true, demographics: true },
    rules: { captionMax: 3000, maxImageMB: 8, unsupportedImageRatios: ['9:16'] },
    note: 'Publishing depends on LinkedIn partner access approval. Saves are not provided.'
  },
  youtube: {
    key: 'youtube', name: 'YouTube', phase: 'MVP', publish: 'Yes (upload)',
    metrics: { views: true, reach: false, likes: true, comments: true, shares: true, saves: false, clicks: false, linkClicks: false, demographics: true },
    rules: { captionMax: 5000, titleMax: 100, needsVideo: true },
    note: 'Video required. Reach is not provided; rates use views.'
  }
};

export const LATER_CHANNELS = [
  { name: 'X (formerly Twitter)', phase: 'Phase 2' }, { name: 'Google Ads', phase: 'Phase 2' }, { name: 'Meta Ads', phase: 'Phase 2' },
  { name: 'LinkedIn Ads', phase: 'Phase 2' }, { name: 'Google Analytics 4', phase: 'Phase 2' }, { name: 'Spotify Ads', phase: 'Phase 3' },
  { name: 'Amazon Prime Video ads', phase: 'Phase 3' }, { name: 'Netflix ads', phase: 'Phase 3' }, { name: 'Connected TV platforms', phase: 'Phase 3' }
];

export interface MediaRef { type: 'image' | 'video'; name: string; ratio: string; sizeMB: number; durationSec?: number; url?: string; mediaId?: string }
export interface PostVariantInput { channel: ChannelKey; caption: string }
export interface ValidationIssue { channel: ChannelKey | 'post'; level: 'error' | 'warning' | 'info'; code: string; message: string }

/** Pure rule check used by Content Studio and before scheduling (FR-2.2). */
export function validateForChannels(post: { title: string; caption: string; channels: ChannelKey[]; variants?: PostVariantInput[]; media: MediaRef[]; link?: string }): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!post.title?.trim()) issues.push({ channel: 'post', level: 'error', code: 'title_required', message: 'Title is required.' });
  if (!post.channels?.length) issues.push({ channel: 'post', level: 'error', code: 'channel_required', message: 'Choose at least one channel.' });
  const img = post.media?.find((m) => m.type === 'image');
  const vid = post.media?.find((m) => m.type === 'video');
  for (const ch of post.channels || []) {
    const cap = CHANNELS[ch];
    if (!cap) { issues.push({ channel: 'post', level: 'error', code: 'unknown_channel', message: `Unknown channel ${ch}.` }); continue; }
    const caption = post.variants?.find((v) => v.channel === ch)?.caption ?? post.caption ?? '';
    const r = cap.rules;
    if (caption.length > r.captionMax) issues.push({ channel: ch, level: 'error', code: 'caption_too_long', message: `Caption is ${caption.length - r.captionMax} characters over the ${r.captionMax} limit.` });
    if (!caption.trim() && ch !== 'youtube') issues.push({ channel: ch, level: 'error', code: 'caption_required', message: 'Write a caption.' });
    if (r.needsVideo && !vid) issues.push({ channel: ch, level: 'error', code: 'video_required', message: `${cap.name} needs a video.` });
    if (r.titleMax && post.title.length > r.titleMax) issues.push({ channel: ch, level: 'error', code: 'title_too_long', message: `Title is over ${r.titleMax} characters.` });
    if (r.needsMedia && !img && !vid) issues.push({ channel: ch, level: 'error', code: 'media_required', message: `${cap.name} needs an image or video.` });
    if (r.hashtagsMax && (caption.match(/#\w+/g) || []).length > r.hashtagsMax) issues.push({ channel: ch, level: 'error', code: 'too_many_hashtags', message: `More than ${r.hashtagsMax} hashtags.` });
    if (img && r.unsupportedImageRatios?.includes(img.ratio)) issues.push({ channel: ch, level: 'error', code: 'ratio_unsupported', message: `${img.ratio} images are not supported on ${cap.name}.` });
    if (img && r.maxImageMB && img.sizeMB > r.maxImageMB) issues.push({ channel: ch, level: 'error', code: 'image_too_large', message: `Image is ${img.sizeMB} MB; limit is ${r.maxImageMB} MB.` });
    if (post.link && ch === 'instagram') issues.push({ channel: ch, level: 'info', code: 'link_not_clickable', message: 'Links in Instagram captions are not clickable.' });
  }
  return issues;
}
