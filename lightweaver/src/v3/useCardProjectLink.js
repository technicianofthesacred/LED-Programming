// Card Home, the footer chip and the install action all ask the same question:
// how does the open project relate to the project the connected card plays?
// This hook gathers the inputs (card link, open project, signed-in library,
// this browser's memory), asks lib/cardProjectLink.js, and runs the action the
// answer offers. Nothing here decides wording.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { getCardLinkState, isCardLinkConnected, subscribeCardLink } from '../lib/cardLink.js';
import { classifyCardReadiness, installedProjectIdFromCardStatus } from '../lib/cardReadiness.js';
import { useProject } from '../state/ProjectContext.jsx';
import { useCloudLibrary } from '../state/CloudLibraryContext.jsx';
import { useCardActions } from './CardActionsProvider.jsx';
import { readCardBackupOnce, useOpenCardProject } from './CardPickup.jsx';
import { deriveCardProjectLink } from '../lib/cardProjectLink.js';
import { studioFingerprintForCard, studioFingerprintsForCard } from '../lib/cardCapabilityEvidence.js';
import { forgetCardProject, readCardProjectMemory, rememberCardProject } from '../lib/cardProjectMemory.js';
import { projectFromCardParts } from '../lib/cardPickup.js';
import { projectSkeletonFromCardStatus } from '../lib/discoveryCommit.js';
import { createDefaultProject, createProjectId } from '../lib/projectModel.js';
import { listProjectLibraryRecords } from '../lib/projectStorage.js';

export const INSTALL_ROUTE = '#screen=card&section=setup&task=install-project&next=patterns';
const REPLACE_ROUTE = `${INSTALL_ROUTE}&replace=project`;

function useLibrarySafely() {
  // Some screens render without the library provider (standalone tests).
  try { return useCloudLibrary(); } catch { return null; }
}

/** Card <short id> strips: the name for a project made from a card's strips. */
export function nameForCardStrips(cardId) {
  const short = String(cardId || '').replace(/^lw-/, '').slice(0, 6);
  return short ? `Card ${short} strips` : 'Card strips';
}

