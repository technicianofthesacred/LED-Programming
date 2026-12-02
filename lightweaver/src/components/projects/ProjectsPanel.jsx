import { useEffect, useMemo, useRef, useState } from 'react';
import { useProject } from '../../state/ProjectContext.jsx';
import { signedOutOnlineCopyFor, useCloudLibrary } from '../../state/CloudLibraryContext.jsx';
import {
  AUTOSAVE_STORAGE_LIMITED_EVENT,
  PROJECT_LIBRARY_CHANGED_EVENT,
  PROJECT_LIBRARY_LIMIT,
  deleteProjectLibraryRecord,
  duplicateProjectLibraryRecord,
  listProjectLibraryRecords,
  readActiveProjectLibraryRecordId,
  readAutosaveStorageLimited,
  renameProjectLibraryRecordGuarded,
} from '../../lib/projectStorage.js';
import { projectCopyKind, projectCopyLabel } from '../../lib/projectCopyLabel.js';
import { useStudioSignInMethods } from './useStudioSignInMethods.js';
import { projectSummary, projectSummaryLine } from '../../lib/projectSummary.js';
import { ProjectPreview } from './ProjectPreview.jsx';
import { ProjectLibraryPanel } from './ProjectLibraryPanel.jsx';

// Preferences (and any other surface) asks the shell to open the panel by
// dispatching this event — the same pattern the Connect panel uses.
export const OPEN_PROJECTS_PANEL_EVENT = 'lightweaver-open-projects-panel';

export function requestProjectsPanel() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(OPEN_PROJECTS_PANEL_EVENT));
}

