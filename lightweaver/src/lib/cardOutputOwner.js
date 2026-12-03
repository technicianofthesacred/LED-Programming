// One owner of the card's lights at a time.
//
// The Play room keeps Playlist and Show loaded together, so Show's live sound
// stream can still be running while the owner, on the Playlist tab, previews a
// look or installs the playlist. Both would write to the same card. Whoever
// is about to drive the lights claims them first; the previous owner is asked
// to let go (Show stops its stream and says so) before the new write starts.
//
// Module scope on purpose: owners live in different screens, and a claim must
// survive a screen re-render.

let current = null; // { owner, release }
let pending = Promise.resolve();

export function claimCardOutput(owner, release = null) {
  const id = String(owner || '');
  const run = pending.then(async () => {
    if (current && current.owner !== id) {
      const previous = current;
      current = null;
      try { await previous.release?.(); } catch { /* the stream may already be gone */ }
    }
    current = { owner: id, release };
    return true;
  });
  pending = run.catch(() => {});
  return run;
}

export function releaseCardOutput(owner) {
  if (current && current.owner === String(owner || '')) current = null;
}

export function currentCardOutputOwner() {
  return current?.owner || '';
}

// Tests only.
export function resetCardOutputOwnerForTest() {
  current = null;
  pending = Promise.resolve();
}
