import { can, getPack, validateForChannels, ROUTES, EVENT_TYPES } from '../libs/contracts/src';
import { decrypt, encrypt, hashPassword, verifyPassword, newId, safeEqual } from '../libs/common/src/crypto';
import { backoffMs } from '../libs/common/src/event-bus';
import { breaker, retry } from '../libs/common/src/resilience';
import { classify, draftReply } from '../apps/engagement-service/src/classifier';
import { randomBytes } from 'node:crypto';

describe('crypto', () => {
  it('hashes and verifies passwords; wrong password fails', async () => {
    const h = await hashPassword('Correct horse 1');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('Correct horse 1', h)).toBe(true);
    expect(await verifyPassword('correct horse 1', h)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });

  it('AES-GCM round-trips and rejects tampering or the wrong owner', () => {
    const key = randomBytes(32);
    const c = encrypt('token-123', key, 'acc_1');
    expect(decrypt(c, key, 'acc_1')).toBe('token-123');
    expect(() => decrypt(c, key, 'acc_2')).toThrow();
    const parts = c.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => decrypt(parts.join('.'), key, 'acc_1')).toThrow();
  });

  it('ids are prefixed and unique; safeEqual compares correctly', () => {
    const a = newId('ws'), b = newId('ws');
    expect(a).toMatch(/^ws_[a-f0-9]{24}$/);
    expect(a).not.toBe(b);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
  });
});

describe('permissions', () => {
  it('matches the role matrix', () => {
    expect(can('Owner', 'billing.residency')).toBe(true);
    expect(can('Admin', 'billing.residency')).toBe(false);
    expect(can('Editor', 'content.write')).toBe(true);
    expect(can('Editor', 'approvals.decide')).toBe(false);
    expect(can('Approver', 'engagement.send')).toBe(true);
    expect(can('Viewer', 'content.write')).toBe(false);
    expect(can(undefined, 'workspace.read')).toBe(false);
  });
});

describe('channel validation', () => {
  const img = { type: 'image' as const, name: 'a.jpg', ratio: '1:1', sizeMB: 2 };
  it('flags per-channel rules', () => {
    const issues = validateForChannels({ title: 'T', caption: 'x'.repeat(2300), channels: ['instagram', 'youtube', 'linkedin'], media: [{ ...img, ratio: '9:16' }] });
    const codes = issues.map((i) => `${i.channel}:${i.code}`);
    expect(codes).toContain('instagram:caption_too_long');
    expect(codes).toContain('youtube:video_required');
    expect(codes).toContain('linkedin:ratio_unsupported');
  });
  it('uses per-channel caption variants', () => {
    const issues = validateForChannels({ title: 'T', caption: 'x'.repeat(2300), channels: ['instagram'], variants: [{ channel: 'instagram', caption: 'short' }], media: [img] });
    expect(issues.filter((i) => i.level === 'error')).toHaveLength(0);
  });
  it('notes Instagram links are not clickable (info, not error)', () => {
    const issues = validateForChannels({ title: 'T', caption: 'hi', channels: ['instagram'], media: [img], link: 'https://x.test' });
    expect(issues).toEqual([expect.objectContaining({ level: 'info', code: 'link_not_clickable' })]);
  });
});

describe('classifier (industry packs)', () => {
  it('treats medication questions as sensitive before appointment keywords', () => {
    const c = classify('Should I stop my BP medication before the appointment?', getPack('healthcare'));
    expect(c.intent).toBe('medical');
    expect(c.sensitive).toBe(true);
    expect(c.humanRequired).toBe(true);
  });
  it('detects leads with the pack label', () => {
    const c = classify('Is a cardiologist available on Saturday?', getPack('healthcare'));
    expect(c.lead).toBe(true);
    expect(c.matched.length).toBeGreaterThan(0);
  });
  it('flags allergy questions in hospitality as sensitive', () => {
    expect(classify('Does the biryani contain nuts? My son is allergic', getPack('hospitality')).sensitive).toBe(true);
  });
  it('custom workspace intents win over generic ones', () => {
    const pack = getPack('general', [{ key: 'c_collab', label: 'Collaboration', lead: true, keywords: ['collab'] }]);
    expect(classify('Would love to collab!', pack).intent).toBe('c_collab');
  });
  it('drafts only from confirmed facts and lists what is missing', () => {
    const c = classify('Can I book an appointment?', getPack('healthcare'));
    const d = draftReply(c, { bookingLink: 'https://b.test', contact: '123' }, { bookingLink: true, contact: false }, 'ABC');
    expect(d.text).toContain('https://b.test');
    expect(d.text).not.toContain('123');
    expect(d.missingFacts).toContain('contact');
  });
});

describe('events', () => {
  it('every event type has a route', () => {
    for (const t of EVENT_TYPES) expect(ROUTES[t]).toBeDefined();
  });
  it('backoff grows and stays within bounds', () => {
    for (let a = 1; a < 12; a++) {
      const v = backoffMs(a, 500, 60_000);
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(60_000);
    }
    expect(backoffMs(1, 500)).toBeLessThanOrEqual(500);
  });
});

describe('resilience', () => {
  it('retry stops on non-retryable errors', async () => {
    let n = 0;
    await expect(retry(async () => { n++; throw new Error('nope'); }, { retries: 3, baseMs: 1, retryOn: () => false })).rejects.toThrow('nope');
    expect(n).toBe(1);
  });
  it('retry succeeds after transient failures', async () => {
    let n = 0;
    await expect(retry(async () => { if (++n < 3) throw new Error('t'); return 'ok'; }, { retries: 3, baseMs: 1 })).resolves.toBe('ok');
  });
  it('regression: a shared breaker runs the function passed to each fire(), not the first one', async () => {
    const b = breaker('test:shared', (run: () => Promise<string>) => run());
    expect(await b.fire(async () => 'first')).toBe('first');
    expect(await b.fire(async () => 'second')).toBe('second');
  });
  it('breaker opens after repeated failures and fails fast', async () => {
    const b = breaker('test:open', (run: () => Promise<void>) => run(), { volumeThreshold: 2, errorThresholdPercentage: 50, resetTimeout: 60_000 });
    for (let i = 0; i < 4; i++) await b.fire(async () => { throw new Error('down'); }).catch(() => undefined);
    expect(b.opened).toBe(true);
    await expect(b.fire(async () => undefined)).rejects.toMatchObject({ code: 'EOPENBREAKER' });
  });
});
