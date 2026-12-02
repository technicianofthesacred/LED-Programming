// Share links: a token is 32 random bytes, base64url. Only its SHA-256 is stored.
export const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SHARE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const SHARE_REDEEM_LIMIT = 30;
export const SHARE_ACTIVE_LIMIT = 20;
export const SHARE_REDEEM_WINDOW_MS = 10 * 60_000;

export function isShareToken(value) {
  return typeof value === 'string' && SHARE_TOKEN_PATTERN.test(value);
}

export function newShareToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function hashShareToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function publicShare(share, nowIso) {
  let status = 'active';
  if (share.revokedAt) status = 'revoked';
  else if (share.expiresAt <= nowIso) status = 'expired';
  return {
    id: share.id,
    projectId: share.projectId,
    revision: share.revision,
    createdBy: share.createdBy,
    createdAt: share.createdAt,
    expiresAt: share.expiresAt,
    revokedAt: share.revokedAt || null,
    redeemCount: share.redeemCount,
    status,
  };
}

// The document a recipient's copy starts from: a fresh project identity, and
// nothing that ties it to the card the original was saved to.
export function copyDocumentForShare(document, newId) {
  const copy = structuredClone(document);
  copy.id = newId;
  copy.origin = null;
  delete copy.cardBinding;
  return copy;
}
