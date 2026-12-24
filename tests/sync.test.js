import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { connectToken, syncToken } from '../extension/github.js';
import { githubTokenForm, normalizeRepositoryName } from '../extension/repository.js';
import { problemReadme } from '../extension/solution.js';

const token = 'github_pat_' + 'a'.repeat(24);
const repo = { id: 42, full_name: 'owner/solutions', private: true, default_branch: 'main' };
const submission = {
  id: '101', slug: 'two-sum', language: 'python3', code: '# café 🧩\nreturn a + b\n',
  acceptedAt: '2026-11-20T18:00:00.000Z',
  problem: { frontendId: '1', paidOnly: false, descriptionMarkdown: 'A complete fixture description.' },
};
const base = 'https://api.github.com/repos/owner/solutions';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('GitHub token templates prefill the repository details and use GitHub’s supported lifetime options', () => {
  const repository = 'https://github.com/owner/my-solutions.git';
  const form = new URL(githubTokenForm(repository));
  assert.equal(form.origin + form.pathname, 'https://github.com/settings/personal-access-tokens/new');
  assert.deepEqual(Object.fromEntries(form.searchParams), {
    name: 'SolveToGit - LeetCode to Github Sync',
    description: 'Sync LeetCode solutions to owner/my-solutions. Choose Only select repositories and select only my-solutions.',
    target_name: 'owner',
    expires_in: '365',
    contents: 'write',
  });
  const noExpiration = new URL(githubTokenForm(repository, true));
  assert.equal(noExpiration.searchParams.get('expires_in'), 'none');
  assert.equal(noExpiration.searchParams.get('name'), 'SolveToGit - LeetCode to Github Sync');
  const longRepo = `owner/${'a'.repeat(100)}`;
  const longForm = new URL(githubTokenForm(longRepo));
  assert.equal(longForm.searchParams.get('name'), 'SolveToGit - LeetCode to Github Sync');
  assert.ok(longForm.searchParams.get('description').includes(longRepo));
  assert.throws(() => githubTokenForm('https://example.com/owner/repo'), /GitHub repository URL/);
});

test('direct setup accepts a full GitHub repository URL and sends only a fine-grained token', async t => {
  const reply = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, base);
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    return json(repo);
  });
  await assert.rejects(connectToken('owner/solutions', 'ghp_example'), /fine-grained/);
  await assert.rejects(connectToken('https://github.com.example/owner/solutions', token), /GitHub repository URL/);
  await assert.rejects(connectToken('https://user@example.com/owner/solutions', token), /GitHub repository URL/);
  assert.equal(reply.mock.callCount(), 0);
  const connection = await connectToken(' https://github.com/owner/solutions.git?ref=example ', token);
  assert.equal(connection.repository.id, 42);
  assert.equal(normalizeRepositoryName('github.com/owner/solutions/tree/main'), 'owner/solutions');
  assert.equal(normalizeRepositoryName('owner/solutions/'), 'owner/solutions');
});

test('direct sync refuses a renamed, replaced, or newly public repository before accessing Git data', async t => {
  const reply = t.mock.method(globalThis, 'fetch', async () => json(repo));
  const connection = await connectToken('owner/solutions', token);
  for (const changed of [new Response(null, { status: 301 }), json({ ...repo, id: 43 }), json({ ...repo, private: false })]) {
    reply.mock.mockImplementationOnce(async () => changed);
    await assert.rejects(syncToken(connection, submission));
  }
  assert.deepEqual(reply.mock.calls.map(call => call.arguments[0]), Array(4).fill(base));
  assert.ok(reply.mock.calls.every(call => call.arguments[1].cache === 'no-store'));
});

function runtimeEvent() {
  return { addListener(listener) { this.listener = listener; } };
}

