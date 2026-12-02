import { useState } from 'react';
import { useProject } from '../../../state/ProjectContext.jsx';
import { DESIGNED_NAME_MAX, areaRecordsOf, layoutKeyOf } from '../../../lib/designedLooks.js';
import { setLookDesigner, useLookDesigner } from '../canvas/lookDesignerStore.js';
import { recordDesignedLook } from '../../../lib/designedLookRecording.js';
import { applyRecordedSequenceAsset, createRecordedSequenceAsset } from '../../../lib/recordedSequenceAsset.js';
import '../look-designer.css';

// SAVE. A look saved here goes into the project twice: as a kept look the
// designer can open again (project.designedLooks), and as a recording in the
// project's recordings, which is how it reaches the card. The card cannot work
// a designed look out itself, so Studio records it once as a loop; the
// Playlist sends recordings to the card like any other.

// The recording that belongs to a kept look, if one was made.
export const recordingOfKept = (controller, keptId) => (controller?.sequenceAssets || [])
  .find(asset => asset?.source?.kind === 'designed-look' && asset.manifest?.keptId === keptId) || null;
const megabytes = bytes => (bytes < 10486 ? 'under 0.01' : (bytes / (1024 * 1024)).toFixed(2));

/** The name field and the keep buttons, shown while a look is being designed. */
export function LookKeep({ model, fold, centre = null }) {
  const { designedLooks, keepDesignedLook, replaceKeptLook, strips, compiledWiring, standaloneController, setStandaloneController } = useProject();
  const [busy, setBusy] = useState(false);
  const state = useLookDesigner();
  const [draft, setDraft] = useState('');
  const open = designedLooks.find(entry => entry.id === state.openKeptId) || null;
  const name = draft || '';
  const record = () => ({
    look: state.look,
    areas: areaRecordsOf(model, state.names),
    layoutKey: layoutKeyOf(model.derived, fold),
  });
  const say = text => setLookDesigner({ keepSay: text });
  // Record the kept look for the card. The kept look is saved either way; a
  // look that cannot be recorded yet says why and stays in Studio.
  const recordFor = async (kept, verb) => {
    if (!compiledWiring?.ok) {
      say(`${verb} "${kept.name}" in Studio. Finish the wiring in Layout to record it for the card.`);
      return;
    }
    setBusy(true);
    say(`Recording "${kept.name}" for the card…`);
    try {
      const controller = standaloneController || {};
      const existing = recordingOfKept(controller, kept.id);
      const piece = { stripIds: model.strips.map(strip => strip.id), fold, centre };
      const bakeResult = await recordDesignedLook({ look: state.look, piece, keptId: kept.id, strips, compiledWiring });
      const result = await createRecordedSequenceAsset({ kind: 'designed-look', bakeResult, controller, label: kept.name, replaceId: existing?.id || '' });
      setStandaloneController(await applyRecordedSequenceAsset(controller, result));
      const { seconds, pixelCount } = bakeResult.estimate;
      say(`${verb} "${kept.name}": a ${Math.round(seconds)} second loop for these ${pixelCount} lights, ${megabytes(result.asset.byteLength)} MB, in this project's recordings. To play it on the card, add it to the Playlist.`);
    } catch (error) {
      say(`${verb} "${kept.name}" in Studio, but it could not be recorded for the card: ${error?.message || 'unknown error'}`);
    } finally {
      setBusy(false);
    }
  };
  const keep = async () => {
    const result = keepDesignedLook({ name: name || (open ? open.name : ''), ...record() });
    if (!result.ok) { say(result.reason); return; }
    setDraft('');
    setLookDesigner({ openKeptId: result.record.id });
    await recordFor(result.record, 'Saved');
  };
  const replace = async () => {
    const result = replaceKeptLook(open.id, record());
    if (!result.ok) { say(result.reason); return; }
    await recordFor(result.record, 'Updated');
  };
  return (
    <div className="ld-field ld-keep" data-testid="look-designer-keep">
      <label className="la-symmetry-k" htmlFor="look-designer-keep-name">Keep</label>
      <input id="look-designer-keep-name" data-testid="look-designer-keep-name" className="ld-name ld-keep-name" type="text"
             value={draft} maxLength={DESIGNED_NAME_MAX} placeholder={open ? open.name : 'Name this look'} spellCheck={false}
             onChange={event => setDraft(event.target.value)}
             onKeyDown={event => { if (event.key === 'Enter') keep(); }}/>
      <div className="ld-stack">
        <button type="button" className="btn" data-testid="look-designer-keep-button" disabled={busy} onClick={keep}>Save as a look</button>
        {open && (
          <button type="button" className="btn" data-testid="look-designer-keep-replace" aria-label={`Update "${open.name}"`} disabled={busy} onClick={replace}>
            Update "{open.name}"
          </button>
        )}
      </div>
      <p className={`la-symmetry-note ld-keep-say${state.keepSay ? ' is-said' : ''}`} role="status" data-testid="look-designer-keep-say">
        {state.keepSay || 'Saving keeps the look in this project and records it as a loop the card can play. Nothing is sent to the card until you add it to the Playlist.'}
      </p>
    </div>
  );
}

/** The looks kept in this project, each with its Studio-only tag. Tap a name to open it again. */
export function KeptLooks({ onOpen }) {
  const { designedLooks, removeKeptLook, standaloneController } = useProject();
  const state = useLookDesigner();
  if (!designedLooks.length) return null;
  return (
    <div className="ld-field ld-kept" data-testid="look-designer-kept">
      <span className="la-symmetry-k" id="ld-kept-label">Saved looks</span>
      <ul className="ld-kept-list" aria-labelledby="ld-kept-label">
        {designedLooks.map(entry => (
          <li key={entry.id} data-testid={`look-designer-kept-${entry.id}`}>
            <button type="button" className="ld-kept-open" aria-pressed={state.openKeptId === entry.id}
                    data-testid={`look-designer-kept-open-${entry.id}`} onClick={() => onOpen(entry)}>
              <span className="ld-kept-name">{entry.name}</span>
              <span className="ld-kept-tag">{recordingOfKept(standaloneController, entry.id) ? 'Recorded' : 'Studio only'}</span>
            </button>
            <button type="button" className="btn ld-kept-remove" data-testid={`look-designer-kept-remove-${entry.id}`}
                    aria-label={`Remove ${entry.name}`}
                    onClick={() => { removeKeptLook(entry.id); if (state.openKeptId === entry.id) setLookDesigner({ openKeptId: null, keepSay: `Removed "${entry.name}" from this project.` }); }}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
