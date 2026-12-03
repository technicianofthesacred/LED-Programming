import { projectSummary, readProjectSummary } from '../../../../src/lib/projectSummary.js';
import { createLibraryBackup } from './backup.js';
import { createProjectId } from '../../../../src/lib/projectModel.js';
import {
  SHARE_ACTIVE_LIMIT,
  SHARE_LIFETIME_MS,
  SHARE_REDEEM_LIMIT,
  SHARE_REDEEM_WINDOW_MS,
  copyDocumentForShare,
  hashShareToken,
  newShareToken,
  publicShare,
} from './projectShares.js';
import {
  ACCOUNT_CARD_LIMIT,
  accountKeyOf,
  validateAccountCardId,
} from './accountCards.js';
import {
  DEFAULT_MAX_BACKUP_BYTES,
  boundCardIdOf,
  boundCardRevisionOf,
  validateBaseRevision,
  validateMasterBackup,
  validatePortableProject,
  restoredProjectTitle,
  validateProjectTitle,
  validateWorkspaceAsset,
} from './validation.js';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export class LibraryStoreError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'LibraryStoreError';
    this.code = code;
    this.status = status;
  }
}

function clone(value) {
  return structuredClone(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function contentDetails(value) {
  const text = canonicalJson(value);
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return { hash, bytes: bytes.byteLength };
}

function editor(actor) {
  return typeof actor?.email === 'string' ? actor.email : 'unknown';
}

function publicMetadata(record, { redactAudit = false } = {}) {
  const head = record.revisions?.find(item => item.revision === record.revision)?.document;
  const metadata = {
    id: record.id,
    embeddedProjectId: record.embeddedProjectId,
    title: record.title,
    archived: record.archived,
    revision: record.revision,
    hash: record.hash,
    bytes: record.bytes,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    boundCardId: boundCardIdOf(head),
    boundCardRevision: boundCardRevisionOf(head),
    summary: head ? readProjectSummary(projectSummary(head)) : null,
  };
  if (!redactAudit) {
    metadata.createdBy = record.createdBy;
    metadata.lastEditor = record.lastEditor;
  }
  if (record.draftOfProjectId) {
    metadata.draftOfProjectId = record.draftOfProjectId;
    metadata.draftOwnerAccountId = record.draftOwnerAccountId;
    metadata.officialTitle = record.officialTitle;
  }
  return metadata;
}

function publicRevision(revision, { redactAudit = false } = {}) {
  const result = {
    revision: revision.revision,
    archived: revision.archived,
    hash: revision.hash,
    bytes: revision.bytes,
    createdAt: revision.createdAt,
  };
  if (!redactAudit) result.editor = revision.editor;
  return result;
}

export function createMemoryLibraryStore(seed = {}) {
  const projects = new Map();
  const assets = new Map();
  const assignments = new Map();
  const accountCards = new Map();
  const shares = new Map();
  const shareRedeems = new Map();
  const usedIdempotencyKeys = new Set(seed.idempotencyKeys || []);
  let mutationTail = Promise.resolve();
  const maxBytes = seed.maxBytes || DEFAULT_MAX_BYTES;
  const now = typeof seed.now === 'function' ? seed.now : () => new Date().toISOString();

  function timestamp() {
    const value = now();
    return typeof value === 'string' ? value : new Date(value).toISOString();
  }

  function requireProject(id) {
    const record = projects.get(id);
    if (!record) throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    return record;
  }

  function assignmentKey(customerId, projectId) {
    return `${customerId}\u0000${projectId}`;
  }

  function role(identity) {
    return identity?.role;
  }

  function requireSharedRole(identity) {
    if (role(identity) !== 'owner' && role(identity) !== 'worker') {
      throw new LibraryStoreError('forbidden', 'This library operation is not allowed.', 403);
    }
  }

  function requireOwner(identity, { native = false } = {}) {
    if (role(identity) !== 'owner' || (native && typeof identity?.accountId !== 'string')) {
      throw new LibraryStoreError('forbidden', 'Only a native owner may perform this operation.', 403);
    }
  }

  function customerCanRead(record, identity) {
    return role(identity) === 'customer'
      && record.draftOwnerAccountId === identity.accountId
      && assignments.has(assignmentKey(identity.accountId, record.draftOfProjectId));
  }

  function requireVisibleProject(id, identity, capability = 'read') {
    const record = requireProject(id);
    if (record.hidden) throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    if (!record.draftOfProjectId) {
      if (role(identity) === 'owner' || role(identity) === 'worker') return record;
      throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    }
    if (role(identity) === 'owner' && (capability === 'read' || capability === 'history' || capability === 'delete')) {
      return record;
    }
    if (customerCanRead(record, identity)
      && (capability === 'read' || capability === 'history' || capability === 'update')) {
      return record;
    }
    if (role(identity) === 'owner' || customerCanRead(record, identity)) {
      throw new LibraryStoreError('forbidden', 'This project operation is not allowed.', 403);
    }
    throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
  }

  function requireUnusedKey(idempotencyKey) {
    if (typeof idempotencyKey !== 'string' || !idempotencyKey) {
      throw new LibraryStoreError('invalid_request', 'An idempotency key is required.', 400);
    }
    if (usedIdempotencyKeys.has(idempotencyKey)) {
      throw new LibraryStoreError('idempotency_conflict', 'The idempotency key was already accepted.', 409);
    }
  }

  function acceptKey(idempotencyKey) {
    usedIdempotencyKeys.add(idempotencyKey);
  }

  function requireHead(record, baseRevision) {
    validateBaseRevision(baseRevision);
    if (record.revision !== baseRevision) {
      throw new LibraryStoreError('revision_conflict', 'The project changed since it was opened.', 409);
    }
  }

  function uniqueRestoredTitle(title) {
    const occupied = new Set([...projects.values()].map(record => record.title.toLocaleLowerCase()));
    if (!occupied.has(title.toLocaleLowerCase())) return title;
    let index = 1;
    while (true) {
      const suffix = index === 1 ? ' (restored)' : ` (restored ${index})`;
      const candidate = `${title.slice(0, Math.max(1, 160 - suffix.length))}${suffix}`;
      if (!occupied.has(candidate.toLocaleLowerCase())) return candidate;
      index += 1;
    }
  }

  function serializeMutation(operation) {
    const result = mutationTail.then(operation, operation);
    mutationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  async function makeRevision(revision, document, actor, {
    createdAt = timestamp(),
    archived = false,
  } = {}) {
    const normalized = validatePortableProject(document, { maxBytes });
    const details = await contentDetails(normalized);
    return {
      revision,
      archived,
      document: normalized,
      ...details,
      createdAt,
      editor: editor(actor),
    };
  }

  async function listProjects({ state = 'active', identity } = {}) {
    const archived = state === 'archived';
    return [...projects.values()]
      .filter(record => {
        if (record.archived !== archived || record.hidden) return false;
        if (role(identity) === 'customer') return customerCanRead(record, identity);
        if (role(identity) === 'owner' || role(identity) === 'worker') return !record.draftOfProjectId;
        return false;
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .map(record => publicMetadata(record, { redactAudit: role(identity) === 'customer' }));
  }

  async function createProject({ title, project, actor, idempotencyKey }) {
    requireSharedRole(actor);
    requireUnusedKey(idempotencyKey);
    const cleanTitle = validateProjectTitle(title);
    const document = validatePortableProject(project, { maxBytes });
    const id = crypto.randomUUID();
    const createdAt = timestamp();
    const revision = await makeRevision(1, document, actor, { createdAt });
    const record = {
      id,
      embeddedProjectId: revision.document.id,
      title: cleanTitle,
      archived: false,
      revision: 1,
      hash: revision.hash,
      bytes: revision.bytes,
      createdAt,
      updatedAt: createdAt,
      createdBy: editor(actor),
      lastEditor: editor(actor),
      revisions: [revision],
    };
    projects.set(id, record);
    acceptKey(idempotencyKey);
    return publicMetadata(record);
  }

  async function readProject({ id, identity }) {
    const record = requireVisibleProject(id, identity);
    const head = record.revisions.find(item => item.revision === record.revision);
    return {
      ...publicMetadata(record, { redactAudit: role(identity) === 'customer' }),
      document: clone(head.document),
    };
  }

  async function updateProject({ id, title, project, baseRevision, actor, idempotencyKey }) {
    requireUnusedKey(idempotencyKey);
    const record = requireVisibleProject(id, actor, 'update');
    requireHead(record, baseRevision);
    const cleanTitle = title === undefined ? record.title : validateProjectTitle(title);
    const document = validatePortableProject(project, { maxBytes });
    if (document.id !== record.embeddedProjectId) {
      throw new LibraryStoreError('invalid_project', 'An update cannot change the embedded project identity.', 400);
    }
    const nextRevision = record.revision + 1;
    const revision = await makeRevision(nextRevision, document, actor, { archived: record.archived });
    record.revisions.push(revision);
    record.title = cleanTitle;
    record.revision = nextRevision;
    record.hash = revision.hash;
    record.bytes = revision.bytes;
    record.updatedAt = revision.createdAt;
    record.lastEditor = editor(actor);
    acceptKey(idempotencyKey);
    return publicMetadata(record, { redactAudit: role(actor) === 'customer' });
  }

  async function duplicateProject({ id, title, actor, idempotencyKey }) {
    requireSharedRole(actor);
    requireUnusedKey(idempotencyKey);
    const source = requireVisibleProject(id, actor);
    if (source.draftOfProjectId) {
      throw new LibraryStoreError('forbidden', 'Customer drafts cannot be duplicated.', 403);
    }
    const cleanTitle = validateProjectTitle(title || `${source.title} Copy`);
    const head = source.revisions.find(item => item.revision === source.revision);
    const document = clone(head.document);
    document.id = `lwproj-${crypto.randomUUID()}`;
    document.name = cleanTitle;
    delete document.cardBinding; // a copy is not on the card yet
    const remoteId = crypto.randomUUID();
    const createdAt = timestamp();
    const revision = await makeRevision(1, document, actor, { createdAt });
    const record = {
      id: remoteId,
      embeddedProjectId: revision.document.id,
      title: cleanTitle,
      archived: false,
      revision: 1,
      hash: revision.hash,
      bytes: revision.bytes,
      createdAt,
      updatedAt: createdAt,
      createdBy: editor(actor),
      lastEditor: editor(actor),
      revisions: [revision],
    };
    projects.set(remoteId, record);
    acceptKey(idempotencyKey);
    return publicMetadata(record);
  }

  async function setArchived({ id, archived, baseRevision, actor, idempotencyKey }) {
    requireSharedRole(actor);
    requireUnusedKey(idempotencyKey);
    const record = requireVisibleProject(id, actor, 'update');
    requireHead(record, baseRevision);
    const nextArchived = archived === true;
    const head = record.revisions.find(item => item.revision === record.revision);
    const revision = await makeRevision(record.revision + 1, head.document, actor, {
      archived: nextArchived,
    });
    record.revisions.push(revision);
    record.archived = nextArchived;
    record.revision = revision.revision;
    record.hash = revision.hash;
    record.bytes = revision.bytes;
    record.updatedAt = revision.createdAt;
    record.lastEditor = editor(actor);
    acceptKey(idempotencyKey);
    return publicMetadata(record);
  }

  async function deleteProject({ id, baseRevision, actor, idempotencyKey }) {
    requireOwner(actor);
    requireUnusedKey(idempotencyKey);
    const record = requireVisibleProject(id, actor, 'delete');
    requireHead(record, baseRevision);
    if (record.draftOfProjectId) {
      assignments.delete(assignmentKey(record.draftOwnerAccountId, record.draftOfProjectId));
      projects.delete(id);
    } else {
      const kept = new Set();
      for (const draft of [...projects.values()]) {
        if (draft.draftOfProjectId !== id) continue;
        if (draft.shareId) kept.add(draft.draftOwnerAccountId);
        else projects.delete(draft.id);
      }
      for (const key of [...assignments.keys()]) {
        if (key.endsWith(`\u0000${id}`) && !kept.has(key.split('\u0000')[0])) assignments.delete(key);
      }
      for (const share of [...shares.values()]) {
        if (share.projectId === id) shares.delete(share.id);
      }
      // Copies made from a share link belong to their owners. The original stays hidden.
      if (kept.size) record.hidden = true;
      else projects.delete(id);
    }
    acceptKey(idempotencyKey);
    return { deleted: true };
  }

  async function listRevisions({ id, identity }) {
    return requireVisibleProject(id, identity, 'history').revisions
      .slice()
      .sort((left, right) => right.revision - left.revision)
      .map(revision => publicRevision(revision, { redactAudit: role(identity) === 'customer' }));
  }

  async function restoreRevision({ id, revision, baseRevision, actor, idempotencyKey }) {
    requireUnusedKey(idempotencyKey);
    const record = requireVisibleProject(id, actor, 'update');
    requireHead(record, baseRevision);
    const source = record.revisions.find(item => item.revision === revision);
    if (!source) throw new LibraryStoreError('revision_not_found', 'The requested revision was not found.', 404);
    const next = await makeRevision(record.revision + 1, source.document, actor, {
      archived: record.archived,
    });
    record.revisions.push(next);
    record.title = restoredProjectTitle(source.document, record.title);
    record.revision = next.revision;
    record.hash = next.hash;
    record.bytes = next.bytes;
    record.updatedAt = next.createdAt;
    record.lastEditor = editor(actor);
    acceptKey(idempotencyKey);
    return publicMetadata(record, { redactAudit: role(actor) === 'customer' });
  }

  async function readAsset({ kind, identity }) {
    requireSharedRole(identity);
    const record = assets.get(kind);
    if (!record) throw new LibraryStoreError('not_found', 'The requested workspace asset was not found.', 404);
    const head = record.revisions.find(item => item.revision === record.revision);
    return {
      kind,
      revision: record.revision,
      hash: head.hash,
      bytes: head.bytes,
      updatedAt: head.createdAt,
      lastEditor: head.editor,
      value: clone(head.value),
    };
  }

  async function writeAsset({ kind, value, baseRevision, actor, idempotencyKey }) {
    requireSharedRole(actor);
    requireUnusedKey(idempotencyKey);
    validateBaseRevision(baseRevision);
    const normalized = validateWorkspaceAsset(kind, value, { maxBytes });
    const record = assets.get(kind);
    const currentRevision = record?.revision || 0;
    if (baseRevision !== currentRevision) {
      throw new LibraryStoreError('revision_conflict', 'The workspace asset changed since it was opened.', 409);
    }
    const details = await contentDetails(normalized);
    const next = {
      revision: currentRevision + 1,
      value: normalized,
      ...details,
      createdAt: timestamp(),
      editor: editor(actor),
    };
    if (record) {
      record.revision = next.revision;
      record.revisions.push(next);
    } else {
      assets.set(kind, { kind, revision: 1, revisions: [next] });
    }
    acceptKey(idempotencyKey);
    return readAsset({ kind, identity: actor });
  }

  async function exportBackup({ exportedAt = timestamp(), identity } = {}) {
    requireSharedRole(identity);
    const backedUpProjects = [...projects.values()].filter(record => !record.draftOfProjectId).map(record => ({
      id: record.id,
      title: record.title,
      archived: record.archived,
      currentRevision: record.revision,
      revisions: record.revisions.map(revision => ({
        revision: revision.revision,
        archived: revision.archived,
        createdAt: revision.createdAt,
        document: clone(revision.document),
      })),
    }));
    const workspaceAssets = [...assets.values()].map(record => ({
      kind: record.kind,
      currentRevision: record.revision,
      revisions: record.revisions.map(revision => ({
        revision: revision.revision,
        createdAt: revision.createdAt,
        value: clone(revision.value),
      })),
    }));
    return createLibraryBackup({ exportedAt, projects: backedUpProjects, workspaceAssets });
  }

  async function importBackup({ backup, actor, idempotencyKey }) {
    requireSharedRole(actor);
    requireUnusedKey(idempotencyKey);
    const normalized = validateMasterBackup(backup, {
      maxBackupBytes: DEFAULT_MAX_BACKUP_BYTES,
      maxEntryBytes: maxBytes,
    });
    const occupiedRemoteIds = new Set(projects.keys());
    const occupiedEmbeddedIds = new Set([...projects.values()].map(record => record.embeddedProjectId));
    const plans = [];

    for (const project of normalized.projects) {
      const remoteCollision = occupiedRemoteIds.has(project.id);
      const sourceHead = project.revisions.find(item => item.revision === project.currentRevision);
      const embeddedCollision = occupiedEmbeddedIds.has(sourceHead.document.id);
      const id = remoteCollision ? crypto.randomUUID() : project.id;
      const embeddedProjectId = embeddedCollision ? `lwproj-${crypto.randomUUID()}` : sourceHead.document.id;
      const title = remoteCollision || embeddedCollision
        ? uniqueRestoredTitle(project.title)
        : validateProjectTitle(project.title);
      const importedRevisions = [];
      for (const sourceRevision of project.revisions.slice().sort((a, b) => a.revision - b.revision)) {
        const document = clone(sourceRevision.document);
        document.id = embeddedProjectId;
        const importedRevision = await makeRevision(
          sourceRevision.revision,
          document,
          actor,
          {
            createdAt: sourceRevision.createdAt || timestamp(),
            archived: sourceRevision.archived,
          },
        );
        importedRevisions.push(importedRevision);
      }
      const head = importedRevisions.find(item => item.revision === project.currentRevision);
      plans.push({
        id,
        embeddedProjectId,
        title,
        archived: project.archived,
        revision: project.currentRevision,
        hash: head.hash,
        bytes: head.bytes,
        createdAt: importedRevisions[0].createdAt,
        updatedAt: head.createdAt,
        createdBy: editor(actor),
        lastEditor: editor(actor),
        revisions: importedRevisions,
      });
      occupiedRemoteIds.add(id);
      occupiedEmbeddedIds.add(embeddedProjectId);
    }

    const assetPlans = [];
    for (const source of normalized.workspaceAssets) {
      const existing = assets.get(source.kind);
      const offset = existing?.revision || 0;
      const revisions = [];
      for (const sourceRevision of source.revisions.slice().sort((a, b) => a.revision - b.revision)) {
        const value = validateWorkspaceAsset(source.kind, sourceRevision.value, { maxBytes });
        revisions.push({
          revision: offset + revisions.length + 1,
          value,
          ...(await contentDetails(value)),
          createdAt: sourceRevision.createdAt || timestamp(),
          editor: editor(actor),
        });
      }
      assetPlans.push({ kind: source.kind, existing, revisions });
    }

    for (const record of plans) projects.set(record.id, record);
    for (const plan of assetPlans) {
      if (plan.existing) {
        plan.existing.revisions.push(...plan.revisions);
        plan.existing.revision = plan.revisions.at(-1).revision;
      } else {
        assets.set(plan.kind, {
          kind: plan.kind,
          revision: plan.revisions.at(-1).revision,
          revisions: plan.revisions,
        });
      }
    }
    acceptKey(idempotencyKey);
    return { projectsCreated: plans.length, assetsCreated: assetPlans.length };
  }

  function requireCustomerAccount(account) {
    if (!account || account.role !== 'customer' || account.status !== 'active') {
      throw new LibraryStoreError('invalid_assignment', 'Assignments require an active customer account.', 400);
    }
    return account;
  }

  function requireAccountReference(account) {
    if (!account || typeof account.id !== 'string' || !account.id) {
      throw new LibraryStoreError('invalid_assignment', 'An existing account is required.', 400);
    }
    return account;
  }

  function draftFor(customerId, officialId) {
    return [...projects.values()].find(record => (
      record.draftOfProjectId === officialId
      && record.draftOwnerAccountId === customerId
    ));
  }

  function publicAssignment(customerId, official, draft) {
    draft.officialTitle = official.title;
    return {
      customerId,
      projectId: official.id,
      draftProjectId: draft.id,
      assignedAt: assignments.get(assignmentKey(customerId, official.id)).createdAt,
      project: publicMetadata(draft),
    };
  }

  async function assignCustomerProject({ targetAccount, projectId, actor, idempotencyKey }) {
    requireOwner(actor, { native: true });
    requireUnusedKey(idempotencyKey);
    const customer = requireCustomerAccount(targetAccount);
    const official = requireProject(projectId);
    if (official.draftOfProjectId) {
      throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    }
    let draft = draftFor(customer.id, official.id);
    const created = !draft;
    if (!draft) {
      const head = official.revisions.find(item => item.revision === official.revision);
      const createdAt = timestamp();
      const revision = await makeRevision(1, head.document, actor, { createdAt });
      draft = {
        id: crypto.randomUUID(),
        embeddedProjectId: revision.document.id,
        title: official.title,
        archived: false,
        revision: 1,
        hash: revision.hash,
        bytes: revision.bytes,
        createdAt,
        updatedAt: createdAt,
        createdBy: editor(actor),
        lastEditor: editor(actor),
        draftOfProjectId: official.id,
        draftOwnerAccountId: customer.id,
        officialTitle: official.title,
        revisions: [revision],
      };
      projects.set(draft.id, draft);
    }
    const key = assignmentKey(customer.id, official.id);
    if (!assignments.has(key)) assignments.set(key, { createdAt: timestamp() });
    acceptKey(idempotencyKey);
    return { assignment: publicAssignment(customer.id, official, draft), created };
  }

  async function unassignCustomerProject({ targetAccount, projectId, actor, idempotencyKey }) {
    requireOwner(actor, { native: true });
    requireUnusedKey(idempotencyKey);
    const customer = requireAccountReference(targetAccount);
    const official = requireProject(projectId);
    if (official.draftOfProjectId) {
      throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    }
    assignments.delete(assignmentKey(customer.id, official.id));
    acceptKey(idempotencyKey);
    return { unassigned: true };
  }

  async function listCustomerAssignments({ targetAccount, identity }) {
    requireOwner(identity, { native: true });
    const customer = requireAccountReference(targetAccount);
    const results = [];
    for (const [key] of assignments) {
      const [customerId, projectId] = key.split('\u0000');
      if (customerId !== customer.id) continue;
      const official = projects.get(projectId);
      const draft = draftFor(customer.id, projectId);
      if (official && draft) results.push(publicAssignment(customer.id, official, draft));
    }
    return results.sort((left, right) => left.projectId.localeCompare(right.projectId));
  }

  async function listProjectDrafts({ officialId, identity }) {
    requireOwner(identity);
    const official = requireProject(officialId);
    if (official.draftOfProjectId) {
      throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    }
    return [...projects.values()]
      .filter(record => record.draftOfProjectId === official.id && !record.shareId)
      .map(record => {
        record.officialTitle = official.title;
        return publicMetadata(record);
      })
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async function promoteDraft({
    draftId,
    officialBaseRevision,
    draftBaseRevision,
    actor,
    idempotencyKey,
  }) {
    requireOwner(actor);
    requireUnusedKey(idempotencyKey);
    const draft = requireProject(draftId);
    if (!draft.draftOfProjectId) {
      throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    }
    if (draft.shareId) {
      throw new LibraryStoreError('forbidden', 'A copy made from a share link never flows back into the original.', 403);
    }
    requireHead(draft, draftBaseRevision);
    const official = requireProject(draft.draftOfProjectId);
    requireHead(official, officialBaseRevision);
    const draftHead = draft.revisions.find(item => item.revision === draft.revision);
    const document = clone(draftHead.document);
    document.id = official.embeddedProjectId;
    document.name = official.title;
    return updateProject({
      id: official.id,
      title: official.title,
      project: document,
      baseRevision: officialBaseRevision,
      actor,
      idempotencyKey,
    });
  }

  function officialForShare(id) {
    const record = requireProject(id);
    if (record.draftOfProjectId) {
      throw new LibraryStoreError('not_found', 'The requested project was not found.', 404);
    }
    return record;
  }

  async function createProjectShare({ id, actor }) {
    requireSharedRole(actor);
    const official = officialForShare(id);
    const token = newShareToken();
    const createdAt = timestamp();
    const activeLinks = [...shares.values()].filter(item => (
      item.projectId === official.id && !item.revokedAt && item.expiresAt > createdAt
    )).length;
    if (activeLinks >= SHARE_ACTIVE_LIMIT) {
      throw new LibraryStoreError('share_limit', 'This project already has 20 active share links. Turn one off first.', 409);
    }
    const share = {
      id: crypto.randomUUID(),
      tokenHash: await hashShareToken(token),
      projectId: official.id,
      revision: official.revision,
      createdBy: editor(actor),
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + SHARE_LIFETIME_MS).toISOString(),
      revokedAt: null,
      redeemCount: 0,
    };
    shares.set(share.id, share);
    return { token, share: publicShare(share, createdAt) };
  }

  async function listProjectShares({ id, identity }) {
    requireSharedRole(identity);
    const official = officialForShare(id);
    const nowIso = timestamp();
    return [...shares.values()]
      .filter(share => share.projectId === official.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map(share => publicShare(share, nowIso));
  }

  async function revokeProjectShare({ id, shareId, identity }) {
    requireSharedRole(identity);
    const official = officialForShare(id);
    const share = shares.get(shareId);
    if (!share || share.projectId !== official.id) {
      throw new LibraryStoreError('not_found', 'The requested share link was not found.', 404);
    }
    const revokedAt = timestamp();
    if (!share.revokedAt) share.revokedAt = revokedAt;
    return publicShare(share, revokedAt);
  }

  function publicShareCopy(record) {
    const copy = publicMetadata(record, { redactAudit: true });
    delete copy.draftOfProjectId;
    delete copy.draftOwnerAccountId;
    delete copy.officialTitle;
    return copy;
  }

  async function redeemProjectShare({ token, identity, actor }) {
    if (role(identity) !== 'customer' || typeof identity.accountId !== 'string') {
      throw new LibraryStoreError('forbidden', 'Sign in with your own Google account to open a shared copy.', 403);
    }
    const nowMs = Date.parse(timestamp());
    const bucket = shareRedeems.get(identity.accountId);
    if (!bucket || bucket.resetsAt <= nowMs) {
      shareRedeems.set(identity.accountId, { count: 1, resetsAt: nowMs + SHARE_REDEEM_WINDOW_MS });
    } else if (bucket.count >= SHARE_REDEEM_LIMIT) {
      throw new LibraryStoreError('rate_limited', 'Too many share link attempts. Try again in a few minutes.', 429);
    } else {
      bucket.count += 1;
    }
    const unavailable = () => new LibraryStoreError('share_unavailable', 'This share link is not available.', 404);
    const tokenHash = await hashShareToken(token);
    const redeemedAt = timestamp();
    const share = [...shares.values()].find(item => item.tokenHash === tokenHash);
    const official = share && projects.get(share.projectId);
    if (!share || share.revokedAt || share.expiresAt <= redeemedAt
      || !official || official.draftOfProjectId) throw unavailable();
    const existing = draftFor(identity.accountId, official.id);
    if (existing) return { project: publicShareCopy(existing), created: false };
    const source = official.revisions.find(item => item.revision === share.revision);
    if (!source) throw unavailable();
    const revision = await makeRevision(
      1,
      copyDocumentForShare(source.document, createProjectId()),
      actor,
      { createdAt: redeemedAt },
    );
    const draft = {
      id: crypto.randomUUID(),
      embeddedProjectId: revision.document.id,
      title: official.title,
      archived: false,
      revision: 1,
      hash: revision.hash,
      bytes: revision.bytes,
      createdAt: redeemedAt,
      updatedAt: redeemedAt,
      createdBy: editor(actor),
      lastEditor: editor(actor),
      draftOfProjectId: official.id,
      draftOwnerAccountId: identity.accountId,
      officialTitle: official.title,
      shareId: share.id,
      revisions: [revision],
    };
    projects.set(draft.id, draft);
    assignments.set(assignmentKey(identity.accountId, official.id), { createdAt: redeemedAt });
    share.redeemCount += 1;
    return { project: publicShareCopy(draft), created: true };
  }

  function requireAccountKey(identity) {
    const key = accountKeyOf(identity);
    if (!key) throw new LibraryStoreError('forbidden', 'This library operation is not allowed.', 403);
    return key;
  }

  function accountCardRows(accountKey) {
    return [...(accountCards.get(accountKey)?.values() || [])]
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.cardId.localeCompare(b.cardId));
  }

  async function listAccountCards({ identity }) {
    return clone(accountCardRows(requireAccountKey(identity)).slice(0, ACCOUNT_CARD_LIMIT));
  }

  async function saveAccountCard({ identity, cardId, card }) {
    const accountKey = requireAccountKey(identity);
    validateAccountCardId(cardId);
    const seenAt = timestamp();
    if (!accountCards.has(accountKey)) accountCards.set(accountKey, new Map());
    const own = accountCards.get(accountKey);
    own.set(cardId, { cardId, ...card, lastSeenAt: seenAt, createdAt: own.get(cardId)?.createdAt || seenAt });
    for (const stale of accountCardRows(accountKey).slice(ACCOUNT_CARD_LIMIT)) own.delete(stale.cardId);
    return own.has(cardId) ? clone(own.get(cardId)) : null;
  }

  async function forgetAccountCard({ identity, cardId }) {
    const accountKey = requireAccountKey(identity);
    validateAccountCardId(cardId);
    accountCards.get(accountKey)?.delete(cardId);
    return { forgotten: true };
  }

  return {
    listProjects,
    createProject: args => serializeMutation(() => createProject(args)),
    readProject,
    updateProject: args => serializeMutation(() => updateProject(args)),
    duplicateProject: args => serializeMutation(() => duplicateProject(args)),
    setArchived: args => serializeMutation(() => setArchived(args)),
    deleteProject: args => serializeMutation(() => deleteProject(args)),
    listRevisions,
    restoreRevision: args => serializeMutation(() => restoreRevision(args)),
    readAsset,
    writeAsset: args => serializeMutation(() => writeAsset(args)),
    exportBackup,
    importBackup: args => serializeMutation(() => importBackup(args)),
    assignCustomerProject: args => serializeMutation(() => assignCustomerProject(args)),
    unassignCustomerProject: args => serializeMutation(() => unassignCustomerProject(args)),
    listCustomerAssignments,
    listProjectDrafts,
    promoteDraft: args => serializeMutation(() => promoteDraft(args)),
    listAccountCards,
    saveAccountCard: args => serializeMutation(() => saveAccountCard(args)),
    forgetAccountCard: args => serializeMutation(() => forgetAccountCard(args)),
    createProjectShare: args => serializeMutation(() => createProjectShare(args)),
    listProjectShares,
    revokeProjectShare: args => serializeMutation(() => revokeProjectShare(args)),
    redeemProjectShare: args => serializeMutation(() => redeemProjectShare(args)),
  };
}
