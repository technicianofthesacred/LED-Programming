import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cardDisplayName, shortCardName } from './cardDisplayName.js';

const store = entries => ({ getItem: key => (key in entries ? entries[key] : null) });

describe('cardDisplayName', () => {
  it('uses the label the owner gave this card in the picker', () => {
    assert.equal(cardDisplayName('lw-b0fe81f61b44', store({ 'lw_card_picker_label_v1:lw-b0fe81f61b44': '  Hall lotus ' })), 'Hall lotus');
  });
  it('falls back to the last four characters of the id', () => {
    assert.equal(cardDisplayName('lw-b0fe81f64f7c', store({})), 'Card 4f7c');
    assert.equal(shortCardName('lw-b0fe81f64f7c'), 'Card 4f7c');
  });
  it('ignores a label saved for another card or an empty one', () => {
    assert.equal(cardDisplayName('lw-b0fe81f64f7c', store({
      'lw_card_picker_label_v1:lw-other': 'Other',
      'lw_card_picker_label_v1:lw-b0fe81f64f7c': '   ',
    })), 'Card 4f7c');
  });
  it('survives blocked storage and an unknown card', () => {
    assert.equal(cardDisplayName('lw-b0fe81f64f7c', { getItem() { throw new Error('blocked'); } }), 'Card 4f7c');
    assert.equal(cardDisplayName('', store({})), '');
    assert.equal(cardDisplayName(undefined, store({})), '');
  });
});
