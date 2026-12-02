import { describe, expect, it } from 'vitest';
import { deriveCardHealthLine } from './cardHealthLine.js';

const texts = facts => facts.map(fact => fact.text);

describe('deriveCardHealthLine', () => {
  it('says everything is fine in three short facts', () => {
    const facts = deriveCardHealthLine({
      link: { state: 'matches' },
      firmwareStatus: { state: 'current' },
      sessionStatus: 'authenticated',
    });
    expect(texts(facts)).toEqual(['Project matches', 'Firmware current', 'Saved online']);
    expect(facts.every(fact => fact.tone === 'ok')).toBe(true);
  });

  it('flags a differing project, an available update and an unsaved project', () => {
    const facts = deriveCardHealthLine({
      link: { state: 'different-in-library' },
      firmwareStatus: { state: 'update-available', actionable: true },
      sessionStatus: 'authenticated',
    });
    expect(texts(facts)).toEqual(['Project differs', 'Update available']);
    expect(facts.every(fact => fact.tone === 'attention')).toBe(true);
    const unsaved = deriveCardHealthLine({ link: { state: 'matches', notInLibrary: true }, sessionStatus: 'authenticated' });
    expect(unsaved.find(fact => fact.id === 'online')).toMatchObject({ text: 'Not saved online', tone: 'attention' });
  });

  it('names a blank card and a signed-out browser', () => {
    const facts = deriveCardHealthLine({ link: { state: 'blank' }, sessionStatus: 'unauthenticated' });
    expect(texts(facts)).toEqual(['No project', 'Signed out']);
  });

  it('leaves out what is still unknown', () => {
    expect(deriveCardHealthLine({})).toEqual([]);
    expect(texts(deriveCardHealthLine({ link: { state: 'matches' }, sessionStatus: 'loading', firmwareStatus: { state: 'unknown' } })))
      .toEqual(['Project matches']);
    expect(deriveCardHealthLine({ firmwareStatus: { state: 'update-available', actionable: false } })).toEqual([]);
  });
});
