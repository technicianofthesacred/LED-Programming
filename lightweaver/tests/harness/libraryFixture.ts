// The online project library as the Studio sees it, answered in the page.
// Moved out of cloud-project-library.spec.ts so other specs can sign in an
// owner and hand Studio a stored project without a second copy of this class.
import { type Page, type Route } from '@playwright/test';
import { handleLibraryRequest } from '../../functions/api/library/_shared/router.js';
import { createDefaultProject } from '../../src/lib/projectModel.js';

export type Role = 'owner' | 'worker' | 'customer' | null;
export type PortableProject = ReturnType<typeof createDefaultProject>;

type Revision = {
  revision: number;
  archived: boolean;
  createdAt: string;
  editor: string;
  document: PortableProject;
};

export type StoredProject = {
  id: string;
  title: string;
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  lastEditor: string;
  document: PortableProject;
  revisions: Revision[];
  draftOfProjectId?: string;
  draftOwnerAccountId?: string;
  officialTitle?: string;
};

type StoredAsset = {
  kind: string;
  revision: number;
  value: Record<string, any>;
  revisions: Array<{
    revision: number;
    createdAt: string;
    editor: string;
    value: Record<string, any>;
  }>;
};

export function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  });
}

async function fulfillResponse(route: Route, response: Response) {
  return route.fulfill({
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  });
}

function metadata(project: StoredProject) {
  return {
    id: project.id,
    embeddedProjectId: project.document.id,
    title: project.title,
    archived: project.archived,
    revision: project.revision,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    createdBy: project.createdBy,
    lastEditor: project.lastEditor,
    ...(project.draftOfProjectId ? {
      draftOfProjectId: project.draftOfProjectId,
      draftOwnerAccountId: project.draftOwnerAccountId,
      officialTitle: project.officialTitle,
    } : {}),
  };
}

export function portable(name: string, id = `lwproj-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`) {
  const project = createDefaultProject();
  project.id = id;
  project.name = name;
  return project;
}

export class LibraryFixture {
  role: Role;
  email: string;
  username: string | null;
  accounts = new Map<string, {
    id: string;
    username: string;
    displayName: string;
    role: Exclude<Role, null>;
    status: 'active' | 'disabled';
    mustChangePassword: boolean;
    password: string;
    createdAt: string;
    updatedAt: string;
  }>();
  projects = new Map<string, StoredProject>();
  assignments = new Map<string, Set<string>>();
  assets = new Map<string, StoredAsset>();
  nextId = 1;
  delayNextUpdate = false;
  delayedUpdateStarted: Promise<void> | null = null;
  private signalDelayedUpdateStarted: (() => void) | null = null;
  private delayedUpdateGate: Promise<void> | null = null;
  private releaseDelayedUpdate: (() => void) | null = null;
  forceNextConflict = false;
  projectReadFailures: number[] = [];
  projectListFailures: number[] = [];
  updateFailures: number[] = [];
  updateRequestIds: string[] = [];
  updateCount = 0;
  assetWriteCount = 0;
  // Share links: token -> official project id. A revoked token answers 404.
  shareTokens = new Map<string, string>();
  revokedShares = new Set<string>();
  shareCreates: string[] = [];
  redeemRequests: string[] = [];
  // When set, /api/account/methods offers Google and the Google start signs this customer in.
  googleSignInAs: string | null = null;
  googleStarts: string[] = [];
  assetRequestCount = 0;
  promotionBodies: Array<{ officialBaseRevision: number; draftBaseRevision: number }> = [];
  assetWriteFailures: number[] = [];
  assetReadFailures: number[] = [];
  assetWriteRequestIds: string[] = [];
  acceptedAssetRequests = new Map<string, { kind: string; value: Record<string, any> }>();
  loseNextAssetWriteResponse = false;
  private delayedAssetWriteGate: Promise<void> | null = null;
  private releaseDelayedAssetWrite: (() => void) | null = null;
  delayedAssetWriteStarted: Promise<void> | null = null;
  private signalDelayedAssetWriteStarted: (() => void) | null = null;
  private delayedAssetSuccessGate: Promise<void> | null = null;
  private releaseDelayedAssetSuccess: (() => void) | null = null;
  delayedAssetSuccessStarted: Promise<void> | null = null;
  private signalDelayedAssetSuccessStarted: (() => void) | null = null;
  private heldAssetReadsRemaining = 0;
  private delayedAssetReadGate: Promise<void> | null = null;
  private releaseDelayedAssetReads: (() => void) | null = null;
  delayedAssetReadsStarted: Promise<void> | null = null;
  private signalDelayedAssetReadsStarted: (() => void) | null = null;
  loseNextUpdateResponse = false;
  acceptedUpdateRequestIds = new Set<string>();
  signInNavigations: string[] = [];
  sessionProbeFailures = 0;
  accessRequired = false;
  accessGranted = true;
  delayNextCreate = false;
  delayedCreateStarted: Promise<void> | null = null;
  private signalDelayedCreateStarted: (() => void) | null = null;
  private delayedCreateGate: Promise<void> | null = null;
  private releaseDelayedCreate: (() => void) | null = null;
  delayedReadStarted: Promise<void> | null = null;
  private delayedReadId = '';
  private signalDelayedReadStarted: (() => void) | null = null;
  private delayedReadGate: Promise<void> | null = null;
  private releaseDelayedRead: (() => void) | null = null;

