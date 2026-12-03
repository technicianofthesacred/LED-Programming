import {
  PRODUCTION_PBKDF2_ITERATIONS,
  SESSION_MAX_AGE_SECONDS,
  SESSION_RENEW_INTERVAL_SECONDS,
  createPasswordVerificationPlaceholder,
  createSessionCredential,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from './accountAuth.js';

const ROLES = new Set(['owner', 'worker', 'customer']);
const STATUSES = new Set(['active', 'disabled']);
const DEFAULT_LOCKOUT_ATTEMPTS = 5;
const DEFAULT_LOCKOUT_MS = 60_000;
const INVALID_CREDENTIALS = Object.freeze({
  code: 'invalid_credentials',
  message: 'Invalid username or password.',
  status: 401,
});

export class AccountStoreError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'AccountStoreError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status) {
  throw new AccountStoreError(code, message, status);
}

function invalidCredentials() {
  fail(INVALID_CREDENTIALS.code, INVALID_CREDENTIALS.message, INVALID_CREDENTIALS.status);
}

export function normalizeUsername(username) {
  if (typeof username !== 'string') fail('invalid_username', 'A username is required.', 400);
  const normalized = username.normalize('NFKC').trim().toLocaleLowerCase('en-US');
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(normalized)) {
    fail(
      'invalid_username',
      'Username must be 3–64 characters using letters, numbers, dots, dashes, or underscores.',
      400,
    );
  }
  return normalized;
}

export function normalizeSignInEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  const [local, domain, ...extra] = email.split('@');
  if (extra.length || email.length > 254 || !local || local.length > 64
    || !/^[a-z0-9.!#$%&'*+=?^`{|}~_/-]+$/.test(local)
    || local.startsWith('.') || local.endsWith('.') || local.includes('..')
    || !domain || !domain.includes('.')
    || !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return null;
  }
  return email;
}

function cleanDisplayName(displayName) {
  const value = typeof displayName === 'string' ? displayName.trim() : '';
  if (!value || [...value].length > 80) {
    fail('invalid_display_name', 'Display name must be 1–80 characters.', 400);
  }
  return value;
}

function cleanRole(role) {
  if (!ROLES.has(role)) fail('invalid_role', 'Role must be owner, worker, or customer.', 400);
  return role;
}

function cleanStatus(status) {
  if (!STATUSES.has(status)) fail('invalid_status', 'Status must be active or disabled.', 400);
  return status;
}

function publicAccount(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    mustChangePassword: row.must_change_password === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.sign_in_email ? { email: row.sign_in_email } : {}),
  };
}

function accountIdentity(row) {
  return {
    accountId: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    mustChangePassword: row.must_change_password === 1,
    subject: `account:${row.id}`,
  };
}

function authenticatedLogin(row) {
  return {
    identity: accountIdentity(row),
    observedGeneration: row.session_generation,
  };
}

function isoTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('The account clock returned an invalid date.');
  return date.toISOString();
}

function positiveInteger(value, fallback, label) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new TypeError(`${label} must be a positive integer.`);
  }
  return result;
}

function repositoryConflict(error) {
  return error?.code === 'username_taken'
    || /unique constraint failed:\s*accounts\.normalized_username/i.test(error?.message || '');
}

