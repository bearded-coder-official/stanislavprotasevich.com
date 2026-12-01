// Small typographic measurements the stylesheet cannot make alone.
//
// The cover's paragraph is no wider than the display line above it: the display line's text is
// measured (its box is wider than its balanced lines) and the width is handed to the stylesheet.

export function measureType() {
  const text = document.querySelector('.cover__text');
  const display = text?.querySelector('.cover__display');
  if (!text || !display) return;
  const range = document.createRange();
  range.selectNodeContents(display);
  const w = Math.max(0, ...[...range.getClientRects()].map((r) => r.width));
  if (w > 0) text.style.setProperty('--display-w', `${Math.ceil(w)}px`);
}
