import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getCardLinkState, isCardLinkConnected, subscribeCardLink } from '../../lib/cardLink.js';
import { projectSummaryLine, readProjectSummary } from '../../lib/projectSummary.js';
import { ProjectPreview } from './ProjectPreview.jsx';

import { isLibraryBackup } from '../../lib/libraryBackup.js';
import { useCloudLibrary } from '../../state/CloudLibraryContext.jsx';
import { AccountAccessPanel } from './AccountAccessPanel.jsx';
import { CloudLibraryDialogPortal, ProjectHistoryDialog } from './ProjectHistoryDialog.jsx';

const MAX_PROJECT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MASTER_BACKUP_BYTES = 8 * 1024 * 1024;

function formatTime(value) {
  if (!value) return 'Not dated';
  return new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

async function readJsonFile(file) {
  return JSON.parse(await file.text());
}

export function ProjectLibraryPanel({ googleOutcome, methods, methodsError, retryMethods, onProjectOpened }) {
  const library = useCloudLibrary();
  // The card on the line now, so a row can say the project is the one it plays.
  const cardLink = useSyncExternalStore(subscribeCardLink, getCardLinkState, getCardLinkState);
  const connectedCardId = isCardLinkConnected(cardLink) ? String(cardLink?.card?.id || '') : '';
  const [view, setView] = useState('active');
  const [query, setQuery] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [openError, setOpenError] = useState(null);
  const [rename, setRename] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [historyProject, setHistoryProject] = useState(null);
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [draftReview, setDraftReview] = useState(null);
  const [shareLink, setShareLink] = useState(null);
  const projectImportRef = useRef(null);
  const masterRestoreRef = useRef(null);
  const deleteDialogRef = useRef(null);
  const deleteCancelRef = useRef(null);
  const sessionBoundary = `${library.session.status}:${library.session.username || library.session.email || ''}:${library.session.role || ''}:${library.session.mustChangePassword ? 'forced' : 'ready'}`;
  const nativeOwner = library.session.status === 'authenticated'
    && library.session.role === 'owner'
    && Boolean(library.session.username);

  useEffect(() => {
    setView('active');
    setQuery('');
    setNewTitle('');
    setBusy('');
    setNotice('');
    setOpenError(null);
    setRename(null);
    setDeleteTarget(null);
    setDeleteConfirmation('');
    setHistoryProject(null);
    setHistory([]);
    setHistoryLoading(false);
    setDraftReview(null);
    setShareLink(null);
  }, [sessionBoundary]);

  const sourceProjects = library.session.role === 'customer'
    ? library.activeProjects
    : view === 'archived' ? library.archivedProjects : library.activeProjects;
  const shownProjects = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return sourceProjects;
    return sourceProjects.filter(project => project.title.toLocaleLowerCase().includes(normalized));
  }, [query, sourceProjects]);

  const run = async (key, action, success, reportError = setNotice) => {
    setBusy(key);
    setNotice('');
    try {
      const result = await action();
      if (result?.ok === false) {
        if (['cancelled', 'superseded'].includes(result.reason)) return result;
        reportError(result.reason === 'invalid'
          ? 'That file is not a supported Lightweaver project or master backup.'
          : result.error?.message || 'The online library could not complete that action.');
        return result;
      }
      if (result?.project?.missingRecordingNotice) setNotice(result.project.missingRecordingNotice);
      else if (success) setNotice(typeof success === 'function' ? success(result) : success);
      return result;
    } catch (error) {
      reportError(error?.message || 'The online library could not complete that action. Try again.');
      return { ok: false, error };
    } finally {
      setBusy('');
    }
  };

  const create = async () => {
    const result = await run('create', () => library.createProject(newTitle), created => `Created ${created.project.title} online.`);
    if (result?.ok) setNewTitle('');
    if (result?.reason === 'title-required') setNotice('Give the project a useful title before saving it online.');
  };

  const openProject = async project => {
    setOpenError(null);
    const result = await run(`open-${project.id}`, () => library.openProject(project), undefined,
      message => setOpenError({ id: project.id, message }));
    if (result?.ok) onProjectOpened?.(result);
  };

  const beginHistory = async project => {
    setHistoryProject(project);
    setHistoryLoading(true);
    setHistory([]);
    try {
      setHistory(await library.listHistory(project));
    } catch (error) {
      setNotice(error?.message || 'Project history could not be loaded.');
      setHistoryProject(null);
    } finally {
      setHistoryLoading(false);
    }
  };

  const restoreRevision = async revision => {
    const project = historyProject;
    const result = await run(`restore-${revision}`, () => library.restoreHistory(project, revision), `Restored revision ${revision} as a new online revision.`);
    if (result?.ok) setHistoryProject(null);
  };

  const importIndividual = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_PROJECT_FILE_BYTES) {
      setNotice('Project files must be 2 MB or smaller.');
      return;
    }
    try {
      const candidate = await readJsonFile(file);
      await run('import-project', () => library.importProject(candidate), result => `Imported ${result.project.title}.`);
    } catch {
      setNotice('That project file could not be read.');
    }
  };

  const restoreMaster = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_MASTER_BACKUP_BYTES) {
      setNotice('Master backups must be 8 MB or smaller.');
      return;
    }
    try {
      const candidate = await readJsonFile(file);
      if (!isLibraryBackup(candidate)) {
        setNotice('That file is not a Lightweaver master backup.');
        return;
      }
      const result = await run('restore-master', () => library.restoreMaster(candidate));
      if (result?.ok) {
        setNotice(`Restored ${plural(result.summary.projectsCreated, 'project')} and ${plural(result.summary.assetsCreated, 'workspace asset')}`);
      }
    } catch {
      setNotice('That master backup could not be read.');
    }
  };

  const claimBrowserProjects = async () => {
    const result = await run('claim', library.claimBrowserProjects);
    if (!result) return;
    const rejected = result.rejected ? ` · ${plural(result.rejected, 'project')} could not be imported` : '';
    setNotice(`${plural(result.imported, 'browser project')} brought online${rejected}`);
  };

  const saveRename = async () => {
    const result = await run(`rename-${rename.project.id}`, () => library.renameProject(rename.project, rename.title), `Renamed project to ${rename.title}.`);
    if (result?.ok) setRename(null);
  };

  const confirmDelete = async () => {
    const target = deleteTarget;
    const result = await run(`delete-${target.id}`, () => library.deleteProject(target), `Deleted ${target.title} permanently.`);
    if (result?.ok) {
      setDeleteTarget(null);
      setDeleteConfirmation('');
    }
  };

  const reviewDrafts = async project => {
    setBusy(`drafts-${project.id}`);
    setNotice('');
    const result = await library.listProjectDrafts(project);
    setBusy('');
    if (!result.ok) {
      setNotice(result.error?.message || 'Customer drafts could not be loaded.');
      return;
    }
    setDraftReview({ project, drafts: result.value });
  };

  const copyShareLink = async url => {
    try {
      await navigator.clipboard.writeText(url);
      return true;
    } catch {
      return false;
    }
  };

  const shareCopy = async project => {
    setBusy(`share-${project.id}`);
    setNotice('');
    const result = await library.createProjectShare(project);
    if (!result.ok) {
      setBusy('');
      setNotice(result.error?.message || 'The share link could not be made. Try again.');
      return;
    }
    const { url, share } = result.value;
    setShareLink({ projectId: project.id, url, shareId: share.id, copied: await copyShareLink(url) });
    setBusy('');
  };

  const turnOffShare = async () => {
    const current = shareLink;
    const project = sourceProjects.find(item => item.id === current.projectId);
    if (!project) return;
    setBusy(`share-off-${project.id}`);
    const result = await library.revokeProjectShare(project, current.shareId);
    setBusy('');
    if (!result.ok) {
      setNotice(result.error?.message || 'The share link could not be turned off. Try again.');
      return;
    }
    setShareLink(null);
    setNotice('That link is turned off. Copies people already made stay with them.');
  };

  const promoteDraft = async draft => {
    if (!window.confirm('Apply this customer draft to the official project as a new revision? Previous official revisions remain available.')) return;
    const result = await run(`promote-${draft.id}`, () => library.promoteDraft(draftReview.project, draft), 'Applied customer draft to the official project as a new revision.');
    if (result?.ok) {
      const project = { ...draftReview.project, revision: result.value.revision };
      const refreshed = await library.listProjectDrafts(project);
      if (refreshed.ok) setDraftReview({ project, drafts: refreshed.value });
    }
  };

  return (
    <div className="cloud-library" data-testid="project-library-panel">
      {library.session.status !== 'authenticated' && (
        <>
          {!methods?.enabled && <p className="project-library-intro">Sign in to open projects saved online on any computer.</p>}
          <AccountAccessPanel googleOutcome={googleOutcome} methods={methods} methodsError={methodsError}
            retryMethods={retryMethods} />
        </>
      )}

      {library.session.status === 'authenticated' && (
        <>
          <AccountAccessPanel googleOutcome={googleOutcome} methods={methods} methodsError={methodsError}
            retryMethods={retryMethods} part="identity" />
          {library.activeRemoteProject && (
            <div className="cloud-sync-line">
              <div className={`cloud-sync cloud-sync-${library.syncState.status}`} data-testid="cloud-sync-status" role="status">
                <span className="cloud-sync-dot" />
                <strong>{library.syncState.label}</strong>
                {!library.syncState.online && <span>Sync resumes when you reconnect.</span>}
              </div>
              {library.syncState.status === 'error' && library.syncState.online && (
                <button type="button" className="btn" onClick={() => run('retry-sync', () => library.saveNow())}>Retry sync</button>
              )}
            </div>
          )}

          {library.syncState.conflict && (
            <div className="cloud-conflict">
              <div><strong>Both versions are safe.</strong><span>Open the online version or save your current edits as a separate project.</span></div>
              <div className="set-actions">
                <button type="button" className="btn" onClick={() => run('open-latest', () => library.resolveConflict('open-latest'))}>Open latest</button>
                <button type="button" className="btn primary" onClick={() => run('save-copy', () => library.resolveConflict('save-copy'))}>Save as copy</button>
              </div>
            </div>
          )}

          <div className="cloud-library-filter">
            {library.session.role !== 'customer' && <div className="mini-seg" role="group" aria-label="Project state">
              <button type="button" aria-label="Active projects" aria-pressed={view === 'active'} className={view === 'active' ? 'on' : ''} onClick={() => setView('active')}>Active</button>
              <button type="button" aria-label="Archived projects" aria-pressed={view === 'archived'} className={view === 'archived' ? 'on' : ''} onClick={() => setView('archived')}>Archived</button>
            </div>}
            <input className="pm-input" type="search" aria-label="Search online projects" placeholder="Search projects" value={query} onChange={event => setQuery(event.target.value)} />
          </div>

          <div className="cloud-project-list">
            {shownProjects.length === 0 ? (
              <div className="set-lib-empty">{query ? 'No projects match this search.'
                : view === 'archived' ? 'No archived projects.'
                  : library.session.role === 'customer' ? 'Projects shared with you will appear here.'
                    : 'Projects you save online will appear here.'}</div>
            ) : shownProjects.map(project => (
              <article className={`cloud-project-row${library.activeRemoteProject?.id === project.id ? ' is-active' : ''}`} data-testid="cloud-project-row" key={project.id}>
                <ProjectPreview summary={readProjectSummary(project.summary)} />
                <div className="cloud-project-main">
                  {rename?.project.id === project.id ? (
                    <div className="cloud-rename">
                      <input autoFocus className="pm-input" aria-label="Rename project" maxLength={160} value={rename.title} onChange={event => setRename({ project, title: event.target.value })} />
                      <button type="button" className="btn primary ghost-sm" onClick={saveRename}>Save name</button>
                      <button type="button" className="btn ghost-sm" onClick={() => setRename(null)}>Cancel</button>
                    </div>
                  ) : <strong>{project.title}</strong>}
                  {library.session.role === 'customer' && <em className="cloud-draft-label">Editing your draft</em>}
                  <span>
                    {[projectSummaryLine(readProjectSummary(project.summary)), formatTime(project.updatedAt)].filter(Boolean).join(' · ')}
                    <span className="sr-only"> · revision {project.revision}</span>
                    {connectedCardId && project.boundCardId === connectedCardId && <em className="cloud-on-card">On this card</em>}
                  </span>
                </div>
                <button type="button" className="btn cloud-project-open" aria-label={`Open ${project.title}`}
                    disabled={busy === `open-${project.id}`} onClick={() => openProject(project)}>
                  {busy === `open-${project.id}` ? 'Opening…' : 'Open'}
                </button>
                <div className="cloud-project-actions">
                  {library.session.role !== 'customer' && <button type="button" className="btn ghost-sm" onClick={() => setRename({ project, title: project.title })}>Rename</button>}
                  {library.session.role !== 'customer' && <button type="button" className="btn ghost-sm" onClick={() => run(`duplicate-${project.id}`, () => library.duplicateProject(project))}>Duplicate</button>}
                  <button type="button" className="btn ghost-sm" onClick={() => beginHistory(project)}>History</button>
                  {library.session.role !== 'customer' && <button type="button" className="btn ghost-sm" onClick={() => library.exportProject(project)}>Export</button>}
                  {library.session.role !== 'customer' && (project.archived ? (
                    <button type="button" className="btn ghost-sm" onClick={() => run(`unarchive-${project.id}`, () => library.unarchiveProject(project))}>Unarchive</button>
                  ) : (
                    <button type="button" className="btn ghost-sm" onClick={() => run(`archive-${project.id}`, () => library.archiveProject(project))}>Archive</button>
                  ))}
                  {library.session.role !== 'customer' && !project.archived && <button type="button" className="btn ghost-sm" disabled={busy === `share-${project.id}`} onClick={() => shareCopy(project)}>Share a copy</button>}
                  {nativeOwner && !project.archived && <button type="button" className="btn ghost-sm" disabled={busy === `drafts-${project.id}`} onClick={() => reviewDrafts(project)}>Review drafts</button>}
                  {project.archived && nativeOwner && (
                    <button type="button" className="btn ghost-sm danger" onClick={() => { setDeleteTarget(project); setDeleteConfirmation(''); }}>Delete permanently</button>
                  )}
                </div>
                {shareLink?.projectId === project.id && (
                  <div className="cloud-share-link" data-testid="share-link-result">
                    <p role="status">
                      {shareLink.copied ? 'Link copied. ' : 'Copy this link to share it. '}
                      Anyone who signs in with Google through it gets their own copy of this project as it is now. Your original is never changed. The link works for 30 days.
                    </p>
                    <div className="cloud-share-row">
                      <input className="pm-input" readOnly aria-label="Share link" value={shareLink.url}
                        onFocus={event => event.target.select()} />
                      <button type="button" className="btn ghost-sm" onClick={async () => {
                        const copied = await copyShareLink(shareLink.url);
                        setShareLink(current => current && { ...current, copied });
                      }}>Copy link</button>
                      <button type="button" className="btn ghost-sm" disabled={busy === `share-off-${project.id}`} onClick={turnOffShare}>Turn off this link</button>
                    </div>
                  </div>
                )}
                {openError?.id === project.id && <p className="cloud-library-notice cloud-open-error" role="alert">{openError.message}</p>}
              </article>
            ))}
          </div>
          {nativeOwner && draftReview && (
            <section className="cloud-draft-review" aria-label={`Draft review for ${draftReview.project.title}`}>
              <div className="cloud-library-heading"><div><span className="cloud-kicker">Customer drafts</span><h4>{draftReview.project.title}</h4></div><button type="button" className="btn ghost-sm" onClick={() => setDraftReview(null)}>Close review</button></div>
              {draftReview.drafts.length === 0 ? <p>No customer drafts for this project.</p> : draftReview.drafts.map(draft => <div className="cloud-history-row" key={draft.id}><div><strong>{draft.customer?.displayName || 'Customer'} · revision {draft.revision}</strong><span>@{draft.customer?.username || 'customer'} · based on assigned project</span></div><div className="cloud-project-actions"><button type="button" className="btn ghost-sm" onClick={() => run(`open-draft-${draft.id}`, () => library.openProject(draft))}>Open draft</button><button type="button" className="btn primary ghost-sm" disabled={busy === `promote-${draft.id}`} onClick={() => promoteDraft(draft)}>Apply to main as new revision</button></div></div>)}
            </section>
          )}
          {notice && <p className="cloud-library-notice" role="status">{notice}</p>}
          <section className="project-library-management" aria-label="Manage the online library">
            {/* Signed-in work saves online on its own; this row is only for
                saving the open project before its first edit. */}
            {library.session.role !== 'customer' && !library.activeRemoteProject && <div className="cloud-create-row">
              <label htmlFor="cloud-new-project-title">Save this artwork online</label>
              <input
                id="cloud-new-project-title"
                className="pm-input"
                aria-label="Online project title"
                value={newTitle}
                onChange={event => setNewTitle(event.target.value)}
                placeholder="Artwork title"
                maxLength={160}
              />
              <button type="button" className="btn primary" disabled={busy === 'create'} onClick={create}>Create online project</button>
            </div>}

            {library.session.role !== 'customer' && library.browserProjects.length > 0 && (
              <button type="button" className="btn cloud-claim-browser" disabled={busy === 'claim'} onClick={claimBrowserProjects}>Bring browser projects online</button>
            )}
            {library.session.role !== 'customer' && <details className="cloud-library-fold" data-testid="cloud-library-backups">
              <summary>Backups and import</summary>
              <div className="cloud-library-tools">
                <button type="button" className="btn ghost-sm" onClick={() => projectImportRef.current?.click()}>Import project</button>
                <button type="button" className="btn ghost-sm" onClick={library.exportMaster}>Download master backup</button>
                <button type="button" className="btn ghost-sm" onClick={() => masterRestoreRef.current?.click()}>Restore master backup</button>
              </div>
            </details>}
            {/* The file pickers stay outside the fold so a closed fold can still receive a chosen file. */}
            <input ref={projectImportRef} data-testid="cloud-project-import" type="file" accept=".lw.json,.lwproj.json,.json" hidden onChange={importIndividual} />
            <input ref={masterRestoreRef} data-testid="cloud-master-restore" type="file" accept=".lw-library.json,.json" hidden onChange={restoreMaster} />

            <AccountAccessPanel googleOutcome={googleOutcome} methods={methods} methodsError={methodsError}
              retryMethods={retryMethods} part="admin" />
          </section>
        </>
      )}

      {library.session.status === 'authenticated' && historyProject && (
        <ProjectHistoryDialog
          project={historyProject}
          revisions={history}
          loading={historyLoading}
          onClose={() => setHistoryProject(null)}
          onRestore={library.session.role !== 'customer' || historyProject.draftOfProjectId ? restoreRevision : null}
        />
      )}

      {nativeOwner && deleteTarget && (
        <CloudLibraryDialogPortal
          dialogRef={deleteDialogRef}
          initialFocusRef={deleteCancelRef}
          onClose={() => {
            setDeleteTarget(null);
            setDeleteConfirmation('');
          }}
        >
          <div className="cloud-library-backdrop">
            <section ref={deleteDialogRef} className="cloud-library-dialog" role="dialog" aria-modal="true" aria-labelledby="cloud-delete-title">
            <span className="cloud-kicker">Owner-only permanent action</span>
            <h2 id="cloud-delete-title">Delete {deleteTarget.title} permanently?</h2>
            <p>This removes the archived project and all of its online history. Download a backup first if it may be needed later.</p>
            <label htmlFor="cloud-delete-confirmation">Type <strong>{deleteTarget.title}</strong> to confirm</label>
            <input id="cloud-delete-confirmation" className="pm-input" aria-label="Type project title to confirm" value={deleteConfirmation} onChange={event => setDeleteConfirmation(event.target.value)} />
            <div className="set-actions">
              <button ref={deleteCancelRef} type="button" className="btn" onClick={() => { setDeleteTarget(null); setDeleteConfirmation(''); }}>Cancel</button>
              <button type="button" className="btn danger" disabled={deleteConfirmation !== deleteTarget.title} onClick={confirmDelete}>Delete permanently</button>
            </div>
            </section>
          </div>
        </CloudLibraryDialogPortal>
      )}
    </div>
  );
}
