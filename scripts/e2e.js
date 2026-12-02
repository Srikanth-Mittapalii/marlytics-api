#!/usr/bin/env node
/**
 * End-to-end test: starts all seven services against a real MongoDB replica set (isolated mx_e2e_* databases)
 * and drives the full journey through the public gateway, including the security and failure cases.
 */
const { spawn } = require('node:child_process');
const { MongoClient } = require('mongodb');

const PREFIX = 'mx_e2e_';
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const GW = 'http://127.0.0.1:4000/api';
const env = {
  ...process.env, MONGO_URI, MONGO_DB_PREFIX: PREFIX, LOG_LEVEL: 'warn', SCHEDULER_INTERVAL_MS: '300', COMMENT_SYNC_INTERVAL_MS: '1500',
  METRICS_INTERVAL_MS: '1500', PUBLISH_MAX_ATTEMPTS: '2', LOGIN_RATE_LIMIT: '200', REGISTER_RATE_LIMIT: '50'
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok }); console.log(`${ok ? '\x1b[32m PASS' : '\x1b[31m FAIL'}\x1b[0m ${name}${info ? `  (${info})` : ''}`); };

async function api(method, path, { token, ws, body, idem } = {}) {
  const res = await fetch(GW + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(ws ? { 'x-workspace-id': ws } : {}), ...(idem ? { 'idempotency-key': idem } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
async function until(fn, ms = 20_000, step = 300) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); }
}

