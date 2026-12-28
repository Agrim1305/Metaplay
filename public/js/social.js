// Friends: who liked what, requests, what friends are playing, your friends, and groups.
import './ui/nav.js';
import { api, me, batch, gameHref } from './ui/api.js';
import { html, icon } from './ui/dom.js';
import { artOf } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { whoLiked } from './ui/whoLiked.js';
import { chipFace } from './ui/gameCard.js';
import { loaded } from './ui/skeleton.js';
import { toast } from './ui/toast.js';

const $ = (s) => document.querySelector(s);
const PLAYING = 6; // pictures of what friends are playing; everyone's is in the list below them
let friends = null; // null while they couldn't be loaded
let requests = [];
let groups = [];
let games = {};
let sent = new Set(); // people you've asked

const note = (message, id, button = 'Try again') => html`<p class="note" role="alert"><span>${message}</span><button type="button" class="btn btn-secondary btn-sm" id="${id}">${button}</button></p>`;

// ---------- Who liked what ----------
async function loadScores() {
  const box = $('#liked');
  let rows;
  let found;
  try {
    rows = await api('/api/friends/scores');
    found = await batch(rows.map((r) => r.gameId)).catch(() => ({}));
  } catch {
    loaded(box);
    box.innerHTML = note('Couldn’t load your friends’ scores.', 'liked-retry');
    $('#liked-retry').addEventListener('click', loadScores);
    return;
  }
  loaded(box);
  const theirs = rows.filter((r) => !r.you);
  if (!theirs.length) {
    const none = friends && !friends.length;
    box.innerHTML = html`<div class="blank-mx" aria-hidden="true">${Array.from({ length: 24 }, () => html`<span></span>`)}</div>
      <p class="empty-act">${none ? html`<button type="button" class="btn btn-primary" id="find-friends">Find friends</button>` : html`<span class="note">Your friends haven’t scored a game yet.</span>`}</p>`;
    if (none) $('#find-friends').addEventListener('click', () => $('#find').focus());
    return;
  }
  // The rows come most-scored game first. Friends go by name, and you're last.
  const list = [...new Map(rows.map((r) => [r.gameId, found[r.gameId] || { id: r.gameId, name: r.title || 'Details unavailable' }])).values()];
  const people = [...new Map(theirs.map((r) => [r.userId, { userId: r.userId, username: r.username }])).values()].sort((a, b) => a.username.localeCompare(b.username));
  const you = rows.find((r) => r.you) || await me().then((u) => ({ userId: u.userId, username: u.username })).catch(() => null);
  if (you) people.push({ userId: you.userId, username: you.username, you: true });
  box.innerHTML = whoLiked(people, list, rows);
}

// ---------- Requests, and what friends are playing ----------
function renderNow() {
  const box = $('#now');
  loaded(box);
  const playing = (friends || []).filter((f) => f.nowPlayingId).slice(0, PLAYING);
  $('#now-sec').hidden = !requests.length && !playing.length;
  box.innerHTML = html`${requests.map((r) => html`
    <div class="panel ask" data-req="${r.Request_ID}" data-name="${r.Username}">
      <div class="ask-who">${avatar(r.Username, 84, '')}<h3>${r.Username} wants to join you</h3></div>
      <div class="flow"><button type="button" class="btn btn-primary" data-act="accept" aria-label="Accept ${r.Username}">Accept</button>
        <button type="button" class="btn btn-secondary" data-act="reject" aria-label="Decline ${r.Username}">Decline</button></div>
    </div>`)}${playing.map((f) => {
    const g = games[f.nowPlayingId] || { id: f.nowPlayingId, name: f.nowPlayingTitle || 'a game' };
    return html`<article class="pic pic-friend"><a class="pic-link" href="${gameHref(g.id)}">${artOf(g, 640)}
      <span class="on-pic by">${avatar(f.Username, 46, '')}<span>${f.Username} is playing ${g.name}</span></span></a>
      <span class="face-at" aria-hidden="true">${chipFace('playing')}</span></article>`;
  })}`;
}
async function loadRequests() {
  try { requests = await api('/api/friends/requests'); } catch { toast('Couldn’t load friend requests. Reload the page to try again.'); }
}

