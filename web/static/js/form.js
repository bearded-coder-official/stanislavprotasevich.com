// The contact form. Without this script the browser posts it, validates it its own way, and a refusal
// comes back as the page with what was typed still in the fields. With it, the page checks the fields
// itself (inline messages under the field, no native bubble) and the message goes without leaving the page.

const FIELDS = { name: 'name', email: 'email', long: 'message' };
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;

export function initForm(send) {
  const form = document.querySelector('[data-form]');
  if (!form) return;
  form.noValidate = true; // the page's own messages, not the browser's bubble
  const wrap = form.closest('[data-form-wrap]');
  const status = form.querySelector('[data-form-status]');
  const button = form.querySelector('button[type="submit"]');
  const field = (name) => form.elements[name];
  const msg = (name) => form.querySelector(`#f-${name}-msg`);

  /** Say what is wrong with a field, under it; the field is marked and tied to its message. */
  function flag(name, text) {
    const f = field(name);
    const m = msg(name);
    if (!f || !m) return;
    m.textContent = text;
    f.setAttribute('aria-invalid', 'true');
    f.closest('.field')?.classList.add('is-invalid');
  }
  function clear(name) {
    const f = field(name);
    if (!f) return;
    f.removeAttribute('aria-invalid');
    f.closest('.field')?.classList.remove('is-invalid');
    const m = msg(name);
    if (m) m.textContent = '';
  }
  for (const n of ['name', 'email', 'message']) field(n)?.addEventListener('input', () => clear(n));

  /** The first field that is wrong, after saying so for every one. */
  function check() {
    let first = null;
    const name = field('name').value.trim();
    const email = field('email').value.trim();
    clear('name');
    clear('email');
    if (!name) {
      flag('name', 'Add your name');
      first ||= field('name');
    }
    if (!email) {
      flag('email', 'Add your email address');
      first ||= field('email');
    } else if (!EMAIL.test(email)) {
      flag('email', 'That email address does not look complete');
      first ||= field('email');
    }
    return first;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const bad = check();
    if (bad) {
      status.textContent = '';
      bad.focus({ preventScroll: true });
      return;
    }
    button.disabled = true;
    failEl?.remove();
    failEl = null;
    status.textContent = 'Sending';
    let res;
    let data = {};
    try {
      res = await fetch(form.action, {
        method: 'POST',
        body: new URLSearchParams(new FormData(form)),
        headers: { Accept: 'application/json' },
      });
      data = await res.json().catch(() => ({}));
    } catch {
      fail();
      return;
    }

    if (res.ok && data.ok) {
      // The form fades out and the confirmation fades in in the same place; the form stays, unseen, so that the
      // slide keeps its height. Focus moves to the confirmation, which a screen reader says politely.
      const first = field('name').value.trim().split(/\s+/)[0] || '';
      const words = form.dataset.done || 'Thanks, {name}. Your message is with me. I’ll answer within a day';
      const done = document.createElement('p');
      done.className = 'form__done';
      done.setAttribute('role', 'status');
      done.tabIndex = -1;
      done.textContent = first ? words.replace('{name}', first) : words.replace(', {name}', '');
      status.textContent = '';
      wrap.append(done);
      wrap.classList.add('is-sent');
      form.inert = true;
      form.setAttribute('aria-hidden', 'true');
      done.focus({ preventScroll: true });
      send('reach', 'sent');
      return;
    }

    button.disabled = false;
    const name = FIELDS[data.code];
    if (name && field(name)) {
      status.textContent = '';
      flag(name, data.error || 'Check this field');
      field(name).focus({ preventScroll: true });
    } else if (data.code && data.code !== 'save' && data.error) status.textContent = data.error;
    else fail();
  });

  /** It did not go: a clear message under the button, with a way to LinkedIn. What was typed stays in the fields. */
  let failEl = null;
  function fail() {
    button.disabled = false;
    status.textContent = '';
    const words = form.dataset.failed || 'That didn’t go through. Try again, or message me on LinkedIn';
    failEl = document.createElement('p');
    failEl.className = 'form__fail';
    failEl.setAttribute('role', 'alert');
    const link = form.dataset.linkedin;
    const at = words.lastIndexOf('LinkedIn');
    if (link && at >= 0) {
      const a = document.createElement('a');
      a.href = link;
      a.rel = 'noopener';
      a.textContent = 'LinkedIn';
      failEl.append(words.slice(0, at), a, words.slice(at + 8));
    } else failEl.textContent = words;
    form.querySelector('.form__actions').after(failEl);
  }
}
