export const EXACT_CARD_WRITE_VERSION = 1;

export function supportsExactCardWrites(status) {
  return status?.capabilities?.exactWrites?.version === EXACT_CARD_WRITE_VERSION;
}

export function cardWriteError(reason, message) {
  return Object.assign(new Error(message), { reason, requestSent: false });
}

export function isCardMutation(path, method = 'GET') {
  const verb = method.toUpperCase();
  const route = path.split('?')[0];
  return !['GET', 'HEAD', 'OPTIONS'].includes(verb)
    || route === '/api/wifi/scan';
}

export function exactCardWriteRequest(url, init, { cardId, bootId } = {}) {
  if (!cardId || !bootId) {
    throw cardWriteError('identity-missing', 'Verify the selected card and its current boot before writing.');
  }
  const relative = url.startsWith('/');
  const parsed = new URL(url, 'http://lightweaver.invalid');
  if (!/^\/api\/(?!exact\/)(?:[a-z0-9-]+\/)*[a-z0-9-]+$/.test(parsed.pathname)) {
    throw cardWriteError('unsupported-exact-write', 'This operation cannot verify the receiving Lightweaver card.');
  }
  const headers = new Headers(init?.headers);
  const suppliedCard = headers.get('X-Lightweaver-Card-Id');
  const suppliedBoot = headers.get('X-Lightweaver-Boot-Id');
  if (headers.has('X-Lightweaver-Card-Id') && suppliedCard !== cardId) {
    throw cardWriteError('wrong-card', 'The operation belongs to a different Lightweaver card.');
  }
  if (headers.has('X-Lightweaver-Boot-Id') && suppliedBoot !== bootId) {
    throw cardWriteError('card-restarted', 'The selected Lightweaver card has restarted.');
  }
  headers.set('X-Lightweaver-Card-Id', cardId);
  headers.set('X-Lightweaver-Boot-Id', bootId);
  parsed.pathname = parsed.pathname.replace(/^\/api\//, '/api/exact/v1/');
  return {
    url: relative ? parsed.pathname + parsed.search : parsed.href,
    init: { ...init, headers, redirect: 'error' },
  };
}
