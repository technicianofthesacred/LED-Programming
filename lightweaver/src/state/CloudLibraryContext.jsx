import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { createCloudLibraryClient, CloudLibraryError } from '../lib/cloudLibraryClient.js';
import { canonicalLibraryBackupFileName, isLibraryBackup } from '../lib/libraryBackup.js';
import { downloadJsonFile, downloadTextFile } from '../lib/downloadFile.js';
import { canonicalProjectFileName } from '../lib/projectFiles.js';
import { createProjectId, migrateProject } from '../lib/projectModel.js';
import { makePortableProject } from '../lib/projectTransfer.js';
import { restoreOnlineProjectMedia } from '../lib/onlineProjectMedia.js';
import { readStudioPasswordlessMethods } from '../lib/studioPasswordlessClient.js';
import { cardProjectId, matchesCardProjectEvidence } from '../lib/cardProjectResolver.js';
import {
  PROJECT_LIBRARY_BACKUP_STORAGE_KEY,
  PROJECT_LIBRARY_CHANGED_EVENT,
  PROJECT_LIBRARY_STORAGE_KEY,
  listProjectLibraryRecords,
} from '../lib/projectStorage.js';
import {
  WORKSPACE_ASSETS_EVENT,
  WORKSPACE_ASSETS_VERSION,
  readWorkspaceAssets,
  writeWorkspaceAssets,
} from '../lib/workspaceAssets.js';
import { useProject } from './ProjectContext.jsx';
import { useAccountCards } from './useAccountCards.js';

const ACTIVE_REMOTE_KEY = 'lw_cloud_active_project_v1';
const RETURN_REFRESH_MS = 15000;
const SYNCED_DIGEST_LIMIT = 4;
const BROWSER_CLAIMS_KEY = 'lw_cloud_claimed_browser_projects_v1';
const WORKSPACE_ASSET_HEADS_KEY = 'lw_cloud_workspace_asset_heads_v1';
const CLOUD_SAVE_DEBOUNCE_MS = 900;
// A signed-in owner's work saves online without asking. The short wait lets a
// just-opened or just-restored project settle before it gets its own copy.
const CLOUD_AUTO_CREATE_DELAY_MS = 1500;
const CLOUD_RETRY_MS = 2500;
const WORKSPACE_ASSET_DEBOUNCE_MS = 220;
const WORKSPACE_ASSET_KINDS = ['custom-patterns', 'pattern-lab-drafts'];

const CloudLibraryContext = createContext(null);

function canUseWorkspaceAssets(session) {
  return session?.status === 'authenticated'
    && !session.mustChangePassword
    && (session.role === 'owner' || session.role === 'worker');
}

function authenticatedPrincipal(session) {
  return `${session?.username || session?.email || ''}:${session?.role || ''}:${session?.mustChangePassword ? 'forced' : 'ready'}`;
}

function readActiveRemoteAssociation() {
  try {
    const raw = localStorage.getItem(ACTIVE_REMOTE_KEY);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw);
      if (value && typeof value.id === 'string' && value.id) {
        return {
          id: value.id,
          signedOut: value.signedOut === true,
          projectId: typeof value.projectId === 'string' ? value.projectId : '',
          revision: Number.isInteger(value.revision) && value.revision >= 1 ? value.revision : null,
          syncedDigests: Array.isArray(value.syncedDigests)
            ? value.syncedDigests.filter(item => typeof item === 'string').slice(-SYNCED_DIGEST_LIMIT)
            : [],
        };
      }
    } catch {
      // Migrate the original ID-only association below.
    }
    return { id: String(raw), revision: null, syncedDigests: [] };
  } catch {
    return null;
  }
}

// The digests are of documents this browser saw saved online for this
// project, newest last. A later start can then tell "this browser has edits
// the library never saw" (a real conflict) from "another browser saved after
// this one" (open the newer revision). A few are kept, because the recovery
// copy is written half a second after the screen changes and a reload can
// land in between.
function writeActiveRemoteAssociation(project, syncedDocument = project?.document) {
  try {
    if (project?.id && Number.isInteger(project.revision)) {
      const previous = readActiveRemoteAssociation();
      const known = previous?.id === project.id ? previous.syncedDigests : [];
      const digest = syncedDocument ? documentDigest(syncedDocument) : null;
      const syncedDigests = digest
        ? [...known.filter(item => item !== digest), digest].slice(-SYNCED_DIGEST_LIMIT)
        : known;
      localStorage.setItem(ACTIVE_REMOTE_KEY, JSON.stringify({
        id: project.id,
        revision: project.revision,
        ...(syncedDigests.length ? { syncedDigests } : {}),
      }));
    }
    else localStorage.removeItem(ACTIVE_REMOTE_KEY);
  } catch {
    // Cloud association still works for this tab when storage is unavailable.
  }
}

// Sign-out keeps the link to the open online project, marked as signed out,
// so the same account picks it up again on sign-in. It holds no project data:
// a different account never lists this id, and a different draft never
// matches projectId, so either drops it.
function keepActiveRemoteAssociationSignedOut(projectId) {
  try {
    const previous = readActiveRemoteAssociation();
    if (!previous?.id || !projectId) {
      localStorage.removeItem(ACTIVE_REMOTE_KEY);
      return;
    }
    localStorage.setItem(ACTIVE_REMOTE_KEY, JSON.stringify({
      id: previous.id,
      ...(previous.revision ? { revision: previous.revision } : {}),
      ...(previous.syncedDigests.length ? { syncedDigests: previous.syncedDigests } : {}),
      signedOut: true,
      projectId,
    }));
  } catch {
    // Without storage the owner reopens the project from the library instead.
  }
}

export function signedOutOnlineCopyFor(projectId) {
  const association = readActiveRemoteAssociation();
  return Boolean(projectId && association?.signedOut && association.projectId === projectId);
}

function readClaimedBrowserProjectIds() {
  try {
    const value = JSON.parse(localStorage.getItem(BROWSER_CLAIMS_KEY) || '[]');
    return new Set(Array.isArray(value) ? value.filter(id => typeof id === 'string' && id) : []);
  } catch {
    return new Set();
  }
}

function writeClaimedBrowserProjectIds(ids) {
  try {
    localStorage.setItem(BROWSER_CLAIMS_KEY, JSON.stringify([...ids]));
  } catch {
    // Claim still succeeds online; the offer may reappear in this browser.
  }
}

function markerKey(marker) {
  return `${marker.generation}:${marker.revision}`;
}