  constructor(role: Role = 'worker', email = role === 'owner' ? 'owner@example.test' : 'worker@example.test') {
    this.role = role;
    this.email = email;
    const initialRole = role || 'worker';
    const username = email.split('@')[0];
    this.username = role ? username : null;
    this.accounts.set(username, {
      id: `account-${username}`,
      username,
      displayName: email,
      role: initialRole,
      status: 'active',
      mustChangePassword: false,
      password: 'temporary-password',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    });
  }

  seed(title: string, options: { archived?: boolean; revisions?: PortableProject[] } = {}) {
    const id = `remote-${this.nextId++}`;
    const documents = options.revisions || [portable(title)];
    const createdAt = '2026-08-01T01:00:00.000Z';
    const revisions = documents.map((document, index) => ({
      revision: index + 1,
      archived: options.archived === true,
      createdAt: `2026-08-01T0${index + 1}:00:00.000Z`,
      editor: this.email,
      document: structuredClone(document),
    }));
    const document = structuredClone(documents.at(-1)!);
    const project: StoredProject = {
      id,
      title,
      archived: options.archived === true,
      revision: revisions.length,
      createdAt,
      updatedAt: revisions.at(-1)!.createdAt,
      createdBy: this.email,
      lastEditor: this.email,
      document,
      revisions,
    };
    this.projects.set(id, project);
    return project;
  }

  addAccount(username: string, role: 'owner' | 'worker' | 'customer', options: { displayName?: string; status?: 'active' | 'disabled'; password?: string; mustChangePassword?: boolean } = {}) {
    const account = {
      id: `account-${username}`,
      username,
      displayName: options.displayName || `${username} display`,
      role,
      status: options.status || 'active',
      mustChangePassword: options.mustChangePassword ?? true,
      password: options.password || 'temporary-password',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    } as const;
    this.accounts.set(username, { ...account });
    return this.accounts.get(username)!;
  }

  assignCustomer(username: string, official: StoredProject) {
    const customer = this.accounts.get(username)!;
    const draft = this.seed(official.title, { revisions: [structuredClone(official.document)] });
    draft.draftOfProjectId = official.id;
    draft.draftOwnerAccountId = customer.id;
    draft.officialTitle = official.title;
    const assigned = this.assignments.get(customer.id) || new Set<string>();
    assigned.add(official.id);
    this.assignments.set(customer.id, assigned);
    return draft;
  }

  seedAsset(kind: string, value: Record<string, any>) {
    const current = this.assets.get(kind);
    const revision = (current?.revision || 0) + 1;
    const stored = {
      kind,
      revision,
      value: structuredClone(value),
      revisions: [
        ...(current?.revisions || []),
        {
          revision,
          createdAt: `2026-08-01T${String(revision).padStart(2, '0')}:15:00.000Z`,
          editor: 'other-worker@example.test',
          value: structuredClone(value),
        },
      ],
    };
    this.assets.set(kind, stored);
    return stored;
  }

  assetResponse(asset: StoredAsset) {
    const head = asset.revisions.at(-1)!;
    return {
      kind: asset.kind,
      revision: asset.revision,
      hash: `fixture-${asset.kind}-${asset.revision}`,
      bytes: JSON.stringify(asset.value).length,
      updatedAt: head.createdAt,
      lastEditor: head.editor,
      value: structuredClone(asset.value),
    };
  }

  holdNextAssetWrite() {
    this.delayedAssetWriteStarted = new Promise(resolve => { this.signalDelayedAssetWriteStarted = resolve; });
    this.delayedAssetWriteGate = new Promise<void>(resolve => { this.releaseDelayedAssetWrite = resolve; });
  }

  releaseAssetWrite() {
    this.releaseDelayedAssetWrite?.();
    this.releaseDelayedAssetWrite = null;
  }

  holdNextAssetSuccessResponse() {
    this.delayedAssetSuccessStarted = new Promise(resolve => { this.signalDelayedAssetSuccessStarted = resolve; });
    this.delayedAssetSuccessGate = new Promise<void>(resolve => { this.releaseDelayedAssetSuccess = resolve; });
  }

  releaseAssetSuccessResponse() {
    this.releaseDelayedAssetSuccess?.();
    this.releaseDelayedAssetSuccess = null;
  }

