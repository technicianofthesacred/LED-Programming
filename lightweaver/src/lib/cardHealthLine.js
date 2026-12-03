// Card Home's one compact health line: three short facts about the card in
// front of the owner. Pure; every verdict comes from an authority that already
// exists (the firmware verdict, the project link, the library session), and
// this only says them in a row. A fact whose authority has not answered yet is
// left out rather than guessed.

/**
 * @param {object} input
 * @param {object|null} input.link             deriveCardProjectLink result
 * @param {object|null} input.firmwareStatus   classifyFooterFirmwareStatus result
 * @param {string} [input.sessionStatus]       'authenticated' | 'unauthenticated' | 'loading' | 'error'
 * @returns {Array<{id: 'project'|'firmware'|'online', text: string, tone: 'ok'|'attention'}>}
 */
export function deriveCardHealthLine({ link = null, firmwareStatus = null, sessionStatus = '' } = {}) {
  const facts = [];
  // These are facts about a card that is answering.
  if (!link) return facts;

  if (link.state === 'matches' && link.changesNotOnCard) facts.push({ id: 'project', text: 'Changes not on card', tone: 'attention' });
  else if (link.state === 'matches') facts.push({ id: 'project', text: 'Project matches', tone: 'ok' });
  else if (link.state === 'blank' || link.state === 'wiped-remembered' || link.state === 'bench-starter') {
    facts.push({ id: 'project', text: 'No project', tone: 'attention' });
  } else facts.push({ id: 'project', text: 'Project differs', tone: 'attention' });

  const state = firmwareStatus?.state || '';
  if (firmwareStatus?.actionable === true && (state === 'update-available' || state === 'legacy')) {
    facts.push({ id: 'firmware', text: 'Update available', tone: 'attention' });
  } else if (state === 'current' || state === 'development-build') {
    facts.push({ id: 'firmware', text: 'Firmware current', tone: 'ok' });
  }

  // Only a session still loading is left out; once it has answered, anything
  // but signed in reads as signed out.
  if (sessionStatus && sessionStatus !== 'loading' && sessionStatus !== 'authenticated') {
    facts.push({ id: 'online', text: 'Signed out', tone: 'attention' });
  } else if (sessionStatus === 'authenticated') {
    if (link.notInLibrary) facts.push({ id: 'online', text: 'Not saved online', tone: 'attention' });
    else if (link.state === 'matches' && !link.changesNotOnCard) facts.push({ id: 'online', text: 'Saved online', tone: 'ok' });
  }

  return facts;
}
