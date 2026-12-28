// Edit profile (was a Vue 2 page).
import './ui/nav.js';
import { api, me } from './ui/api.js';

const form = document.getElementById('form');
const msg = document.getElementById('msg');
const field = (id) => document.getElementById(id);
let user;

const say = (text, ok) => { msg.textContent = text; msg.className = `form-msg ${ok ? 'ok' : 'err'}`; };
// Shows an error, with a link when it takes a fresh sign-in to go on.
const sayError = (el, err) => {
  el.className = 'form-msg err';
  el.textContent = err.message;
  if (!err.signInAgain) return;
  const link = document.createElement('a');
  link.href = '/pages/login.html?again=1';
  link.textContent = 'Go to sign in';
  el.append(' ', link);
};

// Nothing can be saved over a profile that never loaded.
function load() {
  field('save').disabled = true;
  me().then((u) => {
    user = u;
    field('username').value = u.username || '';
    field('bio').value = u.bio || '';
    field('save').disabled = false;
    say('', true);
  }).catch(() => {
    say('Couldn’t load your profile. ');
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'linkbtn';
    again.textContent = 'Try again';
    again.addEventListener('click', load);
    msg.append(again);
  });
}
load();

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = field('username').value.trim();
  const password = field('password').value;
  if (!username) { say('Username can’t be empty.'); field('username').focus(); return; }
  if (password && password.length < 8) { say('Password must be at least 8 characters.'); field('password').focus(); return; }
  const body = { bio: field('bio').value.trim() };
  if (username !== user.username) body.username = username;
  if (password) Object.assign(body, { password, currentPassword: field('current-password').value });
  field('save').disabled = true;
  try {
    const res = await api('/profile', { method: 'PUT', body });
    field('password').value = '';
    field('current-password').value = '';
    user.username = username;
    say(res.message || 'Profile updated.', true);
  } catch (err) {
    sayError(msg, err);
  } finally {
    field('save').disabled = false;
  }
});

// ── Passkeys ────────────────────────────────────────────────────────────
const webauthn = window.SimpleWebAuthnBrowser;
const pkSection = document.getElementById('pk');
const pkList = document.getElementById('pk-list');
const pkAdd = document.getElementById('pk-add');
const pkMsg = document.getElementById('pk-msg');
const pkSay = (text, ok) => { pkMsg.textContent = text; pkMsg.className = `form-msg ${ok ? 'ok' : 'err'}`; };
const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');

// A readable default name, e.g. "Chrome on macOS". Users can tell their
// passkeys apart without a prompt dialog.
function deviceName() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android'
    : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'this device';
  return `${browser} on ${os}`;
}

function renderPasskeys(keys) {
  pkList.replaceChildren(...keys.map((k) => {
    const li = document.createElement('li');
    li.className = 'pk-item';
    const text = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'pk-name';
    name.textContent = k.name;
    const meta = document.createElement('div');
    meta.className = 'muted';
    meta.textContent = `Added ${day(k.createdAt)}${k.lastUsedAt ? ` · Last used ${day(k.lastUsedAt)}` : ' · Not used yet'}${k.backedUp ? ' · Synced' : ''}`;
    text.append(name, meta);

    // Two-step remove instead of a confirm() dialog.
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-sm btn-secondary';
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      if (remove.dataset.armed !== '1') {
        remove.dataset.armed = '1';
        remove.textContent = 'Confirm remove';
        return;
      }
      remove.disabled = true;
      try {
        await api(`/auth/passkey/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
        pkSay('Passkey removed.', true);
        await loadPasskeys();
      } catch (err) {
        pkSay(err.message);
        remove.disabled = false;
      }
    });
    li.append(text, remove);
    return li;
  }));
}

async function loadPasskeys() {
  renderPasskeys(await api('/auth/passkey'));
}

if (webauthn && webauthn.browserSupportsWebAuthn()) {
  pkSection.hidden = false;
  loadPasskeys().catch((err) => pkSay(err.message));

  pkAdd.addEventListener('click', async () => {
    pkAdd.disabled = true;
    pkSay('');
    try {
      const optionsJSON = await api('/auth/passkey/register/options', { method: 'POST' });
      const response = await webauthn.startRegistration({ optionsJSON });
      const res = await api('/auth/passkey/register/verify', {
        method: 'POST', body: { response, name: deviceName() },
      });
      pkSay(`${res.message} You can now sign in with it.`, true);
      await loadPasskeys();
    } catch (err) {
      if (err && err.signInAgain) sayError(pkMsg, err);
      else {
        pkSay(err && err.name === 'NotAllowedError' ? 'Passkey setup was cancelled.'
          : err && err.name === 'InvalidStateError' ? 'This device already has a MetaPlay passkey.'
            : err.message || 'Could not add a passkey.');
      }
    } finally {
      pkAdd.disabled = false;
    }
  });
}