export function createAccountStore(repository, options = {}) {
  if (!repository) throw new TypeError('An account repository is required.');
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();
  const passwordIterations = positiveInteger(
    options.passwordIterations,
    PRODUCTION_PBKDF2_ITERATIONS,
    'Password iterations',
  );
  const sessionTtlSeconds = positiveInteger(
    options.sessionTtlSeconds,
    SESSION_MAX_AGE_SECONDS,
    'Session TTL',
  );
  const lockoutAttempts = positiveInteger(
    options.lockoutAttempts,
    DEFAULT_LOCKOUT_ATTEMPTS,
    'Lockout attempts',
  );
  const lockoutMs = positiveInteger(options.lockoutMs, DEFAULT_LOCKOUT_MS, 'Lockout duration');

  function timestamp() {
    return isoTimestamp(now());
  }

  async function passwordHash(password) {
    try {
      return await hashPassword(password, {
        crypto: options.crypto,
        iterations: passwordIterations,
      });
    } catch (error) {
      if (/Password must be/i.test(error?.message || '')) {
        fail('invalid_password', error.message, 400);
      }
      throw error;
    }
  }

  const dummyPasswordHash = createPasswordVerificationPlaceholder({
    iterations: passwordIterations,
  });

  async function requireAccount(id) {
    const account = typeof id === 'string' && id
      ? await repository.findAccountById(id)
      : null;
    if (!account) fail('account_not_found', 'The requested account was not found.', 404);
    return account;
  }

  async function newAccountRow({ username, displayName, role, temporaryPassword }) {
    const normalizedUsername = normalizeUsername(username);
    const createdAt = timestamp();
    return {
      id: crypto.randomUUID(),
      username: normalizedUsername,
      normalized_username: normalizedUsername,
      display_name: cleanDisplayName(displayName),
      role: cleanRole(role),
      status: 'active',
      password_hash: await passwordHash(temporaryPassword),
      must_change_password: 1,
      failed_login_attempts: 0,
      last_failed_login_at: null,
      locked_until: null,
      session_generation: 0,
      created_at: createdAt,
      updated_at: createdAt,
    };
  }

  async function createAccount(values) {
    const row = await newAccountRow(values);
    try {
      await repository.insertAccount(row);
    } catch (error) {
      if (repositoryConflict(error)) {
        fail('username_taken', 'That username is already in use.', 409);
      }
      throw error;
    }
    return publicAccount(row);
  }

  async function createPasswordlessAccount({ email: rawEmail, displayName, role }) {
    const email = normalizeSignInEmail(rawEmail);
    if (!email) fail('invalid_email', 'Enter a valid email address.', 400);
    const id = crypto.randomUUID();
    const createdAt = timestamp();
    const handle = email.split('@')[0].replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 42);
    const username = `${handle || 'studio-account'}-${id.slice(0, 13)}`;
    const row = {
      id,
      username,
      normalized_username: username,
      display_name: cleanDisplayName(displayName),
      role: cleanRole(role),
      status: 'active',
      // An invalid encoding deliberately has no usable password.
      password_hash: 'passwordless',
      must_change_password: 0,
      created_at: createdAt,
      updated_at: createdAt,
    };
    try {
      await repository.insertPasswordlessAccount(row, email);
    } catch (error) {
      if (/unique constraint failed:\s*account_sign_in_emails\.email/i.test(error?.message)) {
        fail('email_taken', 'This email is already linked to an account.', 409);
      }
      throw error;
    }
    return publicAccount({ ...row, sign_in_email: email });
  }

  async function bootstrapOwner({ username, displayName, temporaryPassword }) {
    const row = await newAccountRow({
      username,
      displayName,
      role: 'owner',
      temporaryPassword,
    });
    try {
      const inserted = await repository.insertOwnerIfNone(row);
      if (!inserted) {
        fail(
          'bootstrap_already_completed',
          'The first native owner account has already been created.',
          409,
        );
      }
    } catch (error) {
      if (repositoryConflict(error)) {
        fail('username_taken', 'That username is already in use.', 409);
      }
      throw error;
    }
    return publicAccount(row);
  }

  async function listAccounts() {
    return (await repository.listAccounts()).map(publicAccount);
  }

  async function getAccount(id) {
    return publicAccount(await requireAccount(id));
  }

  async function resetPassword({ id, temporaryPassword }) {
    const account = await requireAccount(id);
    const updatedAt = timestamp();
    await repository.resetPasswordAndRevokeSessions(account.id, {
      password_hash: await passwordHash(temporaryPassword),
      must_change_password: 1,
      failed_login_attempts: 0,
      last_failed_login_at: null,
      locked_until: null,
      updated_at: updatedAt,
    }, updatedAt);
    return publicAccount(await requireAccount(account.id));
  }

  async function setAccountStatus({ id, status }) {
    const account = await requireAccount(id);
    const nextStatus = cleanStatus(status);
    const updatedAt = timestamp();
    const updated = await repository.updateStatusAndRevokeSessions(
      account.id,
      nextStatus,
      updatedAt,
    );
    if (!updated) {
      fail('last_owner_required', 'At least one active owner is required.', 409);
    }
    return publicAccount(await requireAccount(account.id));
  }

  async function setAccountRole({ id, role }) {
    const account = await requireAccount(id);
    const nextRole = cleanRole(role);
    const updatedAt = timestamp();
    const updated = await repository.updateRoleAndRevokeSessions(account.id, nextRole, updatedAt);
    if (!updated) {
      fail('last_owner_required', 'At least one active owner is required.', 409);
    }
    return publicAccount(await requireAccount(account.id));
  }

  async function verifyLogin({ username, password }) {
    let normalizedUsername;
    try {
      normalizedUsername = normalizeUsername(username);
    } catch {
      normalizedUsername = '';
    }
    const account = normalizedUsername
      ? await repository.findAccountByNormalizedUsername(normalizedUsername)
      : null;

    const accepted = await verifyPassword(
      typeof password === 'string' ? password : '',
      account?.password_hash || dummyPasswordHash,
      { crypto: options.crypto },
    );
    if (!account) invalidCredentials();

    const current = timestamp();
    const currentMs = Date.parse(current);
    if (account.status !== 'active'
      || (account.locked_until && Date.parse(account.locked_until) > currentMs)) {
      invalidCredentials();
    }

    if (!accepted) {
      await repository.recordLoginFailure(account.id, {
        current,
        lockoutAttempts,
        lockedUntil: new Date(currentMs + lockoutMs).toISOString(),
        updated_at: current,
      });
      invalidCredentials();
    }

    if (account.failed_login_attempts || account.last_failed_login_at || account.locked_until) {
      await repository.updateLoginState(account.id, {
        failed_login_attempts: 0,
        last_failed_login_at: null,
        locked_until: null,
        updated_at: current,
      });
    }
    return authenticatedLogin(account);
  }

  async function createSession(accountId, sessionOptions = {}) {
    const account = await requireAccount(accountId);
    if (account.status !== 'active') fail('account_disabled', 'The account is disabled.', 403);
    const expectedGeneration = sessionOptions.expectedGeneration;
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      fail('invalid_request', 'An authenticated account generation is required.', 400);
    }
    if (expectedGeneration !== account.session_generation) {
      fail('session_state_changed', 'The account security state changed. Sign in again.', 409);
    }
    const ttlSeconds = positiveInteger(
      sessionOptions.ttlSeconds,
      sessionTtlSeconds,
      'Session TTL',
    );
    const createdAt = timestamp();
    const expiresAt = new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString();
    const credential = await createSessionCredential({ crypto: options.crypto });
    const passwordlessEmail = normalizeSignInEmail(sessionOptions.passwordlessEmail);
    if (sessionOptions.passwordlessEmail !== undefined && !passwordlessEmail) {
      fail('invalid_request', 'A verified sign-in email is required.', 400);
    }
    const inserted = await repository.insertSessionForCurrentGeneration({
      token_hash: credential.digest,
      account_id: account.id,
      account_generation: expectedGeneration,
      created_at: createdAt,
      expires_at: expiresAt,
      revoked_at: null,
      ...(passwordlessEmail ? { passwordless_email: passwordlessEmail } : {}),
    }, expectedGeneration);
    if (!inserted) {
      fail('session_state_changed', 'The account security state changed. Sign in again.', 409);
    }
    return { token: credential.token, expiresAt };
  }

  async function authenticateSession(token, authenticationOptions = {}) {
    if (typeof token !== 'string' || !token) return null;
    const tokenHash = await hashSessionToken(token, { crypto: options.crypto });
    const result = await repository.findSessionWithAccount(tokenHash);
    if (!result?.session || !result?.account) return null;
    const currentMs = Date.parse(timestamp());
    if (result.session.revoked_at
      || Date.parse(result.session.expires_at) <= currentMs
      || result.account.status !== 'active'
      || result.session.account_generation !== result.account.session_generation
      || (result.session.passwordless_email && !result.session.passwordless_email_is_current)) {
      return null;
    }
    const identity = accountIdentity(result.account);
    if (result.session.passwordless_email) identity.mustChangePassword = false;
    return authenticationOptions.includeGeneration
      ? {
          identity,
          observedGeneration: result.session.account_generation,
        }
      : identity;
  }

  // Push a live session's end out to a full lifetime from now. Only a session
  // that still authenticates is renewed, and at most once per renew interval,
  // so a page load does not write every time.
  async function renewSession(token) {
    if (typeof token !== 'string' || !token) return null;
    const tokenHash = await hashSessionToken(token, { crypto: options.crypto });
    const result = await repository.findSessionWithAccount(tokenHash);
    if (!result?.session || result.session.revoked_at) return null;
    if (!(await authenticateSession(token))) return null;
    const currentMs = Date.parse(timestamp());
    const remainingMs = Date.parse(result.session.expires_at) - currentMs;
    if (remainingMs > (sessionTtlSeconds - SESSION_RENEW_INTERVAL_SECONDS) * 1000) {
      return { renewed: false, expiresAt: result.session.expires_at };
    }
    const expiresAt = new Date(currentMs + sessionTtlSeconds * 1000).toISOString();
    const extended = typeof repository.extendSession === 'function'
      && await repository.extendSession(tokenHash, expiresAt, new Date(currentMs).toISOString());
    return extended ? { renewed: true, expiresAt } : { renewed: false, expiresAt: result.session.expires_at };
  }

  async function revokeSession(token) {
    if (typeof token !== 'string' || !token) return { revoked: false };
    const tokenHash = await hashSessionToken(token, { crypto: options.crypto });
    const revoked = await repository.revokeSession(tokenHash, timestamp());
    return { revoked: Boolean(revoked) };
  }

  async function changePassword({ accountId, newPassword, expectedGeneration }) {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      fail('invalid_request', 'An authenticated account generation is required.', 400);
    }
    const updatedAt = timestamp();
    const observedGeneration = await repository.changePasswordForCurrentGeneration(accountId, {
      password_hash: await passwordHash(newPassword),
      must_change_password: 0,
      failed_login_attempts: 0,
      last_failed_login_at: null,
      locked_until: null,
      updated_at: updatedAt,
    }, expectedGeneration, updatedAt);
    if (observedGeneration === null) {
      fail('session_state_changed', 'The account security state changed. Sign in again.', 409);
    }
    return {
      account: publicAccount(await requireAccount(accountId)),
      observedGeneration,
    };
  }

  return {
    authenticateSession,
    bootstrapOwner,
    changePassword,
    createAccount,
    createPasswordlessAccount,
    createSession,
    getAccount,
    listAccounts,
    renewSession,
    resetPassword,
    revokeSession,
    sessionTtlSeconds,
    setAccountRole,
    setAccountStatus,
    verifyLogin,
  };
}

