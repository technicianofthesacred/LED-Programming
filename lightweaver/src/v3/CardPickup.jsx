// The card is where browsers meet, on every screen. Card Home runs its own
// pick-up (lw-setup.jsx); this covers a fresh browser that opens straight onto
// any other screen, such as a #screen=pattern link. Same guard, same
// adoption machine, once per card boot. It renders nothing.
//
// useOpenCardProject is the same adoption, run on the owner's request:
// "Open the card's version" after another window changed the card. The
// adoption machine saves this window's own work first (the project-switch
// save barrier), so nothing open here is lost.
import { useCallback, useEffect, useRef } from 'react';
import { useProject } from '../state/ProjectContext.jsx';
import { useCardActions } from './CardActionsProvider.jsx';
import { getCardLinkState } from '../lib/cardLink.js';
import { cardPickupKey, projectFromCardParts, recoveredProjectFromCardParts } from '../lib/cardPickup.js';
import { studioFingerprintForCard } from '../lib/cardCapabilityEvidence.js';
import { createProjectLibraryRecord, saveProjectLibraryRecord } from '../lib/projectStorage.js';
import { createProjectId } from '../lib/projectModel.js';
import { cardCopyOrigin, cardPartialOrigin } from '../lib/projectCopyLabel.js';
import { installedProjectIdFromCardStatus } from '../lib/cardReadiness.js';
import { getActiveCardTransportAuthority } from '../lib/cardTransport.js';
import { readCardLayoutBackup } from '../lib/cardLayoutBackup.js';

// The card's layout-only backup, read once per card boot (it never changes
// without a save from this Studio, which clears it).
const backupReads = new Map();
export function readCardBackupOnce(cardLink) {
  const cardId = String(cardLink?.card?.id || cardLink?.readiness?.cardId || '').trim();
  const bootId = String(cardLink?.readiness?.bootId || '');
  if (!cardId) return Promise.resolve(null);
  const key = `${cardId}:${bootId}`;
  if (!backupReads.has(key)) {
    const authority = getActiveCardTransportAuthority();
    if (!authority) return Promise.resolve(null);
    const read = Promise.resolve()
      .then(() => readCardLayoutBackup({ authority }))
      .then(value => value || null, () => null);
    backupReads.set(key, read);
    // A miss is not final: let a later call with a fresh authority try again.
    read.then(value => { if (!value) backupReads.delete(key); });
  }
  return backupReads.get(key);
}
export function forgetCardBackupReads() { backupReads.clear(); }