  holdNextAssetLoad() {
    this.heldAssetReadsRemaining = 2;
    this.delayedAssetReadsStarted = new Promise(resolve => { this.signalDelayedAssetReadsStarted = resolve; });
    this.delayedAssetReadGate = new Promise<void>(resolve => { this.releaseDelayedAssetReads = resolve; });
  }

  releaseAssetReads() {
    this.releaseDelayedAssetReads?.();
    this.releaseDelayedAssetReads = null;
  }

  holdNextUpdate() {
    this.delayNextUpdate = true;
    this.delayedUpdateStarted = new Promise(resolve => { this.signalDelayedUpdateStarted = resolve; });
    this.delayedUpdateGate = new Promise<void>(resolve => { this.releaseDelayedUpdate = resolve; });
  }

  releaseUpdate() {
    this.releaseDelayedUpdate?.();
    this.releaseDelayedUpdate = null;
  }

  holdNextCreate() {
    this.delayNextCreate = true;
    this.delayedCreateStarted = new Promise(resolve => { this.signalDelayedCreateStarted = resolve; });
    this.delayedCreateGate = new Promise<void>(resolve => { this.releaseDelayedCreate = resolve; });
  }

  releaseCreate() {
    this.releaseDelayedCreate?.();
    this.releaseDelayedCreate = null;
  }

  holdRead(id: string) {
    this.delayedReadId = id;
    this.delayedReadStarted = new Promise(resolve => { this.signalDelayedReadStarted = resolve; });
    this.delayedReadGate = new Promise<void>(resolve => { this.releaseDelayedRead = resolve; });
  }

  releaseRead() {
    this.releaseDelayedRead?.();
    this.releaseDelayedRead = null;
  }

  requireAccessSignIn() {
    this.accessRequired = true;
    this.accessGranted = false;
  }

  async install(page: Page) {
    await page.route('**/api/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/account/')) {
        const accountPath = url.pathname.slice('/api/account/'.length);
        const method = request.method();
        if (accountPath === 'session' && method === 'GET') {
          const account = this.username ? this.accounts.get(this.username) : null;
          if (!account || account.status !== 'active') {
            await json(route, { error: { code: 'unauthenticated', message: 'Authentication is required.' } }, 401);
            return;
          }
          await json(route, { session: {
            username: account.username,
            displayName: account.displayName,
            role: account.role,
            mustChangePassword: account.mustChangePassword,
          } });
          return;
        }
        if (accountPath === 'methods' && method === 'GET' && this.googleSignInAs) {
          await json(route, { enabled: true, google: true, email: false });
          return;
        }
        if (accountPath === 'google/start' && method === 'GET' && this.googleSignInAs) {
          this.googleStarts.push(url.search);
          const guest = this.accounts.get(this.googleSignInAs)!;
          this.username = guest.username;
          this.role = guest.role;
          this.email = guest.displayName;
          await route.fulfill({ status: 302, headers: { location: '/?lwSignIn=success', 'cache-control': 'no-store' } });
          return;
        }
        if (accountPath === 'login' && method === 'POST') {
          const body = request.postDataJSON();
          const account = this.accounts.get(String(body.username || '').toLowerCase());
          if (!account || account.status !== 'active' || account.password !== body.password) {
            await json(route, { error: { code: 'invalid_credentials', message: 'Invalid username or password.' } }, 401);
            return;
          }
          this.username = account.username;
          this.role = account.role;
          this.email = account.displayName;
          await json(route, { session: {
            username: account.username,
            displayName: account.displayName,
            role: account.role,
            mustChangePassword: account.mustChangePassword,
          } });
          return;
        }
        if (accountPath === 'password' && method === 'POST') {
          const account = this.username ? this.accounts.get(this.username) : null;
          if (!account) {
            await json(route, { error: { code: 'unauthenticated', message: 'Authentication is required.' } }, 401);
            return;
          }
          account.password = request.postDataJSON().password;
          account.mustChangePassword = false;
          await json(route, { session: {
            username: account.username,
            displayName: account.displayName,
            role: account.role,
            mustChangePassword: false,
          } });
          return;
        }
        if (accountPath === 'logout' && method === 'POST') {
          this.username = null;
          this.role = null;
          await json(route, { loggedOut: true });
          return;
        }
        await json(route, { error: { code: 'not_found', message: 'Account route not found.' } }, 404);
        return;
      }
      const segments = url.pathname.slice('/api/library/'.length).split('/').filter(Boolean);
      const method = request.method();
      if (segments[0] === 'assets' && segments.length === 2) this.assetRequestCount += 1;