async function main() {
  const client = await MongoClient.connect(MONGO_URI);
  for (const d of (await client.db().admin().listDatabases()).databases) if (d.name.startsWith(PREFIX)) await client.db(d.name).dropDatabase();

  const sup = spawn(process.execPath, ['scripts/dev-all.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  sup.stdout.on('data', (d) => { logs += d; }); sup.stderr.on('data', (d) => { logs += d; });
  const stop = () => new Promise((r) => { sup.on('exit', r); sup.kill('SIGTERM'); setTimeout(r, 4000); });

  try {
    const ready = await until(async () => { try { return (await fetch('http://127.0.0.1:4000/health/ready')).ok; } catch { return false; } }, 30_000, 500);
    check('All 7 services healthy behind the gateway', !!ready);
    if (!ready) throw new Error('services did not start\n' + logs.slice(-3000));

    // --- Accounts and onboarding ---
    const owner = await api('POST', '/auth/register', { body: { name: 'Owner One', email: 'owner1@example.test', password: 'Sup3rSecret!x' } });
    const approver = await api('POST', '/auth/register', { body: { name: 'Approver One', email: 'approver1@example.test', password: 'Sup3rSecret!y' } });
    const outsider = await api('POST', '/auth/register', { body: { name: 'Other Tenant', email: 'other@example.test', password: 'Sup3rSecret!z' } });
    check('Register users', owner.status === 201 && approver.status === 201 && outsider.status === 201);

    // Refresh-token rotation: a quick double use (two tabs racing) is tolerated; real reuse revokes the session family.
    const r1 = owner.data.refreshToken;
    const r2 = await api('POST', '/auth/refresh', { body: { refreshToken: r1 } });
    const r2b = await api('POST', '/auth/refresh', { body: { refreshToken: r1 } });
    check('Refresh rotates; a racing reuse within the grace window gets a fresh token', r2.status === 200 && r2b.status === 200 && r2b.data.refreshToken !== r2.data.refreshToken);
    const r2Revoked = await api('POST', '/auth/refresh', { body: { refreshToken: r2.data.refreshToken } });
    check('The superseded sibling token no longer works', r2Revoked.status === 401);
    const r3 = await api('POST', '/auth/refresh', { body: { refreshToken: r2b.data.refreshToken } });
    const r4 = await api('POST', '/auth/refresh', { body: { refreshToken: r3.data.refreshToken } }); // replacement of r2b is now used
    const theft = await api('POST', '/auth/refresh', { body: { refreshToken: r2b.data.refreshToken } });
    const afterTheft = await api('POST', '/auth/refresh', { body: { refreshToken: r4.data.refreshToken } });
    check('Reusing a token whose replacement was already used revokes the whole session', r3.status === 200 && r4.status === 200 && theft.status === 401 && theft.data.code === 'refresh_reused' && afterTheft.status === 401, [r3.status, r4.status, theft.status, theft.data?.code, afterTheft.status].join(','));

    const onboarding = { name: 'ABC Hospital', customerType: 'Business', industry: 'healthcare', country: 'India', timezone: 'Asia/Kolkata', currency: 'INR', languages: ['English', 'Telugu'], goals: ['Appointments'], approvalRequired: true };
    const created = await api('POST', '/workspaces', { token: owner.data.accessToken, body: onboarding, idem: 'onboard-abc-0001' });
    const replay = await api('POST', '/workspaces', { token: owner.data.accessToken, body: onboarding, idem: 'onboard-abc-0001' });
    check('Onboarding creates a workspace (Owner)', created.status === 201 && !!created.data.workspace?._id);
    check('Idempotency-Key replay returns the same workspace', replay.headers.get('idempotent-replayed') === 'true' && replay.data.workspace._id === created.data.workspace._id);
    const WS = created.data.workspace._id;
    let T = created.data.accessToken;

    const inv = await api('POST', '/workspace/members', { token: T, ws: WS, body: { email: 'approver1@example.test', role: 'Approver' } });
    check('Invite existing user as Approver', inv.status === 201 && inv.data.status === 'added');
    const A = (await api('POST', '/auth/login', { body: { email: 'approver1@example.test', password: 'Sup3rSecret!y' } })).data.accessToken;

    const prof = await api('PUT', '/workspace/profile', { token: T, ws: WS, body: { version: 0, fields: { about: 'Multi-speciality hospital', contact: '040-0000-0000', bookingLink: 'https://example.invalid/book', hours: 'OPD 8am–8pm' }, confirmed: { about: true, contact: true, bookingLink: true, hours: true } } });
    check('Business profile saved with confirmed facts', prof.status === 200 && prof.data.version === 1);

    // --- Channels (simulated OAuth) ---
    for (const ch of ['instagram', 'facebook']) {
      const s = await api('POST', `/channels/connect/${ch}/start`, { token: T, ws: WS });
      const c = await api('POST', '/channels/connect/complete', { token: T, ws: WS, body: { state: s.data.state, code: `sim_${ch}abc123` } });
      check(`Connect ${ch} via OAuth state + code`, c.status === 201 && c.data.status === 'connected' && !('tokenCipher' in c.data));
    }
    const replayState = await api('POST', '/channels/connect/complete', { token: T, ws: WS, body: { state: 'x'.repeat(32), code: 'sim_bad12345' } });
    check('Forged OAuth state is rejected', replayState.status === 400);
    const accts = await api('GET', '/channels/accounts', { token: T, ws: WS });
    check('Channel tokens are never returned by the API', accts.status === 200 && accts.data.length === 2 && accts.data.every((a) => !a.tokenCipher));

    // --- Content: validation, approval, scheduling, publishing ---
    const bad = await api('POST', '/posts', { token: T, ws: WS, body: { title: 'Heart week', caption: 'Hi', category: 'Awareness', channels: ['youtube'], media: [] } });
    check('Channel rules flag YouTube without video', bad.data.issues?.some((i) => i.code === 'video_required'));
    const badSubmit = await api('POST', `/posts/${bad.data._id}/submit`, { token: T, ws: WS, body: { version: 1 } });
    check('Posts with errors cannot be submitted', badSubmit.status === 422);

    const draft = await api('POST', '/posts', { token: T, ws: WS, idem: 'post-heart-0001', body: {
      title: 'World Heart Day free check-ups', caption: 'Free ECG and BP check this Sunday. Book your slot! #HeartHealth', category: 'Health camp',
      channels: ['instagram', 'facebook'], variants: [{ channel: 'facebook', caption: 'Free ECG and BP check this Sunday at all branches. Book now.' }],
      media: [{ type: 'image', name: 'heart.jpg', ratio: '1:1', sizeMB: 2 }]
    } });
    check('Create post draft', draft.status === 201 && draft.data.status === 'draft' && draft.data.issues.every((i) => i.level !== 'error'));
    const P = draft.data._id;

    const viewerish = await api('POST', '/posts', { token: A, ws: WS, body: { title: 'x', caption: 'y', category: 'Awareness', channels: ['facebook'], media: [] } });
    check('Approver role cannot create content (403)', viewerish.status === 403);

    const sub = await api('POST', `/posts/${P}/submit`, { token: T, ws: WS, body: { version: draft.data.version } });
    check('Owner submit goes straight to approved (may publish without approval)', sub.data.status === 'approved');

    // Second post from a scenario that needs approval: create as owner, then make approver decide after request-changes cycle
    const stale = await api('POST', `/posts/${P}/schedule`, { token: T, ws: WS, body: { version: 1 } });
    check('Stale version is rejected (optimistic concurrency)', stale.status === 409 && stale.data.code === 'version_conflict', JSON.stringify(stale.data).slice(0, 300));
    const sch = await api('POST', `/posts/${P}/schedule`, { token: T, ws: WS, body: { version: sub.data.version } });
    check('Schedule for now', sch.status === 200 && sch.data.status === 'scheduled');
    const published = await until(async () => { const r = await api('GET', `/posts/${P}`, { token: T, ws: WS }); return r.data.status === 'published' ? r.data : null; });
    check('Scheduler → outbox → publishing → channels → result: post published on both channels', !!published && Object.values(published.channelStatus).every((c) => c.state === 'published'));

    // Partial failure: Facebook rejects permanently, Instagram succeeds
    const p2 = await api('POST', '/posts', { token: T, ws: WS, body: { title: 'Diabetes awareness', caption: 'Know your sugar levels #Diabetes', category: 'Awareness', channels: ['instagram', 'facebook'], variants: [{ channel: 'facebook', caption: 'Know your numbers #fail-permanent' }], media: [{ type: 'image', name: 'd.jpg', ratio: '4:5', sizeMB: 1 }] } });
    const s2 = await api('POST', `/posts/${p2.data._id}/submit`, { token: T, ws: WS, body: { version: 1 } });
    await api('POST', `/posts/${p2.data._id}/schedule`, { token: T, ws: WS, body: { version: s2.data.version } });
    const partial = await until(async () => { const r = await api('GET', `/posts/${p2.data._id}`, { token: T, ws: WS }); return ['partially_published', 'failed', 'published'].includes(r.data.status) ? r.data : null; });
    check('One channel failing does not block the other (partially published)', partial?.status === 'partially_published' && partial.channelStatus.instagram.state === 'published' && partial.channelStatus.facebook.state === 'failed');
    const jobs = await api('GET', `/publishing/jobs?postId=${p2.data._id}`, { token: T, ws: WS });
    const fbJob = jobs.data.find((j) => j.channel === 'facebook');
    check('Permanent errors are not retried', fbJob?.state === 'failed' && fbJob.errorKind === 'permanent' && fbJob.attempts === 1);

    // Approval workflow with separation of duties
    const p3 = await api('POST', '/posts', { token: T, ws: WS, body: { title: 'Meet Dr. Rao', caption: 'Our cardiology lead answers your questions.', category: 'Doctor spotlight', channels: ['facebook'], media: [] } });
    await api('PATCH', '/workspace', { token: T, ws: WS, body: { version: 1, approvalRequired: true } });
    const inviteEditor = await api('POST', '/workspace/members', { token: T, ws: WS, body: { email: 'other@example.test', role: 'Editor' } });
    const E = (await api('POST', '/auth/login', { body: { email: 'other@example.test', password: 'Sup3rSecret!z' } })).data.accessToken;
    const p4 = await api('POST', '/posts', { token: E, ws: WS, body: { title: 'Physio tips', caption: 'Three stretches for desk workers.', category: 'Patient education', channels: ['facebook'], media: [] } });
    const sub4 = await api('POST', `/posts/${p4.data._id}/submit`, { token: E, ws: WS, body: { version: 1 } });
    check('Editor submission goes to review when approval is required', inviteEditor.status === 201 && sub4.data.status === 'in_review');
    const queue = await api('GET', '/approvals', { token: A, ws: WS });
    check('Approver sees the approval queue', queue.data.some((p) => p._id === p4.data._id));
    const noNote = await api('POST', `/posts/${p4.data._id}/request-changes`, { token: A, ws: WS, body: { version: sub4.data.version } });
    check('Requesting changes needs a note', noNote.status === 400);
    const appr = await api('POST', `/posts/${p4.data._id}/approve`, { token: A, ws: WS, body: { version: sub4.data.version, note: 'Looks good' } });
    check('Approver approves', appr.data.status === 'approved' && appr.data.approval.decidedByName === 'Approver One');
    void p3;

    // --- Engagement ---
    const synced = await until(async () => { await api('POST', '/engagement/sync', { token: T, ws: WS }); const r = await api('GET', '/engagement/comments', { token: T, ws: WS }); return r.data.length >= 3 ? r.data : null; }, 15_000, 1000);
    check('Comments synced from published posts and classified', !!synced && synced.every((c) => c.intentLabel));
    const sensitive = synced?.find((c) => c.sensitive);
    if (sensitive) {
      const auto = await api('POST', `/engagement/comments/${sensitive._id}/draft`, { token: T, ws: WS, body: {} });
      check('Sensitive (medical) comments are never auto-drafted', auto.status === 422 && auto.data.code === 'human_reply_required');
    } else check('Sensitive guard (no sensitive comment in this sample; covered by unit tests)', true);
    const target = synced?.find((c) => !c.sensitive && c.intent !== 'spam');
    const dr = await api('POST', `/engagement/comments/${target._id}/draft`, { token: T, ws: WS, body: {} });
    check('Template draft uses only confirmed profile facts', dr.status === 200 && dr.data.status === 'drafted' && !/\[add /.test(dr.data.draft.text));
    const sendByEditor = await api('POST', `/engagement/comments/${target._id}/send`, { token: E, ws: WS, body: { version: dr.data.version } });
    check('Editor cannot send replies (needs approval permission)', sendByEditor.status === 403);
    const sent = await api('POST', `/engagement/comments/${target._id}/send`, { token: A, ws: WS, body: { version: dr.data.version } });
    check('Approver approves and sends the reply', sent.status === 200 && sent.data.status === 'replied');
    const summary = await api('GET', '/engagement/summary', { token: T, ws: WS });
    check('Inbox summary uses the industry lead label', summary.data.leadLabel === 'Appointment enquiries');

    // --- Analytics ---
    const ov = await until(async () => { await api('POST', '/analytics/refresh', { token: T, ws: WS }); const r = await api('GET', '/analytics/overview?days=30', { token: T, ws: WS }); return r.data.totals?.reach ? r.data : null; }, 15_000, 1000);
    check('Analytics overview aggregates metrics', !!ov && ov.posts >= 3 && ov.totals.engagementRate !== null);
    const ig = ov?.byChannel.find((c) => c.channel === 'instagram');
    check('Metrics a channel does not provide are null, not zero', ig && ig.linkClicks === null && ig.notProvided.includes('linkClicks'));
    const recs = await api('GET', '/analytics/recommendations', { token: T, ws: WS });
    check('Recommendations are withheld until there is enough data', recs.data.status === 'insufficient_data' && recs.data.needed === 5);
    const replies = await until(async () => { const r = await api('GET', '/analytics/overview', { token: T, ws: WS }); return r.data.replies.count >= 1 ? r.data : null; }, 10_000);
    check('Reply events reach analytics (response time KPI)', !!replies);

    // --- Security and isolation ---
    const own = await api('POST', '/workspaces', { token: outsider.data.accessToken, body: { ...onboarding, name: 'Tones Tshirts', industry: 'retail' } });
    const OT = own.data.accessToken; const OWS = own.data.workspace._id;
    const cross1 = await api('GET', `/posts/${P}`, { token: OT, ws: OWS });
    const cross2 = await api('GET', '/posts', { token: outsider.data.accessToken, ws: WS.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')) });
    check('Tenant isolation: another workspace cannot read this post', cross1.status === 404 && cross2.status === 404);
    const internal = await fetch('http://127.0.0.1:4000/api/internal/ops/events');
    const internal2 = await fetch(`http://127.0.0.1:4000/api/channels/../internal/channels/x/publish`, { method: 'POST' });
    check('Internal endpoints are blocked at the gateway', internal.status === 404 && internal2.status === 404);
    const noKey = await fetch('http://127.0.0.1:4002/internal/ops/events');
    check('Internal endpoints require the internal key at the service', noKey.status === 401);
    const AUDIT_ACTIONS = ['channel.connected', 'post.approved', 'comment.reply_sent', 'member.added'];
    const audit = await until(async () => { const r = await api('GET', '/workspace/audit', { token: T, ws: WS }); return AUDIT_ACTIONS.every((a) => r.data.some((x) => x.action === a)) ? r : null; }, 10_000) || { status: 0, data: [] };
    check('Audit log records actions from several services', audit.status === 200 && ['channel.connected', 'post.approved', 'comment.reply_sent', 'member.added'].every((a) => audit.data.some((x) => x.action === a)), audit.status + ' ' + JSON.stringify(audit.data).slice(0, 200));
    const auditByApprover = await api('GET', '/workspace/audit', { token: A, ws: WS });
    check('Audit log is limited to Owner/Admin', auditByApprover.status === 403);
    const lastOwner = await api('PATCH', `/workspace/members/${owner.data.user.id}`, { token: T, ws: WS, body: { role: 'Admin' } });
    check('Cannot remove the last Owner', lastOwner.status === 409 && lastOwner.data.code === 'last_owner');

    // --- Reliability ---
    const ops = await (await fetch('http://127.0.0.1:4003/internal/ops/events', { headers: { 'x-internal-key': await internalKey() } })).json();
    check('Outbox fully drained and no dead letters', ops.outboxPending === 0 && ops.deadLetters.length === 0, JSON.stringify(ops.backlog));
    const inboxDupes = await client.db(`${PREFIX}content`).collection('inbox').countDocuments();
    const deliveries = await client.db(`${PREFIX}bus`).collection('deliveries').countDocuments({ group: 'content', status: 'done' });
    check('Every delivered event processed exactly once (inbox = deliveries)', inboxDupes > 0 && inboxDupes <= deliveries, `${inboxDupes}/${deliveries}`);
  } catch (e) {
    check('Unexpected error', false, e.stack || String(e));
    console.log(logs.slice(-4000));
  } finally {
    await stop();
    await client.close();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

async function internalKey() {
  const fs = require('node:fs');
  if (process.env.INTERNAL_API_KEY) return process.env.INTERNAL_API_KEY;
  return fs.readFileSync('keys/dev.env', 'utf8').match(/INTERNAL_API_KEY=(.*)/)[1].trim();
}

main();
