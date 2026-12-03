/* Comps in the Patterns library.
   A comp is a Layout arrangement played from the playlist, by reference: there
   is no copy here. The chips read the arrangement record, a change to a player
   below writes the same record Layout writes (setLayerLook / updateSwatch), and
   the preview is the one function Layout uses (applyGroupingToPreviewSegments).
   Kept apart from lw-pattern.jsx so that screen stays thin. */
import React, { useMemo } from 'react';
import { LookArtwork } from '../components/patterns/LookArtwork.jsx';
import { LookSliders } from '../components/layout/layers/PatternPanel.jsx';
import { applyGroupingToPreviewSegments } from '../lib/groupingPreview.js';
import { groupingPlays } from '../lib/cardArrangement.js';
import { playlistContainsComp, withCompInController } from '../lib/cardPlaylist.js';
import {
  customSwatches, groupingLines, playsOwnLook, resolveGrouping, setLayerLook, setStripLook, updateSwatch,
} from '../lib/groupings.js';
import { REAL_PATTERNS, REAL_PATTERN_BY_ID } from './v3-data.js';

// The arrangements that ask for something on the card; the others would play
// the plain sections, which Layout and the section list already show.
export const playingArrangements = groupings => (groupings?.groupings || []).filter(groupingPlays);

// The preview segments for one arrangement: Layout's own function.
export function compPreviewSegments(segments, groupings, groupingId, options) {
  const grouping = groupings?.groupings?.find(item => item.id === groupingId);
  if (!grouping) return segments;
  return applyGroupingToPreviewSegments(segments, resolveGrouping(groupings, grouping), options);
}

// The layers and strips that play a look of their own, as rows.
function playersOf(grouping) {
  const { players, strips } = groupingLines(grouping);
  return [
    ...players.filter(({ layer }) => playsOwnLook(layer)).map(({ layer }) => ({
      key: `layer:${layer.id}`, name: layer.name, look: layer.look,
      pick: (state, groupingId, swatchId) => setLayerLook(state, groupingId, layer.id, swatchId),
    })),
    ...strips.map(({ stripId, look }) => ({
      key: `strip:${stripId}`, name: stripId, look,
      pick: (state, groupingId, swatchId) => setStripLook(state, groupingId, stripId, swatchId),
    })),
  ];
}

// The rows of one comp, resolved: what the Sections list and Tune pane show
// while that comp is open, so the patterns live in one place.
export function compPlayers(groupings, groupingId) {
  const grouping = groupings?.groupings?.find(item => item.id === groupingId);
  return grouping ? playersOf(resolveGrouping(groupings, grouping)) : [];
}

const patternLabel = (groupings, look) => {
  const custom = customSwatches(groupings).find(item => item.id === look?.swatchId);
  return custom?.name || REAL_PATTERN_BY_ID.get(look?.patternId)?.label || look?.patternId || '';
};