$('#now').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const card = b.closest('.ask');
  const { name, req } = card.dataset;
  const yes = b.dataset.act === 'accept';
  card.querySelectorAll('button').forEach((x) => { x.disabled = true; });
  try {
    await api(`/api/friends/request/${req}`, { method: 'POST', body: { action: b.dataset.act } });
  } catch (err) {
    card.querySelectorAll('button').forEach((x) => { x.disabled = false; });
    b.focus();
    toast(`Couldn’t ${yes ? 'accept' : 'decline'}. ${err.message}`);
    return;
  }
  toast(yes ? `You and ${name} are now friends` : `Declined ${name}`);
  requests = requests.filter((r) => String(r.Request_ID) !== req);
  if (yes) { await loadFriends(); loadScores(); }
  renderNow();
  ($('#now [data-act]') || $('#friends-h')).focus({ preventScroll: true }); // the button that had focus is gone
});

// ---------- Your friends ----------
async function loadFriends() {
  try { friends = await api('/api/friends'); } catch { friends = null; }
  games = await batch((friends || []).filter((f) => f.nowPlayingId).map((f) => f.nowPlayingId)).catch(() => ({}));
  renderFriends();
}
const person = (name, line, action) => html`<li class="person">${avatar(name, 56, '')}<div class="person-in"><b>${name}</b>${line ? html`<span>${line}</span>` : ''}</div>${action}</li>`;
function renderFriends() {
  const box = $('#friends');
  loaded(box);
  if (!friends) {
    box.innerHTML = note('Couldn’t load your friends.', 'friends-retry');
    $('#friends-retry').addEventListener('click', async () => { await loadFriends(); renderNow(); });
    return;
  }
  box.innerHTML = friends.length ? html`<ul class="people">${friends.map((f) => {
    const g = f.nowPlayingId && ((games[f.nowPlayingId] && games[f.nowPlayingId].name) || f.nowPlayingTitle);
    return person(f.Username, g ? html`Playing <a class="ulink" href="${gameHref(f.nowPlayingId)}">${g}</a>` : '',
      html`<button type="button" class="btn btn-secondary btn-sm btn-icon" data-remove="${f.User_ID}" data-name="${f.Username}" aria-label="Remove ${f.Username} from your friends">${icon('person_remove')}</button>`);
  })}</ul>` : html`<p class="note">No friends yet. Search for someone by name.</p>`;
}
$('#friends').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-remove]');
  if (!b || !confirm(`Remove ${b.dataset.name} from your friends?`)) return;
  try {
    await api(`/api/friends/${b.dataset.remove}`, { method: 'DELETE' });
  } catch (err) { toast(`Couldn’t remove ${b.dataset.name}. ${err.message}`); return; }
  toast(`Removed ${b.dataset.name}`);
  await loadFriends();
  renderNow();
  loadScores();
  $('#friends-h').focus({ preventScroll: true });
});

