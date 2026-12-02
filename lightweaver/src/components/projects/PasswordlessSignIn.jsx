import { useEffect, useId, useRef, useState } from 'react';
import { useProject } from '../../state/ProjectContext.jsx';
import {
  beginStudioGoogleSignIn, requestStudioEmailCode, verifyStudioEmailCode,
} from '../../lib/studioPasswordlessClient.js';

const GOOGLE_NOTICES = {
  error: 'Google sign-in didn’t complete. Try again or use an email code.',
  'not-approved': 'That Google account isn’t set up for this Studio. Continue with Google again and choose the account you use for Lightweaver.',
};

function GoogleMark() {
  return (
    <svg className="studio-sign-in-google-mark" viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" focusable="false">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.83.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z" />
      <path fill="#FBBC05" d="M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33Z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z" />
    </svg>
  );
}

export function PasswordlessSignIn({ methods, googleOutcome, onSignedIn, saveProjectId }) {
  const { flushProjectAutosave } = useProject();
  const [email, setEmail] = useState('');
  const [recipient, setRecipient] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(() => GOOGLE_NOTICES[googleOutcome] || '');
  // A Google outcome is the first thing the owner needs to read on return.
  const googleNotice = notice && notice === GOOGLE_NOTICES[googleOutcome];
  // Google is the one way most owners sign in, so the email form waits behind
  // a link unless Google is unavailable or just failed.
  const [emailOpen, setEmailOpen] = useState(() => !methods.google || Boolean(GOOGLE_NOTICES[googleOutcome]));
  const codeField = useRef(null);
  const emailField = useRef(null);
  const baseId = useId();

  useEffect(() => {
    if (recipient) codeField.current?.focus();
  }, [recipient]);

  function startGoogle() {
    if (!beginStudioGoogleSignIn(flushProjectAutosave, saveProjectId)) {
      setNotice('Download a backup of your project before signing in. This browser couldn’t save your draft.');
    }
  }

  async function sendCode(address) {
    setBusy(true);
    setNotice('');
    try {
      const result = await requestStudioEmailCode(address);
      if (result.ok) {
        setRecipient(address);
        setCode('');
      } else {
        setNotice(result.reason === 'rate-limited'
          ? 'Wait a moment before requesting another code.'
          : 'Couldn’t send a sign-in code. Try again.');
      }
    } catch {
      setNotice('Couldn’t send a sign-in code. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (!recipient) {
      await sendCode(email.trim());
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const result = await verifyStudioEmailCode(recipient, code.trim());
      if (result.ok) await onSignedIn();
      else if (result.reason === 'invalid-code') setNotice('That code didn’t work. Try again or request a new code.');
      else if (result.reason === 'rate-limited') setNotice('Too many attempts. Wait a moment and request a new code.');
      else setNotice('Couldn’t verify the code. Try again.');
    } catch {
      setNotice('Couldn’t verify the code. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  function changeEmail() {
    setRecipient('');
    setCode('');
    setNotice('');
    requestAnimationFrame(() => emailField.current?.focus());
  }

  return (
    <section className="cloud-library-guidance studio-sign-in" aria-labelledby={`${baseId}-title`}>
      <strong id={`${baseId}-title`}>Sign in to open your projects on any computer</strong>
      {googleNotice && <p className="cloud-account-error" role="alert">{notice}</p>}
      {methods.google && !recipient && (
        <button type="button" className="btn primary studio-sign-in-google" disabled={busy} onClick={startGoogle}>
          <GoogleMark />Continue with Google
        </button>
      )}
      {methods.google && methods.email && !recipient && !emailOpen && (
        <button type="button" className="studio-sign-in-email-link" onClick={() => {
          setEmailOpen(true);
          requestAnimationFrame(() => emailField.current?.focus());
        }}>Use email instead</button>
      )}
      {methods.email && emailOpen && (
        <form onSubmit={submit}>
          {recipient ? (
            <>
              <p role="status">If <b>{recipient}</b> has access, a code will arrive by email.</p>
              <label htmlFor={`${baseId}-code`}>Sign-in code</label>
              <div className="studio-sign-in-row">
                <input id={`${baseId}-code`} ref={codeField} className="pm-input" inputMode="numeric"
                  autoComplete="one-time-code" required pattern="[0-9]{6}" maxLength={6} disabled={busy}
                  value={code} onChange={event => setCode(event.target.value)} />
                <button type="submit" className="btn primary" disabled={busy}>Verify code</button>
              </div>
              <div className="studio-sign-in-actions">
                <button type="button" className="btn ghost-sm" onClick={changeEmail} disabled={busy}>Change email</button>
                <button type="button" className="btn ghost-sm" onClick={() => sendCode(recipient)} disabled={busy}>Send a new code</button>
              </div>
            </>
          ) : (
            <>
              <label htmlFor={`${baseId}-email`}>Email address</label>
              <div className="studio-sign-in-row">
                <input id={`${baseId}-email`} ref={emailField} className="pm-input" type="email" autoComplete="email"
                  required maxLength={254} disabled={busy} value={email} onChange={event => setEmail(event.target.value)} />
                <button type="submit" className={methods.google ? 'btn' : 'btn primary'} disabled={busy}>Email me a code</button>
              </div>
            </>
          )}
        </form>
      )}
      {notice && !googleNotice && <p className="cloud-account-error" role="alert">{notice}</p>}
    </section>
  );
}