export function useOpenCardProject() {
  const { serializeProject, replaceProject, markProjectInstalled } = useProject();
  const cardActions = useCardActions();
  return useCallback(async ({ report = () => {}, keepCopy = false, rebuild = false, cloudId = '', backup = null, useBackup = false, asCopy = false } = {}) => {
    if (!cardActions?.adoptCardProject) return { ok: false, reason: 'unavailable' };
    if (keepCopy) {
      // This window's work shares the card project's id, so the save barrier
      // alone would store it under the record the card's version replaces.
      // Keep it as its own saved project before anything is replaced.
      try {
        const mine = serializeProject();
        saveProjectLibraryRecord(createProjectLibraryRecord({
          ...mine,
          id: createProjectId(),
          name: `Copy of ${String(mine?.name || 'Untitled Project').trim() || 'Untitled Project'}`,
        }));
      } catch (error) {
        report({ status: 'error', message: 'Studio could not keep a copy of this window\'s project, so nothing was replaced.' });
        return { ok: false, reason: 'copy-failed', error };
      }
    }
    // "Make my own copy": the same strips and wiring under a NEW project id,
    // marked as a copy of the card's project. It is not installed on the card,
    // so nothing here marks it so; saving it to the card does that.
    const copyIdentity = () => {
      const link = getCardLinkState();
      return {
        sourceProjectId: installedProjectIdFromCardStatus(link?.readiness || {}),
        cardId: String(link?.card?.id || link?.readiness?.cardId || '').trim(),
      };
    };
    const applyCardParts = async (parts, status = null) => {
      if (!Array.isArray(parts?.strips) || !parts.strips.length) return { ok: false, reason: 'no-strips' };
      if (asCopy) {
        const replacement = await replaceProject({
          ...recoveredProjectFromCardParts(parts, status),
          id: createProjectId(),
          origin: cardCopyOrigin({ ...copyIdentity(), partial: true }),
        }, { confirmDiscard: () => true });
        return replacement?.ok ? { ok: true } : { ok: false, reason: replacement?.reason || 'replace-failed' };
      }
      const readiness = getCardLinkState()?.readiness || {};
      const replacement = await replaceProject(projectFromCardParts(serializeProject(), parts, status), { confirmDiscard: () => true });
      if (!replacement?.ok) return { ok: false, reason: replacement?.reason || 'replace-failed' };
      const marker = replacement.marker || {};
      markProjectInstalled?.({
        generation: marker.generation,
        revision: marker.revision,
        cardId: status?.cardId || readiness.cardId || '',
        projectRevision: Number(status?.projectRevision ?? readiness.projectRevision),
        projectFingerprint: status?.projectFingerprint || readiness.projectFingerprint || '',
        studioFingerprint: studioFingerprintForCard(replacement.project, getCardLinkState(), status?.projectFingerprint || readiness.projectFingerprint),
        verified: true,
      }, { project: replacement.project });
      return { ok: true };
    };
    // The card's offline layout copy: strips and wiring, no artwork.
    const openBackup = async found => {
      if (!found?.project) return { ok: false, reason: 'no-backup' };
      const saved = await cardActions.saveBeforeSwitch?.();
      if (saved && !saved.ok) {
        report({ status: 'error', message: 'Studio could not save the current project first, so nothing was replaced.' });
        return { ok: false, reason: saved.reason || 'save-failed' };
      }
      const cardId = String(getCardLinkState()?.card?.id || '').trim();
      const replacement = await replaceProject(asCopy
        ? {
          ...found.project,
          id: createProjectId(),
          origin: cardCopyOrigin({ sourceProjectId: found.projectId || copyIdentity().sourceProjectId, cardId, partial: true }),
        }
        : {
          ...found.project,
          ...(found.projectId ? { id: found.projectId } : {}),
          origin: cardPartialOrigin(cardId),
        }, { confirmDiscard: () => true });
      return replacement?.ok ? { ok: true, source: 'backup' } : { ok: false, reason: replacement?.reason || 'replace-failed' };
    };
    if (useBackup) return openBackup(backup || await readCardBackupOnce(getCardLinkState()));
    // The library's own project first: it carries the real layout and artwork.
    // Rebuilding straight strips from the card is the fallback, or the explicit
    // "Rebuild from the card" request.
    if (!rebuild && cardActions.openLibraryProject) {
      const fromLibrary = await cardActions.openLibraryProject({ cloudId });
      if (fromLibrary.ok) return { ok: true, source: 'library' };
      if (fromLibrary.reason !== 'not-in-library') {
        report({ status: 'error', message: 'Studio could not save the current project first, so nothing was replaced.' });
        return { ok: false, reason: fromLibrary.reason };
      }
      if (cloudId) return { ok: false, reason: 'not-in-library' };
      // Not in any library this browser can read: the card's own layout copy
      // keeps the wiring and strips, which beats guessing straight strips.
      const offline = await openBackup(await readCardBackupOnce(getCardLinkState()));
      if (offline.ok || offline.reason !== 'no-backup') return offline;
    }
    return cardActions.adoptCardProject({ strategy: 'reconstruct', applyCardParts, openPatterns: () => {}, report });
  }, [cardActions, serializeProject, replaceProject, markProjectInstalled]);
}

export function CardPickup({ cardLink, active }) {
  const { serializeProject, projectLifecycle } = useProject();
  const openCardProject = useOpenCardProject();
  const doneRef = useRef('');
  const connected = ['connected-direct', 'connected-bridge'].includes(cardLink?.state);
  const readiness = cardLink?.readiness || {};
  const key = active ? cardPickupKey({
    project: serializeProject(), projectLifecycle, connected, readiness, cardId: cardLink?.card?.id,
  }) : '';

  useEffect(() => {
    if (!key || doneRef.current === key) return;
    doneRef.current = key;
    // Quiet by design: the owner did nothing, so a failure raises no alert;
    // Card Home still offers "Open installed project".
    openCardProject().catch(error => console.warn('Lightweaver card pick-up did not complete', error));
  }, [key]);
  return null;
}