      if (segments[0] === 'login' && method === 'GET' && request.isNavigationRequest()) {
        const returnTo = url.searchParams.get('returnTo') || '/';
        this.signInNavigations.push(returnTo);
        this.accessGranted = true;
        if (!this.username) this.role = 'worker';
        const response = await handleLibraryRequest({
          request: new Request(request.url()),
          identity: { email: this.email, role: this.role || 'worker', subject: 'fixture-access-subject' },
          store: null,
        });
        await fulfillResponse(route, response);
        return;
      }

      if (this.accessRequired && !this.accessGranted) {
        await route.fulfill({
          status: 302,
          headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/lightweaver' },
          body: '',
        });
        return;
      }

      const currentAccount = this.username ? this.accounts.get(this.username) : null;
      if (currentAccount?.mustChangePassword && segments[0] !== 'session') {
        await json(route, {
          error: {
            code: 'password_change_required',
            message: 'Change the temporary password before using the library.',
          },
        }, 403);
        return;
      }

      if (segments[0] === 'projects' && segments[2] === 'share' && segments.length === 3 && method === 'POST') {
        const official = this.projects.get(segments[1]);
        if (!official || official.draftOfProjectId) {
          await json(route, { error: { code: 'not_found', message: 'Project not found.' } }, 404);
          return;
        }
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Only owners and workers may share projects.' } }, 403);
          return;
        }
        const token = `${this.shareTokens.size}`.padStart(43, 'S');
        this.shareTokens.set(token, official.id);
        this.shareCreates.push(official.id);
        await json(route, {
          share: {
            id: `share-${this.shareTokens.size}`,
            projectId: official.id,
            revision: official.revision,
            createdBy: this.email,
            createdAt: '2026-12-02T00:00:00.000Z',
            expiresAt: '2027-01-01T00:00:00.000Z',
            revokedAt: null,
            redeemCount: 0,
            status: 'active',
          },
          url: `${url.origin}/?share=${token}`,
        }, 201);
        return;
      }
      if (segments[0] === 'projects' && segments[2] === 'shares' && segments.length === 4 && method === 'DELETE') {
        const token = [...this.shareTokens.keys()].find((_, index) => `share-${index + 1}` === segments[3]);
        if (token) this.revokedShares.add(token);
        await json(route, { share: {
          id: segments[3], projectId: segments[1], revision: 1, createdBy: this.email,
          createdAt: '2026-12-02T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: '2026-12-02T01:00:00.000Z', redeemCount: 0, status: 'revoked',
        } });
        return;
      }
      if (segments[0] === 'shares' && segments[2] === 'redeem' && segments.length === 3 && method === 'POST') {
        const redeemer = this.username ? this.accounts.get(this.username) : null;
        if (!redeemer) {
          await json(route, { error: { code: 'unauthenticated', message: 'Authentication is required.' } }, 401);
          return;
        }
        this.redeemRequests.push(segments[1]);
        const officialId = this.shareTokens.get(segments[1]);
        if (redeemer.role !== 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Sign in with your own Google account to open a shared copy.' } }, 403);
          return;
        }
        if (!officialId || this.revokedShares.has(segments[1])) {
          await json(route, { error: { code: 'share_unavailable', message: 'This share link is not available.' } }, 404);
          return;
        }
        const official = this.projects.get(officialId)!;
        let copy = [...this.projects.values()].find(project => project.draftOfProjectId === officialId && project.draftOwnerAccountId === redeemer.id);
        const created = !copy;
        if (!copy) {
          copy = this.assignCustomer(redeemer.username, official);
          copy.document = { ...structuredClone(official.document), id: `lwproj-copy-${copy.id}` };
          copy.revisions[0].document = structuredClone(copy.document);
          delete (copy.document as { cardBinding?: unknown }).cardBinding;
        }
        const { draftOfProjectId, draftOwnerAccountId, officialTitle, createdBy, lastEditor, ...visible } = metadata(copy);
        await json(route, { project: visible }, created ? 201 : 200);
        return;
      }

      const publicAccount = (account: NonNullable<ReturnType<typeof this.accounts.get>>) => ({
        id: account.id,
        username: account.username,
        displayName: account.displayName,
        role: account.role,
        status: account.status,
        mustChangePassword: account.mustChangePassword,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      });

      if (segments[0] === 'accounts') {
        if (segments[1] === 'bootstrap' && method === 'POST' && this.role === 'owner' && !this.username) {
          const body = request.postDataJSON();
          const created = {
            id: `account-${body.username}`,
            username: body.username,
            displayName: body.displayName,
            role: 'owner' as const,
            status: 'active' as const,
            mustChangePassword: true,
            password: body.temporaryPassword,
            createdAt: '2026-08-01T00:00:00.000Z',
            updatedAt: '2026-08-01T00:00:00.000Z',
          };
          this.accounts.set(created.username, created);
          await json(route, { account: publicAccount(created) }, 201);
          return;
        }
        const actor = this.username ? this.accounts.get(this.username) : null;
        if (!actor) {
          await json(route, { error: { code: 'unauthenticated', message: 'Authentication is required.' } }, 401);
          return;
        }
        if (actor.role !== 'owner') {
          await json(route, { error: { code: 'forbidden', message: 'Only a native owner may manage accounts.' } }, 403);
          return;
        }
        if (segments.length === 1 && method === 'GET') {
          await json(route, { accounts: [...this.accounts.values()].map(publicAccount) });
          return;
        }
        if (segments.length === 1 && method === 'POST') {
          const body = request.postDataJSON();
          const created = {
            id: `account-${body.username}`,
            username: body.username,
            displayName: body.displayName,
            role: body.role as 'worker' | 'customer',
            status: 'active' as const,
            mustChangePassword: true,
            password: body.temporaryPassword,
            createdAt: '2026-08-01T00:00:00.000Z',
            updatedAt: '2026-08-01T00:00:00.000Z',
          };
          this.accounts.set(created.username, created);
          await json(route, { account: publicAccount(created) }, 201);
          return;
        }
        const target = [...this.accounts.values()].find(account => account.id === segments[1]);
        if (!target) {
          await json(route, { error: { code: 'account_not_found', message: 'Account not found.' } }, 404);
          return;
        }
        if (segments[2] === 'assignments' && segments.length === 3 && method === 'GET') {
          const projectIds = this.assignments.get(target.id) || new Set();
          await json(route, { assignments: [...projectIds].map(projectId => {
            const official = this.projects.get(projectId)!;
            const draft = [...this.projects.values()].find(project => project.draftOfProjectId === projectId && project.draftOwnerAccountId === target.id)!;
            return { customerId: target.id, projectId, draftProjectId: draft.id, assignedAt: '2026-08-01T00:00:00.000Z', project: metadata(draft), official };
          }) });
          return;
        }
        if (segments[2] === 'assignments' && segments.length === 3 && method === 'POST') {
          const official = this.projects.get(request.postDataJSON().projectId);
          if (!official || target.role !== 'customer' || target.status !== 'active') {
            await json(route, { error: { code: 'invalid_assignment', message: 'Assignments require an active customer and official project.' } }, 400);
            return;
          }
          let draft = [...this.projects.values()].find(project => project.draftOfProjectId === official.id && project.draftOwnerAccountId === target.id);
          if (!draft) draft = this.assignCustomer(target.username, official);
          const assignment = { customerId: target.id, projectId: official.id, draftProjectId: draft.id, assignedAt: '2026-08-01T00:00:00.000Z', project: metadata(draft) };
          await json(route, { assignment }, 201);
          return;
        }
        if (segments[2] === 'assignments' && segments.length === 4 && method === 'DELETE') {
          this.assignments.get(target.id)?.delete(segments[3]);
          await json(route, { unassigned: true });
          return;
        }
        if (segments.length === 3 && method === 'POST') {
          const body = request.postDataJSON();
          if (segments[2] === 'reset') {
            if (target.id === actor.id) {
              await json(route, { error: { code: 'use_change_password', message: 'Use Change Password for your own account.' } }, 409);
              return;
            }
            target.password = body.temporaryPassword;
            target.mustChangePassword = true;
            if (this.username === target.username) {
              this.username = null;
              this.role = null;
            }
          } else if (segments[2] === 'status') {
            if (target.username === actor.username && body.status === 'disabled') {
              await json(route, { error: { code: 'last_owner_required', message: 'At least one active owner is required.' } }, 409);
              return;
            }
            target.status = body.status;
          } else if (segments[2] === 'role') {
            if (target.username === actor.username && body.role !== 'owner') {
              await json(route, { error: { code: 'last_owner_required', message: 'At least one active owner is required.' } }, 409);
              return;
            }
            target.role = body.role;
          }
          await json(route, { account: publicAccount(target) });
          return;
        }
      }

      if (segments[0] === 'session' && method === 'GET' && this.sessionProbeFailures > 0) {
        this.sessionProbeFailures -= 1;
        await route.abort('failed');
        return;
      }

      if (!this.role) {
        await json(route, { error: { code: 'unauthenticated', message: 'Authentication is required.', requestId: 'fixture-401' } }, 401);
        return;
      }
      if (segments[0] === 'session' && method === 'GET') {
        const account = this.username ? this.accounts.get(this.username) : null;
        await json(route, { session: account ? {
          username: account.username,
          displayName: account.displayName,
          role: account.role,
          mustChangePassword: account.mustChangePassword,
        } : { email: this.email, role: this.role } });
        return;
      }
      if (segments[0] === 'assets' && segments.length === 2) {
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Customers cannot access workspace assets.' } }, 403);
          return;
        }
        const kind = segments[1];
        if (method === 'GET') {
          const failure = this.assetReadFailures.shift();
          if (failure) {
            await json(route, { error: { code: `fixture_asset_read_${failure}`, message: `Fixture asset read failure ${failure}.`, requestId: `fixture-asset-read-${failure}` } }, failure);
            return;
          }
          const asset = this.assets.get(kind);
          if (this.heldAssetReadsRemaining > 0) {
            this.heldAssetReadsRemaining -= 1;
            if (this.heldAssetReadsRemaining === 0) this.signalDelayedAssetReadsStarted?.();
            await this.delayedAssetReadGate;
          }
          if (!asset) {
            await json(route, { error: { code: 'not_found', message: 'Workspace asset not found.', requestId: 'fixture-asset-404' } }, 404);
            return;
          }
          await json(route, { asset: this.assetResponse(asset) });
          return;
        }
        if (method === 'PUT') {
          this.assetWriteCount += 1;
          const requestId = request.headers()['x-lightweaver-request'] || '';
          this.assetWriteRequestIds.push(requestId);
          const accepted = this.acceptedAssetRequests.get(requestId);
          if (accepted) {
            await json(route, { error: { code: 'idempotency_conflict', message: 'The asset request was already accepted.', requestId: 'fixture-asset-idempotency' } }, 409);
            return;
          }
          const failure = this.assetWriteFailures.shift();
          if (failure) {
            await json(route, { error: { code: `fixture_${failure}`, message: `Fixture asset failure ${failure}.`, requestId: `fixture-asset-${failure}` } }, failure);
            return;
          }
          const body = request.postDataJSON();
          if (this.delayedAssetWriteGate) {
            this.signalDelayedAssetWriteStarted?.();
            await this.delayedAssetWriteGate;
            this.delayedAssetWriteGate = null;
          }
          const asset = this.assets.get(kind);
          if (body.baseRevision !== (asset?.revision || 0)) {
            await json(route, { error: { code: 'revision_conflict', message: 'The workspace asset changed online.', requestId: 'fixture-asset-409' } }, 409);
            return;
          }
          const updated = this.seedAsset(kind, body.value);
          updated.revisions[updated.revisions.length - 1].editor = this.email;
          this.acceptedAssetRequests.set(requestId, { kind, value: structuredClone(body.value) });
          if (this.delayedAssetSuccessGate) {
            this.signalDelayedAssetSuccessStarted?.();
            await this.delayedAssetSuccessGate;
            this.delayedAssetSuccessGate = null;
          }
          if (this.loseNextAssetWriteResponse) {
            this.loseNextAssetWriteResponse = false;
            await route.abort('failed');
            return;
          }
          await json(route, { asset: this.assetResponse(updated) });
          return;
        }
      }
      if (segments[0] === 'projects' && segments.length === 1 && method === 'GET') {
        const failure = this.projectListFailures.shift();
        if (failure) {
          await json(route, { error: { code: `fixture_project_list_${failure}`, message: `Fixture project list failure ${failure}.` } }, failure);
          return;
        }
        const archived = url.searchParams.get('state') === 'archived';
        const actor = this.username ? this.accounts.get(this.username) : null;
        const visible = [...this.projects.values()].filter(item => {
          if (item.archived !== archived) return false;
          if (actor?.role === 'customer') return item.draftOwnerAccountId === actor.id && this.assignments.get(actor.id)?.has(item.draftOfProjectId || '');
          return !item.draftOfProjectId;
        });
        await json(route, { projects: visible.map(item => {
          const value = metadata(item);
          if (actor?.role === 'customer') {
            delete value.createdBy;
            delete value.lastEditor;
          }
          return value;
        }) });
        return;
      }
      if (segments[0] === 'projects' && segments.length === 1 && method === 'POST') {
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Customers cannot create shared projects.' } }, 403);
          return;
        }
        const body = request.postDataJSON();
        if (this.delayNextCreate) {
          this.delayNextCreate = false;
          this.signalDelayedCreateStarted?.();
          await this.delayedCreateGate;
        }
        const project = this.seed(body.title, { revisions: [body.project] });
        await json(route, { project: metadata(project) }, 201);
        return;
      }
      if (segments[0] === 'projects' && segments.length === 2) {
        const project = this.projects.get(segments[1]);
        if (!project) {
          await json(route, { error: { code: 'not_found', message: 'Project not found.', requestId: 'fixture-404' } }, 404);
          return;
        }
        if (method === 'GET') {
          const actor = this.username ? this.accounts.get(this.username) : null;
          if (actor?.role === 'customer' && (project.draftOwnerAccountId !== actor.id || !this.assignments.get(actor.id)?.has(project.draftOfProjectId || ''))) {
            await json(route, { error: { code: 'not_found', message: 'Project not found.' } }, 404);
            return;
          }
          const failure = this.projectReadFailures.shift();
          if (failure) {
            await json(route, { error: { code: `fixture_${failure}`, message: `Fixture read failure ${failure}.`, requestId: `fixture-read-${failure}` } }, failure);
            return;
          }
          if (this.delayedReadId === project.id) {
            this.delayedReadId = '';
            this.signalDelayedReadStarted?.();
            await this.delayedReadGate;
          }
          await json(route, { project: { ...metadata(project), document: structuredClone(project.document) } });
          return;
        }
        if (method === 'DELETE') {
          if (this.role !== 'owner') {
            await json(route, { error: { code: 'forbidden', message: 'Only the owner may delete projects.', requestId: 'fixture-403' } }, 403);
            return;
          }
          this.projects.delete(project.id);
          await json(route, { deleted: true });
          return;
        }
        if (method === 'PUT') {
          const actor = this.username ? this.accounts.get(this.username) : null;
          if (actor?.role === 'customer' && (project.draftOwnerAccountId !== actor.id || !this.assignments.get(actor.id)?.has(project.draftOfProjectId || ''))) {
            await json(route, { error: { code: 'forbidden', message: 'Customers may update only their assigned draft.' } }, 403);
            return;
          }
          this.updateCount += 1;
          const updateRequestId = request.headers()['x-lightweaver-request'] || '';
          this.updateRequestIds.push(updateRequestId);
          const body = request.postDataJSON();
          if (this.acceptedUpdateRequestIds.has(updateRequestId)) {
            await json(route, { error: { code: 'idempotency_conflict', message: 'The idempotency key was already accepted.', requestId: 'fixture-idempotency' } }, 409);
            return;
          }
          const failure = this.updateFailures.shift();
          if (failure) {
            await json(route, { error: { code: `fixture_${failure}`, message: `Fixture failure ${failure}.`, requestId: `fixture-${failure}` } }, failure);
            return;
          }
          if (this.forceNextConflict) {
            this.forceNextConflict = false;
            project.revision += 1;
            project.title = 'Latest online version';
            project.document = portable('Latest online version', project.document.id);
            project.updatedAt = '2026-08-01T08:00:00.000Z';
            project.revisions.push({
              revision: project.revision,
              archived: project.archived,
              createdAt: project.updatedAt,
              editor: 'other-worker@example.test',
              document: structuredClone(project.document),
            });
            await json(route, { error: { code: 'revision_conflict', message: 'The project changed online.', requestId: 'fixture-409' } }, 409);
            return;
          }
          if (body.baseRevision !== project.revision) {
            await json(route, { error: { code: 'revision_conflict', message: 'The project changed online.', requestId: 'fixture-stale' } }, 409);
            return;
          }
          if (this.delayNextUpdate) {
            this.delayNextUpdate = false;
            this.signalDelayedUpdateStarted?.();
            await this.delayedUpdateGate;
            if (body.baseRevision !== project.revision) {
              await json(route, { error: { code: 'revision_conflict', message: 'The project changed online.', requestId: 'fixture-delayed-stale' } }, 409);
              return;
            }
          }
          project.revision += 1;
          project.title = body.title ?? project.title;
          project.document = structuredClone(body.project);
          project.updatedAt = `2026-08-01T${String(project.revision).padStart(2, '0')}:00:00.000Z`;
          project.lastEditor = this.email;
          project.revisions.push({
            revision: project.revision,
            archived: project.archived,
            createdAt: project.updatedAt,
            editor: this.email,
            document: structuredClone(project.document),
          });
          this.acceptedUpdateRequestIds.add(updateRequestId);
          if (this.loseNextUpdateResponse) {
            this.loseNextUpdateResponse = false;
            await route.abort('failed');
            return;
          }
          await json(route, { project: metadata(project) });
          return;
        }
      }

      const project = this.projects.get(segments[1]);
      if (segments[0] === 'projects' && project && segments[2] === 'drafts' && method === 'GET') {
        if (this.role !== 'owner') {
          await json(route, { error: { code: 'forbidden', message: 'Only owners may review customer drafts.' } }, 403);
          return;
        }
        await json(route, { drafts: [...this.projects.values()].filter(item => item.draftOfProjectId === project.id).map(metadata) });
        return;
      }
      if (segments[0] === 'projects' && project?.draftOfProjectId && segments[2] === 'promote' && method === 'POST') {
        if (this.role !== 'owner') {
          await json(route, { error: { code: 'forbidden', message: 'Only owners may promote customer drafts.' } }, 403);
          return;
        }
        const body = request.postDataJSON();
        this.promotionBodies.push(body);
        const official = this.projects.get(project.draftOfProjectId)!;
        if (body.officialBaseRevision !== official.revision || body.draftBaseRevision !== project.revision) {
          await json(route, { error: { code: 'revision_conflict', message: 'The library record changed since it was opened.' } }, 409);
          return;
        }
        official.revision += 1;
        official.document = structuredClone(project.document);
        official.updatedAt = `2026-08-01T${String(official.revision).padStart(2, '0')}:55:00.000Z`;
        official.revisions.push({ revision: official.revision, archived: false, createdAt: official.updatedAt, editor: this.email, document: structuredClone(official.document) });
        await json(route, { project: metadata(official) });
        return;
      }
      if (segments[0] === 'projects' && project && segments[2] === 'duplicate' && method === 'POST') {
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Customers cannot duplicate projects.' } }, 403);
          return;
        }
        const body = request.postDataJSON();
        const title = body.title || `${project.title} Copy`;
        const duplicate = this.seed(title, { revisions: [{ ...structuredClone(project.document), id: `lwproj-copy-${this.nextId}`, name: title }] });
        await json(route, { project: metadata(duplicate) }, 201);
        return;
      }
      if (segments[0] === 'projects' && project && ['archive', 'unarchive'].includes(segments[2]) && method === 'POST') {
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Customers cannot archive projects.' } }, 403);
          return;
        }
        project.archived = segments[2] === 'archive';
        project.revision += 1;
        project.updatedAt = `2026-08-01T${String(project.revision).padStart(2, '0')}:30:00.000Z`;
        project.revisions.push({
          revision: project.revision,
          archived: project.archived,
          createdAt: project.updatedAt,
          editor: this.email,
          document: structuredClone(project.document),
        });
        await json(route, { project: metadata(project) });
        return;
      }
      if (segments[0] === 'projects' && project && segments[2] === 'revisions' && segments.length === 3 && method === 'GET') {
        await json(route, { revisions: project.revisions.slice().reverse().map(item => ({
          revision: item.revision,
          archived: item.archived,
          createdAt: item.createdAt,
          ...(this.role === 'customer' ? {} : { editor: item.editor }),
        })) });
        return;
      }
      if (segments[0] === 'projects' && project && segments[2] === 'revisions' && segments[4] === 'restore' && method === 'POST') {
        if (currentAccount?.role === 'customer'
          && (project.draftOwnerAccountId !== currentAccount.id
            || !this.assignments.get(currentAccount.id)?.has(project.draftOfProjectId || ''))) {
          await json(route, { error: { code: 'not_found', message: 'Project not found.' } }, 404);
          return;
        }
        const source = project.revisions.find(item => item.revision === Number(segments[3]));
        project.revision += 1;
        project.document = structuredClone(source!.document);
        if (source!.document.name) project.title = source!.document.name;
        project.updatedAt = `2026-08-01T${String(project.revision).padStart(2, '0')}:45:00.000Z`;
        project.revisions.push({
          revision: project.revision,
          archived: project.archived,
          createdAt: project.updatedAt,
          editor: this.email,
          document: structuredClone(project.document),
        });
        await json(route, { project: metadata(project) });
        return;
      }
      if (segments[0] === 'backup' && method === 'GET') {
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Customers cannot export the shared library.' } }, 403);
          return;
        }
        await json(route, {
          format: 'lightweaver.library-backup',
          version: 1,
          exportedAt: '2026-08-01T09:00:00.000Z',
          projects: [...this.projects.values()].map(item => ({
            id: item.id,
            title: item.title,
            archived: item.archived,
            currentRevision: item.revision,
            revisions: item.revisions.map(revision => ({
              revision: revision.revision,
              archived: revision.archived,
              createdAt: revision.createdAt,
              document: revision.document,
            })),
          })),
          workspaceAssets: [...this.assets.values()].map(asset => ({
            kind: asset.kind,
            currentRevision: asset.revision,
            revisions: asset.revisions.map(revision => ({
              revision: revision.revision,
              createdAt: revision.createdAt,
              value: structuredClone(revision.value),
            })),
          })),
        });
        return;
      }
      if (segments[0] === 'restore' && method === 'POST') {
        if (this.role === 'customer') {
          await json(route, { error: { code: 'forbidden', message: 'Customers cannot import the shared library.' } }, 403);
          return;
        }
        const backup = request.postDataJSON();
        for (const item of backup.projects || []) {
          const source = item.revisions.find((revision: any) => revision.revision === item.currentRevision);
          this.seed(`${item.title} (restored)`, { archived: item.archived, revisions: [source.document] });
        }
        for (const item of backup.workspaceAssets || []) {
          const source = item.revisions.find((revision: any) => revision.revision === item.currentRevision);
          this.seedAsset(item.kind, source.value);
        }
        await json(route, { summary: { projectsCreated: backup.projects?.length || 0, assetsCreated: backup.workspaceAssets?.length || 0 } });
        return;
      }
      await json(route, { error: { code: 'not_found', message: 'Fixture route not found.', requestId: 'fixture-route' } }, 404);
    });
  }
}
