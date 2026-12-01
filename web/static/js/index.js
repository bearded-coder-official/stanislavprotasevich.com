// The index: one preview frame showing the title clip of the row under the pointer, or the row
// with focus. Changing rows cross-fades (the style does that). A title clip plays once from its
// start the first time its row is shown and then rests on its last frame, and never loops: nothing
// on the page moves for more than a few seconds unasked. Going back to a row shows it where it was;
// nothing ever starts again from the beginning by itself.

export function initIndex(env) {
  const root = document.querySelector('[data-index]');
  if (!root) return;
  const rows = [...root.querySelectorAll('.work')];
  const items = new Map([...root.querySelectorAll('[data-preview]')].map((el) => [el.dataset.preview, { el, v: null }]));
  const narrow = matchMedia('(max-width: 900px) and (orientation: portrait)');
  let active = null;
  let visible = false;

  function video(entry) {
    if (entry.v || !entry.el.dataset.clip || narrow.matches || env.reduced) return entry.v;
    const v = document.createElement('video');
    v.muted = true;
    v.defaultMuted = true;
    v.setAttribute('muted', '');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.disablePictureInPicture = true;
    v.preload = 'auto';
    v.src = entry.el.dataset.clip;
    // The poster under it is the clip's rest; the video shows once it has a frame.
    v.addEventListener('loadeddata', () => v.classList.add('is-on'), { once: true });
    entry.el.append(v);
    entry.v = v;
    return v;
  }

  function run() {
    for (const [id, entry] of items) {
      const on = id === active && visible && !document.hidden;
      const v = on ? video(entry) : entry.v;
      if (!v) continue;
      if (on && !v.ended) v.play().catch(() => {}); // played once, it rests on its last frame
      else v.pause();
    }
  }

  function activate(id) {
    if (id === active) return;
    const before = items.get(active);
    active = id;
    for (const row of rows) row.classList.toggle('is-active', row.dataset.work === id);
    for (const [key, entry] of items) {
      if (key === id) {
        entry.el.classList.remove('was-active');
        entry.el.classList.add('is-active');
      } else if (entry === before) {
        // The outgoing frame stays fully there until the new one is on top of it.
        entry.el.classList.remove('is-active');
        entry.el.classList.add('was-active');
        setTimeout(() => entry.el.classList.remove('was-active'), 560);
      }
    }
    run();
  }

  for (const row of rows) {
    const id = row.dataset.work;
    row.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'touch') activate(id);
    });
    row.addEventListener('focus', () => activate(id));
  }
  if (rows.length) activate(rows[0].dataset.work);

  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting && e.intersectionRatio >= 0.3;
    run();
  }, { threshold: [0, 0.3] }).observe(root.querySelector('.preview') || root);
  document.addEventListener('visibilitychange', run);
}
