import type { Page } from '@playwright/test';

// New project, Save project and Export live in the one Projects panel the
// top bar's Projects button opens (2026-12-01). Specs that used to press the
// top-bar buttons open the panel first.
export type ProjectAction = 'New project' | 'Save project' | 'Export project';

export async function openProjectsPanel(page: Page) {
  const panel = page.getByRole('dialog', { name: 'Projects' });
  if (!(await panel.isVisible())) await page.getByTestId('topbar-projects').click();
  return panel;
}

export function projectActionButton(page: Page, action: ProjectAction) {
  const panel = page.getByRole('dialog', { name: 'Projects' });
  if (action === 'Export project') {
    return panel.getByRole('region', { name: 'Project file' }).getByRole('button', { name: /^Download (backup|card copy)$/ });
  }
  return panel.getByRole('button', { name: action, exact: true });
}

export async function projectAction(page: Page, action: ProjectAction) {
  await openProjectsPanel(page);
  await projectActionButton(page, action).click();
}
