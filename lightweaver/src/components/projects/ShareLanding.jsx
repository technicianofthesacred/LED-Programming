import { useEffect, useRef, useState } from 'react';
import { useCloudLibrary } from '../../state/CloudLibraryContext.jsx';
import { useProject } from '../../state/ProjectContext.jsx';
import { beginStudioGoogleSignIn, studioGoogleSignInOutcome } from '../../lib/studioPasswordlessClient.js';
import { finishPendingShare, readPendingShareToken } from '../../lib/projectShareLanding.js';
import { CloudLibraryDialogPortal } from './ProjectHistoryDialog.jsx';
import { useStudioSignInMethods } from './useStudioSignInMethods.js';

const UNAVAILABLE = 'This link has expired or was turned off. Ask the person who sent it for a new one.';

function failureMessage(result) {
  const code = result?.error?.code;
  if (code === 'share_unavailable') return UNAVAILABLE;
  if (code === 'rate_limited') return 'Too many tries. Wait a few minutes, then open the link again.';
  return result?.error?.message || 'Your copy could not be opened. Try again.';
}

// What a visitor sees when they arrive on /?share=<token>: sign in with Google,
// then Studio makes their own copy and opens it. The original is never changed.
export function ShareLanding({ onOpened }) {
  const library = useCloudLibrary();
  const { flushProjectAutosave } = useProject();
  const [token, setToken] = useState(readPendingShareToken);
  const [outcome] = useState(studioGoogleSignInOutcome);
  const [failure, setFailure] = useState('');
  const [opening, setOpening] = useState(false);
  const { methods, methodsError } = useStudioSignInMethods(Boolean(token));
  const redeemStarted = useRef(false);
  const dialogRef = useRef(null);
  const focusRef = useRef(null);
  const { status, role, mustChangePassword } = library.session;

  const dismiss = () => {
    finishPendingShare();
    setToken('');
  };

  const redeem = () => {
    redeemStarted.current = true;
    setFailure('');
    setOpening(true);
    library.redeemShare(token).then(result => {
      setOpening(false);
      if (result.ok) {
        finishPendingShare();
        setToken('');
        onOpened?.(result);
      } else if (result.reason === 'stale-session') {
        redeemStarted.current = false;
      } else {
        setFailure(failureMessage(result));
      }
    });
  };

  useEffect(() => {
    if (!token || status !== 'authenticated' || role !== 'customer' || mustChangePassword) return;
    if (redeemStarted.current) return;
    redeem();
  // redeem reads the latest token and library handle through the closure on each pass.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, status, role, mustChangePassword]);

  if (!token || status === 'loading') return null;

  const signedIn = status === 'authenticated';
  const isCustomer = signedIn && role === 'customer' && !mustChangePassword;
  let body;
  if (isCustomer) {
    body = failure ? (
      <>
        <p role="alert" className="cloud-account-error">{failure}</p>
        <div className="set-actions">
          <button ref={focusRef} type="button" className="btn" onClick={dismiss}>Close</button>
          {failure !== UNAVAILABLE && <button type="button" className="btn primary" onClick={redeem}>Try again</button>}
        </div>
      </>
    ) : (
      <p role="status">{opening ? 'Opening your copy…' : 'Getting your copy ready…'}</p>
    );
  } else if (signedIn) {
    body = (
      <>
        <p>You are already signed in with an account that can see the shared library. To see what your guest sees, open this link in a private window.</p>
        <div className="set-actions">
          <button ref={focusRef} type="button" className="btn primary" onClick={dismiss}>Close</button>
        </div>
      </>
    );
  } else {
    const googleReady = Boolean(methods?.google);
    body = (
      <>
        <p>Someone shared a project with you. Sign in with Google to get your own copy. You can change your copy as you like. The original is never changed.</p>
        {failure && <p role="alert" className="cloud-account-error">{failure}</p>}
        {outcome === 'error' && <p role="alert" className="cloud-account-error">Google sign-in did not finish. Try again.</p>}
        {outcome === 'not-approved' && <p role="alert" className="cloud-account-error">That Google account could not be used with this link. The link may have expired. Ask the person who sent it for a new one.</p>}
        {methodsError && <p role="alert" className="cloud-account-error">Sign-in options could not be loaded. Check your connection and reload.</p>}
        {methods && !googleReady && <p role="alert" className="cloud-account-error">Google sign-in is not available right now. Try again later.</p>}
        <div className="set-actions">
          <button type="button" className="btn" onClick={dismiss}>Not now</button>
          <button ref={focusRef} type="button" className="btn primary studio-sign-in-google" disabled={!googleReady}
            onClick={() => {
              if (!beginStudioGoogleSignIn(flushProjectAutosave, '', { shareToken: token })) {
                setFailure('Download a backup of your project before signing in. This browser could not save your draft.');
              }
            }}>
            Continue with Google
          </button>
        </div>
      </>
    );
  }

  return (
    <CloudLibraryDialogPortal dialogRef={dialogRef} initialFocusRef={focusRef} onClose={dismiss}>
      <div className="cloud-library-backdrop">
        <section ref={dialogRef} className="cloud-library-dialog" role="dialog" aria-modal="true"
          aria-labelledby="share-landing-title" data-testid="share-landing">
          <span className="cloud-kicker">Shared with you</span>
          <h2 id="share-landing-title">Open a shared Lightweaver project</h2>
          {body}
        </section>
      </div>
    </CloudLibraryDialogPortal>
  );
}