function mockBrowser(t) {
  const storage = { repositoryDraft: 'https://github.com/owner/solutions' };
  const session = { tokenDraft: 'temporary fixture' };
  let access;
  const feedback = [];
  const badges = new Map();
  const pages = new Map([[1, 'two-sum'], [2, 'add-two-numbers'], [3, null]]);
  const runtime = {
    id: 'test-id', getURL: path => `chrome-extension://test-id/${path}`,
    onMessage: runtimeEvent(), onInstalled: runtimeEvent(), onStartup: runtimeEvent(),
    async sendMessage() {},
  };
  const chrome = {
    runtime,
    storage: {
      local: {
        async setAccessLevel(value) { access = value.accessLevel; },
        async get() { return structuredClone(storage); },
        async set(value) { Object.assign(storage, structuredClone(value)); },
        async remove(key) { delete storage[key]; },
      },
      session: {
        async get() { return structuredClone(session); },
        async set(value) { Object.assign(session, structuredClone(value)); },
        async remove(key) { delete session[key]; },
      },
    },
    action: { async setBadgeText(value) { badges.set(value.tabId, value.text); }, async setBadgeBackgroundColor() {} },
    tabs: {
      onUpdated: runtimeEvent(), onRemoved: runtimeEvent(), onReplaced: runtimeEvent(), onActivated: runtimeEvent(),
      async query() { return [{ id: 1 }]; },
      async sendMessage(tabId, data) {
        if (data.type === 'relay.readContext') {
          if (!pages.has(tabId)) throw new Error('No LeetCode content script');
          return { slug: pages.get(tabId) };
        }
        if (data.type === 'relay.feedback') feedback.push({ tabId, ...data });
      },
    },
    alarms: { onAlarm: runtimeEvent(), async get() {}, async create() {} },
  };
  globalThis.chrome = chrome;
  t.after(() => { delete globalThis.chrome; });
  const popup = { id: runtime.id, url: runtime.getURL('popup.html') };
  const send = (message, sender = popup) => new Promise(resolve => {
    if (!runtime.onMessage.listener(message, sender, resolve)) resolve(undefined);
  });
  return { chrome, storage, session, feedback, badges, popup, send, get access() { return access; } };
}

