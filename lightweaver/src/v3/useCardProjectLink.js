// Card Home, the footer chip and the install action all ask the same question:
// how does the open project relate to the project the connected card plays?
// This hook gathers the inputs (card link, open project, signed-in library,
// this browser's memory), asks lib/cardProjectLink.js, and runs the action the
// answer offers. Nothing here decides wording.
import { useCallback, useEffect, useMemo, useReducer, useSyncExternalStore } from 'react';
import { getCardLinkState, isCardLinkConnected, subscribeCardLink } from '../lib/cardLink.js';
import { classifyCardReadiness, installedProjectIdFromCardStatus } from '../lib/cardReadiness.js';
import { useProject } from '../state/ProjectContext.jsx';
import { useCloudLibrary } from '../state/CloudLibraryContext.jsx';
import { useCardActions } from './CardActionsProvider.jsx';
import { useOpenCardProject } from './CardPickup.jsx';
import { deriveCardProjectLink } from '../lib/cardProjectLink.js';
import { cardProjectFingerprint } from '../lib/cardProjectResolver.js';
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
  const { projectId, projectName, starterPending, serializeProject, replaceProject } = useProject();
  const library = useLibrarySafely();
  const cardActions = useCardActions();
  const openCardProject = useOpenCardProject();
  const [, bump] = useReducer(count => count + 1, 0);

  const connected = isCardLinkConnected(cardLink);
  const readiness = cardLink?.readiness || null;
  const cardId = String(cardLink?.card?.id || readiness?.cardId || '').trim();
  const installedId = readiness ? installedProjectIdFromCardStatus(readiness) : '';
  const blank = Boolean(readiness) && classifyCardReadiness(readiness, { expectedCard: cardLink?.expectedCard }).state === 'blank';

  const openFingerprint = useMemo(
    () => (connected && projectId ? cardProjectFingerprint(serializeProject()) : ''),
    [connected, projectId, serializeProject],
  );
  const memory = cardId ? readCardProjectMemory()[cardId] || null : null;
  const signedIn = library?.session?.status === 'authenticated';
  const active = library?.activeProjects;
  const libraryMatch = useMemo(() => {
    const found = installedId && Array.isArray(active)
      ? active.find(project => project.embeddedProjectId === installedId) : null;
    return found ? { cloudId: found.id, title: found.title || '', revision: found.revision } : null;
  }, [active, installedId]);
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
        projectId: installedId,
        projectName: readiness.projectName || readiness.piece?.name || '',
        projectFingerprint: readiness.projectFingerprint || '',
        provisionalSetup: readiness.provisionalSetup,
        outputs: readiness.outputs,
      },
      libraryMatch,
      signedIn,
      openProject: { id: projectId, name: projectName, fingerprint: openFingerprint, starterPending },
      memory: memory ? { ...memory, name: rememberedMatch?.title || memory.name } : null,
    });
  }, [blank, connected, installedId, libraryMatch, memory, openFingerprint, projectId, projectName, readiness, rememberedMatch, signedIn, starterPending]);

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

  const run = useCallback(async (actionId, { report } = {}) => {
    switch (actionId) {
      case 'open-library-project':
        return openCardProject({ cloudId: libraryMatch?.cloudId, report });
      case 'rebuild-from-card':
        return openCardProject({ rebuild: true, report });
      case 'sign-in':
        library?.signIn?.();
        return { ok: true };
      case 'keep-and-save':
        window.location.hash = REPLACE_ROUTE;
        return { ok: true };
      case 'save-open':
        window.location.hash = REPLACE_ROUTE;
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
  }, [cardId, libraryMatch, library, makeFromStrips, openCardProject, restoreRemembered]);

  return { link, run, cardId, installedId };
}