function formatRecoveryTime(lastSaved) {
  if (!lastSaved) return 'No recovery copy yet';
  return `Recovery copy ${new Date(lastSaved).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

// Defect C1b: the kind itself is now decided by projectCopyKind (which also
// checks `project.origin` — see projectCopyLabel.js), so a project
// reconstructed from a card's own readback and not yet carrying real artwork
// reads as "Card copy (partial — no artwork)" regardless of where it has
// ALSO been saved, instead of the destination label it would otherwise get.
function describeAssociation({ project, activeRemoteProject, browserRecord, persistedDestination }) {
  const association = { activeRemoteProject, browserRecord, persistedDestination };
  const kind = projectCopyKind(project, association);
  if (kind === 'cloud') return 'Linked to the online library';
  if (!activeRemoteProject && signedOutOnlineCopyFor(project?.id)) return 'Saved online. Sign in to keep it in sync.';
  if (kind === 'browser' && browserRecord?.name === project.name) return 'Saved in this browser';
  return projectCopyLabel(kind, browserRecord?.name || '');
}

export function ProjectsPanel({
  open,
  onClose,
  view,
  onChangeView,
  onOpenBrowserProject,
  onOpenOnlineProject,
  onOpenFailure,
  onImport,
  onExport,
  onNew,
  onSave,
  openingFile,
  googleOutcome,
  onLibraryMutated,
}) {
  const {
    projectName,
    serializeProject,
    projectLifecycle,
    projectLifecycleLabel,
    projectHasUnsavedChanges,
    lastSaved,
    autosaveStatus,
  } = useProject();
  const library = useCloudLibrary();
  const [query, setQuery] = useState('');
  const [records, setRecords] = useState(() => listProjectLibraryRecords());
  const [renaming, setRenaming] = useState(null);
  const [rowNotice, setRowNotice] = useState('');
  const [openingRecord, setOpeningRecord] = useState(null);
  // Set only when the most recent autosave write hit a storage quota (or a
  // private-mode refusal) — see readAutosaveStorageLimited in
  // lib/projectStorage.js. Cleared automatically once a later write to the
  // same key succeeds; the panel just mirrors it, live, while open.
  const [storageLimited, setStorageLimited] = useState(() => readAutosaveStorageLimited());
  const closeRef = useRef(null);
  const searchRef = useRef(null);
  const { methods: signInMethods, methodsError: signInMethodsError, retryMethods } = useStudioSignInMethods(open);

  useEffect(() => {
    if (!open) return undefined;
    const sync = () => setRecords(listProjectLibraryRecords());
    sync();
    setQuery('');
    setRenaming(null);
    setRowNotice('');
    window.addEventListener(PROJECT_LIBRARY_CHANGED_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PROJECT_LIBRARY_CHANGED_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const sync = () => setStorageLimited(readAutosaveStorageLimited());
    sync();
    window.addEventListener(AUTOSAVE_STORAGE_LIMITED_EVENT, sync);
    return () => window.removeEventListener(AUTOSAVE_STORAGE_LIMITED_EVENT, sync);
  }, [open]);

  // Focus lands in the panel on open (search when there is one, else the
  // close control) and returns to whatever opened it on close — the panel is
  // non-modal, so this is the whole keyboard contract.
  useEffect(() => {
    if (!open) return undefined;
    const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
    const frame = window.requestAnimationFrame(() => {
      (searchRef.current || closeRef.current)?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.requestAnimationFrame(() => {
        if (previousFocus?.isConnected) previousFocus.focus?.();
      });
    };
  }, [open]);

  // Escape closes the panel while focus is inside it. Deliberately NOT a
  // window listener: the panel is non-modal, so an Escape aimed at the
  // workspace (deselect in Layout, cancel a draw) must keep meaning that.
  // Events from modal portals the panel spawned (history, delete confirm)
  // propagate through the React tree but their targets live outside the
  // panel's DOM, so the containment check leaves those dialogs to their own
  // Escape handling.
  const sectionRef = useRef(null);
  const onPanelKeyDown = event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (!(event.target instanceof Node) || !sectionRef.current?.contains(event.target)) return;
    event.stopPropagation();
    onClose();
  };

  const shownRecords = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matching = needle ? records.filter(record => record.name.toLocaleLowerCase().includes(needle)) : records;
    return matching.map(record => {
      let summary = null;
      try { summary = projectSummary(record.project); } catch { /* A row without counts still opens. */ }
      return { ...record, summary };
    });
  }, [records, query]);

  if (!open) return null;

  const project = serializeProject();
  const partialCardCopy = projectCopyKind(project) === 'card-partial';
  const activeRecordId = readActiveProjectLibraryRecordId();
  const browserRecord = !library.activeRemoteProject && activeRecordId
    ? records.find(record => record.id === activeRecordId && record.project?.id === project.id) || null
    : null;
  const atCapacity = records.length >= PROJECT_LIBRARY_LIMIT;

  const openRecord = async record => {
    setOpeningRecord(record.id);
    try {
      const result = await onOpenBrowserProject(record);
      if (result?.ok) onClose();
      else if (!['cancelled', 'superseded'].includes(result?.reason)) onOpenFailure(result);
    } catch (error) {
      onOpenFailure({ error });
    } finally {
      setOpeningRecord(null);
    }
  };

  const saveRename = async () => {
    const target = renaming;
    if (!target) return;
    const result = await renameProjectLibraryRecordGuarded(target.id, target.name);
    if (!result.ok) {
      setRowNotice(result.reason === 'invalid-name'
        ? 'Give the project a name before saving it.'
        : 'The browser copy could not be renamed. Try again.');
      return;
    }
    setRenaming(null);
    setRowNotice('');
    onLibraryMutated?.();
  };

  const duplicateRecord = record => {
    try {
      const copy = duplicateProjectLibraryRecord(record.id);
      setRowNotice(copy ? '' : 'That browser copy is no longer available.');
    } catch {
      setRowNotice('The browser copy could not be duplicated.');
    }
    onLibraryMutated?.();
  };

  const deleteRecord = record => {
    if (!window.confirm(`Delete "${record.name}" from this browser? This only removes the browser copy.`)) return;
    try {
      deleteProjectLibraryRecord(record.id);
      setRowNotice('');
    } catch {
      setRowNotice('The browser copy could not be deleted.');
    }
    onLibraryMutated?.();
  };

  const projectFileActions = (
    <section className="projects-file" aria-labelledby="projects-file-heading">
      <h3 id="projects-file-heading">Project file</h3>
      <div className="topbar-project-secondary">
        <button type="button" className="btn" disabled={openingFile} onClick={onImport}>
          {openingFile ? 'Opening file…' : 'Import from computer'}
        </button>
        <button type="button" className="btn" onClick={onExport}>
          {partialCardCopy ? 'Download card copy' : 'Download backup'}
        </button>
      </div>
    </section>
  );

  return (
    <section
      ref={sectionRef}
      className="projects-panel"
      role="dialog"
      aria-label="Projects"
      data-testid="projects-panel"
      onKeyDown={onPanelKeyDown}
    >
      <header className="projects-header">
        <div className="cloud-dialog-heading">
          <h2>Projects</h2>
          <nav className="projects-navigation" aria-label="Project libraries">
            <button type="button" aria-pressed={view === 'device'} aria-controls="projects-view"
              onClick={() => onChangeView('device')}>On this device</button>
            <button type="button" aria-pressed={view === 'online'} aria-controls="projects-view"
              onClick={() => onChangeView('online')}>Online library</button>
          </nav>
          <button
            ref={closeRef}
            type="button"
            className="btn ghost-sm topbar-dialog-close"
            aria-label="Close Projects"
            onClick={onClose}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </div>
      </header>

      <div className="projects-content" key={view} id="projects-view">
        <div className="projects-current-bar">
          <div className="projects-current" data-testid="projects-current">
          <div className="projects-current-name">
            <strong>{projectName || 'Untitled'}</strong>
            {projectHasUnsavedChanges && (
              <span className="proj-dirty" data-testid="projects-current-dirty" role="img" aria-label="Unsaved changes" title="Unsaved changes" />
            )}
            {!library.activeRemoteProject && !signedOutOnlineCopyFor(project?.id) && projectLifecycleLabel && <span className="proj-status">{projectLifecycleLabel}</span>}
          </div>
          <span className="projects-current-association" data-testid="projects-association">
            {describeAssociation({
              project,
              activeRemoteProject: library.activeRemoteProject,
              browserRecord,
              persistedDestination: projectLifecycle?.persistedDestination,
            })}
          </span>
        </div>
          <div className="projects-current-actions">
            {onNew && <button type="button" className="btn ghost-sm" onClick={() => void onNew()}>New project</button>}
            {onSave && <button type="button" className="btn primary ghost-sm" onClick={() => void onSave()}>Save project</button>}
          </div>
        </div>

        {view === 'device' ? (<>
          <div className="topbar-project-source">
            <div className="projects-source-heading">
              {records.length >= 20 && (
                <span className="projects-cap" data-testid="browser-library-cap">
                  {records.length} of {PROJECT_LIBRARY_LIMIT} saved
                </span>
              )}
            </div>
            {records.length > 0 && (
              <label className="topbar-project-search">
                <span className="sr-only">Search projects</span>
                <input
                  ref={searchRef}
                  type="search"
                  className="pm-input"
                  aria-label="Search projects"
                  placeholder="Search projects"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                />
              </label>
            )}
            <div className="topbar-project-list">
              {shownRecords.map(record => (
                <div className="topbar-project-row" data-testid="browser-project-row" key={record.id}>
                  {renaming?.id === record.id ? (
                    <div className="cloud-rename">
                      <input
                        autoFocus
                        className="pm-input"
                        aria-label="Rename browser project"
                        maxLength={160}
                        value={renaming.name}
                        onChange={event => setRenaming({ id: record.id, name: event.target.value })}
                        onKeyDown={event => {
                          if (event.key === 'Enter') { event.preventDefault(); void saveRename(); }
                          else if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); }
                        }}
                      />
                      <button type="button" className="btn primary ghost-sm" onClick={() => void saveRename()}>Save name</button>
                      <button type="button" className="btn ghost-sm" onClick={() => setRenaming(null)}>Cancel</button>
                    </div>
                  ) : (
                    <>
                      <ProjectPreview summary={record.summary} />
                      <span className="topbar-project-name">
                        <span>{record.name}</span>
                        {record.summary && <small>{projectSummaryLine(record.summary)}</small>}
                      </span>
                      <button type="button" className="btn ghost-sm projects-row-open" aria-label={`Open ${record.name}`}
                        disabled={Boolean(openingRecord)} onClick={() => void openRecord(records.find(item => item.id === record.id) || record)}>
                        {openingRecord === record.id ? 'Opening…' : 'Open'}
                      </button>
                      <div className="projects-row-actions">
                        <button type="button" className="btn ghost-sm" aria-label={`Rename ${record.name}`} onClick={() => { setRowNotice(''); setRenaming({ id: record.id, name: record.name }); }}>Rename</button>
                        <button
                          type="button"
                          className="btn ghost-sm"
                          aria-label={`Duplicate ${record.name}`}
                          disabled={atCapacity}
                          title={atCapacity ? `This browser keeps at most ${PROJECT_LIBRARY_LIMIT} projects — delete one first.` : undefined}
                          onClick={() => duplicateRecord(record)}
                        >Duplicate</button>
                        <button type="button" className="btn ghost-sm danger" aria-label={`Delete ${record.name}`} onClick={() => deleteRecord(record)}>Delete</button>
                      </div>
                    </>
                  )}
                </div>
              ))}
              {!shownRecords.length && (
                <p className="topbar-project-empty">
                  {records.length ? 'No browser projects match.' : 'No projects saved in this browser yet.'}
                </p>
              )}
            </div>
            {rowNotice && <p className="cloud-library-notice" role="alert">{rowNotice}</p>}
          </div>

          <div className="topbar-project-source projects-recovery">
            <div className="set-recovery" data-testid="autosave-status">
              <span>
                {formatRecoveryTime(lastSaved)}
                {autosaveStatus?.restoredFrom ? ` · restored from ${autosaveStatus.restoredFrom === 'legacy' ? 'an older Studio save' : 'the recovery copy'} this session` : ''}
                {' · This browser only'}
              </span>
              {autosaveStatus?.quarantine && (
                <span className="set-recovery-warn" data-testid="autosave-quarantine">
                  A saved copy from a newer or damaged Studio session could not be opened. It was preserved untouched so support can recover it.
                  <button type="button" className="btn ghost-sm" onClick={() => autosaveStatus.dismissQuarantine()}>Dismiss</button>
                </span>
              )}
              {storageLimited && (
                <span className="set-recovery-warn" data-testid="project-save-limited">
                  This browser is out of storage space, so your latest changes were not saved automatically. Nothing already saved was touched — export a copy now to keep the newest work.
                  <button type="button" className="btn ghost-sm" onClick={onExport}>Export to computer</button>
                </span>
              )}
            </div>
          </div>

        </>) : (
          <div className="projects-online">
            <ProjectLibraryPanel googleOutcome={googleOutcome} methods={signInMethods} methodsError={signInMethodsError}
              retryMethods={retryMethods} onProjectOpened={onOpenOnlineProject} />
          </div>
        )}
      </div>
      {projectFileActions}
    </section>
  );
}
