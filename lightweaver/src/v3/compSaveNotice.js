// The sentence Save to card leaves about comps with overlays: that one went to
// the card as a recording, that the card could not play it, or that it would
// not fit. The save itself has no message area, so this is one small line in
// the corner, replaced by the next save and closed by the owner.
import './comp-save-notice.css';

const NOTICE_MS = 15000;
let timer = 0;

export function showCompSaveNotice(sentences = []) {
  const lines = (Array.isArray(sentences) ? sentences : [sentences]).map(String).filter(Boolean);
  if (typeof document === 'undefined') return;
  document.querySelector('[data-testid="comp-save-notice"]')?.remove();
  clearTimeout(timer);
  if (!lines.length) return;
  const notice = document.createElement('div');
  notice.className = 'comp-save-notice';
  notice.dataset.testid = 'comp-save-notice';
  notice.setAttribute('role', 'status');
  const text = document.createElement('div');
  for (const line of lines) {
    const paragraph = document.createElement('p');
    paragraph.textContent = line;
    text.append(paragraph);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'link-btn';
  close.textContent = 'Close';
  close.addEventListener('click', () => notice.remove());
  notice.append(text, close);
  document.body.append(notice);
  timer = setTimeout(() => notice.remove(), NOTICE_MS);
}