export function createD1AccountRepository(db, { passwordless = false } = {}) {
  const accountSelection = passwordless ? `
    SELECT accounts.*, e.email AS sign_in_email FROM accounts
    LEFT JOIN account_sign_in_emails AS e ON accounts.id = e.account_id
  ` : 'SELECT * FROM accounts';
  const eligibleRemainingOwner = passwordless ? `
    AND EXISTS (SELECT 1 FROM account_sign_in_emails WHERE account_id = other.id)
  ` : '';
  return {
    async insertPasswordlessAccount(row, email) {
      await db.batch([
        db.prepare(`
          INSERT INTO accounts (id, username, normalized_username, display_name, role, status,
            password_hash, must_change_password, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(row.id, row.username, row.normalized_username, row.display_name, row.role, row.status,
          row.password_hash, row.must_change_password, row.created_at, row.updated_at),
        db.prepare('INSERT INTO account_sign_in_emails (email, account_id) VALUES (?, ?)').bind(email, row.id),
      ]);
    },
    async insertAccount(row) {
      await db.prepare(`
        INSERT INTO accounts (
          id, username, normalized_username, display_name, role, status, password_hash,
          must_change_password, failed_login_attempts, last_failed_login_at, locked_until,
          session_generation, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        row.id,
        row.username,
        row.normalized_username,
        row.display_name,
        row.role,
        row.status,
        row.password_hash,
        row.must_change_password,
        row.failed_login_attempts,
        row.last_failed_login_at,
        row.locked_until,
        row.session_generation,
        row.created_at,
        row.updated_at,
      ).run();
    },
    async insertOwnerIfNone(row) {
      const result = await db.prepare(`
        INSERT INTO accounts (
          id, username, normalized_username, display_name, role, status, password_hash,
          must_change_password, failed_login_attempts, last_failed_login_at, locked_until,
          session_generation, created_at, updated_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE role = 'owner')
      `).bind(
        row.id,
        row.username,
        row.normalized_username,
        row.display_name,
        row.role,
        row.status,
        row.password_hash,
        row.must_change_password,
        row.failed_login_attempts,
        row.last_failed_login_at,
        row.locked_until,
        row.session_generation,
        row.created_at,
        row.updated_at,
      ).run();
      return (result?.meta?.changes || 0) > 0;
    },
    async listAccounts() {
      const { results } = await db.prepare(
        `${accountSelection} ORDER BY accounts.created_at ASC, accounts.id ASC`,
      ).all();
      return results;
    },
    findAccountById(id) {
      return db.prepare(`${accountSelection} WHERE accounts.id = ?`).bind(id).first();
    },
    findAccountByNormalizedUsername(username) {
      return db.prepare(
        'SELECT * FROM accounts WHERE normalized_username = ?',
      ).bind(username).first();
    },
    async changePasswordForCurrentGeneration(id, values, expectedGeneration, revokedAt) {
      const [updated] = await db.batch([
        db.prepare(`
          UPDATE accounts SET password_hash = ?, must_change_password = ?,
            failed_login_attempts = ?, last_failed_login_at = ?, locked_until = ?,
            session_generation = session_generation + 1, updated_at = ?
          WHERE id = ? AND status = 'active' AND session_generation = ?
        `).bind(
          values.password_hash,
          values.must_change_password,
          values.failed_login_attempts,
          values.last_failed_login_at,
          values.locked_until,
          values.updated_at,
          id,
          expectedGeneration,
        ),
        db.prepare(`
          UPDATE account_sessions SET revoked_at = ?
          WHERE account_id = ? AND account_generation = ? AND revoked_at IS NULL
        `).bind(revokedAt, id, expectedGeneration),
      ]);
      return (updated?.meta?.changes || 0) > 0 ? expectedGeneration + 1 : null;
    },
    async resetPasswordAndRevokeSessions(id, values, revokedAt) {
      await db.batch([
        db.prepare(`
          UPDATE accounts SET password_hash = ?, must_change_password = ?,
            failed_login_attempts = ?, last_failed_login_at = ?, locked_until = ?,
            session_generation = session_generation + 1, updated_at = ?
          WHERE id = ?
        `).bind(
          values.password_hash,
          values.must_change_password,
          values.failed_login_attempts,
          values.last_failed_login_at,
          values.locked_until,
          values.updated_at,
          id,
        ),
        db.prepare(`
          UPDATE account_sessions SET revoked_at = ?
          WHERE account_id = ? AND revoked_at IS NULL
        `).bind(revokedAt, id),
      ]);
    },
    async updateStatusAndRevokeSessions(id, status, updatedAt) {
      const [updated] = await db.batch([
        db.prepare(`
          UPDATE accounts SET status = ?, session_generation = session_generation + 1,
            updated_at = ? WHERE id = ? AND (
              ? <> 'disabled'
              OR role <> 'owner'
              OR status <> 'active'
              OR EXISTS (
                SELECT 1 FROM accounts AS other
                WHERE other.id <> ? AND other.role = 'owner' AND other.status = 'active'
                ${eligibleRemainingOwner}
              )
            )
        `)
          .bind(status, updatedAt, id, status, id),
        db.prepare(`
          UPDATE account_sessions SET revoked_at = ?
          WHERE account_id = ? AND revoked_at IS NULL AND EXISTS (
            SELECT 1 FROM accounts
            WHERE id = ? AND status = ? AND updated_at = ?
          )
        `).bind(updatedAt, id, id, status, updatedAt),
      ]);
      return (updated?.meta?.changes || 0) > 0;
    },
    async updateRoleAndRevokeSessions(id, role, updatedAt) {
      const [updated] = await db.batch([
        db.prepare(`
          UPDATE accounts SET role = ?, session_generation = session_generation + 1,
            updated_at = ? WHERE id = ? AND (
              ? = 'owner'
              OR role <> 'owner'
              OR status <> 'active'
              OR EXISTS (
                SELECT 1 FROM accounts AS other
                WHERE other.id <> ? AND other.role = 'owner' AND other.status = 'active'
                ${eligibleRemainingOwner}
              )
            )
        `)
          .bind(role, updatedAt, id, role, id),
        db.prepare(`
          UPDATE account_sessions SET revoked_at = ?
          WHERE account_id = ? AND revoked_at IS NULL AND EXISTS (
            SELECT 1 FROM accounts
            WHERE id = ? AND role = ? AND updated_at = ?
          )
        `).bind(updatedAt, id, id, role, updatedAt),
      ]);
      return (updated?.meta?.changes || 0) > 0;
    },
    async updateLoginState(id, values) {
      await db.prepare(`
        UPDATE accounts SET failed_login_attempts = ?, last_failed_login_at = ?,
          locked_until = ?, updated_at = ? WHERE id = ?
      `).bind(
        values.failed_login_attempts,
        values.last_failed_login_at,
        values.locked_until,
        values.updated_at,
        id,
      ).run();
    },
    async recordLoginFailure(id, values) {
      await db.prepare(`
        UPDATE accounts SET
          locked_until = CASE
            WHEN (
              CASE WHEN locked_until IS NOT NULL AND locked_until <= ?
                THEN 1 ELSE failed_login_attempts + 1 END
            ) >= ? THEN ?
            ELSE NULL
          END,
          failed_login_attempts = CASE
            WHEN locked_until IS NOT NULL AND locked_until <= ?
              THEN 1 ELSE failed_login_attempts + 1
          END,
          last_failed_login_at = ?,
          updated_at = ?
        WHERE id = ?
      `).bind(
        values.current,
        values.lockoutAttempts,
        values.lockedUntil,
        values.current,
        values.current,
        values.updated_at,
        id,
      ).run();
    },
    async insertSessionForCurrentGeneration(row, generation) {
      if (row.passwordless_email) {
        const result = await db.prepare(`
          INSERT INTO account_sessions (
            token_hash, account_id, account_generation, created_at, expires_at, revoked_at, passwordless_email
          )
          SELECT ?, a.id, a.session_generation, ?, ?, ?, e.email FROM accounts AS a
          JOIN account_sign_in_emails AS e ON a.id = e.account_id
          WHERE a.id = ? AND a.status = 'active' AND a.session_generation = ? AND e.email = ?
        `).bind(row.token_hash, row.created_at, row.expires_at, row.revoked_at,
          row.account_id, generation, row.passwordless_email).run();
        return (result?.meta?.changes || 0) > 0;
      }
      const result = await db.prepare(`
        INSERT INTO account_sessions (
          token_hash, account_id, account_generation, created_at, expires_at, revoked_at
        )
        SELECT ?, id, session_generation, ?, ?, ? FROM accounts
        WHERE id = ? AND status = 'active' AND session_generation = ?
      `).bind(
        row.token_hash,
        row.created_at,
        row.expires_at,
        row.revoked_at,
        row.account_id,
        generation,
      ).run();
      return (result?.meta?.changes || 0) > 0;
    },
    async findSessionWithAccount(tokenHash) {
      const row = await db.prepare(`
        SELECT
          s.*,
          s.token_hash AS session_token_hash,
          s.account_id AS session_account_id,
          s.account_generation AS session_account_generation,
          s.created_at AS session_created_at,
          s.expires_at AS session_expires_at,
          s.revoked_at AS session_revoked_at,
          ${passwordless ? `EXISTS (
            SELECT 1 FROM account_sign_in_emails AS email
            WHERE email.email = s.passwordless_email AND email.account_id = a.id
          ) AS passwordless_email_is_current,` : ''}
          a.*
        FROM account_sessions s
        JOIN accounts a ON a.id = s.account_id
        WHERE s.token_hash = ?
      `).bind(tokenHash).first();
      if (!row) return null;
      return {
        session: {
          token_hash: row.session_token_hash,
          account_id: row.session_account_id,
          account_generation: row.session_account_generation,
          created_at: row.session_created_at,
          expires_at: row.session_expires_at,
          revoked_at: row.session_revoked_at,
          ...(row.passwordless_email ? {
            passwordless_email: row.passwordless_email,
            passwordless_email_is_current: row.passwordless_email_is_current === 1,
          } : {}),
        },
        account: row,
      };
    },
    async extendSession(tokenHash, expiresAt, currentAt) {
      const result = await db.prepare(`
        UPDATE account_sessions SET expires_at = ?
        WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND expires_at < ?
      `).bind(expiresAt, tokenHash, currentAt, expiresAt).run();
      return (result?.meta?.changes || 0) > 0;
    },
    async revokeSession(tokenHash, revokedAt) {
      const result = await db.prepare(`
        UPDATE account_sessions SET revoked_at = ?
        WHERE token_hash = ? AND revoked_at IS NULL
      `).bind(revokedAt, tokenHash).run();
      return (result?.meta?.changes || 0) > 0;
    },
  };
}

export function createD1AccountStore(env, options = {}) {
  if (!env?.PROJECTS_DB) return null;
  return createAccountStore(createD1AccountRepository(env.PROJECTS_DB, {
    passwordless: env.STUDIO_PASSWORDLESS_AUTH_ENABLED === 'true',
  }), options);
}

export function createMemoryAccountRepository(seed = {}) {
  const accounts = new Map((seed.accounts || []).map(row => [row.id, structuredClone(row)]));
  const sessions = new Map((seed.sessions || []).map(row => [row.token_hash, structuredClone(row)]));

  function account(id) {
    return accounts.get(id) || null;
  }

  function revokeAccountSessions(accountId, revokedAt) {
    for (const session of sessions.values()) {
      if (session.account_id === accountId && !session.revoked_at) session.revoked_at = revokedAt;
    }
  }

  return {
    async insertAccount(row) {
      if ([...accounts.values()].some(value => value.normalized_username === row.normalized_username)) {
        const error = new Error('UNIQUE constraint failed: accounts.normalized_username');
        error.code = 'username_taken';
        throw error;
      }
      accounts.set(row.id, structuredClone(row));
    },
    async insertOwnerIfNone(row) {
      if ([...accounts.values()].some(value => value.role === 'owner')) return false;
      if ([...accounts.values()].some(value => value.normalized_username === row.normalized_username)) {
        const error = new Error('UNIQUE constraint failed: accounts.normalized_username');
        error.code = 'username_taken';
        throw error;
      }
      accounts.set(row.id, structuredClone(row));
      return true;
    },
    async listAccounts() {
      return [...accounts.values()]
        .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id))
        .map(row => structuredClone(row));
    },
    async findAccountById(id) {
      return account(id) ? structuredClone(account(id)) : null;
    },
    async findAccountByNormalizedUsername(username) {
      const row = [...accounts.values()].find(value => value.normalized_username === username);
      return row ? structuredClone(row) : null;
    },
    async changePasswordForCurrentGeneration(id, values, expectedGeneration, revokedAt) {
      const row = account(id);
      if (!row || row.status !== 'active' || row.session_generation !== expectedGeneration) {
        return null;
      }
      Object.assign(row, structuredClone(values));
      row.session_generation += 1;
      for (const session of sessions.values()) {
        if (session.account_id === id
          && session.account_generation === expectedGeneration
          && !session.revoked_at) {
          session.revoked_at = revokedAt;
        }
      }
      return row.session_generation;
    },
    async resetPasswordAndRevokeSessions(id, values, revokedAt) {
      const row = account(id);
      Object.assign(row, structuredClone(values));
      row.session_generation += 1;
      revokeAccountSessions(id, revokedAt);
    },
    async updateStatusAndRevokeSessions(id, status, updatedAt) {
      const row = account(id);
      if (row.role === 'owner'
        && row.status === 'active'
        && status === 'disabled'
        && ![...accounts.values()].some(value => (
          value.id !== id && value.role === 'owner' && value.status === 'active'
        ))) return false;
      Object.assign(row, { status, updated_at: updatedAt });
      row.session_generation += 1;
      revokeAccountSessions(id, updatedAt);
      return true;
    },
    async updateRoleAndRevokeSessions(id, role, updatedAt) {
      const row = account(id);
      if (row.role === 'owner'
        && row.status === 'active'
        && role !== 'owner'
        && ![...accounts.values()].some(value => (
          value.id !== id && value.role === 'owner' && value.status === 'active'
        ))) return false;
      Object.assign(row, { role, updated_at: updatedAt });
      row.session_generation += 1;
      revokeAccountSessions(id, updatedAt);
      return true;
    },
    async updateLoginState(id, values) {
      Object.assign(account(id), structuredClone(values));
    },
    async recordLoginFailure(id, values) {
      const row = account(id);
      const previousFailures = row.locked_until && row.locked_until <= values.current
        ? 0
        : row.failed_login_attempts;
      row.failed_login_attempts = previousFailures + 1;
      row.last_failed_login_at = values.current;
      row.locked_until = row.failed_login_attempts >= values.lockoutAttempts
        ? values.lockedUntil
        : null;
      row.updated_at = values.updated_at;
    },
    async insertSessionForCurrentGeneration(row, generation) {
      const owner = account(row.account_id);
      if (!owner || owner.status !== 'active' || owner.session_generation !== generation) return false;
      sessions.set(row.token_hash, structuredClone(row));
      return true;
    },
    async findSessionWithAccount(tokenHash) {
      const session = sessions.get(tokenHash);
      const owner = session ? account(session.account_id) : null;
      return session && owner
        ? { session: structuredClone(session), account: structuredClone(owner) }
        : null;
    },
    async extendSession(tokenHash, expiresAt, currentAt) {
      const session = sessions.get(tokenHash);
      if (!session || session.revoked_at || session.expires_at <= currentAt || session.expires_at >= expiresAt) return false;
      session.expires_at = expiresAt;
      return true;
    },
    async revokeSession(tokenHash, revokedAt) {
      const session = sessions.get(tokenHash);
      if (!session || session.revoked_at) return false;
      session.revoked_at = revokedAt;
      return true;
    },
    snapshot() {
      return {
        accounts: structuredClone([...accounts.values()]),
        sessions: structuredClone([...sessions.values()]),
      };
    },
  };
}
