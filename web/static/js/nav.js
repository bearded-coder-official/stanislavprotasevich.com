// Which section is on now. The bar marks it, and the visit log hears once per
// section that a reader got there. While a stage is on screen the bar's "Work" is the works switcher
// ("02 / 05 Performer"), a disclosure that opens a list of the works (and, on a phone, of the sections too).

export function createNav(scroll, send) {
  const bar = document.querySelector('[data-bar]');
  const links = [...document.querySelectorAll('.bar [data-nav]')];
  const items = [...document.querySelectorAll('[data-order]')].map((el) => ({
    el,
    id: el.id,
    nav: el.dataset.nav || el.id,
    top: 0,
    reached: false,
  }));
  let current = null;
  let solid = null;
  const stages = [...document.querySelectorAll('[data-stage]')];
  const buttons = [...document.querySelectorAll('[data-menu-button]')];
  const menu = document.querySelector('[data-menu]');
  const menuLinks = menu ? [...menu.querySelectorAll('[data-menu-link]')] : [];

  // ---- the works switcher and the phone's menu ----

  const isOpen = () => !!menu && !menu.hidden;
  function setOpen(open, { focus = false } = {}) {
    if (!menu) return;
    menu.hidden = !open;
    for (const b of buttons) b.setAttribute('aria-expanded', String(open));
    if (!open && focus) buttons.find((b) => b.offsetParent !== null)?.focus({ preventScroll: true });
  }
  for (const b of buttons) b.addEventListener('click', () => setOpen(!isOpen()));
  // A choice (the page glides there), a press elsewhere or Escape closes it; Escape gives focus back to its button.
  menu?.addEventListener('click', (e) => {
    if (e.target.closest('a')) setOpen(false);
  });
  document.addEventListener('pointerdown', (e) => {
    if (isOpen() && !e.target.closest('.bar__menuwrap')) setOpen(false);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false, { focus: true });
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && menu.contains(document.activeElement)) {
      // Up and Down move along the list (they do not move the page).
      e.preventDefault();
      e.stopPropagation();
      const links = [...menu.querySelectorAll('a')].filter((a) => a.offsetParent !== null);
      const i = links.indexOf(document.activeElement);
      links[Math.max(0, Math.min(links.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))].focus({ preventScroll: true });
    }
  }, true);
  menu?.addEventListener('focusout', (e) => {
    if (isOpen() && !e.relatedTarget?.closest?.('.bar__menuwrap')) setOpen(false);
  });

  /** Mark the current work in the list, and name it on the buttons: "02 / 05" and "Performer". */
  function markWork(cur) {
    const stage = cur && cur.el.hasAttribute('data-stage') ? cur.el : null;
    bar?.classList.toggle('in-stage', !!stage);
    const n = stage ? stages.indexOf(stage) + 1 : 0;
    const link = stage ? menuLinks.find((a) => a.dataset.menuLink === stage.id) : null;
    for (const el of document.querySelectorAll('[data-menu-n]')) el.textContent = n ? `${String(n).padStart(2, '0')} / ${String(stages.length).padStart(2, '0')}` : '';
    for (const el of document.querySelectorAll('[data-menu-w]')) el.textContent = link ? link.querySelector('.menu__t').textContent : '';
    for (const a of menuLinks) {
      if (cur && (a.dataset.menuLink === (stage ? stage.id : cur.nav))) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    }
  }

  function measure() {
    const y = window.scrollY;
    for (const it of items) it.top = it.el.getBoundingClientRect().top + y;
  }

  function tick() {
    const { y, vh, max, jumping } = scroll.state;
    const line = y + (bar ? bar.offsetHeight : 0) + vh * 0.3;
    let cur = null;
    for (const it of items) {
      if (it.top <= line) cur = it;
      else break;
    }
    if (max > 0 && y >= max - 2 && items.length) cur = items[items.length - 1];
    if (cur !== current) {
      current = cur;
      for (const a of links) {
        if (cur && a.dataset.nav === cur.nav) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      }
      markWork(cur);
    }
    // Sections a link flies past were not read: only where the reader stops counts.
    if (cur && !cur.reached && !jumping) {
      cur.reached = true;
      send('reach', cur.id);
    }
    const isSolid = y > 8;
    if (isSolid !== solid) {
      solid = isSolid;
      bar?.classList.toggle('is-solid', isSolid);
    }
  }

  return { measure, tick };
}

/**
 * The cover's "Show me": a disclosure whose list holds the films. A choice glides to that film (the page's own in-page
 * link handling) and closes it; so do Escape (focus goes back to the button), a press outside and focus leaving it.
 * Up and Down move along the list; Down on the closed button opens it on the first film. On a phone the list opens under
 * the button, and if it runs past the bottom of the window the page glides just far enough to show it.
 */
export function initPick(scroll) {
  const wrap = document.querySelector('[data-pick]');
  const btn = wrap?.querySelector('[data-pick-button]');
  const list = wrap?.querySelector('[data-pick-list]');
  if (!btn || !list) return;
  const links = () => [...list.querySelectorAll('a')];
  const isOpen = () => !list.hidden;
  function setOpen(open, { focus = false } = {}) {
    list.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    wrap.closest('.cover')?.classList.toggle('is-picking', open);
    if (open) {
      const over = list.getBoundingClientRect().bottom + 12 - window.innerHeight;
      if (over > 0) scroll.to(window.scrollY + over, 450);
    } else if (focus) btn.focus({ preventScroll: true });
  }
  btn.addEventListener('click', () => setOpen(!isOpen()));
  list.addEventListener('click', (e) => {
    if (e.target.closest('a')) setOpen(false);
  });
  document.addEventListener('pointerdown', (e) => {
    if (isOpen() && !wrap.contains(e.target)) setOpen(false);
  }, true);
  wrap.addEventListener('focusout', (e) => {
    if (isOpen() && !(e.relatedTarget && wrap.contains(e.relatedTarget))) setOpen(false);
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false, { focus: true });
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      // Up and Down move along the list; they never move the page while it is open.
      if (e.target === btn && !isOpen()) {
        if (e.key !== 'ArrowDown') return;
        setOpen(true);
      } else if (!isOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      const all = links();
      const i = all.indexOf(document.activeElement);
      const j = i < 0 ? (e.key === 'ArrowDown' ? 0 : all.length - 1) : Math.max(0, Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      all[j].focus({ preventScroll: true });
    }
  });
}
