// Top bar and footer for every signed-in page. Importing this module renders them.
// <body data-page="home|discover|social|profile|..."> picks the current link.
import { me } from './api.js';
import { html, el, icon } from './dom.js';
import { avatar } from './avatar.js';
import './openGame.js';

export const LOGO = html`<svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true"><path fill="#F4EEF0" d="M5.8 2.5H16.4L19 5.1V21.2L12 16.6L5 21.2V3.3C5 2.9 5.4 2.5 5.8 2.5Z"/><rect fill="#FF4D6D" x="7.6" y="5.4" width="8.8" height="6.2" rx="0.7"/></svg>`;

const LINKS = [
  ['home', '/pages/dashboard.html', 'Home'],
  ['discover', '/pages/discover.html', 'Discover'],
  ['social', '/pages/social.html', 'Friends'],
  ['profile', '/pages/profile.html', 'Profile'],
];

const page = document.body.dataset.page;

const nav = el(html`
  <header class="nav wrap">
    <a class="brand" href="/pages/dashboard.html" aria-label="MetaPlay home">${LOGO}MetaPlay</a>
    <nav class="nav-links" aria-label="Main">
      ${LINKS.map(([key, href, label]) => html`<a href="${href}" ${key === page ? html`aria-current="page"` : ''}>${label}</a>`)}
    </nav>
    <form class="find" role="search" action="/pages/discover.html">
      ${icon('search')}
      <label class="sr-only" for="nav-q">Search games</label>
      <input id="nav-q" name="q" type="search" placeholder="Search" autocomplete="off">
    </form>
    <div class="nav-account">
      <button type="button" class="avatar-btn" aria-expanded="false" aria-controls="account-menu" aria-label="Account menu"></button>
      <div class="menu" id="account-menu" hidden>
        <div class="menu-head"><b class="who"></b><span class="role"></span></div>
        <a href="/pages/profile.html">${icon('person')}Profile</a>
        <a href="/pages/edit_profile.html">${icon('edit')}Edit profile</a>
        <a href="/pages/admin.html" class="admin" hidden>${icon('admin')}Admin</a>
        <a href="/auth/logout">${icon('logout')}Log out</a>
      </div>
    </div>
  </header>`);
document.body.prepend(nav);

document.body.append(el(html`
  <footer class="foot wrap">
    <span>Built by Agrim Sharma. Game data from <a href="https://rawg.io">RAWG</a>.</span>
    <a href="https://github.com/Agrim1305/Metaplay">GitHub</a>
    <a href="https://www.linkedin.com/in/agrim-sharma-821788302">LinkedIn</a>
  </footer>`));

me().then((user) => {
  nav.querySelector('.avatar-btn').innerHTML = avatar(user.username, 36, '');
  nav.querySelector('.who').textContent = user.username;
  nav.querySelector('.role').textContent = user.role === 'admin' ? 'Admin' : (user.email || '');
  nav.querySelector('.admin').hidden = user.role !== 'admin';
}).catch(() => { nav.querySelector('.avatar-btn').innerHTML = icon('person', { size: 26 }); });

// The page shows through the bar once it passes under it.
const under = () => nav.classList.toggle('scrolled', scrollY > 8);
addEventListener('scroll', under, { passive: true });
under();

// Account menu: click to toggle, Esc or outside click closes.
const btn = nav.querySelector('.avatar-btn');
const menu = nav.querySelector('.menu');
const setOpen = (open) => {
  menu.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector('a').focus();
};
btn.addEventListener('click', () => setOpen(menu.hidden));
document.addEventListener('click', (e) => { if (!menu.hidden && !nav.querySelector('.nav-account').contains(e.target)) setOpen(false); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !menu.hidden) { setOpen(false); btn.focus(); }
  // "/" goes to the search box.
  const at = document.activeElement;
  const typing = (/^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName) && at.type !== 'range') || at.isContentEditable;
  if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    nav.querySelector('#nav-q').focus();
  }
});