function validProjectMarker(marker) {
  return Boolean(marker
    && Number.isInteger(marker.generation)
    && marker.generation >= 0
    && Number.isInteger(marker.revision)
    && marker.revision >= 0);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Not a security hash: a 53-bit fingerprint that says whether two documents
// are the same, cheap enough to keep in localStorage.
function documentDigest(document) {
  const text = canonicalJson(document);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length.toString(36)}-${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

function workspaceAssetValue(snapshot, kind) {
  if (kind === 'custom-patterns') {
    return {
      version: WORKSPACE_ASSETS_VERSION,
      customPatterns: snapshot.customPatterns,
      customPatternRevisions: snapshot.customPatternRevisions,
    };
  }
  return {
    version: WORKSPACE_ASSETS_VERSION,
    patternLabDrafts: snapshot.patternLabDrafts,
  };
}

function emptyWorkspaceAssetValue(kind) {
  return kind === 'custom-patterns'
    ? { version: WORKSPACE_ASSETS_VERSION, customPatterns: [], customPatternRevisions: {} }
    : { version: WORKSPACE_ASSETS_VERSION, patternLabDrafts: [] };
}

function defaultWorkspaceAssetHeads() {
  return Object.fromEntries(WORKSPACE_ASSET_KINDS.map(kind => [kind, {
    revision: 0,
    valueHash: canonicalJson(emptyWorkspaceAssetValue(kind)),
  }]));
}

function readWorkspaceAssetHeads() {
  try {
    const value = JSON.parse(localStorage.getItem(WORKSPACE_ASSET_HEADS_KEY) || 'null');
    const defaults = defaultWorkspaceAssetHeads();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return defaults;
    for (const kind of WORKSPACE_ASSET_KINDS) {
      const head = value[kind];
      if (Number.isInteger(head?.revision) && head.revision >= 0 && typeof head.valueHash === 'string') {
        defaults[kind] = { revision: head.revision, valueHash: head.valueHash };
      }
    }
    return defaults;
  } catch {
    return defaultWorkspaceAssetHeads();
  }
}

function writeWorkspaceAssetHeads(heads) {
  try {
    localStorage.setItem(WORKSPACE_ASSET_HEADS_KEY, JSON.stringify(heads));
  } catch {
    // The in-memory heads still keep this tab synchronized.
  }
}

function applyWorkspaceAssetValue(snapshot, kind, value) {
  if (kind === 'custom-patterns') {
    return {
      ...snapshot,
      customPatterns: value.customPatterns,
      customPatternRevisions: value.customPatternRevisions,
    };
  }
  return { ...snapshot, patternLabDrafts: value.patternLabDrafts };
}

function uniqueCollisionId(id, used) {
  const base = `${id}_local_copy`;
  let next = base;
  let suffix = 2;
  while (used.has(next)) {
    next = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(next);
  return next;
}

function localCopyName(name, used = new Set()) {
  const base = String(name || 'Untitled').replace(/ \(local copy(?: \d+)?\)$/, '');
  let next = `${base} (local copy)`;
  let suffix = 2;
  while (used.has(next)) {
    next = `${base} (local copy ${suffix})`;
    suffix += 1;
  }
  used.add(next);
  return next;
}

function mergeWorkspaceAssetConflict(kind, remoteValue, localValue) {
  if (kind === 'pattern-lab-drafts') {
    const remoteDrafts = Array.isArray(remoteValue.patternLabDrafts) ? remoteValue.patternLabDrafts : [];
    const localDrafts = Array.isArray(localValue.patternLabDrafts) ? localValue.patternLabDrafts : [];
    const used = new Set([...remoteDrafts, ...localDrafts].map(draft => draft.id));
    const usedNames = new Set([...remoteDrafts, ...localDrafts].map(draft => draft.name));
    const remoteById = new Map(remoteDrafts.map(draft => [draft.id, draft]));
    const additions = [];
    for (const draft of localDrafts) {
      const remote = remoteById.get(draft.id);
      if (!remote) {
        used.add(draft.id);
        additions.push(draft);
      } else if (canonicalJson(remote) !== canonicalJson(draft)) {
        additions.push({
          ...draft,
          id: uniqueCollisionId(draft.id, used),
          name: localCopyName(draft.name, usedNames),
        });
      }
    }
    return {
      version: WORKSPACE_ASSETS_VERSION,
      patternLabDrafts: [...remoteDrafts, ...additions],
    };
  }

  const remotePatterns = Array.isArray(remoteValue.customPatterns) ? remoteValue.customPatterns : [];
  const localPatterns = Array.isArray(localValue.customPatterns) ? localValue.customPatterns : [];
  const remoteRevisions = remoteValue.customPatternRevisions || {};
  const localRevisions = localValue.customPatternRevisions || {};
  const remoteOwnedIds = new Set([
    ...remotePatterns.map(pattern => pattern.id),
    ...Object.keys(remoteRevisions),
  ]);
  const used = new Set([...remoteOwnedIds, ...localPatterns.map(pattern => pattern.id)]);
  const usedNames = new Set([...remotePatterns, ...localPatterns].map(pattern => pattern.name));
  const remoteById = new Map(remotePatterns.map(pattern => [pattern.id, pattern]));
  const patterns = [...remotePatterns];
  const revisions = structuredClone(remoteRevisions);
  for (const pattern of localPatterns) {
    const remote = remoteById.get(pattern.id);
    if (!remoteOwnedIds.has(pattern.id)) {
      used.add(pattern.id);
      patterns.push(pattern);
      if (Array.isArray(localRevisions[pattern.id])) revisions[pattern.id] = localRevisions[pattern.id];
      continue;
    }
    const revisionsDiffer = canonicalJson(remoteRevisions[pattern.id] || [])
      !== canonicalJson(localRevisions[pattern.id] || []);
    if (remote && canonicalJson(remote) === canonicalJson(pattern) && !revisionsDiffer) continue;
    const copyId = uniqueCollisionId(pattern.id, used);
    const copyName = localCopyName(pattern.name, usedNames);
    patterns.push({ ...pattern, id: copyId, name: copyName });
    revisions[copyId] = (Array.isArray(localRevisions[pattern.id]) ? localRevisions[pattern.id] : [])
      .map(revision => ({ ...revision, id: copyId, name: copyName }));
  }
  return {
    version: WORKSPACE_ASSETS_VERSION,
    customPatterns: patterns,
    customPatternRevisions: revisions,
  };
}

function projectMarker(lifecycle) {
  return {
    generation: lifecycle.generation,
    revision: lifecycle.editedRevision,
  };
}

function markerIsNewer(marker, acknowledgedMarker) {
  if (!acknowledgedMarker) return true;
  return marker.generation > acknowledgedMarker.generation
    || (marker.generation === acknowledgedMarker.generation && marker.revision > acknowledgedMarker.revision);
}

function syncLabel(status) {
  if (status === 'saved') return 'Saved online';
  if (status === 'saving') return 'Saving online';
  if (status === 'conflict') return 'Online conflict';
  if (status === 'waiting' || status === 'pending') return 'Waiting to save online';
  if (status === 'error') return 'Online save needs attention';
  return 'Not saved online';
}

function normalizeError(error) {
  if (error instanceof CloudLibraryError) return error;
  return new CloudLibraryError('unexpected_error', error?.message || 'The online project library could not complete that action.');
}

function mutationRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `lw-cloud-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function isTransientError(error) {
  return error?.state === 'offline' || (Number.isInteger(error?.status) && error.status >= 500);
}

function isAuthenticationError(error) {
  return error?.code !== 'access_required'
    && (error?.status === 401 || error?.status === 403 || error?.state === 'sign-in' || error?.state === 'permission');
}

function signInUrl() {
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const configured = String(import.meta.env.VITE_LIBRARY_LOGIN_URL || '').trim();
  let target;
  try {
    target = new URL(configured || '/api/library/login', window.location.origin);
  } catch {
    target = new URL('/api/library/login', window.location.origin);
  }
  if (target.origin !== window.location.origin && target.protocol !== 'https:') {
    target = new URL('/api/library/login', window.location.origin);
  }
  target.searchParams.set('returnTo', returnTo);
  return target.href;
}

export function CloudLibraryProvider({ children, client: suppliedClient }) {
  const client = useMemo(() => suppliedClient || createCloudLibraryClient(), [suppliedClient]);
  const {
    projectLifecycle,
    projectName,
    setProjectName,
    serializeProject,
    replaceProject,
    requestReplacementConfirmation,
    markProjectPersisted,
    flushProjectAutosave,
  } = useProject();

  const [session, setSession] = useState({ status: 'loading', username: '', displayName: '', role: null, error: null });
  const {
    cards: accountCardList,
    saveCard: saveAccountCard,
    forgetCard: forgetAccountCard,
    renameCard: renameAccountCard,
  } = useAccountCards({ client, session });
  const [projectsByState, setProjectsByState] = useState({ active: [], archived: [] });
  const [activeRemoteProject, setActiveRemoteProject] = useState(null);
  const [restoringOnlineProject, setRestoringOnlineProject] = useState(false);
  // True once the signed-in library list and any remembered project have
  // loaded, so automatic online saving can tell new work from existing work.
  const [librarySettled, setLibrarySettled] = useState(false);
  const [syncStatus, setSyncStatus] = useState('idle');
  const [syncError, setSyncError] = useState(null);
  const [conflict, setConflict] = useState(null);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [workspaceAssets, setWorkspaceAssets] = useState({
    status: 'loading',
    ready: false,
    conflict: null,
    error: null,
    generation: 0,
  });
  const [, setBrowserClaimRevision] = useState(0);

  useEffect(() => {
    const refreshBrowserProjects = () => setBrowserClaimRevision(value => value + 1);
    const refreshBrowserProjectsFromStorage = event => {
      if (!event?.key || [
        PROJECT_LIBRARY_STORAGE_KEY,
        PROJECT_LIBRARY_BACKUP_STORAGE_KEY,
        BROWSER_CLAIMS_KEY,
      ].includes(event.key)) refreshBrowserProjects();
    };
    window.addEventListener(PROJECT_LIBRARY_CHANGED_EVENT, refreshBrowserProjects);
    window.addEventListener('storage', refreshBrowserProjectsFromStorage);
    return () => {
      window.removeEventListener(PROJECT_LIBRARY_CHANGED_EVENT, refreshBrowserProjects);
      window.removeEventListener('storage', refreshBrowserProjectsFromStorage);
    };
  }, []);

  const lifecycleRef = useRef(projectLifecycle);
  const documentRef = useRef(null);
  const activeRemoteRef = useRef(activeRemoteProject);
  const sessionRef = useRef(session);
  const authEpochRef = useRef(0);
  const conflictRef = useRef(conflict);
  const saveTimerRef = useRef(null);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const acknowledgedMarkerRef = useRef(null);
  const retryRef = useRef(null);
  const mountedRef = useRef(true);
  const openOperationRef = useRef(0);
  const onlineRef = useRef(online);
  const pendingSaveOperationRef = useRef(null);
  const performSaveRef = useRef(null);
  const associateOpenedProjectRef = useRef(null);
  const followRemoteRevisionRef = useRef(null);
  const followingRemoteRef = useRef(false);
  const activeRemoteEpochRef = useRef(0);
  const workspaceAssetHeadsRef = useRef(readWorkspaceAssetHeads());
  const workspaceAssetConflictsRef = useRef(new Map());
  const workspaceAssetLoadOperationRef = useRef(0);
  const workspaceAssetEpochsRef = useRef(Object.fromEntries(
    WORKSPACE_ASSET_KINDS.map(kind => [kind, 0]),
  ));
  const workspaceAssetsLoadedRef = useRef(false);
  const workspaceAssetTimerRef = useRef(null);
  const workspaceAssetRetryRef = useRef(null);
  const workspaceAssetInFlightRef = useRef(false);
  const workspaceAssetQueuedRef = useRef(false);
  const pendingWorkspaceAssetOperationsRef = useRef(null);
  const performWorkspaceAssetSyncRef = useRef(null);
  const loadWorkspaceAssetsRef = useRef(null);

  lifecycleRef.current = projectLifecycle;
  documentRef.current = serializeProject();
  activeRemoteRef.current = activeRemoteProject;
  sessionRef.current = session;
  conflictRef.current = conflict;
  onlineRef.current = online;

  const beginAuthTransition = useCallback(() => {
    authEpochRef.current += 1;
    if (mountedRef.current) setLibrarySettled(false);
    return authEpochRef.current;
  }, []);

  const captureAuthenticatedSession = useCallback(() => {
    const current = sessionRef.current;
    if (current.status !== 'authenticated') return null;
    return {
      epoch: authEpochRef.current,
      principal: authenticatedPrincipal(current),
    };
  }, []);

  const authenticatedSessionIsCurrent = useCallback(token => Boolean(
    token
      && mountedRef.current
      && token.epoch === authEpochRef.current
      && sessionRef.current.status === 'authenticated'
      && token.principal === authenticatedPrincipal(sessionRef.current),
  ), []);

  const authEpochIsCurrent = useCallback(epoch => (
    mountedRef.current && epoch === authEpochRef.current
  ), []);

  const waitForLocalEdit = useCallback(async (previousMarker, predicate) => {
    for (let frame = 0; frame < 6; frame += 1) {
      await new Promise(resolve => window.requestAnimationFrame(resolve));
      const marker = projectMarker(lifecycleRef.current);
      if (predicate()
        && marker.generation === previousMarker.generation
        && marker.revision > previousMarker.revision) return true;
    }
    return false;
  }, []);

  const resumeAfterSupersededSave = useCallback(acknowledgedMarker => {
    if (!mountedRef.current || conflictRef.current) return;
    const currentMarker = projectMarker(lifecycleRef.current);
    if (markerIsNewer(currentMarker, acknowledgedMarker)) {
      queuedRef.current = true;
      setSyncStatus('waiting');
      setRefreshTick(value => value + 1);
    } else if (acknowledgedMarker && markerKey(currentMarker) === markerKey(acknowledgedMarker)) {
      queuedRef.current = false;
      setSyncStatus('saved');
    }
  }, []);

  const setActiveRemote = useCallback((project, acknowledgedMarker = null, syncedDocument = project?.document, { keepStored = false } = {}) => {
    const pending = pendingSaveOperationRef.current;
    const pendingWasSuperseded = Boolean(pending && project
      && pending.remoteId === project.id
      && pending.baseRevision !== project.revision);
    if (!project || activeRemoteRef.current?.id !== project.id || pendingWasSuperseded) {
      pendingSaveOperationRef.current = null;
      queuedRef.current = false;
      clearTimeout(retryRef.current);
    }
    activeRemoteEpochRef.current += 1;
    activeRemoteRef.current = project;
    setActiveRemoteProject(project);
    if (!keepStored) writeActiveRemoteAssociation(project, syncedDocument);
    acknowledgedMarkerRef.current = acknowledgedMarker;
    if (pendingWasSuperseded) resumeAfterSupersededSave(acknowledgedMarker);
  }, [resumeAfterSupersededSave]);

  const setCurrentConflict = useCallback(next => {
    conflictRef.current = next;
    setConflict(next);
  }, []);

  const demoteSession = useCallback(error => {
    beginAuthTransition();
    clearTimeout(saveTimerRef.current);
    clearTimeout(retryRef.current);
    pendingSaveOperationRef.current = null;
    queuedRef.current = false;
    const next = error?.status === 401 || error?.state === 'sign-in'
      ? { status: 'unauthenticated', username: '', displayName: '', role: null, error }
      : { status: 'error', username: '', displayName: '', role: null, error };
    sessionRef.current = next;
    if (!mountedRef.current) return;
    setSession(next);
    setProjectsByState({ active: [], archived: [] });
    setActiveRemote(null);
  }, [beginAuthTransition, setActiveRemote]);

  const handleLibraryError = useCallback(rawError => {
    const error = normalizeError(rawError);
    if (isAuthenticationError(error)) demoteSession(error);
    else if (mountedRef.current) setSyncError(error);
    return error;
  }, [demoteSession]);

  const setWorkspaceAssetStatus = useCallback(patch => {
    if (!mountedRef.current) return;
    setWorkspaceAssets(current => ({ ...current, ...patch }));
  }, []);

  const publishWorkspaceAssetConflicts = useCallback((patch = {}) => {
    if (!mountedRef.current) return;
    const conflict = workspaceAssetConflictsRef.current.values().next().value || null;
    setWorkspaceAssets(current => ({
      ...current,
      status: conflict ? 'conflict' : (patch.status || current.status),
      conflict,
      ...patch,
      ...(conflict ? { status: 'conflict', conflict } : {}),
    }));
  }, []);

  const performWorkspaceAssetSync = useCallback(async suppliedOperations => {
    const authToken = captureAuthenticatedSession();
    if (!authToken || !canUseWorkspaceAssets(sessionRef.current)) return { ok: false, reason: 'disabled' };
    if (!workspaceAssetsLoadedRef.current) {
      workspaceAssetQueuedRef.current = true;
      return { ok: false, reason: 'not-ready' };
    }
    if (workspaceAssetInFlightRef.current) {
      workspaceAssetQueuedRef.current = true;
      return { ok: false, reason: 'queued' };
    }

    let operations = suppliedOperations || pendingWorkspaceAssetOperationsRef.current;
    if (!operations) {
      let snapshot;
      try {
        snapshot = readWorkspaceAssets();
      } catch (error) {
        setWorkspaceAssetStatus({ status: 'error', error: normalizeError(error) });
        return { ok: false, reason: 'local-assets-invalid', error };
      }
      operations = WORKSPACE_ASSET_KINDS.flatMap(kind => {
        if (workspaceAssetConflictsRef.current.has(kind)) return [];
        const value = workspaceAssetValue(snapshot, kind);
        const valueHash = canonicalJson(value);
        const head = workspaceAssetHeadsRef.current[kind];
        return valueHash === head.valueHash ? [] : [{
          kind,
          baseRevision: head.revision,
          value,
          valueHash,
          requestId: mutationRequestId(),
          epoch: workspaceAssetEpochsRef.current[kind],
        }];
      });
    }
    operations = operations.filter(operation => !workspaceAssetConflictsRef.current.has(operation.kind));
    if (!operations.length) {
      pendingWorkspaceAssetOperationsRef.current = null;
      publishWorkspaceAssetConflicts({ status: 'saved', error: null });
      return { ok: true, unchanged: true };
    }
    pendingWorkspaceAssetOperationsRef.current = operations;
    if (!onlineRef.current || navigator.onLine === false) {
      setWorkspaceAssetStatus({ status: 'waiting', error: null });
      return { ok: false, reason: 'offline' };
    }

    workspaceAssetInFlightRef.current = true;
    setWorkspaceAssetStatus({ status: 'saving', error: null });
    let encounteredConflict = false;
    try {
      for (let index = 0; index < operations.length; index += 1) {
        const operation = operations[index];
        if (operation.epoch !== workspaceAssetEpochsRef.current[operation.kind]) {
          pendingWorkspaceAssetOperationsRef.current = operations.slice(index + 1);
          continue;
        }
        try {
          const acknowledged = await client.writeAsset(operation.kind, {
            baseRevision: operation.baseRevision,
            value: operation.value,
          }, { requestId: operation.requestId });
          if (!authenticatedSessionIsCurrent(authToken)) {
            pendingWorkspaceAssetOperationsRef.current = null;
            return { ok: false, reason: 'disabled' };
          }
          if (operation.epoch === workspaceAssetEpochsRef.current[operation.kind]) {
            workspaceAssetHeadsRef.current[operation.kind] = {
              revision: acknowledged.revision,
              valueHash: operation.valueHash,
            };
            writeWorkspaceAssetHeads(workspaceAssetHeadsRef.current);
          }
          pendingWorkspaceAssetOperationsRef.current = operations.slice(index + 1);
        } catch (rawError) {
          let error = normalizeError(rawError);
          if (!mountedRef.current) return { ok: false, reason: 'unmounted', error };
          if (!authenticatedSessionIsCurrent(authToken)) {
            pendingWorkspaceAssetOperationsRef.current = null;
            return { ok: false, reason: 'disabled' };
          }
          if (operation.epoch !== workspaceAssetEpochsRef.current[operation.kind]) {
            pendingWorkspaceAssetOperationsRef.current = operations.slice(index + 1);
            continue;
          }
          if (error.code === 'idempotency_conflict') {
            let remote;
            try {
              remote = await client.readAsset(operation.kind);
            } catch (readError) {
              const normalizedReadError = normalizeError(readError);
              pendingWorkspaceAssetOperationsRef.current = operations.slice(index);
              setWorkspaceAssetStatus({ status: 'error', error: normalizedReadError });
              return { ok: false, reason: normalizedReadError.state, error: normalizedReadError };
            }
            if (operation.epoch !== workspaceAssetEpochsRef.current[operation.kind]) {
              pendingWorkspaceAssetOperationsRef.current = operations.slice(index + 1);
              continue;
            }
            if (canonicalJson(remote.value) === operation.valueHash) {
              workspaceAssetHeadsRef.current[operation.kind] = {
                revision: remote.revision,
                valueHash: operation.valueHash,
              };
              writeWorkspaceAssetHeads(workspaceAssetHeadsRef.current);
              pendingWorkspaceAssetOperationsRef.current = operations.slice(index + 1);
              continue;
            }
            error = new CloudLibraryError(
              'revision_conflict',
              'Workspace assets differ from the online library.',
              { status: 409 },
            );
            workspaceAssetConflictsRef.current.set(operation.kind, {
              kind: operation.kind,
              remote: structuredClone(remote),
            });
            encounteredConflict = true;
            pendingWorkspaceAssetOperationsRef.current = operations
              .slice(index + 1)
              .filter(next => !workspaceAssetConflictsRef.current.has(next.kind));
            publishWorkspaceAssetConflicts({ error });
            continue;
          }
          if (error.state === 'conflict') {
            let remote;
            try {
              remote = await client.readAsset(operation.kind);
            } catch (readError) {
              const normalizedReadError = normalizeError(readError);
              pendingWorkspaceAssetOperationsRef.current = operations.slice(index);
              setWorkspaceAssetStatus({ status: 'error', error: normalizedReadError });
              return { ok: false, reason: normalizedReadError.state, error: normalizedReadError };
            }
            if (operation.epoch !== workspaceAssetEpochsRef.current[operation.kind]) {
              pendingWorkspaceAssetOperationsRef.current = operations.slice(index + 1);
              continue;
            }
            workspaceAssetConflictsRef.current.set(operation.kind, {
              kind: operation.kind,
              remote: structuredClone(remote),
            });
            encounteredConflict = true;
            pendingWorkspaceAssetOperationsRef.current = operations
              .slice(index + 1)
              .filter(next => !workspaceAssetConflictsRef.current.has(next.kind));
            publishWorkspaceAssetConflicts({ error });
            continue;
          }
          if (isAuthenticationError(error)) {
            pendingWorkspaceAssetOperationsRef.current = null;
            demoteSession(error);
            setWorkspaceAssetStatus({ status: 'error', error });
            return { ok: false, reason: error.state, error };
          }
          pendingWorkspaceAssetOperationsRef.current = operations.slice(index);
          if (isTransientError(error) || navigator.onLine === false) {
            setWorkspaceAssetStatus({ status: 'waiting', error });
            clearTimeout(workspaceAssetRetryRef.current);
            workspaceAssetRetryRef.current = setTimeout(() => {
              if (mountedRef.current) void performWorkspaceAssetSyncRef.current?.(
                pendingWorkspaceAssetOperationsRef.current,
              );
            }, CLOUD_RETRY_MS);
          } else {
            setWorkspaceAssetStatus({ status: 'error', error });
          }
          return { ok: false, reason: error.state, error };
        }
      }
      pendingWorkspaceAssetOperationsRef.current = null;
      publishWorkspaceAssetConflicts({ status: 'saved', error: encounteredConflict ? undefined : null });
      return encounteredConflict ? { ok: false, reason: 'conflict' } : { ok: true };
    } finally {
      workspaceAssetInFlightRef.current = false;
      if (mountedRef.current && workspaceAssetQueuedRef.current && !pendingWorkspaceAssetOperationsRef.current) {
        workspaceAssetQueuedRef.current = false;
        clearTimeout(workspaceAssetTimerRef.current);
        workspaceAssetTimerRef.current = setTimeout(() => {
          void performWorkspaceAssetSyncRef.current?.();
        }, WORKSPACE_ASSET_DEBOUNCE_MS);
      }
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, demoteSession, publishWorkspaceAssetConflicts, setWorkspaceAssetStatus]);
  performWorkspaceAssetSyncRef.current = performWorkspaceAssetSync;

  const queueWorkspaceAssetSync = useCallback(() => {
    if (!canUseWorkspaceAssets(sessionRef.current)) return;
    workspaceAssetQueuedRef.current = true;
    if (!workspaceAssetsLoadedRef.current) return;
    if (workspaceAssetConflictsRef.current.size === WORKSPACE_ASSET_KINDS.length) {
      publishWorkspaceAssetConflicts();
      return;
    }
    publishWorkspaceAssetConflicts({ status: onlineRef.current ? 'pending' : 'waiting', error: null });
    clearTimeout(workspaceAssetTimerRef.current);
    if (!onlineRef.current || navigator.onLine === false) return;
    workspaceAssetTimerRef.current = setTimeout(() => {
      workspaceAssetQueuedRef.current = false;
      void performWorkspaceAssetSyncRef.current?.();
    }, WORKSPACE_ASSET_DEBOUNCE_MS);
  }, [publishWorkspaceAssetConflicts]);

  const loadWorkspaceAssets = useCallback(async ({ force = false, replaceLocal = false } = {}) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken || !canUseWorkspaceAssets(sessionRef.current)) return { ok: true, disabled: true };
    if (!force && workspaceAssetsLoadedRef.current) return { ok: true, unchanged: true };
    const loadOperation = ++workspaceAssetLoadOperationRef.current;
    setWorkspaceAssetStatus({ status: 'loading', ready: false, error: null });
    try {
      readWorkspaceAssets();
    } catch (error) {
      setWorkspaceAssetStatus({ status: 'error', ready: true, error: normalizeError(error) });
      return { ok: false, reason: 'local-assets-invalid', error };
    }

    try {
      const remoteEntries = await Promise.all(WORKSPACE_ASSET_KINDS.map(async kind => {
        try {
          return [kind, await client.readAsset(kind)];
        } catch (rawError) {
          const error = normalizeError(rawError);
          if (error.status === 404) return [kind, null];
          throw error;
        }
      }));
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (!mountedRef.current) return { ok: false, reason: 'unmounted' };
      if (loadOperation !== workspaceAssetLoadOperationRef.current) {
        return { ok: false, reason: 'superseded' };
      }
      const currentSnapshot = readWorkspaceAssets();
      let nextSnapshot = currentSnapshot;
      let shouldSync = false;
      const installedKinds = new Set();
      const nextHeads = structuredClone(workspaceAssetHeadsRef.current);
      const nextConflicts = replaceLocal
        ? new Map()
        : new Map(workspaceAssetConflictsRef.current);
      for (const [kind, remote] of remoteEntries) {
        const localValue = workspaceAssetValue(currentSnapshot, kind);
        const localValueHash = canonicalJson(localValue);
        const acknowledged = workspaceAssetHeadsRef.current[kind];
        const localIsDirty = localValueHash !== acknowledged.valueHash;
        if (remote) {
          const remoteValueHash = canonicalJson(remote.value);
          if (replaceLocal || !localIsDirty || localValueHash === remoteValueHash) {
            nextSnapshot = applyWorkspaceAssetValue(nextSnapshot, kind, remote.value);
            nextHeads[kind] = { revision: remote.revision, valueHash: remoteValueHash };
            nextConflicts.delete(kind);
            installedKinds.add(kind);
          } else if (remote.revision === acknowledged.revision) {
            // The online head has not advanced; this is a valid local/offline edit.
            nextConflicts.delete(kind);
            shouldSync = true;
          } else {
            nextConflicts.set(kind, {
              kind,
              remote: structuredClone(remote),
            });
          }
        } else {
          const emptyHash = canonicalJson(emptyWorkspaceAssetValue(kind));
          nextHeads[kind] = { revision: 0, valueHash: emptyHash };
          nextConflicts.delete(kind);
          installedKinds.add(kind);
          if (localValueHash !== emptyHash) shouldSync = true;
        }
      }
      if (loadOperation !== workspaceAssetLoadOperationRef.current) {
        return { ok: false, reason: 'superseded' };
      }
      writeWorkspaceAssets(nextSnapshot, undefined, { dispatch: false });
      workspaceAssetHeadsRef.current = nextHeads;
      workspaceAssetConflictsRef.current = nextConflicts;
      for (const kind of installedKinds) workspaceAssetEpochsRef.current[kind] += 1;
      writeWorkspaceAssetHeads(workspaceAssetHeadsRef.current);
      workspaceAssetsLoadedRef.current = true;
      if (nextConflicts.size) {
        publishWorkspaceAssetConflicts({
          ready: true,
          error: new CloudLibraryError(
            'revision_conflict',
            'Workspace assets differ from the online library.',
            { status: 409 },
          ),
        });
        setWorkspaceAssets(current => ({ ...current, generation: current.generation + 1 }));
        if (shouldSync) queueWorkspaceAssetSync();
        return { ok: false, reason: 'conflict' };
      }
      setWorkspaceAssets(current => ({
        ...current,
        status: 'saved',
        ready: true,
        conflict: null,
        error: null,
        generation: current.generation + 1,
      }));
      if (shouldSync) queueWorkspaceAssetSync();
      return { ok: true };
    } catch (rawError) {
      const error = normalizeError(rawError);
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session', error };
      if (loadOperation !== workspaceAssetLoadOperationRef.current) {
        return { ok: false, reason: 'superseded', error };
      }
      if (isAuthenticationError(error)) demoteSession(error);
      const status = isTransientError(error) || navigator.onLine === false ? 'waiting' : 'error';
      setWorkspaceAssetStatus({ status, ready: true, error });
      if (status === 'waiting') {
        clearTimeout(workspaceAssetRetryRef.current);
        workspaceAssetRetryRef.current = setTimeout(() => {
          if (mountedRef.current) void loadWorkspaceAssetsRef.current?.({ force: true });
        }, CLOUD_RETRY_MS);
      }
      return { ok: false, reason: error.state, error };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, demoteSession, publishWorkspaceAssetConflicts, queueWorkspaceAssetSync, setWorkspaceAssetStatus]);
  loadWorkspaceAssetsRef.current = loadWorkspaceAssets;

  const refreshProjects = useCallback(async () => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { active: [], archived: [], stale: true };
    const [active, archived] = await Promise.all([
      client.listProjects({ state: 'active' }),
      client.listProjects({ state: 'archived' }),
    ]);
    if (!authenticatedSessionIsCurrent(authToken)) return { active, archived, stale: true };
    setProjectsByState({ active, archived });
    const associatedId = activeRemoteRef.current?.id;
    const associated = [...active, ...archived].find(project => project.id === associatedId) || null;
    if (associated) {
      if (associated.revision === activeRemoteRef.current?.revision) {
        activeRemoteRef.current = associated;
        setActiveRemoteProject(associated);
      } else if (!conflictRef.current && associated.revision > (activeRemoteRef.current?.revision || 0)
        && !pendingSaveOperationRef.current && !inFlightRef.current && !queuedRef.current
        && acknowledgedMarkerRef.current
        && markerKey(acknowledgedMarkerRef.current) === markerKey(projectMarker(lifecycleRef.current))) {
        // This tab has nothing unsaved: take the newer revision another
        // browser saved, rather than calling it a conflict.
        void followRemoteRevisionRef.current?.(associated);
      } else if (!conflictRef.current) {
        const nextConflict = {
          remoteId: associated.id,
          localDocument: structuredClone(documentRef.current),
          reason: 'remote-revision-changed',
        };
        setCurrentConflict(nextConflict);
        setSyncStatus('conflict');
      }
    } else if (activeRemoteRef.current) {
      setActiveRemote(null);
    }
    return { active, archived };
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, setActiveRemote, setCurrentConflict]);

  const loadSession = useCallback(async () => {
    const authEpoch = beginAuthTransition();
    let nativeIdentity = null;
    if (mountedRef.current) {
      setRestoringOnlineProject(Boolean(readActiveRemoteAssociation()));
      const loading = { ...sessionRef.current, status: 'loading', error: null };
      sessionRef.current = loading;
      setSession(loading);
    }
    try {
      let identity;
      try {
        identity = typeof client.getAccountSession === 'function'
          ? await client.getAccountSession()
          : await client.getSession();
        if (identity?.username) nativeIdentity = identity;
        if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      } catch (accountError) {
        if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
        const normalizedAccountError = normalizeError(accountError);
        if (!isAuthenticationError(normalizedAccountError)) throw normalizedAccountError;
        if (!suppliedClient && typeof client.getAccountSession === 'function') {
          const methods = await readStudioPasswordlessMethods();
          if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
          if (methods.enabled) throw normalizedAccountError;
        }
        try {
          const transitional = await client.getSession();
          if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
          if (transitional?.email && transitional.role === 'owner') {
            const bootstrap = { status: 'bootstrap', ...transitional, error: null };
            sessionRef.current = bootstrap;
            setSession(bootstrap);
            setProjectsByState({ active: [], archived: [] });
            setWorkspaceAssets(current => ({
              ...current,
              status: 'local',
              ready: true,
              error: null,
              generation: current.generation + 1,
            }));
            return;
          }
        } catch (transitionalError) {
          if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
          const normalizedTransitionalError = normalizeError(transitionalError);
          if (!isAuthenticationError(normalizedTransitionalError)) throw normalizedTransitionalError;
        }
        throw normalizedAccountError;
      }
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      if (identity.mustChangePassword) {
        const forced = { status: 'password-change', ...identity, error: null };
        sessionRef.current = forced;
        setSession(forced);
        setProjectsByState({ active: [], archived: [] });
        setActiveRemote(null);
        setWorkspaceAssets(current => ({
          ...current,
          status: 'local',
          ready: true,
          error: null,
          generation: current.generation + 1,
        }));
        return;
      }
      const authenticated = { status: 'authenticated', ...identity, error: null };
      sessionRef.current = authenticated;
      setSession(authenticated);
      const assetResult = identity.role === 'customer'
        ? { ok: true, disabled: true }
        : await loadWorkspaceAssets();
      if (identity.role === 'customer') {
        workspaceAssetsLoadedRef.current = false;
        setWorkspaceAssets(current => ({
          ...current,
          status: 'disabled',
          ready: true,
          conflict: null,
          error: null,
          generation: current.generation + 1,
        }));
      }
      if (assetResult?.error?.code === 'access_required') throw assetResult.error;
      if (!authEpochIsCurrent(authEpoch) || isAuthenticationError(assetResult?.error)) return { ok: false, reason: 'stale-session' };
      sessionRef.current = authenticated;
      setSession(authenticated);
      const lists = await refreshProjects();
      if (!authEpochIsCurrent(authEpoch) || lists.stale) return { ok: false, reason: 'stale-session' };
      let rememberedAssociation = readActiveRemoteAssociation();
      if (rememberedAssociation?.signedOut && rememberedAssociation.projectId !== documentRef.current?.id) {
        // The owner moved to another draft while signed out; that link is stale.
        writeActiveRemoteAssociation(null);
        rememberedAssociation = null;
      }
      const remembered = [...lists.active, ...lists.archived].find(project => project.id === rememberedAssociation?.id);
      if (remembered) {
        try {
          const remote = await client.readProject(remembered.id);
          if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
          const marker = projectMarker(lifecycleRef.current);
          const matchesRecoveryCopy = canonicalJson(remote.document) === canonicalJson(documentRef.current);
          const matchesRememberedRevision = rememberedAssociation.revision === null
            ? matchesRecoveryCopy
            : rememberedAssociation.revision === remote.revision;
          const unchangedSinceSync = !matchesRecoveryCopy
            && rememberedAssociation.syncedDigests.includes(documentDigest(documentRef.current));
          // Identical documents cannot conflict, whatever revision this
          // browser last recorded.
          if (matchesRecoveryCopy) {
            setCurrentConflict(null);
            setActiveRemote(remote, marker);
            markProjectPersisted('cloud', marker);
            setSyncStatus('saved');
          } else if (unchangedSinceSync) {
            // Another browser saved after this one and this browser changed
            // nothing since: open the newer revision instead of a conflict.
            await associateOpenedProjectRef.current?.(remote, { force: true });
            if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
          } else {
            const nextConflict = {
              remoteId: remote.id,
              remoteRevision: remote.revision,
              remoteDocument: structuredClone(remote.document),
              localDocument: structuredClone(documentRef.current),
              reason: 'bootstrap-divergence',
            };
            setActiveRemote(remote, null);
            setCurrentConflict(nextConflict);
            setSyncStatus('conflict');
          }
        } catch (error) {
          if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
          setActiveRemote(null);
          handleLibraryError(error);
          setSyncStatus('error');
          return { ok: false, error };
        }
      }
      if (authEpochIsCurrent(authEpoch)) setLibrarySettled(true);
    } catch (rawError) {
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      setRestoringOnlineProject(false);
      beginAuthTransition();
      const error = normalizeError(rawError);
      if (nativeIdentity && error.code === 'access_required') {
        const accessRequired = { status: 'access-required', ...nativeIdentity, error };
        sessionRef.current = accessRequired;
        setSession(accessRequired);
        setProjectsByState({ active: [], archived: [] });
        setSyncStatus('idle');
        setWorkspaceAssets(current => ({
          ...current,
          status: 'local',
          ready: true,
          error: null,
          generation: current.generation + 1,
        }));
        return { ok: false, reason: 'access-required', error };
      }
      const next = error.state === 'sign-in'
        ? { status: 'unauthenticated', username: '', displayName: '', role: null, error }
        : { status: 'error', username: '', displayName: '', role: null, error };
      sessionRef.current = next;
      setSession(next);
      setProjectsByState({ active: [], archived: [] });
      setSyncStatus(error.state === 'offline' ? 'waiting' : 'idle');
      setWorkspaceAssets(current => ({
        ...current,
        status: error.state === 'offline' ? 'waiting' : 'local',
        ready: true,
        error: error.state === 'offline' ? error : null,
        generation: current.generation + 1,
      }));
    } finally {
      if (authEpochIsCurrent(authEpoch)) setRestoringOnlineProject(false);
    }
  }, [authEpochIsCurrent, beginAuthTransition, client, handleLibraryError, loadWorkspaceAssets, markProjectPersisted, refreshProjects, setActiveRemote, setCurrentConflict, suppliedClient]);

  // Coming back to this tab: ask once whether another browser saved the open
  // project meanwhile, so the screen never says "Saved online" about an old
  // revision. At most one list request per RETURN_REFRESH_MS.
  useEffect(() => {
    if (session.status !== 'authenticated' || !activeRemoteProject) return undefined;
    let last = 0;
    const onReturn = () => {
      if (document.visibilityState === 'hidden' || Date.now() - last < RETURN_REFRESH_MS) return;
      last = Date.now();
      void refreshProjects().catch(() => {});
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [activeRemoteProject?.id, refreshProjects, session.status]);

  useEffect(() => {
    mountedRef.current = true;
    void loadSession();
    return () => {
      mountedRef.current = false;
      clearTimeout(saveTimerRef.current);
      clearTimeout(retryRef.current);
      clearTimeout(workspaceAssetTimerRef.current);
      clearTimeout(workspaceAssetRetryRef.current);
    };
  }, [loadSession]);

  useEffect(() => {
    const onWorkspaceAssetsChanged = () => queueWorkspaceAssetSync();
    window.addEventListener(WORKSPACE_ASSETS_EVENT, onWorkspaceAssetsChanged);
    return () => window.removeEventListener(WORKSPACE_ASSETS_EVENT, onWorkspaceAssetsChanged);
  }, [queueWorkspaceAssetSync]);

  useEffect(() => {
    document.documentElement.dataset.workspaceAssetsReady = workspaceAssets.ready ? 'true' : 'false';
    return () => { delete document.documentElement.dataset.workspaceAssetsReady; };
  }, [workspaceAssets.ready]);

  useEffect(() => {
    const onOnline = () => {
      onlineRef.current = true;
      setOnline(true);
      const pending = pendingSaveOperationRef.current;
      if (pending) {
        clearTimeout(retryRef.current);
        void performSaveRef.current?.(pending);
      } else {
        setRefreshTick(value => value + 1);
      }
      clearTimeout(workspaceAssetRetryRef.current);
      if (canUseWorkspaceAssets(sessionRef.current)) {
        if (!workspaceAssetsLoadedRef.current) void loadWorkspaceAssetsRef.current?.({ force: true });
        else if (pendingWorkspaceAssetOperationsRef.current) {
          void performWorkspaceAssetSyncRef.current?.(pendingWorkspaceAssetOperationsRef.current);
        } else if (workspaceAssetQueuedRef.current) {
          workspaceAssetQueuedRef.current = false;
          void performWorkspaceAssetSyncRef.current?.();
        }
      }
    };
    const onOffline = () => {
      onlineRef.current = false;
      setOnline(false);
      if (activeRemoteRef.current) setSyncStatus('waiting');
      if (workspaceAssetQueuedRef.current || pendingWorkspaceAssetOperationsRef.current) {
        setWorkspaceAssetStatus({ status: 'waiting' });
      }
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [setWorkspaceAssetStatus]);

  const performSave = useCallback(async suppliedOperation => {
    const authToken = captureAuthenticatedSession();
    const remote = activeRemoteRef.current;
    if (!authToken || !remote) return { ok: false, reason: 'unassociated' };
    if (conflictRef.current) return { ok: false, reason: 'conflict' };
    if (!onlineRef.current || navigator.onLine === false) {
      if (mountedRef.current) setSyncStatus('waiting');
      return { ok: false, reason: 'offline' };
    }

    const operation = suppliedOperation || {
      remoteId: remote.id,
      baseRevision: remote.revision,
      activeRemoteEpoch: activeRemoteEpochRef.current,
      marker: projectMarker(lifecycleRef.current),
      document: structuredClone(documentRef.current),
      requestId: mutationRequestId(),
    };
    const clearPendingOperation = () => {
      if (pendingSaveOperationRef.current?.requestId === operation.requestId) {
        pendingSaveOperationRef.current = null;
        clearTimeout(retryRef.current);
      }
    };
    const operationIsCurrent = () => mountedRef.current
      && authenticatedSessionIsCurrent(authToken)
      && activeRemoteRef.current?.id === operation.remoteId
      && activeRemoteRef.current?.revision === operation.baseRevision
      && activeRemoteEpochRef.current === operation.activeRemoteEpoch;
    const replacedResult = error => {
      clearPendingOperation();
      if (!authenticatedSessionIsCurrent(authToken)) {
        return { ok: false, reason: 'stale-session', ...(error ? { error } : {}) };
      }
      resumeAfterSupersededSave(acknowledgedMarkerRef.current);
      return { ok: false, reason: 'replaced', ...(error ? { error } : {}) };
    };
    if (!operationIsCurrent()) return replacedResult();
    if (inFlightRef.current) {
      queuedRef.current = true;
      return { ok: false, reason: 'queued' };
    }
    inFlightRef.current = true;
    if (mountedRef.current) {
      setSyncStatus('saving');
      setSyncError(null);
    }
    const capturedKey = markerKey(operation.marker);
    let completed = false;
    const acknowledge = acknowledged => {
      if (!operationIsCurrent()) return false;
      completed = true;
      clearPendingOperation();
      activeRemoteRef.current = acknowledged;
      setActiveRemoteProject(acknowledged);
      writeActiveRemoteAssociation(acknowledged, operation.document);
      acknowledgedMarkerRef.current = operation.marker;
      setProjectsByState(current => ({
        active: current.active.map(item => item.id === acknowledged.id ? acknowledged : item),
        archived: current.archived.map(item => item.id === acknowledged.id ? acknowledged : item),
      }));
      const currentMarker = projectMarker(lifecycleRef.current);
      markProjectPersisted('cloud', operation.marker);
      if (markerKey(currentMarker) === capturedKey) {
        setSyncStatus('saved');
      } else {
        queuedRef.current = true;
        setSyncStatus('waiting');
      }
      setSyncError(null);
      return true;
    };
    try {
      const acknowledged = await client.updateProject(operation.remoteId, {
        baseRevision: operation.baseRevision,
        title: operation.document.name || remote.title,
        project: operation.document,
      }, { requestId: operation.requestId, isCurrent: operationIsCurrent });
      if (!acknowledge(acknowledged)) {
        return replacedResult();
      }
      return { ok: true, project: acknowledged };
    } catch (rawError) {
      let error = normalizeError(rawError);
      if (!mountedRef.current) return { ok: false, reason: 'unmounted', error };
      if (!operationIsCurrent()) return replacedResult(error);
      if (error.code === 'idempotency_conflict') {
        try {
          const latest = await client.readProject(operation.remoteId);
          if (!operationIsCurrent()) return replacedResult(error);
          const expectedTitle = operation.document.name || remote.title;
          const matchesAcceptedSave = latest.revision === operation.baseRevision + 1
            && latest.title === expectedTitle
            && canonicalJson(latest.document) === canonicalJson(operation.document);
          if (matchesAcceptedSave && acknowledge(latest)) {
            return { ok: true, project: latest, reconciled: true };
          }
        } catch (readError) {
          error = normalizeError(readError);
          if (!mountedRef.current) return { ok: false, reason: 'unmounted', error };
          if (!operationIsCurrent()) return replacedResult(error);
        }
      }
      if (error.state === 'conflict') {
        clearPendingOperation();
        setCurrentConflict({ remoteId: operation.remoteId, localDocument: structuredClone(documentRef.current), error });
        setSyncStatus('conflict');
      } else if (isAuthenticationError(error)) {
        clearPendingOperation();
        setSyncError(error);
        demoteSession(error);
      } else {
        setSyncError(error);
        if (isTransientError(error) || navigator.onLine === false) {
          pendingSaveOperationRef.current = operation;
          setSyncStatus('waiting');
          clearTimeout(retryRef.current);
          retryRef.current = setTimeout(() => {
            if (!mountedRef.current || conflictRef.current) return;
            const pending = pendingSaveOperationRef.current;
            if (pending) void performSaveRef.current?.(pending);
          }, CLOUD_RETRY_MS);
        } else {
          clearPendingOperation();
          setSyncStatus('error');
        }
      }
      return { ok: false, reason: error.state, error };
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current && completed && queuedRef.current && !conflictRef.current) {
        queuedRef.current = false;
        setRefreshTick(value => value + 1);
      }
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, demoteSession, markProjectPersisted, resumeAfterSupersededSave, setCurrentConflict]);
  performSaveRef.current = performSave;

  useEffect(() => {
    clearTimeout(saveTimerRef.current);
    const remote = activeRemoteProject;
    if (!remote || session.status !== 'authenticated' || conflict) return undefined;
    const currentMarker = projectMarker(projectLifecycle);
    const pendingOperation = pendingSaveOperationRef.current;
    if (pendingOperation) {
      if (markerKey(pendingOperation.marker) !== markerKey(currentMarker)) queuedRef.current = true;
      if (!inFlightRef.current) setSyncStatus('waiting');
      return undefined;
    }
    const acknowledgedMarker = acknowledgedMarkerRef.current;
    if (acknowledgedMarker && markerKey(acknowledgedMarker) === markerKey(currentMarker)) {
      if (!inFlightRef.current) setSyncStatus('saved');
      return undefined;
    }
    if (acknowledgedMarker && currentMarker.generation < acknowledgedMarker.generation) return undefined;
    setSyncStatus(online ? 'pending' : 'waiting');
    if (!online) return undefined;
    const operation = {
      remoteId: remote.id,
      baseRevision: remote.revision,
      activeRemoteEpoch: activeRemoteEpochRef.current,
      marker: currentMarker,
      document: structuredClone(documentRef.current),
      requestId: mutationRequestId(),
    };
    saveTimerRef.current = setTimeout(() => {
      if (mountedRef.current) void performSaveRef.current?.(operation);
    }, CLOUD_SAVE_DEBOUNCE_MS);
    return () => clearTimeout(saveTimerRef.current);
  }, [activeRemoteProject, conflict, online, projectLifecycle.editedRevision, projectLifecycle.generation, refreshTick, session.status]);

  const autoCreateAttemptRef = useRef('');
  const createProjectRef = useRef(null);
  const projectsByStateRef = useRef(projectsByState);
  projectsByStateRef.current = projectsByState;
  useEffect(() => {
    if (session.status !== 'authenticated' || !librarySettled || session.mustChangePassword) return undefined;
    if (session.role !== 'owner' && session.role !== 'worker') return undefined;
    if (activeRemoteProject || conflict || restoringOnlineProject || !online) return undefined;
    // An untouched new project has nothing worth keeping yet.
    if (!(projectLifecycle.editedRevision > 0 || projectLifecycle.restored)) return undefined;
    const projectId = documentRef.current?.id || '';
    const attempt = `${session.username || session.email || ''}:${projectLifecycle.generation}:${projectId}`;
    if (autoCreateAttemptRef.current === attempt) return undefined;
    // This project is already in the library (opened elsewhere): never make a
    // second copy of it. The owner opens that one instead.
    const listed = [...projectsByStateRef.current.active, ...projectsByStateRef.current.archived];
    if (projectId && listed.some(project => project.embeddedProjectId === projectId)) return undefined;
    const timer = setTimeout(() => {
      if (!mountedRef.current || activeRemoteRef.current || conflictRef.current) return;
      autoCreateAttemptRef.current = attempt;
      const title = String(documentRef.current?.name || '').trim() || 'Untitled Project';
      void createProjectRef.current?.(title);
    }, CLOUD_AUTO_CREATE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [activeRemoteProject, conflict, librarySettled, online, projectLifecycle.editedRevision, projectLifecycle.generation,
    projectLifecycle.restored, restoringOnlineProject, session.email, session.mustChangePassword, session.role, session.status, session.username]);

  const associateOpenedProject = useCallback(async (remote, { force = false } = {}) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    const result = await replaceProject(remote.document, force ? { confirmDiscard: () => true } : undefined);
    if (!result.ok) return result;
    if (!authenticatedSessionIsCurrent(authToken)) {
      // Replacement has already committed. Do not retain the prior cloud
      // association or describe this as an untouched workspace to callers.
      setActiveRemote(null);
      return { ok: false, reason: 'stale-session', replacementCommitted: true, project: remote };
    }
    const nextMarker = { generation: lifecycleRef.current.generation + 1, revision: 0 };
    setCurrentConflict(null);
    setSyncError(null);
    setActiveRemote(remote, nextMarker);
    markProjectPersisted('cloud', nextMarker);
    setSyncStatus('saved');
    return { ok: true, project: remote };
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, markProjectPersisted, replaceProject, setActiveRemote, setCurrentConflict]);
  associateOpenedProjectRef.current = associateOpenedProject;

  // A newer revision of the open project, saved elsewhere, while this tab has
  // nothing unsaved. Re-checked after the read: an edit made meanwhile turns
  // it back into an ordinary conflict.
  const followRemoteRevision = useCallback(async metadata => {
    const authToken = captureAuthenticatedSession();
    if (!authToken || followingRemoteRef.current) return;
    followingRemoteRef.current = true;
    const capturedMarker = projectMarker(lifecycleRef.current);
    try {
      const remote = await client.readProject(metadata.id);
      if (!authenticatedSessionIsCurrent(authToken) || activeRemoteRef.current?.id !== remote.id) return;
      if (remote.revision <= (activeRemoteRef.current?.revision || 0)) return;
      if (conflictRef.current || pendingSaveOperationRef.current || inFlightRef.current
        || markerKey(projectMarker(lifecycleRef.current)) !== markerKey(capturedMarker)) {
        if (!conflictRef.current) {
          setCurrentConflict({
            remoteId: remote.id,
            remoteRevision: remote.revision,
            remoteDocument: structuredClone(remote.document),
            localDocument: structuredClone(documentRef.current),
            reason: 'remote-revision-changed',
          });
          setSyncStatus('conflict');
        }
        return;
      }
      await associateOpenedProject(remote, { force: true });
    } catch (error) {
      if (authenticatedSessionIsCurrent(authToken)) handleLibraryError(error);
    } finally {
      followingRemoteRef.current = false;
    }
  }, [associateOpenedProject, authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, setCurrentConflict]);
  followRemoteRevisionRef.current = followRemoteRevision;

  const createProject = useCallback(async (title) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return { ok: false, reason: 'title-required' };
    openOperationRef.current += 1;
    const previousMarker = projectMarker(lifecycleRef.current);
    const titleChanged = documentRef.current.name !== cleanTitle;
    if (titleChanged) setProjectName(cleanTitle);
    try {
      const capturedLocalEdit = !titleChanged
        || await waitForLocalEdit(previousMarker, () => documentRef.current.name === cleanTitle);
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (!capturedLocalEdit) return { ok: false, reason: 'local-state-not-ready' };
      const capturedMarker = projectMarker(lifecycleRef.current);
      const document = structuredClone(documentRef.current);
      document.name = cleanTitle;
      const created = await client.createProject(
        { title: cleanTitle, project: document },
        { requestId: mutationRequestId(), isCurrent: () => authenticatedSessionIsCurrent(authToken) },
      );
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (lifecycleRef.current.generation !== capturedMarker.generation) {
        await refreshProjects();
        return { ok: true, project: created, associated: false };
      }
      setCurrentConflict(null);
      setActiveRemote(created, capturedMarker, document);
      markProjectPersisted('cloud', capturedMarker);
      const currentMarker = projectMarker(lifecycleRef.current);
      if (markerKey(currentMarker) === markerKey(capturedMarker)) setSyncStatus('saved');
      else {
        queuedRef.current = true;
        setSyncStatus('waiting');
        setRefreshTick(value => value + 1);
      }
      setSyncError(null);
      await refreshProjects();
      return { ok: true, project: created };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, markProjectPersisted, refreshProjects, setActiveRemote, setCurrentConflict, setProjectName, waitForLocalEdit]);
  createProjectRef.current = createProject;

  const openProject = useCallback(async (projectOrId, options) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    const id = typeof projectOrId === 'string' ? projectOrId : projectOrId.id;
    const operation = ++openOperationRef.current;
    const capturedMarker = projectMarker(lifecycleRef.current);
    try {
      const remote = await client.readProject(id);
      if (!authenticatedSessionIsCurrent(authToken) || operation !== openOperationRef.current) return { ok: false, reason: 'superseded' };
      const currentMarker = projectMarker(lifecycleRef.current);
      const changedDuringRead = markerKey(currentMarker) !== markerKey(capturedMarker);
      if (changedDuringRead && !options?.force) {
        const confirmed = await requestReplacementConfirmation({
          currentName: documentRef.current?.name,
          incomingName: remote.document?.name,
        });
        if (!authenticatedSessionIsCurrent(authToken) || operation !== openOperationRef.current) return { ok: false, reason: 'superseded' };
        if (!confirmed) return { ok: false, reason: 'cancelled' };
        const result = await associateOpenedProject(remote, { force: true });
        if (result.ok) openOperationRef.current += 1;
        return result;
      }
      const result = await associateOpenedProject(remote, options);
      if (result.ok) openOperationRef.current += 1;
      return result;
    } catch (error) {
      const normalized = operation === openOperationRef.current && authenticatedSessionIsCurrent(authToken) ? handleLibraryError(error) : normalizeError(error);
      return { ok: false, error: normalized };
    }
  }, [associateOpenedProject, authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, requestReplacementConfirmation]);

  const openMatchingCardProject = useCallback(async (projectOrId, evidence, {
    expectedRevision,
    beforeMutation,
    currentProjectSaved = false,
  } = {}) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    const id = typeof projectOrId === 'string' ? projectOrId : projectOrId?.id;
    const activeMetadata = projectsByState.active.find(project => project.id === id);
    const isArchived = projectsByState.archived.some(project => project.id === id);
    if (!activeMetadata || isArchived
      || cardProjectId(activeMetadata.embeddedProjectId) !== cardProjectId(evidence?.projectId)) {
      return { ok: false, reason: 'card-project-inactive' };
    }
    const confirmed = currentProjectSaved === true || await requestReplacementConfirmation({
      currentName: documentRef.current?.name,
      incomingName: activeMetadata.title,
    });
    if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
    if (!confirmed) return { ok: false, reason: 'cancelled' };
    const operation = ++openOperationRef.current;
    try {
      const [active, archived, remote] = await Promise.all([
        client.listProjects({ state: 'active' }),
        client.listProjects({ state: 'archived' }),
        client.readProject(id),
      ]);
      if (!authenticatedSessionIsCurrent(authToken) || operation !== openOperationRef.current) {
        return { ok: false, reason: 'superseded' };
      }
      const freshMetadata = active.find(project => project.id === id);
      if (!freshMetadata
        || archived.some(project => project.id === id)
        || remote.revision !== expectedRevision
        || remote.revision !== freshMetadata.revision
        || cardProjectId(freshMetadata.embeddedProjectId) !== cardProjectId(evidence?.projectId)
        || cardProjectId(remote.document?.id) !== cardProjectId(evidence?.projectId)
        || !matchesCardProjectEvidence(remote.document, evidence)) {
        return { ok: false, reason: 'card-project-mismatch' };
      }
      try {
        await beforeMutation?.();
      } catch {
        return { ok: false, reason: 'precondition-changed' };
      }
      if (!authenticatedSessionIsCurrent(authToken) || operation !== openOperationRef.current) {
        return { ok: false, reason: 'superseded' };
      }
      const result = await associateOpenedProject(remote, { force: true });
      if (result.ok) openOperationRef.current += 1;
      return result;
    } catch (error) {
      const normalized = operation === openOperationRef.current && authenticatedSessionIsCurrent(authToken)
        ? handleLibraryError(error)
        : normalizeError(error);
      return { ok: false, error: normalized };
    }
  }, [
    associateOpenedProject,
    authenticatedSessionIsCurrent,
    captureAuthenticatedSession,
    client,
    handleLibraryError,
    projectsByState.active,
    projectsByState.archived,
    requestReplacementConfirmation,
  ]);

  const readCardProjectCandidate = useCallback(id => client.readProject(id), [client]);

  const saveNow = useCallback(async ({ expectedRemoteId = '', expectedMarker = null } = {}) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    const marker = projectMarker(lifecycleRef.current);
    const remote = activeRemoteRef.current;
    if (expectedRemoteId && remote?.id !== expectedRemoteId) {
      return { ok: false, reason: 'workspace-changed' };
    }
    if (expectedMarker !== null
      && (!validProjectMarker(expectedMarker) || markerKey(expectedMarker) !== markerKey(marker))) {
      return { ok: false, reason: 'workspace-changed' };
    }
    clearTimeout(saveTimerRef.current);
    if (acknowledgedMarkerRef.current && markerKey(acknowledgedMarkerRef.current) === markerKey(marker)) {
      setSyncStatus('saved');
      return { ok: true, project: remote, unchanged: true };
    }
    if (!remote) return { ok: false, reason: 'unassociated' };
    return performSave({
      remoteId: remote.id,
      baseRevision: remote.revision,
      activeRemoteEpoch: activeRemoteEpochRef.current,
      marker,
      document: structuredClone(documentRef.current),
      requestId: mutationRequestId(),
    });
  }, [captureAuthenticatedSession, performSave]);

  const detachProject = useCallback(() => {
    openOperationRef.current += 1;
    clearTimeout(saveTimerRef.current);
    clearTimeout(retryRef.current);
    setCurrentConflict(null);
    setSyncError(null);
    setActiveRemote(null);
    setSyncStatus('idle');
  }, [setActiveRemote, setCurrentConflict]);

  const renameProject = useCallback(async (project, title) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return { ok: false, reason: 'title-required' };
    const isActive = activeRemoteRef.current?.id === project.id;
    let capturedMarker;
    let opened;
    if (isActive) {
      const previousMarker = projectMarker(lifecycleRef.current);
      const titleChanged = documentRef.current.name !== cleanTitle;
      if (titleChanged) setProjectName(cleanTitle);
      const capturedLocalEdit = !titleChanged
        || await waitForLocalEdit(previousMarker, () => documentRef.current.name === cleanTitle);
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (!capturedLocalEdit) return { ok: false, reason: 'local-state-not-ready' };
      capturedMarker = projectMarker(lifecycleRef.current);
      const document = structuredClone(documentRef.current);
      document.name = cleanTitle;
      opened = { ...activeRemoteRef.current, document };
    }
    try {
      clearTimeout(saveTimerRef.current);
      if (!opened) opened = await client.readProject(project.id);
      const updated = await client.updateProject(project.id, {
        baseRevision: opened.revision,
        title: cleanTitle,
        project: { ...opened.document, name: cleanTitle },
      }, { requestId: mutationRequestId(), isCurrent: () => authenticatedSessionIsCurrent(authToken) });
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (isActive
        && activeRemoteRef.current?.id === project.id
        && activeRemoteRef.current?.revision === opened.revision
        && lifecycleRef.current.generation === capturedMarker.generation) {
        setActiveRemote(updated, capturedMarker, { ...opened.document, name: cleanTitle });
        markProjectPersisted('cloud', capturedMarker);
        const currentMarker = projectMarker(lifecycleRef.current);
        if (markerKey(currentMarker) === markerKey(capturedMarker)) setSyncStatus('saved');
        else {
          queuedRef.current = true;
          setSyncStatus('waiting');
          setRefreshTick(value => value + 1);
        }
      }
      await refreshProjects();
      return { ok: true, project: updated };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, markProjectPersisted, refreshProjects, setActiveRemote, setProjectName, waitForLocalEdit]);

  const duplicateProject = useCallback(async (project, title) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    try {
      const duplicate = await client.duplicateProject(project.id, title ? { title } : undefined);
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      await refreshProjects();
      return { ok: true, project: duplicate };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, refreshProjects]);

  const changeArchiveState = useCallback(async (project, archived) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    try {
      const updated = await client.setArchived(project.id, archived, { baseRevision: project.revision });
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (activeRemoteRef.current?.id === updated.id) {
        setActiveRemote(updated, acknowledgedMarkerRef.current);
      }
      await refreshProjects();
      return { ok: true, project: updated };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, refreshProjects, setActiveRemote]);

  const archiveProject = useCallback(project => changeArchiveState(project, true), [changeArchiveState]);
  const unarchiveProject = useCallback(project => changeArchiveState(project, false), [changeArchiveState]);

  const deleteProject = useCallback(async (project) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    try {
      await client.deleteProject(project.id, { baseRevision: project.revision, confirmation: 'DELETE' });
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      if (activeRemoteRef.current?.id === project.id) setActiveRemote(null);
      await refreshProjects();
      return { ok: true };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, refreshProjects, setActiveRemote]);

  const listHistory = useCallback(async project => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return [];
    try {
      const revisions = await client.listRevisions(project.id);
      return authenticatedSessionIsCurrent(authToken) ? revisions : [];
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return [];
      throw handleLibraryError(error);
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError]);

  const restoreHistory = useCallback(async (project, revision) => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    try {
      await client.restoreRevision(project.id, revision, { baseRevision: project.revision });
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const restored = await client.readProject(project.id);
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      await refreshProjects();
      return associateOpenedProject(restored, { force: true });
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [associateOpenedProject, authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, refreshProjects]);

  const exportProject = useCallback(async project => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return false;
    try {
      const opened = await client.readProject(project.id);
      const file = await makePortableProject(opened.document);
      if (!authenticatedSessionIsCurrent(authToken)) return false;
      // The network read completes after the click's transient user activation;
      // use the deterministic anchor path instead of reopening a native picker.
      return downloadJsonFile(canonicalProjectFileName(opened.title), file, { preferPicker: false });
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return false;
      handleLibraryError(error);
      return false;
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError]);

  const importProject = useCallback(async candidate => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    if (isLibraryBackup(candidate)) return { ok: false, reason: 'invalid' };
    try {
      const project = migrateProject(await restoreOnlineProjectMedia(candidate));
      if (!project) return { ok: false, reason: 'invalid' };
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const created = await client.createProject({ title: project.name || 'Imported project', project }, {
        isCurrent: () => authenticatedSessionIsCurrent(authToken),
      });
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      await refreshProjects();
      return { ok: true, project: created };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, refreshProjects]);

  const exportMaster = useCallback(async () => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return false;
    try {
      const blob = await client.downloadBackup();
      if (!authenticatedSessionIsCurrent(authToken)) return false;
      return downloadTextFile(canonicalLibraryBackupFileName(new Date()), await blob.text(), {
        type: 'application/json',
        preferPicker: false,
      });
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return false;
      handleLibraryError(error);
      return false;
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError]);

  const restoreMaster = useCallback(async candidate => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    if (!isLibraryBackup(candidate)) return { ok: false, reason: 'invalid' };
    try {
      const summary = await client.restoreBackup(candidate);
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const [, assetsResult] = await Promise.all([
        refreshProjects(),
        loadWorkspaceAssets({ force: true, replaceLocal: true }),
      ]);
      if (!assetsResult?.ok) {
        return { ok: false, reason: assetsResult?.reason || 'asset-refresh', error: assetsResult?.error };
      }
      return { ok: true, summary };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = handleLibraryError(error);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, loadWorkspaceAssets, refreshProjects]);

  const resolveWorkspaceAssetConflict = useCallback(async action => {
    const authToken = captureAuthenticatedSession();
    if (!authToken || !canUseWorkspaceAssets(sessionRef.current)) return { ok: false, reason: 'stale-session' };
    const currentConflict = workspaceAssets.conflict;
    if (!currentConflict) return { ok: false, reason: 'no-conflict' };
    if (action !== 'keep-both') return { ok: false, reason: 'unknown-action' };
    try {
      const snapshot = readWorkspaceAssets();
      const localValue = workspaceAssetValue(snapshot, currentConflict.kind);
      const mergedValue = mergeWorkspaceAssetConflict(
        currentConflict.kind,
        currentConflict.remote.value,
        localValue,
      );
      const mergedSnapshot = applyWorkspaceAssetValue(snapshot, currentConflict.kind, mergedValue);
      writeWorkspaceAssets(mergedSnapshot, undefined, { dispatch: false });
      workspaceAssetHeadsRef.current[currentConflict.kind] = {
        revision: currentConflict.remote.revision,
        valueHash: canonicalJson(currentConflict.remote.value),
      };
      writeWorkspaceAssetHeads(workspaceAssetHeadsRef.current);
      workspaceAssetConflictsRef.current.delete(currentConflict.kind);
      const remainingOperations = (pendingWorkspaceAssetOperationsRef.current || [])
        .filter(operation => operation.kind !== currentConflict.kind);
      pendingWorkspaceAssetOperationsRef.current = remainingOperations.length ? remainingOperations : null;
      publishWorkspaceAssetConflicts({ status: 'pending', error: null });
      setWorkspaceAssets(current => ({ ...current, generation: current.generation + 1 }));
      return performWorkspaceAssetSync();
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = normalizeError(error);
      setWorkspaceAssetStatus({ status: 'error', error: normalized });
      return { ok: false, reason: normalized.state, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, performWorkspaceAssetSync, publishWorkspaceAssetConflicts, setWorkspaceAssetStatus, workspaceAssets.conflict]);

  const claimBrowserProjects = useCallback(async () => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { imported: 0, rejected: 0, reason: 'stale-session' };
    const claimedIds = readClaimedBrowserProjectIds();
    const records = listProjectLibraryRecords().filter(record => !claimedIds.has(record.id));
    let imported = 0;
    let rejected = 0;
    for (const record of records) {
      const project = migrateProject(record.project);
      if (!project) {
        rejected += 1;
        continue;
      }
      try {
        await client.createProject({ title: record.name || project.name, project }, {
          isCurrent: () => authenticatedSessionIsCurrent(authToken),
        });
        if (!authenticatedSessionIsCurrent(authToken)) return { imported, rejected, reason: 'stale-session' };
        imported += 1;
        claimedIds.add(record.id);
      } catch (error) {
        if (!authenticatedSessionIsCurrent(authToken)) return { imported, rejected, reason: 'stale-session' };
        const normalized = handleLibraryError(error);
        rejected += 1;
        if (isAuthenticationError(normalized)) break;
      }
    }
    writeClaimedBrowserProjectIds(claimedIds);
    setBrowserClaimRevision(value => value + 1);
    if (sessionRef.current.status === 'authenticated') await refreshProjects();
    return { imported, rejected };
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, client, handleLibraryError, refreshProjects]);

  const resolveConflict = useCallback(async action => {
    const currentConflict = conflict;
    if (!currentConflict) return { ok: false, reason: 'no-conflict' };
    if (action === 'open-latest') {
      return openProject(currentConflict.remoteId, { force: true });
    }
    if (action === 'save-copy') {
      const authToken = captureAuthenticatedSession();
      if (!authToken) return { ok: false, reason: 'stale-session' };
      const capturedMarker = projectMarker(lifecycleRef.current);
      try {
        const localDocument = structuredClone(documentRef.current || currentConflict.localDocument);
        localDocument.id = createProjectId();
        localDocument.name = `${localDocument.name || projectName || 'Untitled Project'} copy`;
        const created = await client.createProject(
          { title: localDocument.name, project: localDocument },
          { requestId: mutationRequestId(), isCurrent: () => authenticatedSessionIsCurrent(authToken) },
        );
        if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
        setCurrentConflict(null);
        await refreshProjects();
        if (markerKey(projectMarker(lifecycleRef.current)) === markerKey(capturedMarker)) {
          await associateOpenedProject({ ...created, document: localDocument }, { force: true });
        }
        return { ok: true, project: created };
      } catch (error) {
        if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
        const normalized = handleLibraryError(error);
        return { ok: false, error: normalized };
      }
    }
    return { ok: false, reason: 'unknown-action' };
  }, [associateOpenedProject, authenticatedSessionIsCurrent, captureAuthenticatedSession, client, conflict, handleLibraryError, openProject, projectName, refreshProjects, setCurrentConflict]);

  const claimedBrowserIds = readClaimedBrowserProjectIds();
  const browserProjects = listProjectLibraryRecords().filter(record => !claimedBrowserIds.has(record.id));
  const login = useCallback(async credentials => {
    const loginEpoch = beginAuthTransition();
    try {
      const identity = await client.login(credentials);
      if (!authEpochIsCurrent(loginEpoch)) return { ok: false, reason: 'stale-session' };
      beginAuthTransition();
      const next = {
        status: identity.mustChangePassword ? 'password-change' : 'loading',
        ...identity,
        error: null,
      };
      sessionRef.current = next;
      setSession(next);
      if (!identity.mustChangePassword) await loadSession();
      return { ok: true, session: identity };
    } catch (error) {
      if (!authEpochIsCurrent(loginEpoch)) return { ok: false, reason: 'stale-session' };
      const normalized = normalizeError(error);
      if (isAuthenticationError(normalized) && sessionRef.current.status === 'authenticated') demoteSession(normalized);
      return { ok: false, error: normalized };
    }
  }, [authEpochIsCurrent, beginAuthTransition, client, demoteSession, loadSession]);

  const bootstrapOwner = useCallback(async input => {
    let authEpoch = beginAuthTransition();
    try {
      await client.bootstrapOwner(input);
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      const identity = await client.login({ username: input.username, password: input.temporaryPassword });
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      authEpoch = beginAuthTransition();
      const next = { status: 'password-change', ...identity, error: null };
      sessionRef.current = next;
      setSession(next);
      return { ok: true, session: identity };
    } catch (error) {
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      return { ok: false, error: normalizeError(error) };
    }
  }, [authEpochIsCurrent, beginAuthTransition, client]);

  const changePassword = useCallback(async password => {
    let authEpoch = beginAuthTransition();
    try {
      await client.changePassword(password);
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      authEpoch = beginAuthTransition();
      await loadSession();
      return { ok: true };
    } catch (error) {
      if (!authEpochIsCurrent(authEpoch)) return { ok: false, reason: 'stale-session' };
      const normalized = normalizeError(error);
      if (isAuthenticationError(normalized)) demoteSession(normalized);
      return { ok: false, error: normalized };
    }
  }, [authEpochIsCurrent, beginAuthTransition, client, demoteSession, loadSession]);

  const logout = useCallback(async () => {
    const logoutEpoch = beginAuthTransition();
    try {
      await client.logout();
    } catch (error) {
      if (!authEpochIsCurrent(logoutEpoch)) return { ok: false, reason: 'stale-session' };
      const normalized = normalizeError(error);
      if (!isAuthenticationError(normalized)) return { ok: false, error: normalized };
    }
    if (!authEpochIsCurrent(logoutEpoch)) return { ok: false, reason: 'stale-session' };
    openOperationRef.current += 1;
    workspaceAssetLoadOperationRef.current += 1;
    clearTimeout(saveTimerRef.current);
    clearTimeout(retryRef.current);
    clearTimeout(workspaceAssetTimerRef.current);
    clearTimeout(workspaceAssetRetryRef.current);
    pendingSaveOperationRef.current = null;
    pendingWorkspaceAssetOperationsRef.current = null;
    queuedRef.current = false;
    workspaceAssetQueuedRef.current = false;
    workspaceAssetsLoadedRef.current = false;
    setCurrentConflict(null);
    setSyncError(null);
    setSyncStatus('idle');
    const linkedProjectId = activeRemoteRef.current ? documentRef.current?.id : '';
    setActiveRemote(null, null, undefined, { keepStored: true });
    keepActiveRemoteAssociationSignedOut(linkedProjectId);
    setProjectsByState({ active: [], archived: [] });
    const signedOut = { status: 'unauthenticated', username: '', displayName: '', role: null, error: null };
    sessionRef.current = signedOut;
    setSession(signedOut);
    setWorkspaceAssets(current => ({
      ...current,
      status: 'local',
      ready: true,
      conflict: null,
      error: null,
      generation: current.generation + 1,
    }));
    return { ok: true };
  }, [authEpochIsCurrent, beginAuthTransition, client, setActiveRemote, setCurrentConflict]);

  const accountAction = useCallback(async action => {
    const authToken = captureAuthenticatedSession();
    if (!authToken) return { ok: false, reason: 'stale-session' };
    try {
      const value = await action();
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      return { ok: true, value };
    } catch (error) {
      if (!authenticatedSessionIsCurrent(authToken)) return { ok: false, reason: 'stale-session' };
      const normalized = normalizeError(error);
      if (isAuthenticationError(normalized)) demoteSession(normalized);
      return { ok: false, error: normalized };
    }
  }, [authenticatedSessionIsCurrent, captureAuthenticatedSession, demoteSession]);

  const listAccounts = useCallback(() => accountAction(() => client.listAccounts()), [accountAction, client]);
  const createAccount = useCallback(input => accountAction(() => client.createAccount(input)), [accountAction, client]);
  const resetAccountPassword = useCallback((id, password) => accountAction(() => client.resetAccountPassword(id, password)), [accountAction, client]);
  const setAccountStatus = useCallback((id, status) => accountAction(() => client.setAccountStatus(id, status)), [accountAction, client]);
  const setAccountRole = useCallback((id, role) => accountAction(() => client.setAccountRole(id, role)), [accountAction, client]);
  const listAssignments = useCallback(id => accountAction(() => client.listAssignments(id)), [accountAction, client]);
  const assignProject = useCallback((id, projectId) => accountAction(() => client.assignProject(id, projectId)), [accountAction, client]);
  const unassignProject = useCallback((id, projectId) => accountAction(() => client.unassignProject(id, projectId)), [accountAction, client]);
  const listProjectDrafts = useCallback(async project => {
    const result = await accountAction(async () => {
      const [drafts, accounts] = await Promise.all([
        client.listProjectDrafts(project.id),
        client.listAccounts(),
      ]);
      const byId = new Map(accounts.map(account => [account.id, account]));
      return drafts.map(draft => ({ ...draft, customer: byId.get(draft.draftOwnerAccountId) || null }));
    });
    return result;
  }, [accountAction, client]);
  const promoteDraft = useCallback(async (official, draft) => {
    const result = await accountAction(() => client.promoteDraft(draft.id, {
      officialBaseRevision: official.revision,
      draftBaseRevision: draft.revision,
    }));
    if (result.ok) await refreshProjects();
    return result;
  }, [accountAction, client, refreshProjects]);

  const createProjectShare = useCallback(project => accountAction(() => client.createProjectShare(project.id)), [accountAction, client]);
  const revokeProjectShare = useCallback((project, shareId) => accountAction(() => client.revokeProjectShare(project.id, shareId)), [accountAction, client]);
  // Opens the recipient's own copy of a shared project. The share link never
  // reaches the original: the copy is a separate project the visitor owns.
  const redeemShare = useCallback(async token => {
    const result = await accountAction(() => client.redeemShare(token));
    if (!result.ok) return result;
    await refreshProjects();
    const opened = await openProject(result.value.project.id);
    return opened.ok
      ? { ok: true, project: result.value.project, created: result.value.created }
      : { ok: false, reason: opened.reason || 'open-failed', error: opened.error, project: result.value.project };
  }, [accountAction, client, openProject, refreshProjects]);

  const signIn = useCallback(() => {
    flushProjectAutosave();
    window.location.assign(signInUrl());
  }, [flushProjectAutosave]);
  const syncState = useMemo(() => ({
    status: syncStatus,
    label: syncLabel(syncStatus),
    error: syncError,
    conflict,
    online,
  }), [conflict, online, syncError, syncStatus]);

  const value = useMemo(() => ({
    session,
    projects: [...projectsByState.active, ...projectsByState.archived],
    activeProjects: projectsByState.active,
    archivedProjects: projectsByState.archived,
    librarySettled,
    activeRemoteProject,
    restoringOnlineProject,
    syncState,
    workspaceAssets,
    browserProjects,
    cards: accountCardList,
    saveCard: saveAccountCard,
    forgetCard: forgetAccountCard,
    renameCard: renameAccountCard,
    login,
    logout,
    bootstrapOwner,
    changePassword,
    listAccounts,
    createAccount,
    resetAccountPassword,
    setAccountStatus,
    setAccountRole,
    listAssignments,
    assignProject,
    unassignProject,
    listProjectDrafts,
    promoteDraft,
    createProjectShare,
    revokeProjectShare,
    redeemShare,
    signIn,
    retrySession: loadSession,
    refreshProjects,
    createProject,
    openProject,
    readCardProjectCandidate,
    openMatchingCardProject,
    saveNow,
    detachProject,
    renameProject,
    duplicateProject,
    archiveProject,
    unarchiveProject,
    deleteProject,
    listHistory,
    restoreHistory,
    exportProject,
    importProject,
    exportMaster,
    restoreMaster,
    resolveWorkspaceAssetConflict,
    claimBrowserProjects,
    resolveConflict,
  }), [
    accountAction, accountCardList, activeRemoteProject, archiveProject, assignProject, bootstrapOwner, browserProjects,
    changePassword, claimBrowserProjects, createAccount, createProject, deleteProject, duplicateProject,
    exportMaster, exportProject, importProject, listAccounts, listAssignments, listHistory, listProjectDrafts, login, logout,
    detachProject, loadSession, openMatchingCardProject, openProject, projectsByState, readCardProjectCandidate, refreshProjects, renameProject, resolveConflict,
    promoteDraft, createProjectShare, revokeProjectShare, redeemShare, resetAccountPassword, resolveWorkspaceAssetConflict, restoreHistory, restoreMaster,
    librarySettled, restoringOnlineProject, saveNow, saveAccountCard, forgetAccountCard, renameAccountCard,
    session, setAccountRole, setAccountStatus, signIn, syncState, unarchiveProject, unassignProject, workspaceAssets,
  ]);

  return <CloudLibraryContext.Provider value={value}>{children}</CloudLibraryContext.Provider>;
}

export function useCloudLibrary() {
  const value = useContext(CloudLibraryContext);
  if (!value) throw new Error('useCloudLibrary must be used inside CloudLibraryProvider.');
  return value;
}

/** Like useCloudLibrary, but null outside the provider (small panels and tests render without it). */
export function useOptionalCloudLibrary() {
  return useContext(CloudLibraryContext);
}