export function CompSections({ groupings, groupingId, players, selectedKey, onSelect, stripName }) {
  return (
    <div className="pm-section-list" data-testid="comp-section-list" aria-label="Comp sections">
      {players.map(row => {
        const pal = REAL_PATTERN_BY_ID.get(row.look.patternId)?.pal;
        const fill = pal?.length > 1 ? `linear-gradient(90deg, ${pal.join(', ')})` : pal?.[0];
        const on = row.key === selectedKey;
        const name = row.key.startsWith('strip:') ? stripName(row.name) : row.name;
        return (
          <div key={row.key} className={`pm-section-entry${on ? ' on' : ''}${fill ? ' has-fill' : ''}`} style={fill ? { '--pm-fill': fill } : undefined}>
            <button type="button" className={`pm-section-item${on ? ' on' : ''}`} aria-pressed={on} data-testid="comp-section" onClick={() => onSelect(row.key)}>
              <span className="pm-section-identity"><strong title={name}>{name}</strong><small>From Layout</small></span>
              <span className="pm-section-look">
                {fill && <span className="pm-section-palette" style={{ background: fill }} aria-hidden="true" />}
                <span className="pm-section-pattern-name" data-testid="comp-section-pattern">{patternLabel(groupings, row.look)}</span>
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function CompTunePane({ groupings, groupingId, comp, player, update, stripName }) {
  if (!player) return null;
  const customs = customSwatches(groupings);
  const name = player.key.startsWith('strip:') ? stripName(player.name) : player.name;
  return (
    <div className="card pm-pane pm-tune-pane" data-testid="comp-tune-pane">
      <div className="sec-h pm-tuning-scope" data-testid="comp-tuning-scope"><span className="t">Tune · {comp} · {name}</span><span className="m">{patternLabel(groupings, player.look)}</span></div>
      <label className="comp-slider"><span className="comp-slider-label">Pattern</span>
        <select value={player.look.swatchId} aria-label={`Pattern for ${name}`} data-testid="comp-tune-pattern"
                onChange={event => update(current => player.pick(current, groupingId, event.target.value))}>
          {REAL_PATTERNS.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
          {customs.map(custom => <option key={custom.id} value={custom.id}>{custom.name}</option>)}
        </select><span/></label>
      <LookSliders prefix="comp" look={player.look} testIds={false}
                   onChange={patch => update(current => updateSwatch(current, player.look.swatchId, patch))}/>
    </div>
  );
}

function CompPlayers({ groupings, groupingId, update, stripName }) {
  const grouping = groupings.groupings.find(item => item.id === groupingId);
  const resolved = resolveGrouping(groupings, grouping);
  const rows = playersOf(resolved);
  const customs = customSwatches(groupings);
  if (!rows.length) return <p className="comp-note">Nothing here plays a pattern of its own. Set patterns in Layout.</p>;
  return (
    <ul className="comp-players" data-testid="comp-players" aria-label="What plays in this comp">
      {rows.map(row => {
        return (
          <li key={row.key} className="comp-player" data-testid="comp-player">
            <span className="comp-player-name" title={row.name}>{row.key.startsWith('strip:') ? stripName(row.name) : row.name}</span>
            <select value={row.look.swatchId} aria-label={`Pattern for ${row.name}`} data-testid="comp-player-pattern"
                    onChange={event => update(current => row.pick(current, groupingId, event.target.value))}>
              {REAL_PATTERNS.map(pattern => <option key={pattern.id} value={pattern.id}>{pattern.label}</option>)}
              {customs.map(custom => <option key={custom.id} value={custom.id}>{custom.name}</option>)}
            </select>
            <details className="comp-tune">
              <summary aria-label={`Tune ${row.name}`} title="Speed, brightness and colour. A pattern's settings are shared by everything that plays it.">Tune</summary>
              <LookSliders prefix="comp" look={row.look} testIds={false}
                           onChange={patch => update(current => updateSwatch(current, row.look.swatchId, patch))}/>
            </details>
          </li>
        );
      })}
    </ul>
  );
}

export function CompShelf({
  groupings, update, standaloneController, setStandaloneController, selectedId, onSelect, segments, viewBox, stripName = id => id,
  disabled = false, previewOptions,
}) {
  const playing = useMemo(() => playingArrangements(groupings), [groupings]);
  const arrangementIds = useMemo(() => groupings.groupings.map(item => item.id), [groupings]);
  const artwork = useMemo(() => new Map(playing.map(grouping => [
    grouping.id, compPreviewSegments(segments, groupings, grouping.id, previewOptions),
  ])), [playing, segments, groupings, previewOptions]);
  if (!playing.length) return null;
  const playlist = standaloneController?.playlist;
  return (
    <section className="comp-shelf" data-testid="comp-shelf" aria-label="Comps">
      <div className="project-stack-shelf">
        {playing.map(grouping => {
          const selected = selectedId === grouping.id;
          const inPlaylist = playlistContainsComp(playlist, grouping.id);
          const art = artwork.get(grouping.id) || [];
          return (
            <article key={grouping.id} className={`project-stack-card comp-chip${selected ? ' is-active' : ''}`} data-testid="comp-chip" data-grouping-id={grouping.id}>
              <button type="button" className="project-stack-name-button project-stack-card-head" aria-pressed={selected}
                      aria-label={`Preview the comp ${grouping.name}`} title="A Layout arrangement. Tuning it here or in Layout changes both."
                      onClick={() => onSelect(selected ? null : grouping.id)}>
                <strong>{grouping.name}</strong>
              </button>
              <div className="project-stack-art" aria-hidden="true">
                <LookArtwork segments={art} viewBox={viewBox}
                             colorsForTarget={id => art.find(segment => (segment.targetId || segment.id) === id)?.palette || null}/>
              </div>
              <div className="project-stack-card-actions">
                {inPlaylist
                  ? <button type="button" className="btn" data-testid="comp-remove-from-playlist" disabled={disabled} aria-label={`Take ${grouping.name} out of the playlist`}
                            onClick={() => setStandaloneController(previous => withCompInController(previous, grouping, false, { groupingIds: arrangementIds }))}>In playlist</button>
                  : <button type="button" className="btn" data-testid="comp-add-to-playlist" disabled={disabled} aria-label={`Add ${grouping.name} to playlist`}
                            onClick={() => setStandaloneController(previous => withCompInController(previous, grouping, true, { groupingIds: arrangementIds }))}>Playlist</button>}
              </div>
              {selected && <CompPlayers groupings={groupings} groupingId={grouping.id} update={update} stripName={stripName}/>}
            </article>
          );
        })}
      </div>
    </section>
  );
}
