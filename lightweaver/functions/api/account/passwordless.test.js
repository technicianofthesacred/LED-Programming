import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare } from 'miniflare';

import { handleAccountPagesRequest } from './[[path]].js';
import { handleLibraryPagesRequest } from '../library/[[path]].js';
import { createD1AccountStore } from '../library/_shared/accountStore.js';
import { createDefaultProject } from '../../../src/lib/projectModel.js';

const ROOT = 'https://studio.example.test';
const EMAIL = 'founder@example.test';
const clockStart = Date.parse('2026-08-01T00:00:00.000Z');

const credentials = {
  STUDIO_PASSWORDLESS_AUTH_ENABLED: 'true',
  STUDIO_GOOGLE_CLIENT_ID: 'lightweaver-test.apps.googleusercontent.com',
  STUDIO_GOOGLE_CLIENT_SECRET: 'google-test-client-secret',
  STUDIO_AUTH_CODE_KEY: 'test-key-that-is-32-characters-long',
  STUDIO_EMAIL_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  STUDIO_EMAIL_API_TOKEN: 'email-test-token',
  STUDIO_EMAIL_FROM: 'studio@example.test',
};

async function fixture(t) {
  const miniflare = new Miniflare({
    compatibilityDate: '2026-07-15',
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    d1Databases: ['PROJECTS_DB'],
    r2Buckets: ['PROJECT_BLOBS'],
  });
  t.after(() => miniflare.dispose());
  const db = await miniflare.getD1Database('PROJECTS_DB');
  for (const name of ['0001_cloud_project_library', '0002_account_access', '0003_account_session_generation']) {
    const migration = await readFile(new URL(`../../../migrations/${name}.sql`, import.meta.url), 'utf8');
    for (const statement of migration.split(';').map(value => value.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
  const env = { PROJECTS_DB: db, PROJECT_BLOBS: await miniflare.getR2Bucket('PROJECT_BLOBS'), ...credentials };
  let time = clockStart;
  const accountStore = createD1AccountStore(env, { now: () => time, passwordIterations: 1000 });
  const owner = await accountStore.createAccount({
    username: 'founder', displayName: 'Studio founder', role: 'owner', temporaryPassword: 'unused-temporary-password',
  });
  const mail = [];
  let exchange;
  const waits = [];
  const providerFetch = async (url, options) => {
    assert.equal(options.redirect, 'manual', 'Workers require manual handling of provider redirects');
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      assert.ok(exchange, 'unexpected Google token exchange');
      return exchange(options);
    }
    assert.equal(String(url), 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/email/sending/send');
    const sent = JSON.parse(options.body);
    assert.equal(options.headers.authorization, 'Bearer email-test-token');
    mail.push(sent);
    return Response.json({ success: true, result: { queued: [sent.to], delivered: [] } });
  };
  async function request(path, { body, sameOrigin = true, headers = {}, options = {} } = {}) {
    const response = await handleAccountPagesRequest({
      env,
      request: new Request(`${ROOT}/api/account/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'cf-connecting-ip': '192.0.2.2', ...headers, ...(body ? {
          'content-type': 'application/json',
          origin: sameOrigin ? ROOT : 'https://other.example.test',
        } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
      waitUntil: promise => waits.push(promise),
    }, { accountStore, now: () => time, providerFetch, ...options });
    await Promise.all(waits.splice(0));
    return response;
  }
  async function migrateAndLink(email = EMAIL) {
    const migration = await readFile(new URL('../../../migrations/0004_studio_passwordless.sql', import.meta.url), 'utf8');
    for (const statement of migration.split(';').map(value => value.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
    await db.prepare('INSERT INTO account_sign_in_emails (email, account_id) VALUES (?, ?)')
      .bind(email, owner.id).run();
  }
  function library(path, cookie, body, method = body ? 'POST' : 'GET') {
    return handleLibraryPagesRequest({
      env,
      request: new Request(`${ROOT}/api/library/${path}`, {
        method,
        headers: { cookie, ...(body ? { 'content-type': 'application/json', origin: ROOT } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
    }, { accountStore });
  }
  return { env, db, owner, accountStore, mail, request, library, migrateAndLink, advance: ms => { time += ms; },
    setExchange: handler => { exchange = handler; } };
}

function codeFrom(mail) { return mail.text.match(/\b\d{6}\b/)[0]; }
function cookieFrom(response) {
  const header = response.headers.getSetCookie().find(value => value.startsWith('__Host-lightweaver_session='));
  assert.ok(header);
  return header.split(';')[0];
}

test('passwordless readiness fails closed until D1 migration and an approved owner exist', async t => {
  const f = await fixture(t);
  const pending = await f.request('methods');
  assert.equal(pending.status, 200);
  assert.deepEqual(await pending.json(), { enabled: true, google: false, email: false });
  await f.migrateAndLink();
  const response = await f.request('methods');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { enabled: true, google: true, email: true });
  f.env.STUDIO_PASSWORDLESS_AUTH_ENABLED = 'false';
  assert.deepEqual(await (await f.request('methods')).json(), { enabled: false, google: false, email: false });
});

test('only an owner can invite buyers by email, and a buyer can open only the artwork assigned to their account', async t => {
  const f = await fixture(t);
  await f.migrateAndLink();
  async function signIn(email) {
    await f.request('email/start', { body: { email } });
    assert.equal(f.mail.at(-1).to, email);
    return cookieFrom(await f.request('email/verify', { body: { email, code: codeFrom(f.mail.at(-1)) } }));
  }
  const owner = await signIn(EMAIL);
  const buyerEmail = 'buyer@custom.example';
  const invite = { email: buyerEmail, displayName: 'Artwork buyer', role: 'customer' };
  const invited = await f.library('accounts', owner, invite);
  assert.equal(invited.status, 201);
  const { account: buyerAccount } = await invited.json();
  assert.equal(buyerAccount.email, buyerEmail);
  assert.equal(buyerAccount.mustChangePassword, false);
  const duplicate = await f.library('accounts', owner, invite);
  assert.equal(duplicate.status, 409);
  assert.equal((await f.db.prepare('SELECT COUNT(*) AS count FROM accounts').first()).count, 2);

  async function art(id) {
    const response = await f.library('projects', owner, {
      title: id, project: { version: 3, id, name: id, layout: { strips: [] }, pattern: {}, show: {}, live: {}, devices: {} },
    });
    assert.equal(response.status, 201);
    return (await response.json()).project;
  }
  const assignedArt = await art('assigned-artwork');
  const unassignedArt = await art('unassigned-artwork');
  const assigned = await f.library(`accounts/${buyerAccount.id}/assignments`, owner, { projectId: assignedArt.id });
  assert.equal(assigned.status, 201);
  const { assignment } = await assigned.json();

  const buyer = await signIn(buyerEmail);
  const visible = await (await f.library('projects', buyer)).json();
  assert.deepEqual(visible.projects.map(project => project.id), [assignment.draftProjectId]);
  assert.equal((await f.library(`projects/${assignment.draftProjectId}`, buyer)).status, 200);
  assert.equal((await f.library(`projects/${unassignedArt.id}`, buyer)).status, 404);
  assert.equal((await f.library('accounts', buyer, { ...invite, email: 'else@custom.example' })).status, 403);
  await f.db.prepare('DELETE FROM account_sign_in_emails WHERE email = ?').bind(buyerEmail).run();
  assert.equal((await f.library('projects', buyer)).status, 401);
});

test('email code is delivered only for approved addresses and creates the same native owner session exactly once', async t => {
  const f = await fixture(t);
  await f.migrateAndLink();
  const unknown = await f.request('email/start', { body: { email: 'other@example.test' } });
  const crossSite = await f.request('email/start', { body: { email: EMAIL }, sameOrigin: false });
  assert.equal(crossSite.status, 403);
  assert.equal(f.mail.length, 0);
  const issued = await f.request('email/start', { body: { email: EMAIL.toUpperCase() } });
  assert.deepEqual(await issued.json(), await unknown.json());
  assert.equal(issued.status, unknown.status);
  assert.equal(f.mail.length, 1);
  assert.equal(f.mail[0].to, EMAIL);
  await f.request('email/start', { body: { email: EMAIL } });
  assert.equal(f.mail.length, 1, 'resend respects the cooldown');

  const code = codeFrom(f.mail[0]);
  const stored = await f.db.prepare('SELECT * FROM account_email_challenges').first();
  assert.equal(JSON.stringify(stored).includes(code), false);
  const attempts = await Promise.all([1, 2].map(() => f.request('email/verify', { body: { email: EMAIL, code } })));
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 401]);
  const cookie = cookieFrom(attempts.find(response => response.ok));
  assert.match(cookie, /^__Host-lightweaver_session=/);
  const verified = await (await f.request('session', { headers: { cookie } })).json();
  assert.deepEqual(verified.session, {
    username: 'founder', displayName: 'Studio founder', role: 'owner', mustChangePassword: false,
  });
  const sessions = (await f.db.prepare('SELECT account_id FROM account_sessions').all()).results;
  assert.deepEqual(sessions, [{ account_id: f.owner.id }]);
  f.env.STUDIO_PASSWORDLESS_AUTH_ENABLED = 'false';
  // Use the rollback deployment's store rather than the injected enabled store.
  const disabledSession = await handleAccountPagesRequest({
    env: f.env,
    request: new Request(`${ROOT}/api/account/session`, { headers: { cookie } }),
  }, { accountStore: createD1AccountStore(f.env, { now: () => clockStart, passwordIterations: 1000 }) });
  assert.equal(disabledSession.status, 401);
});

test('Resend delivers a Studio code using its sending key without a Cloudflare account ID', async t => {
  const f = await fixture(t);
  await f.migrateAndLink();
  f.env.STUDIO_EMAIL_PROVIDER = 'resend';
  delete f.env.STUDIO_EMAIL_ACCOUNT_ID;
  assert.equal((await (await f.request('methods')).json()).email, true);
  let sent;
  const start = await f.request('email/start', {
    body: { email: EMAIL },
    options: { providerFetch: async (url, options) => {
      assert.equal(url, 'https://api.resend.com/emails');
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.authorization, 'Bearer email-test-token');
      sent = JSON.parse(options.body);
      return Response.json({ id: 'c4ad7fce-4210-4ed6-b404-6dddb83ba94b' });
    } },
  });
  assert.equal(start.status, 202);
  assert.equal(sent.to, EMAIL);
  assert.equal(sent.from, credentials.STUDIO_EMAIL_FROM);
  const verified = await f.request('email/verify', { body: { email: EMAIL, code: codeFrom(sent) } });
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).session.role, 'owner');
});

test('email codes expire, run out of attempts, and fail after the approved account changes', async t => {
  const f = await fixture(t);
  await f.migrateAndLink();
  await f.request('email/start', { body: { email: EMAIL } });
  const expired = codeFrom(f.mail.at(-1));
  f.advance(10 * 60 * 1000 + 1);
  assert.equal((await f.request('email/verify', { body: { email: EMAIL, code: expired } })).status, 401);

  await f.request('email/start', { body: { email: EMAIL } });
  const correct = codeFrom(f.mail.at(-1));
  const wrong = correct === '000000' ? '111111' : '000000';
  for (let n = 0; n < 5; n += 1) {
    assert.equal((await f.request('email/verify', { body: { email: EMAIL, code: wrong } })).status, 401);
  }
  assert.equal((await f.request('email/verify', { body: { email: EMAIL, code: correct } })).status, 401);

  f.advance(60_001);
  await f.request('email/start', { body: { email: EMAIL } });
  const oldGeneration = codeFrom(f.mail.at(-1));
  await f.db.prepare('UPDATE accounts SET session_generation = 1 WHERE id = ?').bind(f.owner.id).run();
  assert.equal((await f.request('email/verify', { body: { email: EMAIL, code: oldGeneration } })).status, 401);
});

test('an unmapped legacy owner cannot be the only owner with sign-in enabled', async t => {
  const f = await fixture(t);
  await f.migrateAndLink();
  const accounts = createD1AccountStore(f.env, { passwordIterations: 1000 });
  await accounts.createAccount({
    username: 'legacy-owner', displayName: 'Legacy owner', role: 'owner', temporaryPassword: 'unused-temporary-password',
  });
  await assert.rejects(accounts.setAccountRole({ id: f.owner.id, role: 'worker' }), { code: 'last_owner_required' });
  await assert.rejects(accounts.setAccountStatus({ id: f.owner.id, status: 'disabled' }), { code: 'last_owner_required' });
  assert.equal((await accounts.getAccount(f.owner.id)).role, 'owner');
  assert.equal((await accounts.getAccount(f.owner.id)).status, 'active');
});

test('Google returns to Studio only after matching browser state, PKCE, nonce and an approved Google subject', async t => {
  const f = await fixture(t);
  await f.migrateAndLink('founder@gmail.com');
  const keys = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...await exportJWK(keys.publicKey), kid: 'tests' };
  const googleJwks = createLocalJWKSet({ keys: [jwk] });

  async function attempt({ wrongState, wrongNonce, subject = 'known-google-sub', email = 'founder@gmail.com' } = {}) {
    const started = await f.request('google/start?returnTo=https://other.example.test/');
    assert.equal(started.status, 302);
    const authorization = new URL(started.headers.get('location'));
    assert.equal(authorization.origin, 'https://accounts.google.com');
    assert.equal(authorization.searchParams.get('redirect_uri'), `${ROOT}/api/account/google/callback`);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    const state = authorization.searchParams.get('state');
    const nonce = authorization.searchParams.get('nonce');
    const cookie = started.headers.getSetCookie()[0].split(';')[0];

    f.setExchange(async options => {
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('redirect_uri'), `${ROOT}/api/account/google/callback`);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')));
      assert.equal(Buffer.from(digest).toString('base64url'), authorization.searchParams.get('code_challenge'));
      const token = await new SignJWT({
        nonce: wrongNonce ? 'invalid' : nonce, email, email_verified: true,
      }).setProtectedHeader({ alg: 'RS256', kid: 'tests' })
        .setSubject(subject).setIssuer('https://accounts.google.com').setAudience(credentials.STUDIO_GOOGLE_CLIENT_ID)
        .setIssuedAt(clockStart / 1000).setExpirationTime(clockStart / 1000 + 60).sign(keys.privateKey);
      return Response.json({ id_token: token });
    });
    const callbackPath = `google/callback?state=${wrongState ? 'wrong' : state}&code=google-code`;
    const response = await f.request(callbackPath, { headers: { cookie }, options: { googleJwks } });
    return { response, callbackPath, cookie };
  }

  for (const bad of [{ wrongState: true }, { wrongNonce: true }, { email: 'other@example.com' }]) {
    const { response } = await attempt(bad);
    assert.equal(response.headers.get('location'), '/?lwSignIn=error');
    assert.equal(response.headers.getSetCookie().some(value => value.startsWith('__Host-lightweaver_session=')), false);
  }
  const { response, callbackPath, cookie } = await attempt();
  assert.equal(response.headers.get('location'), '/?lwSignIn=success');
  const existing = await f.db.prepare('SELECT account_id, google_subject FROM account_sign_in_emails').first();
  assert.deepEqual(existing, { account_id: f.owner.id, google_subject: 'known-google-sub' });
  assert.equal((await f.request('session', { headers: { cookie: cookieFrom(response) } })).status, 200);
  assert.equal((await f.request(callbackPath, { headers: { cookie }, options: { googleJwks } })).headers.get('location'), '/?lwSignIn=error');
  assert.equal((await attempt({ subject: 'different-google-sub' })).response.headers.get('location'), '/?lwSignIn=error');
});

test('Mandala returns a Studio session for the same approved identity and role', async t => {
  const f = await fixture(t);
  f.env.STUDIO_MANDALA_SIGN_IN_ENABLED = 'true';
  delete f.env.STUDIO_GOOGLE_CLIENT_SECRET;
  await f.migrateAndLink('founder@gmail.com');
  const migration = await readFile(new URL('../../../migrations/0005_mandala_account_link.sql', import.meta.url), 'utf8');
  for (const statement of migration.split(';').map(value => value.trim()).filter(Boolean)) {
    await f.db.prepare(statement).run();
  }
  assert.equal((await (await f.request('methods')).json()).google, true);
  const claims = { email: 'founder@gmail.com', email_verified: true, subject: 'mandala-founder', google_subject: 'google-founder' };
  async function start() {
    const started = await f.request('google/start');
    const authorize = new URL(started.headers.get('location'));
    assert.equal(authorize.origin + authorize.pathname, 'https://mandalacodes.com/api/auth/lightweaver/authorize');
    const state = authorize.searchParams.get('state');
    const path = `mandala/callback?code=grant&state=${state}`;
    const cookie = started.headers.getSetCookie()[0].split(';')[0];
    const callback = (body = claims, overrides = {}) => f.request(path, {
      headers: { cookie },
      options: { async providerFetch(url, options) {
        assert.equal(url, 'https://mandalacodes.com/api/auth/lightweaver/exchange');
        assert.equal(options.redirect, 'manual');
        const payload = JSON.parse(options.body);
        assert.equal(payload.code, 'grant');
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload.code_verifier));
        assert.equal(Buffer.from(digest).toString('base64url'), authorize.searchParams.get('code_challenge'));
        return Response.json(body);
      } }, ...overrides,
    });
    return { callback, path, cookie };
  }

  const { callback, path, cookie } = await start();
  assert.equal((await callback(claims, { headers: {} })).headers.get('location'), '/?lwSignIn=error');
  assert.equal((await f.request(path.replace('mandala/callback', 'google/callback'), { headers: { cookie } })).headers.get('location'), '/?lwSignIn=error');
  const signedIn = await callback();
  assert.equal(signedIn.headers.get('location'), '/?lwSignIn=success');
  const session = await (await f.request('session', { headers: { cookie: cookieFrom(signedIn) } })).json();
  assert.equal(session.session.role, 'owner');
  assert.equal((await callback()).headers.get('location'), '/?lwSignIn=error');
  for (const identity of [
    { ...claims, subject: 'another-mandala-user' },
    { ...claims, google_subject: 'another-google-user' },
    { ...claims, google_subject: null },
    { ...claims, email: 'unapproved@gmail.com', role: 'owner' },
    { ...claims, email_verified: false },
  ]) {
    assert.equal((await (await start()).callback(identity)).headers.get('location'), '/?lwSignIn=error');
  }
  const expired = await start();
  f.advance(10 * 60_000 + 1);
  assert.equal((await expired.callback()).headers.get('location'), '/?lwSignIn=error');
});

test('open library enrolls verified Google customers and keeps unassigned work in isolated drafts', async t => {
  const f = await fixture(t);
  await f.migrateAndLink();
  const migration = await readFile(new URL('../../../migrations/0005_mandala_account_link.sql', import.meta.url), 'utf8');
  for (const statement of migration.split(';').map(value => value.trim()).filter(Boolean)) {
    await f.db.prepare(statement).run();
  }
  f.env.STUDIO_MANDALA_SIGN_IN_ENABLED = 'true';
  f.env.STUDIO_OPEN_LIBRARY_ENABLED = 'true';
  await f.request('email/start', { body: { email: EMAIL } });
  const owner = cookieFrom(await f.request('email/verify', {
    body: { email: EMAIL, code: codeFrom(f.mail.at(-1)) },
  }));
  const person = { email: 'visitor@gmail.com', email_verified: true, subject: 'mandala-visitor', google_subject: 'google-visitor', role: 'owner' };
  async function google(identity) {
    const started = await f.request('google/start');
    const state = new URL(started.headers.get('location')).searchParams.get('state');
    return f.request(`mandala/callback?code=test-grant&state=${state}`, {
      headers: { cookie: started.headers.getSetCookie()[0].split(';')[0] },
      options: { providerFetch: async () => Response.json(identity) },
    });
  }

  for (const identity of [{ ...person, google_subject: null }, { ...person, email_verified: false }]) {
    assert.equal((await google(identity)).headers.get('location'), '/?lwSignIn=error');
  }
  const [first, second] = await Promise.all([google(person), google(person)]);
  const customer = cookieFrom(first);
  const anotherComputer = cookieFrom(second);
  const session = await (await f.request('session', { headers: { cookie: customer } })).json();
  assert.equal(session.session.role, 'customer');
  const visitors = await f.db.prepare('SELECT account_id FROM account_sign_in_emails WHERE email = ?').bind(person.email).all();
  assert.equal(visitors.results.length, 1);
  assert.equal(
    (await google({ ...person, subject: 'changed-mandala-user' })).headers.get('location'), '/?lwSignIn=error',
  );
  assert.equal(
    (await google({ ...person, email: 'another-visitor@gmail.com', subject: 'other-mandala-user' })).headers.get('location'),
    '/?lwSignIn=error',
  );
  await f.request('email/start', { body: { email: person.email } });
  assert.deepEqual(f.mail.map(mail => mail.to), [EMAIL]);

  async function create(title) {
    const document = { ...createDefaultProject(), name: title };
    const response = await f.library('projects', owner, { title, project: document });
    assert.equal(response.status, 201);
    return (await response.json()).project;
  }
  const original = await create('Shared template');
  const archived = await create('Archived template');
  assert.equal((await f.library(`projects/${archived.id}/archive`, owner, { baseRevision: 1 })).status, 200);
  const list = async cookie => (await (await f.library('projects', cookie)).json()).projects;
  assert.deepEqual((await list(customer)).map(project => [project.id, project.openAsDraft]), [[original.id, true]]);
  assert.equal(await f.db.prepare('SELECT count(*) AS count FROM projects').first('count'), 2);
  assert.equal((await f.library(`projects/${original.id}`, customer)).status, 404);
  assert.equal((await f.library(`projects/${archived.id}/open-draft`, customer, {})).status, 404);
  assert.equal((await f.library('backup', customer)).status, 403);

  const opened = await Promise.all([customer, anotherComputer].map(async cookie => {
    const response = await f.library(`projects/${original.id}/open-draft`, cookie, {});
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).project;
  }));
  const id = opened[0].id;
  assert.equal(opened[1].id, id);
  assert.notEqual(id, original.id);
  assert.equal(await f.db.prepare('SELECT count(*) AS count FROM project_assignments').first('count'), 0);
  assert.deepEqual((await list(anotherComputer)).map(project => project.id), [id]);
  const later = await create('New shared template');
  assert.equal((await list(customer)).some(project => project.id === later.id && project.openAsDraft), true);

  const draft = (await (await f.library(`projects/${id}`, anotherComputer)).json()).project;
  const document = { ...draft.document, name: 'Private edit' };
  assert.equal((await f.library(`projects/${original.id}`, customer, { baseRevision: 1, project: document }, 'PUT')).status, 404);
  assert.equal((await f.library(`projects/${id}`, customer, { baseRevision: 1, project: document }, 'PUT')).status, 200);
  assert.equal((await f.library(`projects/${id}/revisions/1/restore`, anotherComputer, { baseRevision: 2 })).status, 200);
  const restored = (await (await f.library(`projects/${id}`, customer)).json()).project;
  assert.equal(restored.revision, 3);
  assert.equal(restored.document.name, 'Shared template');
  assert.equal((await (await f.library(`projects/${original.id}`, owner)).json()).project.revision, 1);

  const distinct = cookieFrom(await google({
    ...person, email: 'different@gmail.com', subject: 'mandala-different', google_subject: 'google-different',
  }));
  assert.equal((await f.library(`projects/${id}`, distinct)).status, 404);
  assert.equal((await f.library(`projects/${id}/open-draft`, distinct, {})).status, 404);
  assert.deepEqual((await list(distinct)).map(project => project.id).sort(), [later.id, original.id].sort());

  f.env.STUDIO_OPEN_LIBRARY_ENABLED = 'false';
  assert.deepEqual(await list(customer), []);
  assert.equal((await f.library(`projects/${id}`, customer)).status, 404);
  assert.equal((await f.library(`projects/${original.id}/open-draft`, customer, {})).status, 404);
  const assignment = await f.library(`accounts/${visitors.results[0].account_id}/assignments`, owner, { projectId: original.id });
  assert.equal((await assignment.json()).assignment.draftProjectId, id);
  assert.deepEqual((await list(customer)).map(project => project.id), [id]);
  const rejected = await google({ ...person, email: 'yet-another@gmail.com', subject: 'new-mandala', google_subject: 'new-google' });
  assert.equal(rejected.headers.get('location'), '/?lwSignIn=error');
  f.env.STUDIO_OPEN_LIBRARY_ENABLED = 'true';
  const laterDraft = (await (await f.library(`projects/${later.id}/open-draft`, customer, {})).json()).project;
  assert.equal((await f.library(`projects/${later.id}/archive`, owner, { baseRevision: 1 })).status, 200);
  assert.equal((await list(customer)).some(project => project.id === laterDraft.id), false);
  assert.equal((await f.library(`projects/${laterDraft.id}`, customer)).status, 404);
  assert.equal((await f.library(`projects/${laterDraft.id}/revisions/1/restore`, customer, { baseRevision: 1 })).status, 404);
  await f.accountStore.setAccountStatus({ id: visitors.results[0].account_id, status: 'disabled' });
  assert.equal((await google(person)).headers.get('location'), '/?lwSignIn=error');
  assert.equal((await f.library('projects', customer)).status, 401);
});