export function useCardProjectLink() {
  const cardLink = useSyncExternalStore(subscribeCardLink, getCardLinkState, getCardLinkState);
  const { projectId, projectName, origin: projectOrigin, starterPending, serializeProject, replaceProject, projectLifecycle } = useProject();
  const library = useLibrarySafely();
  const cardActions = useCardActions();
  const openCardProject = useOpenCardProject();
  const [, bump] = useReducer(count => count + 1, 0);

  const [backup, setBackup] = useState(null);

  const connected = isCardLinkConnected(cardLink);
  const readiness = cardLink?.readiness || null;
  const cardId = String(cardLink?.card?.id || readiness?.cardId || '').trim();
  const installedId = readiness ? installedProjectIdFromCardStatus(readiness) : '';
  const blank = Boolean(readiness) && classifyCardReadiness(readiness, { expectedCard: cardLink?.expectedCard }).state === 'blank';

  const openFingerprint = useMemo(
    () => (connected && projectId
      ? studioFingerprintForCard(serializeProject(), cardLink, readiness?.projectFingerprint)
      : ''),
    [connected, projectId, serializeProject, cardLink, readiness?.projectFingerprint],
  );
  // Has the open project moved on since this browser installed it on (or
  // adopted it from) this card? Only a record bound to exactly what the card
  // reports can answer: the card must hold the record's install, and the
  // project's structure must no longer be the one the record names. Without
  // such a record the answer is unknown, and nothing is claimed.
  const installation = projectLifecycle?.installation || null;
  const draftMoved = useMemo(() => {
    const cardFp = String(readiness?.projectFingerprint || '').trim().toLowerCase();
    const recorded = String(installation?.studioFingerprint || '').trim().toLowerCase();
    if (!connected || !projectId || !installation || !recorded || !cardFp) return null;
    if (String(installation.cardId || '').trim() !== cardId) return null;
    if (String(installation.projectFingerprint || '').trim().toLowerCase() !== cardFp) return null;
    const now = studioFingerprintsForCard(serializeProject(), cardLink).map(value => String(value || '').toLowerCase());
    return !now.includes(recorded);
  }, [connected, projectId, installation, readiness?.projectFingerprint, cardId, serializeProject, cardLink]);
  const bootKey = `${cardId}:${readiness?.bootId || ''}`;
  // The offline layout copy, read once per card boot while connected.
  useEffect(() => {
    let live = true;
    setBackup(null);
    let timer = null;
    // The card's transport can still be settling right after connect, so a
    // miss is asked again a few times before the row settles on no backup.
    const attempt = tries => {
      readCardBackupOnce(getCardLinkState()).then(found => {
        if (!live) return;
        if (found) { setBackup(found); return; }
        if (tries > 1) timer = setTimeout(() => attempt(tries - 1), 1500);
      });
    };
    if (connected && cardId) attempt(6);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [connected, bootKey]);
  // A library record bound to this card follows the account to any browser;
  // this browser's own note is the fallback.
  const boundMatch = useMemo(() => {
    const found = cardId && Array.isArray(library?.activeProjects)
      ? library.activeProjects.find(project => project.boundCardId === cardId && project.embeddedProjectId) : null;
    return found ? { projectId: found.embeddedProjectId, name: found.title || '', cloudId: found.id } : null;
  }, [library?.activeProjects, cardId]);
  const localMemory = cardId ? readCardProjectMemory()[cardId] || null : null;
  const memory = boundMatch ? { ...(localMemory || {}), ...boundMatch } : localMemory;
  const signedIn = library?.session?.status === 'authenticated';
  const active = library?.activeProjects;
  // "Not in the library" is only true once the library has said so: a signed-in
  // list that has finished loading (and a role that has a library), or a
  // session known to be signed out. Never while either is still loading.
  const role = library?.session?.role || null;
  const libraryReady = Boolean(library) && (signedIn
    ? library.librarySettled === true && (role === 'owner' || role === 'worker')
    : library.session?.status === 'unauthenticated');
  const libraryMatch = useMemo(() => {
    const found = installedId && Array.isArray(active)
      ? active.find(project => project.embeddedProjectId === installedId) : null;
    return found ? {
      cloudId: found.id,
      title: found.title || '',
      revision: found.revision,
      updatedAt: found.updatedAt,
      cardRevision: found.boundCardRevision,
      fingerprint: found.projectFingerprint,
    } : null;
  }, [active, installedId]);
  // The same record, found among the archived projects.
  const archivedList = library?.archivedProjects;
  const archivedRecord = useMemo(() => (installedId && Array.isArray(archivedList)
    ? archivedList.find(project => project.embeddedProjectId === installedId) || null : null), [archivedList, installedId]);
  const archivedMatch = useMemo(() => (archivedRecord ? {
    cloudId: archivedRecord.id,
    title: archivedRecord.title || '',
    revision: archivedRecord.revision,
    updatedAt: archivedRecord.updatedAt,
    cardRevision: archivedRecord.boundCardRevision,
    fingerprint: archivedRecord.projectFingerprint,
  } : null), [archivedRecord]);
  // After an unarchive the active list arrives on a later render.
  const activeRef = useRef(active);
  activeRef.current = active;
  // A wiped card has no project id to match: the remembered one stands in.
  const rememberedMatch = useMemo(() => {
    const found = memory?.projectId && Array.isArray(active)
      ? active.find(project => project.embeddedProjectId === memory.projectId) : null;
    return found ? { cloudId: found.id, title: found.title || memory.name } : null;
  }, [active, memory?.projectId, memory?.name]);

  const link = useMemo(() => {
    if (!connected || !readiness) return null;
    return deriveCardProjectLink({
      card: {
        blank,
        cardId,
        projectId: installedId,
        projectName: readiness.projectName || readiness.piece?.name || '',
        projectFingerprint: readiness.projectFingerprint || '',
        projectRevision: Number(readiness.projectRevision),
        provisionalSetup: readiness.provisionalSetup,
        outputs: readiness.outputs,
      },
      libraryMatch,
      archivedMatch,
      signedIn,
      libraryReady,
      role,
      backup,
      account: library?.session?.status === 'authenticated'
        ? { id: library.session.accountId || library.session.id || '', username: library.session.username || '' } : null,
      openProject: { id: projectId, name: projectName, fingerprint: openFingerprint, starterPending, origin: projectOrigin, draftMoved },
      memory: memory ? { ...memory, name: rememberedMatch?.title || memory.name } : null,
    });
  }, [archivedMatch, backup, blank, cardId, connected, draftMoved, installedId, library?.session, libraryMatch, libraryReady, memory, openFingerprint, projectId, projectName, projectOrigin, readiness, rememberedMatch, role, signedIn, starterPending]);

  // Remember the library record beside the card, so another visit can find it.
  const staleCloudId = Boolean(libraryMatch && memory && cardId && memory.projectId === installedId
    && memory.cloudId !== libraryMatch.cloudId);
  useEffect(() => {
    if (staleCloudId) rememberCardProject(cardId, { ...memory, cloudId: libraryMatch.cloudId });
  }, [staleCloudId, cardId, libraryMatch?.cloudId]);

  const makeFromStrips = useCallback(async () => {
    const parts = projectSkeletonFromCardStatus(getCardLinkState()?.readiness || {});
    if (!parts.strips?.length) return { ok: false, reason: 'no-strips' };
    const saved = await cardActions?.saveBeforeSwitch?.();
    if (saved && !saved.ok) return { ok: false, reason: saved.reason };
    const project = {
      ...projectFromCardParts(createDefaultProject(), parts, null),
      id: createProjectId(),
      name: nameForCardStrips(cardId),
    };
    return replaceProject(project, { confirmDiscard: () => true });
  }, [cardActions, cardId, replaceProject]);

  const restoreRemembered = useCallback(async () => {
    if (!memory) return { ok: false, reason: 'nothing-remembered' };
    const cloudId = rememberedMatch?.cloudId || memory.cloudId || '';
    let opened = { ok: false };
    if (cloudId && openCardProject) opened = await openCardProject({ cloudId });
    if (!opened.ok && memory.libraryRecordId) {
      // The browser's own copy, when the library does not have it.
      const record = listProjectLibraryRecords().find(item => item.id === memory.libraryRecordId);
      const saved = await cardActions?.saveBeforeSwitch?.();
      if (record?.project && (!saved || saved.ok)) opened = await replaceProject(record.project, { confirmDiscard: () => true });
    }
    if (opened.ok) window.location.hash = INSTALL_ROUTE;
    return opened;
  }, [cardActions, memory, openCardProject, rememberedMatch, replaceProject]);

  // Unarchive the card's project, then open it as "Open <title>" does. A failed
  // unarchive reports an error and changes nothing.
  const restoreArchived = useCallback(async ({ report } = {}) => {
    const record = archivedRecord;
    if (!record || !library?.unarchiveProject) return { ok: false, reason: 'not-in-archive' };
    const restored = await library.unarchiveProject(record);
    if (!restored?.ok) {
      report?.({ status: 'error', message: 'Studio could not restore this project from your archive, so nothing was changed.' });
      return { ok: false, reason: restored?.reason || 'restore-failed' };
    }
    // The open step reads the active list through a ref that follows renders.
    for (let tries = 0; tries < 40 && !(activeRef.current || []).some(project => project.id === record.id); tries += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return openCardProject({ cloudId: record.id, report });
  }, [archivedRecord, library, openCardProject]);

  const run = useCallback(async (actionId, { report } = {}) => {
    switch (actionId) {
      case 'open-library-project':
        return openCardProject({ cloudId: libraryMatch?.cloudId, report });
      case 'open-offline-backup':
        return openCardProject({ useBackup: true, backup, report });
      case 'keep-card-version':
        return backup
          ? openCardProject({ useBackup: true, backup, report })
          : openCardProject({ rebuild: true, report });
      case 'restore-archived':
        return restoreArchived({ report });
      case 'take-a-copy':
        return backup
          ? openCardProject({ useBackup: true, backup, asCopy: true, report })
          : openCardProject({ rebuild: true, asCopy: true, report });
      case 'rebuild-from-card':
        return openCardProject({ rebuild: true, report });
      case 'sign-in':
        library?.signIn?.();
        return { ok: true };
      case 'save-online': {
        // The open document already carries the card's project id, so the
        // library record keeps it and other computers recognise the card.
        const saved = await library?.createProject?.(projectName);
        if (saved?.ok) {
          report?.({ status: 'saved', message: 'Saved online. Other computers will now open it with its artwork.' });
          return { ok: true };
        }
        report?.({ status: 'error', message: 'Studio could not save this project online. Nothing was changed. Try again.' });
        return { ok: false, reason: saved?.reason || 'save-online-failed' };
      }
      case 'sign-in-to-save':
        library?.signIn?.();
        return { ok: true };
      case 'keep-and-save':
        window.location.hash = REPLACE_ROUTE;
        return { ok: true };
      case 'save-open':
        window.location.hash = REPLACE_ROUTE;
        return { ok: true };
      case 'save-changes':
        // Same project, newer draft: the ordinary install task, not a replace.
        window.location.hash = INSTALL_ROUTE;
        return { ok: true };
      case 'make-from-strips':
        return makeFromStrips();
      case 'restore-remembered':
        return restoreRemembered();
      case 'start-fresh':
        forgetCardProject(cardId);
        bump();
        window.location.hash = '#screen=card&section=setup';
        return { ok: true };
      default:
        return { ok: false, reason: 'unknown-action' };
    }
  }, [backup, cardId, libraryMatch, library, makeFromStrips, projectName, openCardProject, restoreArchived, restoreRemembered]);

  return { link, run, cardId, installedId };
}
