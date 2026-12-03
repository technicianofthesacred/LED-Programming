// A share link opens Studio at /?share=<token>. The token has to survive the
// round trip through Google sign-in, which returns to /?lwSignIn=..., so it is
// kept in session storage until the visitor has their copy or turns the link down.
const PENDING_KEY = 'lw_share_pending_v1';
const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function tokenFromUrl() {
  try {
    const value = new URL(window.location.href).searchParams.get('share');
    return SHARE_TOKEN.test(value || '') ? value : '';
  } catch {
    return '';
  }
}

function tokenFromStorage() {
  try {
    const value = window.sessionStorage.getItem(PENDING_KEY);
    return SHARE_TOKEN.test(value || '') ? value : '';
  } catch {
    return '';
  }
}

// The share link this visit began from, or ''. Remembers it for the sign-in return.
export function readPendingShareToken() {
  const token = tokenFromUrl() || tokenFromStorage();
  if (token) {
    try {
      window.sessionStorage.setItem(PENDING_KEY, token);
    } catch {
      // Without storage the link still works until the page leaves for sign-in.
    }
  }
  return token;
}

// Done with the link, whether the copy opened or the visitor declined it.
export function finishPendingShare() {
  try {
    window.sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // Nothing was stored.
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has('share')) {
      url.searchParams.delete('share');
      window.history.replaceState(window.history.state, '', url);
    }
  } catch {
    // The address bar keeps the parameter. The next visit simply asks again.
  }
}