// ---------- Groups ----------
const groupCard = (g) => html`<article class="panel group">
  <h3>${g.name || 'Unnamed group'}</h3>
  <p class="muted">${[g.groupType, `${g.memberCount} member${g.memberCount === 1 ? '' : 's'}`, g.isOwner && 'yours'].filter(Boolean).join(', ')}</p>
  ${g.description ? html`<p class="group-about">${g.description}</p>` : ''}
  <button type="button" class="btn btn-sm ${g.isMember ? 'btn-secondary' : 'btn-light'}" data-group="${g.id}" aria-label="${g.isMember ? (g.isOwner ? 'Delete' : 'Leave') : 'Join'} ${g.name || 'this group'}">${g.isMember ? (g.isOwner ? 'Delete' : 'Leave') : 'Join'}</button>
</article>`;
function renderGroups() {
  const box = $('#groups');
  loaded(box);
  if (!groups) {
    box.innerHTML = note('Couldn’t load groups.', 'groups-retry');
    $('#groups-retry').addEventListener('click', loadGroups);
  } else box.innerHTML = groups.length ? html`<div class="panels">${groups.map(groupCard)}</div>` : html`<p class="note">No groups yet.</p>`;
}
async function loadGroups() {
  try {
    const [mine, popular] = await Promise.all([api('/api/groups'), api('/api/groups/search?q=')]);
    groups = [...new Map([...popular, ...mine].map((g) => [g.id, g])).values()].sort((a, b) => (b.isMember - a.isMember) || (b.memberCount - a.memberCount));
  } catch { groups = null; }
  renderGroups();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-group]');
  if (!b) return;
  const id = Number(b.dataset.group);
  const g = [...(groups || []), ...found.groups].find((x) => x.id === id);
  if (g.isOwner && !confirm(`Delete ${g.name}? It goes for all ${g.memberCount} member${g.memberCount === 1 ? '' : 's'}.`)) return;
  const join = !g.isMember;
  b.disabled = true;
  try {
    await api(`/api/groups/${id}/${join ? 'join' : 'leave'}`, { method: join ? 'POST' : 'DELETE' });
  } catch (err) {
    b.disabled = false;
    toast(`Couldn’t ${join ? 'join' : g.isOwner ? 'delete' : 'leave'} ${g.name}. ${err.message}`);
    return;
  }
  toast(join ? `Joined ${g.name}` : g.isOwner ? `Deleted ${g.name}` : `Left ${g.name}`);
  const inResults = !!b.closest('#results');
  if (g.isOwner) found.groups = found.groups.filter((x) => x.id !== id);
  else found.groups.filter((x) => x.id === id).forEach((x) => { x.isMember = join; x.memberCount += join ? 1 : -1; });
  await loadGroups();
  if (inResults) renderResults();
  ($(`${inResults ? '#results' : '#groups'} [data-group="${id}"]`) || $('#groups-h')).focus({ preventScroll: true });
});

// ---------- Find people and groups ----------
let found = { q: '', people: [], groups: [], me: null };
function personAction(u) {
  if (found.me === u.User_ID) return html`<span class="muted">You</span>`;
  if ((friends || []).some((f) => f.User_ID === u.User_ID)) return html`<span class="muted">Friends</span>`;
  if (sent.has(u.User_ID)) return html`<span class="muted">Asked</span>`;
  return html`<button type="button" class="btn btn-light btn-sm" data-add="${u.User_ID}" data-name="${u.Username}" aria-label="Add ${u.Username} as a friend">Add</button>`;
}
function renderResults() {
  const box = $('#results');
  box.hidden = false;
  box.innerHTML = html`<h3>People</h3>
    ${found.people.length ? html`<ul class="people">${found.people.map((u) => person(u.Username, u.Bio, personAction(u)))}</ul>` : html`<p class="note">Nobody called “${found.q}”.</p>`}
    <h3>Groups</h3>
    ${found.groups.length ? html`<div class="panels">${found.groups.map(groupCard)}</div>` : html`<p class="note">No groups called “${found.q}”.</p>`}`;
}
let wait;
$('#find').addEventListener('input', () => {
  clearTimeout(wait);
  wait = setTimeout(async () => {
    const q = $('#find').value.trim();
    if (q.length < 2) { $('#results').hidden = true; return; }
    try {
      const [people, grps, pending, user] = await Promise.all([
        api(`/api/users/search?q=${encodeURIComponent(q)}`), api(`/api/groups/search?q=${encodeURIComponent(q)}`),
        api('/api/friends/requests/sent'), me().catch(() => ({}))]);
      if ($('#find').value.trim() !== q) return;
      found = { q, people, groups: grps, me: user.userId };
      sent = new Set(pending.map((r) => r.Receiver_ID));
      renderResults();
    } catch (err) { toast(`Couldn’t search. ${err.message}`); }
  }, 300);
});
$('#results').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-add]');
  if (!b) return;
  b.disabled = true;
  try {
    await api('/api/friends/request', { method: 'POST', body: { receiverId: Number(b.dataset.add) } });
  } catch (err) {
    b.disabled = false;
    toast(`Couldn’t ask ${b.dataset.name}. ${err.message}`);
    return;
  }
  sent.add(Number(b.dataset.add));
  toast(`Asked ${b.dataset.name} to be friends`);
  renderResults();
  $('#find').focus({ preventScroll: true });
});

// ---------- Start ----------
(async () => {
  loadGroups();
  await Promise.all([loadRequests(), loadFriends()]);
  renderNow();
  loadScores();
})();