test('the background restores pending code after restart and restricts which senders can sync', async t => {
  const browser = mockBrowser(t);
  const { chrome, storage, session, feedback, badges, popup, send } = browser;
  const github = mockDestination(t);
  await import('../extension/background.js?initial');
  const leetcode = { origin: 'https://leetcode.com', url: 'https://leetcode.com/problems/two-sum/', frameId: 0, tab: { id: 1 } };
  const connect = { type: 'relay.connectToken', name: 'owner/solutions', token };
  assert.equal(await send(connect, leetcode), undefined);
  const connected = await send(connect, popup);
  assert.equal(connected.repository.id, 42);
  assert.equal(connected.includeProblemText, true);
  assert.equal(connected.saveAtRoot, false);
  assert.equal(await send({ type: 'relay.setSaveAtRoot', enabled: true }, leetcode), undefined);
  assert.equal(storage.repositoryDraft, undefined);
  assert.equal(session.tokenDraft, undefined);
  assert.equal(browser.access, 'TRUSTED_CONTEXTS');
  assert.equal(await send({ type: 'leetcode.accepted', submission }, popup), undefined);
  assert.equal(await send({ type: 'leetcode.accepted', submission }, { ...leetcode, frameId: 1 }), undefined);
  await send({ type: 'leetcode.context', slug: 'two-sum' }, leetcode);
  await send({ type: 'leetcode.context', slug: 'add-two-numbers' }, { ...leetcode, tab: { id: 2 } });

  github.offline = true;
  const input = { ...submission, saveAtRoot: true };
  assert.deepEqual(await send({ type: 'leetcode.accepted', submission: input }, leetcode), { ok: true, queued: true });
  for (let poll = 0; !storage.relay.error && poll < 20; poll += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(storage.relay.pending[0].submission.code, submission.code);
  assert.equal(storage.relay.pending[0].submission.includeProblemText, true);
  assert.equal(storage.relay.pending[0].submission.problem.descriptionMarkdown, 'A complete fixture description.');
  assert.ok(storage.relay.error.nextAt > Date.now());
  assert.deepEqual(feedback.map(item => item.status), ['queued', 'delayed']);
  const otherPending = await send({ type: 'relay.status', tabId: 2 }, popup);
  assert.equal(otherPending.pending, 0);
  assert.equal(otherPending.totalPending, 1);
  assert.equal(otherPending.error, null);
  assert.equal(otherPending.queueIssue.title, 'Two Sum');
  assert.equal(otherPending.queueIssue.nextAt, storage.relay.error.nextAt);
  assert.equal(Object.hasOwn(otherPending.queueIssue, 'code'), false);
  assert.equal((await send({ type: 'relay.skipBlockedSubmission', id: submission.id }, popup)).ok, false);

  github.offline = false;
  await import('../extension/background.js?restarted');
  const state = await send({ type: 'relay.retry' }, popup);
  assert.equal(state.pending, 0);
  assert.equal(state.last.outcome, 'created');
  assert.equal(state.last.readmeUrl, 'https://github.com/owner/solutions/blob/main/solutions/1-two-sum/README.md');
  assert.equal(feedback.at(-1).tabId, 1);
  assert.equal(feedback.at(-1).status, 'created');
  assert.equal(badges.get(1), '✓');
  assert.equal(badges.get(2), '');
  assert.equal(JSON.stringify(state).includes(token), false);
  assert.equal(state.page, 'problem');
  assert.equal(state.saved, true);
  for (const [tabId, expected] of [[2, 'problem'], [3, 'leetcode'], [4, 'other']]) {
    const unseen = await send({ type: 'relay.status', tabId }, popup);
    assert.equal(unseen.page, expected);
    assert.equal(unseen.last, null);
    assert.equal(unseen.saved, false);
  }
  assert.deepEqual(await send({ type: 'leetcode.accepted', submission }, leetcode), { ok: true, queued: false });
  assert.equal(github.updates.length, 1);
  await send({ type: 'leetcode.context', slug: 'add-two-numbers' }, leetcode);
  assert.equal(badges.get(1), '');
  await send({ type: 'leetcode.context', slug: 'two-sum' }, leetcode);
  assert.equal(badges.get(1), '✓');
  chrome.tabs.onUpdated.listener(1, { status: 'loading' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(badges.get(1), '');
  assert.equal((await send({ type: 'relay.setProblemText', enabled: false }, popup)).includeProblemText, false);
  assert.equal((await send(connect, popup)).includeProblemText, false);

  github.offline = true;
  const next = { ...submission, id: '102', slug: 'add-two-numbers', problem: { frontendId: '2' } };
  const nextPage = { ...leetcode, url: 'https://leetcode.com/problems/add-two-numbers/', tab: { id: 2 } };
  assert.deepEqual(await send({ type: 'leetcode.accepted', submission: next }, nextPage), { ok: true, queued: true });
  assert.equal((await send({ type: 'relay.setSaveAtRoot', enabled: true, tabId: 2 }, popup)).saveAtRoot, true);
  github.offline = false;
  const root = await send({ type: 'relay.retry', tabId: 2 }, popup);
  assert.equal(root.last.readmeUrl, 'https://github.com/owner/solutions/blob/main/2-add-two-numbers/README.md');
  assert.equal((await send({ type: 'relay.disconnect' }, popup)).saveAtRoot, true);
  assert.equal((await send(connect, popup)).saveAtRoot, true);
  assert.equal((await send({ type: 'relay.setSaveAtRoot', enabled: false }, popup)).saveAtRoot, false);
  assert.equal((await send({ type: 'relay.status' }, popup)).saveAtRoot, false);

  github.rejection = { status: 422, message: 'Rejected' };
  const blocked = { ...submission, id: '103' };
  const waiting = { ...next, id: '104' };
  const skip = { type: 'relay.skipBlockedSubmission', id: blocked.id };
  assert.deepEqual(await send({ type: 'leetcode.accepted', submission: blocked }, leetcode), { ok: true, queued: true });
  for (let poll = 0; !storage.relay.error && poll < 20; poll += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(await send({ type: 'leetcode.accepted', submission: waiting }, nextPage), { ok: true, queued: true });
  const blockedStatus = await send({ type: 'relay.status', tabId: 2 }, popup);
  assert.equal(blockedStatus.pending, 1);
  assert.equal(blockedStatus.error, null);
  assert.deepEqual(blockedStatus.queueIssue, {
    id: blocked.id, slug: blocked.slug, title: 'Two Sum', nextAt: null,
    message: 'GitHub rejected the branch update (HTTP 422). Check repository permissions and branch rules.',
  });
  assert.equal(await send(skip, leetcode), undefined);
  assert.equal((await send({ ...skip, id: waiting.id }, popup)).ok, false);
  assert.deepEqual(storage.relay.pending.map(item => item.submission.id), [blocked.id, waiting.id]);

  github.rejection = null;
  const skipped = await send(skip, popup);
  assert.equal(skipped.ok, true);
  assert.equal(skipped.queueIssue, null);
  for (let poll = 0; storage.relay.pending.length && poll < 20; poll += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(storage.relay.pending.length, 0);
  assert.equal(storage.relay.last.id, waiting.id);
  assert.deepEqual(await send({ type: 'leetcode.accepted', submission: blocked }, leetcode), { ok: true, queued: false });
});

const oldBranchError = 'GitHub rejected the commit. Check whether the default branch allows direct writes.';
const queued = { ...submission, includeProblemText: true };

function pendingQueue(error, submissions = [queued]) {
  return {
    connection: { mode: 'token', token, repository: { id: repo.id, fullName: repo.full_name, private: true } },
    error, last: null, recent: [],
    pending: submissions.map((item, index) => ({ submission: item, attempts: index ? 0 : 1, tabId: index + 1 })),
  };
}

// Return a Git tree for the first submission, as if another device already saved it.
function savedFiles() {
  const bytes = Buffer.from(queued.code);
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const content = Buffer.from(problemReadme(queued).content).toString('base64');
  const solutions = 'c'.repeat(40);
  const folder = 'd'.repeat(40);
  const readme = 'e'.repeat(40);
  return {
    ['/trees/' + 'b'.repeat(40)]: { tree: [{ type: 'tree', mode: '040000', path: 'solutions', sha: solutions }] },
    ['/trees/' + solutions]: { tree: [{ type: 'tree', mode: '040000', path: '1-two-sum', sha: folder }] },
    ['/trees/' + folder]: { tree: [
      { type: 'blob', mode: '100644', path: 'README.md', sha: readme },
      { type: 'blob', mode: '100644', path: 'python3.py', sha },
    ] },
    ['/blobs/' + readme]: { encoding: 'base64', content },
  };
}

function mockDestination(t) {
  const head = 'a'.repeat(40);
  const root = 'b'.repeat(40);
  const github = { files: {}, updates: [], rejection: null };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (github.offline) throw new TypeError('offline');
    if (url === base) return json(repo);
    const path = url.slice(`${base}/git`.length);
    if (path === '/ref/heads/main') {
      assert.equal(options.cache, 'no-store');
      return json({ ref: 'refs/heads/main', object: { type: 'commit', sha: head } });
    }
    if (path === '/commits/' + head) return json({ tree: { sha: root } });
    if (github.files[path]) return json(github.files[path]);
    if (path === '/trees/' + root) return json({ tree: [] });
    if (path === '/blobs' || path === '/trees') return json({ sha: 'f'.repeat(40) });
    if (path === '/commits') {
      github.updates.push(JSON.parse(options.body).message);
      return json({ sha: '1'.repeat(40) });
    }
    assert.equal(path, '/refs/heads/main');
    assert.equal(JSON.parse(options.body).force, false);
    return github.rejection ? json({ message: github.rejection.message }, github.rejection.status) : json({});
  });
  return github;
}

test('upgrading a stuck v0.3.1 queue recognizes a saved solution and syncs the next one once', async t => {
  const { chrome, storage, feedback } = mockBrowser(t);
  const github = mockDestination(t);
  github.files = savedFiles();
  const second = { ...queued, id: '102', slug: 'add-two-numbers', problem: { frontendId: '2' } };
  storage.relay = pendingQueue({ message: oldBranchError, nextAt: null }, [queued, second]);
  await import('../extension/background.js?upgrade');
  await Promise.all([
    chrome.runtime.onInstalled.listener({ reason: 'update', previousVersion: '0.3.1' }),
    chrome.alarms.onAlarm.listener({ name: 'leetrelay-sync' }),
  ]);
  assert.equal(storage.relay.error, null);
  assert.deepEqual(storage.relay.recent, ['101', '102']);
  assert.deepEqual(storage.relay.pending, []);
  assert.deepEqual(feedback.map(message => message.status), ['unchanged', 'created']);
  assert.equal(github.updates.length, 1);
  assert.match(github.updates[0], /submission 102/);
});

test('a delayed non-fast-forward recovers on the next due alarm without a second write', async t => {
  const { chrome, storage, send } = mockBrowser(t);
  const github = mockDestination(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  github.rejection = { status: 422, message: 'Update is not a fast forward. Private detail.' };
  storage.relay = pendingQueue(null);
  await import('../extension/background.js?delayed');
  await chrome.runtime.onStartup.listener();
  const state = await send({ type: 'relay.status', tabId: 2 });
  assert.equal(state.queueIssue.nextAt, now + 60000);
  assert.doesNotMatch(state.queueIssue.message, /Private detail/);
  github.files = savedFiles();
  await chrome.alarms.onAlarm.listener({ name: 'leetrelay-sync' });
  assert.equal(storage.relay.pending.length, 1);
  now += 3 * 86400000;
  await import('../extension/background.js?resumed');
  await chrome.alarms.onAlarm.listener({ name: 'leetrelay-sync' });
  assert.equal(storage.relay.last.outcome, 'unchanged');
  assert.equal(storage.relay.pending.length, 0);
  assert.equal(github.updates.length, 1);
});

test('repeated conflicts stop after two scheduled retries, even across restarts', async t => {
  const { chrome, storage, feedback, send } = mockBrowser(t);
  const github = mockDestination(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  github.rejection = { status: 409, message: 'Conflict' };
  storage.relay = pendingQueue({ message: oldBranchError, nextAt: null });
  for (const delay of [60000, 120000, null]) {
    await import(`../extension/background.js?conflict=${delay}`);
    await chrome.runtime.onStartup.listener();
    assert.equal(storage.relay.error.nextAt, delay ? now + delay : null);
    now += delay ?? 86400000;
  }
  assert.equal(feedback.at(-1).status, 'blocked');
  await chrome.alarms.onAlarm.listener({ name: 'leetrelay-sync' });
  assert.equal(github.updates.length, 3);
  assert.equal(storage.relay.pending[0].submission.id, submission.id);
  github.rejection = null;
  assert.equal((await send({ type: 'relay.retry' })).totalPending, 0);
});

test('an actual rejection after the legacy retry stays blocked and other permanent errors stay untouched', async t => {
  const { chrome, storage } = mockBrowser(t);
  const github = mockDestination(t);
  github.rejection = { status: 422, message: 'Protected branch update failed' };
  storage.relay = pendingQueue({ message: oldBranchError, nextAt: null });
  await import('../extension/background.js?protected');
  await chrome.runtime.onInstalled.listener({ reason: 'update' });
  assert.match(storage.relay.error.message, /HTTP 422/);
  assert.equal(storage.relay.error.nextAt, null);
  await chrome.runtime.onStartup.listener();
  assert.equal(github.updates.length, 1);
  const revoked = pendingQueue({ message: 'GitHub connection expired or was revoked. Reconnect to retry.', nextAt: null });
  storage.relay = structuredClone(revoked);
  await chrome.runtime.onInstalled.listener({ reason: 'update' });
  assert.equal(github.updates.length, 1);
  assert.deepEqual(storage.relay, revoked);
});
