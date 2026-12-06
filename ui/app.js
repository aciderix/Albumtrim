// AlbumTrim — interface (JS natif, sans framework).
'use strict';

const T = window.__TAURI__;
const invoke = T.core.invoke;
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const S = {
  info: null,
  settings: null,
  root: null,
  albums: [],          // albums trouvés dans la bibliothèque (résumés)
  selected: new Set(), // albums retenus (chemins)
  album: null,         // album ouvert
  idx: -1,             // piste affichée
  marker: 'introEnd',
  views: {},
  saveTimer: null,
  view: 'library',
};

const MARKERS = ['introEnd', 'titleEnd', 'storyStart', 'outroStart'];
const MCOLORS = { introEnd: '#ff6b6b', titleEnd: '#ffc444', storyStart: '#6fb8ff', outroStart: '#ff9a6b' };
const MLABEL = { introEnd: 'I', titleEnd: 'T', storyStart: 'H', outroStart: 'O' };
const isWide = () => window.innerWidth >= 1000;

// ------------------------------------------------------------------ utilitaires
function fmt(t, dec = 2) {
  if (t == null || !isFinite(t)) return '--';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return m > 0 ? `${m}:${s.toFixed(dec).padStart(dec ? dec + 3 : 2, '0')}` : `${s.toFixed(dec)} s`;
}
function fmtShort(t) { return t >= 60 ? fmt(t, 0) : `${t.toFixed(1)}s`; }
const num1 = (v) => v.toFixed(1).replace('.', ',');
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
let toastTimer = null;
function toast(msg, isErr = false, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', isErr);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function busy(on, label = '', cancellable = true) {
  $('#busy').hidden = !on;
  if (on) {
    $('#busy-label').textContent = label;
    $('#busy-bar').style.width = '0%';
    $('#busy-sub').textContent = '';
    $('#busy-cancel').hidden = !cancellable;
  }
}
// Dialogue intégré (remplace confirm/prompt, peu fiables dans les webviews).
function ask(message, { ok = 'OK', cancel = 'Annuler', input = null, options = null, inputMode = 'text' } = {}) {
  return new Promise((resolve) => {
    $('#dlg-msg').textContent = message;
    $('#dlg-ok').textContent = ok;
    $('#dlg-cancel').textContent = cancel;
    $('#dlg-cancel').hidden = cancel === null;
    const inp = $('#dlg-input'), sel = $('#dlg-select');
    inp.hidden = input === null;
    inp.inputMode = inputMode;
    sel.hidden = !options;
    if (input !== null) inp.value = input;
    if (options) sel.innerHTML = options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
    $('#dlg').hidden = false;
    if (input !== null) setTimeout(() => { inp.focus(); inp.select(); }, 30);
    const done = (v) => { $('#dlg').hidden = true; S.dlgClose = null; resolve(v); };
    S.dlgClose = () => done(null);
    $('#dlg-ok').onclick = () => done(input !== null ? inp.value : options ? sel.value : true);
    $('#dlg-cancel').onclick = () => done(input !== null || options ? null : false);
    inp.onkeydown = (e) => { if (e.key === 'Enter') $('#dlg-ok').click(); if (e.key === 'Escape') $('#dlg-cancel').click(); };
  });
}

async function call(cmd, args) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    toast(String(e), true, 6000);
    throw e;
  }
}

// ------------------------------------------------------------------ navigation
function show(view) {
  for (const v of ['library', 'album', 'settings']) $(`#view-${v}`).hidden = v !== view;
  if (view !== 'settings') S.lastMainView = view;
  S.view = view;
  $('#btn-more').hidden = view !== 'album';
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.nav === view));
  if (view === 'library') updateLibSubtitle();
  if (view === 'album' && S.album) $('#subtitle').textContent = S.album.name;
  if (view === 'settings') $('#subtitle').textContent = 'Réglages';
  renderNav();
  if (view === 'album') requestAnimationFrame(resizeWaves);
}
function drawer(open) {
  document.body.classList.toggle('drawer-open', open);
  $('#scrim').hidden = !open || isWide();
}
$('#btn-burger').onclick = () => drawer(!document.body.classList.contains('drawer-open'));
$('#scrim').onclick = () => drawer(false);
$$('.nav-item').forEach((b) => (b.onclick = () => {
  drawer(false);
  if (b.dataset.nav === 'library') { leaveAlbum(); show('library'); }
  else if (b.dataset.nav === 'settings') openSettings();
}));
function leaveAlbum() { if (S.album) { flushSave(); stopAudio(); } }

// Bouton retour Android (geste) : on gère l'historique nous-mêmes.
history.pushState({}, '');
window.addEventListener('popstate', () => {
  history.pushState({}, '');
  if (!$('#dlg').hidden) { S.dlgClose && S.dlgClose(); return; }
  if (!$('#modal').hidden) { $('#fb-close').click(); return; }
  if (!$('#menu').hidden) { $('#menu').hidden = true; return; }
  if (document.body.classList.contains('drawer-open')) { drawer(false); return; }
  if (S.view === 'settings') { show(S.lastMainView === 'album' && S.album ? 'album' : 'library'); return; }
  if (S.view === 'album') { stopAudio(); drawer(true); return; }
  if (S.view === 'library' && S.album) show('album');
});

// ------------------------------------------------------------------ progression
T.event.listen('progress', (e) => {
  const p = e.payload;
  if ($('#busy').hidden) return;
  $('#busy-bar').style.width = `${Math.round((100 * p.done) / Math.max(1, p.total))}%`;
  $('#busy-sub').textContent = `${p.done}/${p.total} · ${p.label}`;
});
$('#busy-cancel').onclick = () => { S.cancelAll = true; invoke('cancel_task'); };

// ------------------------------------------------------------------ navigateur de dossiers
const FB = { path: null, resolve: null };
async function pickFolder(title) {
  // Bureau : boîte de dialogue native ; mobile : navigateur intégré.
  if (!S.info.mobile && T.dialog) {
    try {
      const r = await T.dialog.open({ directory: true, multiple: false, title });
      return r || null;
    } catch (e) { /* repli sur le navigateur intégré */ }
  }
  return new Promise(async (resolve) => {
    FB.resolve = resolve;
    $('#modal').hidden = false;
    const roots = await call('list_roots');
    $('#fb-roots').innerHTML = roots.map((r) => `<button class="chip" data-p="${esc(r.path)}">${esc(r.name)}</button>`).join('');
    $$('#fb-roots .chip').forEach((b) => (b.onclick = () => fbOpen(b.dataset.p)));
    fbOpen(S.root || (roots[0] && roots[0].path));
  });
}
async function fbOpen(path) {
  if (!path) return;
  let l;
  try {
    l = await invoke('list_dir', { path });
  } catch (e) {
    $('#fb-list').innerHTML = `<div class="empty"><p>${esc(e)}</p><p class="small">Sur Android, autorisez « Accès à tous les fichiers » pour AlbumTrim dans les paramètres du téléphone, puis revenez ici.</p></div>`;
    $('#fb-path').textContent = path;
    FB.path = path;
    return;
  }
  FB.path = l.path;
  FB.parent = l.parent;
  $('#fb-path').textContent = l.path;
  $('#fb-info').textContent = l.audioHere ? `${l.audioHere} fichier(s) audio ici` : `${l.dirs.length} dossier(s)`;
  $('#fb-list').innerHTML = l.dirs.length
    ? l.dirs.map((d) => `<div class="fb-item" data-p="${esc(d.path)}"><span class="n">&#128193; ${esc(d.name)}</span><span class="c">${d.audio ? d.audio + ' audio' : ''}</span></div>`).join('')
    : '<div class="empty"><p>Aucun sous-dossier</p></div>';
  $$('#fb-list .fb-item').forEach((it) => (it.onclick = () => fbOpen(it.dataset.p)));
}
$('#fb-up').onclick = () => FB.parent && fbOpen(FB.parent);
$('#fb-close').onclick = () => { $('#modal').hidden = true; FB.resolve && FB.resolve(null); FB.resolve = null; };
$('#fb-choose').onclick = () => { $('#modal').hidden = true; FB.resolve && FB.resolve(FB.path); FB.resolve = null; };

// ------------------------------------------------------------------ bibliothèque : choix des albums
const STATUS_LABEL = { new: 'À vérifier', analyzed: 'En cours', validated: 'Validé', exported: 'Exporté' };
$('#btn-pick-root').onclick = async () => {
  const p = await pickFolder('Dossier de la bibliothèque');
  if (p) { S.root = p; await refreshAlbums(); }
};
$('#btn-rescan').onclick = () => refreshAlbums();
$('#lib-search').oninput = () => renderLibrary();
$('#lib-all').onclick = () => { visibleLibAlbums().forEach((a) => S.selected.add(a.path)); selectionChanged(); };
$('#lib-none').onclick = () => { visibleLibAlbums().forEach((a) => S.selected.delete(a.path)); selectionChanged(); };
$('#btn-lib-go').onclick = () => {
  const sel = selectedAlbums();
  if (!sel.length) return toast('Cochez au moins un album.');
  const next = sel.find((a) => a.status !== 'exported' && a.status !== 'validated') || sel[0];
  openAlbum(next.path, false);
};

async function refreshAlbums() {
  if (!S.root) return;
  $('#root-path').textContent = S.root;
  try {
    S.albums = await invoke('scan_library', { root: S.root });
  } catch (e) {
    toast(String(e), true, 6000);
    S.albums = [];
  }
  renderLibrary();
  renderNav();
}
function visibleLibAlbums() {
  const q = $('#lib-search').value.trim().toLowerCase();
  return q ? S.albums.filter((a) => (a.name + ' ' + a.rel).toLowerCase().includes(q)) : S.albums;
}
const selectedAlbums = () => S.albums.filter((a) => S.selected.has(a.path));
function renderLibrary() {
  const has = !!S.root;
  $('#btn-rescan').hidden = !has;
  $('#lib-tools').hidden = !S.albums.length;
  $('#btn-pick-root').textContent = has ? 'Changer' : 'Choisir un dossier';
  $('#lib-empty').hidden = S.albums.length > 0;
  if (has && !S.albums.length) $('#lib-empty').innerHTML = '<div class="big">&#128269;</div><p>Aucun fichier audio trouvé dans ce dossier.</p>';
  $('#lib-list').innerHTML = visibleLibAlbums().map((a) => {
    const on = S.selected.has(a.path);
    const sub = [`${a.nTracks} piste(s)`];
    if (a.rel !== a.name && a.rel !== '.') sub.push(esc(a.rel));
    return `<label class="lib-row${on ? ' on' : ''}"><input type="checkbox" data-p="${esc(a.path)}"${on ? ' checked' : ''} />
      <div class="info"><div class="name">${esc(a.name)}</div><div class="sub">${sub.join(' · ')}</div></div>
      ${a.status !== 'new' ? `<span class="badge ${a.status}">${STATUS_LABEL[a.status]}</span>` : ''}</label>`;
  }).join('');
  $$('#lib-list input').forEach((c) => (c.onchange = () => {
    if (c.checked) S.selected.add(c.dataset.p); else S.selected.delete(c.dataset.p);
    c.closest('.lib-row').classList.toggle('on', c.checked);
    selectionChanged(false);
  }));
  updateLibBar();
}
function updateLibBar() {
  const n = selectedAlbums().length;
  $('#lib-bar').hidden = !S.albums.length;
  $('#lib-count').textContent = n ? `${n} album(s) retenu(s)` : 'Cochez les albums à garder';
  $('#btn-lib-go').disabled = !n;
  updateLibSubtitle();
}
function updateLibSubtitle() {
  if (S.view === 'library') $('#subtitle').textContent = S.root ? `Bibliothèque · ${S.albums.length} album(s)` : 'Bibliothèque';
}
function selectionChanged(rerender = true) {
  if (rerender) renderLibrary(); else updateLibBar();
  renderNav();
  clearTimeout(S.selTimer);
  S.selTimer = setTimeout(() => invoke('set_selected', { paths: [...S.selected] }).catch((e) => toast(String(e), true)), 300);
}

// ------------------------------------------------------------------ menu burger : albums retenus
function renderNav() {
  const sel = selectedAlbums();
  $('#nav-count').textContent = sel.length ? String(sel.length) : '';
  $('#btn-export-all').disabled = !sel.length;
  $('#nav-albums').innerHTML = sel.length
    ? sel.map((a) => {
      const active = S.view === 'album' && S.album && S.album.path === a.path;
      const pct = a.nTracks ? (100 * a.nValidated) / a.nTracks : 0;
      return `<button class="nav-album${active ? ' active' : ''}" data-p="${esc(a.path)}">
        <div class="n">${esc(a.name)}</div>
        <div class="m"><span>${a.nValidated}/${a.nTracks} piste(s)</span><span class="badge ${a.status}">${STATUS_LABEL[a.status]}</span></div>
        <div class="progress"><div style="width:${pct}%"></div></div></button>`;
    }).join('')
    : '<div class="nav-empty">Aucun album retenu. Ouvrez la bibliothèque et cochez les albums à garder.</div>';
  $$('.nav-album').forEach((b) => (b.onclick = () => { drawer(false); openAlbum(b.dataset.p, false); }));
}
// Met à jour le résumé de l'album ouvert (menu, bibliothèque) sans rescanner.
function syncSummary() {
  const a = S.album;
  if (!a) return;
  const s = S.albums.find((x) => x.path === a.path);
  if (!s) return;
  s.nValidated = a.tracks.filter((t) => t.validated || t.skip).length;
  s.status = a.exportedTo ? 'exported' : a.validated ? 'validated' : 'analyzed';
  clearTimeout(S.navTimer);
  S.navTimer = setTimeout(renderNav, 200);
}

// ------------------------------------------------------------------ album
async function openAlbum(path, force) {
  leaveAlbum();
  busy(true, force ? 'Nouvelle analyse…' : 'Analyse de l\'album…');
  let a;
  try {
    a = await invoke('open_album', { path, force });
  } catch (e) {
    busy(false);
    toast(String(e), true, 6000);
    return;
  }
  busy(false);
  S.album = a;
  a.parts = a.parts || { intro: null, title: null, gap: null, outro: null };
  S.views = {};
  S.idx = -1;
  localStorage.setItem('lastAlbum', path);
  // Découpage déplié tant que l'album n'a pas été réglé (ou sur grand écran).
  const untouched = a.tracks.every((t) => !t.validated) && Object.values(a.parts).every((v) => v == null);
  $('#parts-card').classList.toggle('collapsed', !(window.innerWidth >= 1250 || untouched));
  show('album');
  syncSummary();
  renderParts();
  renderStrip();
  const first = a.tracks.findIndex((t) => !t.validated && !t.skip);
  await selectTrack(first >= 0 ? first : 0);
  $('#view-album .wrap').scrollTop = 0;
  if (a.analysisMs) toast(`Analyse : ${a.tracks.length} piste(s) en ${(a.analysisMs / 1000).toFixed(1)} s`);
}
$('#parts-toggle').onclick = () => $('#parts-card').classList.toggle('collapsed');

function updateAlbumSub() {
  const a = S.album;
  const nv = a.tracks.filter((t) => t.validated || t.skip).length;
  const ok = a.tracks.filter((t) => !t.skip && !t.error);
  const len = median(ok.map((t) => storyLen(t)));
  $('#album-sub').textContent = `Histoire ≈ ${fmt(len, 0)} en moyenne · dossier : ${a.outName || defaultOutName()}`;
  $('#strip-stats').textContent = `· ${nv}/${a.tracks.length}`;
}
function defaultOutName() {
  const s = S.albums.find((x) => x.path === S.album.path);
  return (s && s.outName) || S.album.name;
}
function storyStartEff(t) {
  const o = S.album.options, c = t.cuts;
  return o.removeIntro ? (o.extractTitle ? c.storyStart : c.introEnd) : 0;
}
function storyLen(t) {
  const o = S.album.options;
  return Math.max(0, (o.removeOutro ? t.cuts.outroStart : t.duration) - storyStartEff(t));
}

// Vrai si la majorité des pistes de l'album ont un jingle de transition après le titre :
// une piste sans jingle détecté mérite alors une vérification.
function albumHasJingle() {
  const tr = S.album.tracks.filter((t) => t.auto.introFound);
  return tr.length >= 2 && tr.filter((t) => t.auto.transitionFound).length * 2 > tr.length;
}
function trackWarn(t) {
  const o = S.album.options;
  const p = S.album.parts;
  const w = [];
  if (t.error) w.push('erreur de lecture');
  if (o.removeIntro && p.intro == null && !t.auto.introFound) w.push('intro non trouvée');
  else if (o.removeIntro && p.intro == null && t.auto.introConf < 0.5) w.push('intro incertaine');
  if (o.removeIntro && o.extractTitle && p.title == null && !t.auto.titleFound) w.push('titre non trouvé');
  else if (o.removeIntro && o.extractTitle && p.gap == null && t.auto.introFound && !t.auto.transitionFound && albumHasJingle()) w.push('jingle non trouvé');
  if (o.removeOutro && p.outro == null && !t.auto.outroFound) w.push('outro non trouvée');
  return w;
}

// ------------------------------------------------------------------ découpage de l'album (durées des parties)
const PARTS = [
  { k: 'intro', label: 'Intro', color: 'var(--c-intro)', opt: 'removeIntro', ask: 'Durée de l\'intro (secondes), pour toutes les pistes :' },
  { k: 'title', label: 'Titre', color: 'var(--c-title)', opt: 'extractTitle', ask: 'Durée du titre (secondes), pour toutes les pistes :' },
  { k: 'gap', label: 'Jingle / pause', color: 'var(--c-gap)', opt: null, ask: 'Durée du jingle ou de la pause entre titre et histoire (secondes) :' },
  { k: 'outro', label: 'Outro', color: 'var(--c-outro)', opt: 'removeOutro', ask: 'Durée de l\'outro (secondes), pour toutes les pistes :' },
];
function durs(t, c = t.cuts) {
  return { intro: c.introEnd, title: c.titleEnd - c.introEnd, gap: c.storyStart - c.titleEnd, outro: t.duration - c.outroStart };
}
function setDurs(t, d) {
  const c = t.cuts;
  c.introEnd = Math.max(0, d.intro);
  c.titleEnd = c.introEnd + Math.max(0, d.title);
  c.storyStart = c.titleEnd + Math.max(0, d.gap);
  c.outroStart = t.duration - Math.max(0, d.outro);
  sanitize(t);
}
// Réapplique les durées fixées de l'album à une piste.
function applyFixed(t) {
  const p = S.album.parts;
  const d = durs(t);
  for (const { k } of PARTS) if (p[k] != null && !isManual(t, k)) d[k] = p[k];
  setDurs(t, d);
}
const isManual = (t, k) => !!(t.manual && t.manual[k]);
const MARKER_PART = { introEnd: 'intro', titleEnd: 'title', storyStart: 'gap', outroStart: 'outro' };
const nManual = (k) => S.album.tracks.filter((t) => isManual(t, k)).length;
function partEnabled(k) {
  const o = S.album.options;
  if (k === 'intro') return o.removeIntro;
  if (k === 'title' || k === 'gap') return o.removeIntro && o.extractTitle;
  return o.removeOutro;
}
function setPart(k, v) {
  const a = S.album;
  a.parts[k] = v;
  let unvalidated = 0;
  for (const t of a.tracks) {
    if (t.error || isManual(t, k)) continue;
    const d = durs(t);
    d[k] = v != null ? v : durs(t, t.auto.cuts)[k];
    setDurs(t, d);
    if (t.validated) { t.validated = false; unvalidated++; }
  }
  if (unvalidated) a.validated = false;
  scheduleSave();
  updateParts();
  renderStrip();
  refreshTrack(false);
}
function renderParts() {
  const a = S.album;
  const o = a.options;
  const ok = a.tracks.filter((t) => !t.error);
  $('#parts').innerHTML = PARTS.map(({ k, label, color, opt }) => {
    const en = partEnabled(k);
    const sw = opt
      ? `<input type="checkbox" data-opt="${opt}"${o[opt] ? ' checked' : ''}${opt === 'extractTitle' && !o.removeIntro ? ' disabled' : ''} />`
      : '<span class="sw-none"></span>';
    const verb = { intro: 'retirer', title: 'à part', gap: 'retirer', outro: 'retirer' }[k];
    return `<div class="part${en ? '' : ' off'}" data-k="${k}">
      <label class="pname">${sw}<span class="sw-dot" style="background:${color}"></span><span>${label} <span class="muted small">${verb}</span><span class="pman small"></span></span></label>
      <div class="ctl">
        <button class="btn" data-step="-1" title="-0,1 s (maintenir pour répéter)">&minus;</button>
        <button class="val" data-edit title="Saisir une durée"></button>
        <button class="btn" data-step="1" title="+0,1 s">+</button>
        <button class="btn autob" data-auto title="Durée détectée pour chaque piste">Auto</button>
      </div></div>`;
  }).join('');
  updateParts();
  $$('#parts [data-opt]').forEach((c) => (c.onchange = () => {
    a.options[c.dataset.opt] = c.checked;
    scheduleSave();
    renderParts();
    renderStrip();
    refreshTrack();
  }));
  $$('#parts .part').forEach((row) => {
    const k = row.dataset.k;
    const cur = () => (a.parts[k] != null ? a.parts[k] : Math.round(median(ok.map((t) => durs(t)[k])) * 10) / 10);
    row.querySelector('[data-auto]').onclick = () => setPart(k, null);
    row.querySelector('[data-edit]').onclick = async () => {
      const r = await ask(PARTS.find((p) => p.k === k).ask + '\n(vide = Auto)', { input: a.parts[k] != null ? num1(a.parts[k]) : num1(cur()), ok: 'Appliquer', inputMode: 'decimal' });
      if (r === null) return;
      const v = parseFloat(r.replace(',', '.'));
      setPart(k, r.trim() === '' || !isFinite(v) ? null : Math.max(0, Math.round(v * 100) / 100));
    };
    row.querySelectorAll('[data-step]').forEach((b) => holdRepeat(b, () => {
      const v = Math.max(0, Math.round((cur() + 0.1 * +b.dataset.step) * 10) / 10);
      setPart(k, v);
    }));
  });
}
// Met à jour les valeurs affichées du découpage, sans reconstruire les boutons.
function updateParts() {
  const a = S.album;
  const ok = a.tracks.filter((t) => !t.error);
  $$('#parts .part').forEach((row) => {
    const k = row.dataset.k;
    const fixed = a.parts[k];
    let val;
    if (fixed != null) val = `${num1(fixed)} s`;
    else {
      const vs = ok.map((t) => durs(t)[k]);
      const lo = Math.min(...vs), hi = Math.max(...vs);
      val = !vs.length ? '--' : hi - lo < 0.15 ? `${num1(median(vs))} s` : `${num1(lo)}–${num1(hi)}`;
    }
    const v = row.querySelector('.val');
    v.textContent = val;
    v.className = `val ${fixed != null ? 'fixed' : 'auto'}`;
    row.querySelector('.autob').classList.toggle('on', fixed == null);
    const n = nManual(k);
    row.querySelector('.pman').textContent = n ? ` · ${n} ajustée${n > 1 ? 's' : ''} à la main` : '';
  });
  const kept = { intro: 'Intro gardée', title: 'Titre non séparé', outro: 'Outro gardée' };
  $('#parts-sum').textContent = PARTS.map(({ k, label }) => {
    if (!partEnabled(k)) return k === 'gap' ? null : kept[k];
    return `${label.split(' ')[0]} ${a.parts[k] != null ? num1(a.parts[k]) + ' s' : 'auto'}`;
  }).filter(Boolean).join(' · ');
}
// Bouton « maintenir pour répéter ». L'arrêt est écouté sur toute la fenêtre :
// il se produit même si le doigt glisse hors du bouton.
const HOLD = { t1: null, t2: null };
function holdStop() { clearTimeout(HOLD.t1); clearInterval(HOLD.t2); HOLD.t1 = HOLD.t2 = null; }
for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, holdStop);
document.addEventListener('visibilitychange', holdStop);
function holdRepeat(btn, fn) {
  btn.onpointerdown = (e) => {
    e.preventDefault();
    holdStop();
    fn();
    let n = 0;
    HOLD.t1 = setTimeout(() => (HOLD.t2 = setInterval(() => {
      // Sécurité : jamais plus de 10 s de répétition, ni sur un bouton retiré.
      if (!btn.isConnected || ++n > 110) return holdStop();
      fn();
    }, 90)), 450);
  };
  btn.onpointerleave = holdStop;
}

// ------------------------------------------------------------------ bandeau des pistes
function renderStrip() {
  const a = S.album;
  $('#track-strip').innerHTML = a.tracks.map((t, i) => {
    const cls = t.skip ? 'skip' : t.validated ? 'ok' : trackWarn(t).length ? 'warn' : '';
    return `<button class="tchip ${cls}${i === S.idx ? ' sel' : ''}" data-i="${i}" title="${esc(t.name)}">${i + 1}</button>`;
  }).join('');
  $$('#track-strip .tchip').forEach((b) => (b.onclick = () => {
    selectTrack(+b.dataset.i, { play: true });
    if (!isWide() || window.innerWidth < 1250) $('.checker').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  updateAlbumSub();
  syncSummary();
}
function renderTrackRow() { clearTimeout(S.rowTimer); S.rowTimer = setTimeout(() => { renderStrip(); renderTrackInfo(); renderPartsSoon(); }, 250); }
function renderPartsSoon() { clearTimeout(S.partsTimer); S.partsTimer = setTimeout(updateParts, 300); }

// ------------------------------------------------------------------ carte de la piste
const cur = () => (S.album && S.idx >= 0 ? S.album.tracks[S.idx] : null);

async function selectTrack(i, { play = false } = {}) {
  const a = S.album;
  if (!a || i < 0 || i >= a.tracks.length) return;
  stopAudio();
  S.idx = i;
  const t = a.tracks[i];
  $$('#track-strip .tchip').forEach((b) => b.classList.toggle('sel', +b.dataset.i === i));
  $('#track-name').value = t.name;
  renderTrackInfo();
  if (t.error) toast(t.error, true, 6000);
  if (!S.views[t.path]) {
    try {
      S.views[t.path] = await invoke('track_view', { path: t.path });
    } catch (e) {
      toast(String(e), true);
      return;
    }
  }
  if (S.idx !== i) return;
  setupWaves(t, S.views[t.path]);
  selectMarker(S.marker);
  if (play && $('#auto-play').checked) playPreset('preview', $('[data-play="preview"]'));
}
function renderTrackInfo() {
  const t = cur();
  if (!t) return;
  const a = S.album;
  $('#tr-num').textContent = `Piste ${S.idx + 1} / ${a.tracks.length}`;
  const st = $('#tr-state');
  const w = trackWarn(t);
  st.className = t.skip ? 'skip' : t.validated ? 'ok' : w.length ? 'warn' : '';
  st.textContent = t.skip ? 'exclue' : t.validated ? '✓ validée' : w.length ? 'à vérifier' : 'non validée';
  $('#track-warn').innerHTML = w.map((x) => `<span class="tag w">&#9888; ${x}</span>`).join('');
  const o = a.options, c = t.cuts;
  const parts = [];
  const d = durs(t);
  const lab = (k, name) => `${name} ${num1(d[k])} s${isManual(t, k) ? ' ✎' : ''}`;
  if (o.removeIntro) parts.push(lab('intro', 'intro'));
  if (o.removeIntro && o.extractTitle) parts.push(lab('title', 'titre'), lab('gap', 'jingle'));
  if (o.removeOutro) parts.push(lab('outro', 'outro'));
  if (PARTS.some(({ k }) => isManual(t, k))) parts.push('✎ = ajusté à la main');
  $('#track-meta').textContent = `${fmt(t.duration, 0)} → histoire ${fmt(storyLen(t), 0)}${parts.length ? ' · ' + parts.join(' · ') : ''}`;
  $('#btn-skip').classList.toggle('on', t.skip);
  $('#btn-skip').textContent = t.skip ? 'Exclue' : 'Exclure';
  $('#tail-block').hidden = !o.removeOutro;
  $('#tr-prev').disabled = S.idx <= 0;
  $('#tr-next').disabled = S.idx >= a.tracks.length - 1;
  $('#btn-validate').innerHTML = S.idx >= a.tracks.length - 1 ? '&#10003; Valider' : '&#10003; Valider &#8250;';
}
// Rafraîchit la piste affichée après un changement global.
function refreshTrack(fit = true) {
  renderTrackInfo();
  if (S.wHead && cur()) {
    if (fit) { S.wHead.fit(); S.wTail.fit(); resizeWaves(); }
    selectMarker(S.marker);
  }
}

$('#track-name').oninput = () => { const t = cur(); t.name = $('#track-name').value; scheduleSave(); };
$('#tr-prev').onclick = () => goTrack(-1);
$('#tr-next').onclick = () => goTrack(1);

// Change de piste avec une petite animation de glissement.
async function goTrack(dir, fromSwipe = false) {
  const a = S.album;
  const j = S.idx + dir;
  if (!a || j < 0 || j >= a.tracks.length) { if (fromSwipe) bounceCard(); return false; }
  const card = $('#track-card');
  const w = card.offsetWidth;
  card.classList.add('anim');
  card.style.transform = `translateX(${-dir * w * 0.6}px)`;
  card.style.opacity = '0';
  await new Promise((r) => setTimeout(r, 160));
  card.classList.remove('anim');
  card.style.transform = `translateX(${dir * w * 0.4}px)`;
  const p = selectTrack(j, { play: true });
  requestAnimationFrame(() => {
    card.classList.add('anim');
    card.style.transform = '';
    card.style.opacity = '';
  });
  await p;
  return true;
}
function bounceCard() {
  const card = $('#track-card');
  card.classList.add('anim');
  card.style.transform = '';
  card.style.opacity = '';
}

// Glisser la carte à gauche / droite pour changer de piste.
(function setupSwipe() {
  const card = $('#track-card');
  let sw = null;
  card.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('canvas, input, [data-nudge]')) return;
    sw = { x: e.clientX, y: e.clientY, id: e.pointerId, on: false };
  });
  card.addEventListener('pointermove', (e) => {
    if (!sw || e.pointerId !== sw.id) return;
    const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
    if (!sw.on) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; }
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        sw.on = true;
        card.setPointerCapture(e.pointerId);
        card.classList.remove('anim');
      } else return;
    }
    const edge = (dx > 0 && S.idx <= 0) || (dx < 0 && S.idx >= S.album.tracks.length - 1);
    card.style.transform = `translateX(${edge ? dx * 0.3 : dx}px)`;
    card.style.opacity = String(1 - Math.min(0.5, Math.abs(dx) / card.offsetWidth));
  });
  const end = (e) => {
    if (!sw || e.pointerId !== sw.id) return;
    const was = sw.on;
    const dx = e.clientX - sw.x;
    sw = null;
    if (!was) return;
    S.swallowClick = true;
    setTimeout(() => (S.swallowClick = false), 350);
    if (Math.abs(dx) > Math.min(90, card.offsetWidth * 0.22)) goTrack(dx < 0 ? 1 : -1, true);
    else bounceCard();
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', (e) => { if (sw && sw.on) bounceCard(); sw = null; });
  // Un glissement ne doit pas déclencher le bouton sous le doigt.
  card.addEventListener('click', (e) => { if (S.swallowClick) { e.stopPropagation(); e.preventDefault(); S.swallowClick = false; } }, true);
})();

$('#btn-validate').onclick = () => {
  const t = cur();
  if (!t) return;
  const a = S.album;
  t.validated = true;
  if (a.tracks.every((x) => x.validated || x.skip)) a.validated = true;
  scheduleSave();
  renderStrip();
  renderTrackInfo();
  if (S.idx + 1 < a.tracks.length) goTrack(1);
  else if (a.validated) toast('Album entièrement validé ✓ — exportez-le ou passez à l\'album suivant (menu ☰).', false, 5000);
  else {
    const k = a.tracks.findIndex((x) => !x.validated && !x.skip);
    toast(`Dernière piste. Il reste des pistes à valider (n° ${k + 1}).`);
  }
};
$('#btn-skip').onclick = () => {
  const t = cur();
  t.skip = !t.skip;
  scheduleSave();
  renderStrip();
  renderTrackInfo();
};
$('#btn-reset').onclick = () => {
  const t = cur();
  t.cuts = { ...t.auto.cuts };
  t.manual = { intro: false, title: false, gap: false, outro: false };
  applyFixed(t);
  updateParts();
  t.validated = false;
  scheduleSave();
  renderStrip();
  refreshTrack();
};
$('#btn-validate-all').onclick = async () => {
  const a = S.album;
  const w = a.tracks.filter((t) => !t.validated && !t.skip && trackWarn(t).length).length;
  if (w && !(await ask(`${w} piste(s) ont un avertissement (⚠).\nTout valider quand même ?`, { ok: 'Tout valider' }))) return;
  a.tracks.forEach((t) => { if (!t.error) t.validated = true; });
  a.validated = true;
  scheduleSave();
  renderStrip();
  renderTrackInfo();
  toast('Toutes les pistes sont validées.');
};

function scheduleSave() {
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(flushSave, 500);
}
function flushSave() {
  if (!S.album) return;
  clearTimeout(S.saveTimer);
  S.saveTimer = null;
  invoke('save_album', { album: S.album }).catch((e) => toast('Sauvegarde impossible : ' + e, true));
}

// ------------------------------------------------------------------ export
function exportMsg(r) {
  return `${r.count} histoire(s)${r.titles ? ` + ${r.titles} titre(s)` : ''}`;
}
$('#btn-export').onclick = async () => {
  const a = S.album;
  const pending = a.tracks.filter((t) => !t.validated && !t.skip).length;
  if (pending && !(await ask(`${pending} piste(s) pas encore validée(s).\nExporter quand même avec les réglages actuels ?`, { ok: 'Exporter' }))) return;
  flushSave();
  stopAudio();
  busy(true, 'Export…');
  try {
    const r = await invoke('export_album', { album: a });
    busy(false);
    if (r.errors.length) {
      toast(`${r.count} exportée(s), ${r.errors.length} erreur(s) : ${r.errors[0]}`, true, 9000);
    } else {
      a.exportedTo = r.dir;
      a.validated = true;
      syncSummary();
      const next = selectedAlbums().find((x) => x.path !== a.path && x.status !== 'exported');
      const go = await ask(`${exportMsg(r)} exporté(s) en ${(r.ms / 1000).toFixed(1)} s dans :\n${r.dir}`, { ok: next ? 'Album suivant ›' : 'OK', cancel: next ? 'Rester' : null });
      if (go && next) openAlbum(next.path, false);
    }
  } catch (e) {
    busy(false);
    toast(String(e), true, 8000);
  }
};

$('#btn-export-all').onclick = async () => {
  drawer(false);
  const sel = selectedAlbums();
  if (!sel.length) return;
  const settings = await call('get_settings');
  const dir = settings.exportDir || settings.defaultExportDir;
  const unchecked = sel.reduce((n, a) => n + Math.max(0, a.nTracks - a.nValidated), 0);
  const msg = `Exporter ${sel.length} album(s) dans :\n${dir}\n\nUn dossier propre par album (histoires + sous-dossier « titres »).` +
    (unchecked ? `\n\n${unchecked} piste(s) n'ont pas été validées : la détection automatique et les durées fixées seront utilisées.` : '');
  if (!(await ask(msg, { ok: 'Tout exporter' }))) return;
  flushSave();
  stopAudio();
  S.cancelAll = false;
  const done = [], failed = [];
  let stories = 0, titles = 0;
  const t0 = performance.now();
  for (let k = 0; k < sel.length && !S.cancelAll; k++) {
    const s = sel[k];
    busy(true, `Album ${k + 1}/${sel.length} · ${s.name}`);
    try {
      const a = S.album && S.album.path === s.path ? S.album : await invoke('open_album', { path: s.path, force: false });
      if (S.cancelAll) break;
      $('#busy-label').textContent = `Export ${k + 1}/${sel.length} · ${s.name}`;
      const r = await invoke('export_album', { album: a });
      stories += r.count; titles += r.titles;
      if (r.errors.length) failed.push(`${s.name} : ${r.errors[0]}`);
      else {
        done.push(s.name);
        s.status = 'exported';
        s.nValidated = s.nTracks;
        if (S.album && S.album.path === s.path) { S.album.exportedTo = r.dir; S.album.validated = true; }
      }
    } catch (e) {
      failed.push(`${s.name} : ${e}`);
    }
  }
  busy(false);
  renderNav();
  renderLibrary();
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  await ask(`${done.length}/${sel.length} album(s) exporté(s) en ${secs} s : ${stories} histoire(s)${titles ? `, ${titles} titre(s)` : ''}.\nDossier : ${dir}` +
    (S.cancelAll ? '\n\nExport interrompu.' : '') + (failed.length ? `\n\nErreurs :\n${failed.join('\n')}` : ''), { cancel: null });
};

// ------------------------------------------------------------------ menu album
$('#btn-more').onclick = (ev) => {
  const m = $('#menu');
  m.hidden = false;
  const r = ev.currentTarget.getBoundingClientRect();
  m.style.top = `${r.bottom + 4}px`;
  m.style.left = `${Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth))}px`;
  ev.stopPropagation();
};
document.addEventListener('click', (e) => { if (!$('#menu').hidden && !$('#menu').contains(e.target)) $('#menu').hidden = true; });
$$('#menu button').forEach((b) => (b.onclick = async () => {
  $('#menu').hidden = true;
  const t = cur();
  const a = S.album;
  switch (b.dataset.act) {
    case 'rename': {
      const r = await ask('Nom du dossier exporté pour cet album :', { input: a.outName || defaultOutName(), ok: 'Renommer' });
      if (r === null) return;
      a.outName = r.trim() && r.trim() !== defaultOutName() ? r.trim() : null;
      scheduleSave();
      updateAlbumSub();
      break;
    }
    case 'reanalyze':
      if (!(await ask('Relancer la détection automatique ?\nLes durées fixées et vos ajustements de cet album seront remplacés.', { ok: 'Ré-analyser' }))) return;
      await openAlbum(a.path, true);
      break;
    case 'tpl-intro':
    case 'tpl-outro': {
      if (!t) return;
      const kind = b.dataset.act === 'tpl-intro' ? 'intro' : 'outro';
      const name = await ask('Nom du modèle :', { input: `${a.name} (${kind})`, ok: 'Mémoriser' });
      if (!name) return;
      await call('add_template', { track: t, kind, name });
      toast('Modèle mémorisé : il sera recherché dans les autres albums.');
      break;
    }
    case 'open-export':
      if (a.exportedTo) invoke('reveal', { path: a.exportedTo }).catch(() => toast(a.exportedTo));
      else toast('Album pas encore exporté.');
      break;
    case 'unselect':
      S.selected.delete(a.path);
      selectionChanged();
      leaveAlbum();
      S.album = null;
      show('library');
      toast('Album retiré de vos albums.');
      break;
    case 'forget':
      if (!(await ask('Oublier les réglages et validations de cet album ?', { ok: 'Oublier' }))) return;
      await call('forget_album', { path: a.path });
      await openAlbum(a.path, true);
      break;
  }
}));

function sanitize(t) {
  const c = t.cuts, d = t.duration;
  const cl = (v) => Math.min(Math.max(v, 0), d);
  c.introEnd = cl(c.introEnd);
  c.titleEnd = Math.max(cl(c.titleEnd), c.introEnd);
  c.storyStart = Math.max(cl(c.storyStart), c.titleEnd);
  c.outroStart = Math.max(cl(c.outroStart), c.storyStart);
}

// ------------------------------------------------------------------ marqueurs
$$('#marker-chips .chip').forEach((c) => (c.onclick = () => selectMarker(c.dataset.m)));
function markerAvailable(m) {
  const o = S.album.options;
  if (m === 'introEnd') return o.removeIntro;
  if (m === 'titleEnd' || m === 'storyStart') return o.removeIntro && o.extractTitle;
  if (m === 'outroStart') return o.removeOutro;
  return true;
}
function selectMarker(m) {
  if (!markerAvailable(m)) m = MARKERS.find(markerAvailable) || m;
  S.marker = m;
  const any = MARKERS.some(markerAvailable);
  $('.marker-bar').hidden = !any;
  $$('#marker-chips .chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.m === m);
    c.hidden = !markerAvailable(c.dataset.m);
  });
  const t = cur();
  $('#marker-time').textContent = t ? fmt(t.cuts[m]) : '--';
  const v = m === 'outroStart' ? S.wTail : S.wHead;
  if (v && t) v.ensureVisible(t.cuts[m]);
  drawAll();
}
function setMarker(m, val, linkStory = true) {
  const t = cur();
  const c = t.cuts;
  const old = c[m];
  c[m] = val;
  // Fin titre / début histoire liés quand ils coïncident.
  if (m === 'titleEnd' && linkStory && Math.abs(c.storyStart - old) < 1e-6) c.storyStart = val;
  if (m === 'introEnd' && !S.album.options.extractTitle) { c.titleEnd = Math.max(c.titleEnd, val); c.storyStart = Math.max(c.storyStart, val); }
  // Contraintes d'ordre (le marqueur déplacé pousse les autres).
  const d = t.duration;
  c[m] = Math.min(Math.max(c[m], 0), d);
  if (m === 'introEnd') { c.titleEnd = Math.max(c.titleEnd, c.introEnd); c.storyStart = Math.max(c.storyStart, c.titleEnd); c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (m === 'titleEnd') { c.titleEnd = Math.max(c.titleEnd, c.introEnd); c.storyStart = Math.max(c.storyStart, c.titleEnd); c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (m === 'storyStart') { c.storyStart = Math.max(c.storyStart, c.titleEnd); c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (m === 'outroStart') { c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (t.validated) { t.validated = false; S.album.validated = false; }
  t.manual = t.manual || { intro: false, title: false, gap: false, outro: false };
  t.manual[MARKER_PART[m]] = true;
  $('#marker-time').textContent = fmt(c[S.marker]);
  scheduleSave();
  drawAll();
}
$$('[data-nudge]').forEach((b) => holdRepeat(b, () => {
  const t = cur();
  if (!t) return;
  setMarker(S.marker, t.cuts[S.marker] + parseFloat(b.dataset.nudge));
  renderTrackRow();
}));

// ------------------------------------------------------------------ audio
let actx = null;
const player = { src: null, segs: [], start: 0, raf: 0, btn: null };
function stopAudio() {
  player.token = (player.token || 0) + 1;
  if (player.src) { try { player.src.stop(); } catch (e) {} player.src = null; }
  cancelAnimationFrame(player.raf);
  if (player.btn) player.btn.classList.remove('playing');
  player.btn = null;
  S.playhead = null;
  drawAll();
}
// Joue une suite d'extraits [début, fin] de la piste courante, séparés par un court silence.
async function playSegments(segs, btn) {
  const t = cur();
  if (!t) return;
  stopAudio();
  segs = segs.map(([a, b]) => [Math.max(0, a), Math.min(t.duration, b)]).filter(([a, b]) => b - a >= 0.05);
  if (!segs.length) return;
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === 'suspended') await actx.resume();
  const token = player.token;
  if (btn) { btn.classList.add('playing'); player.btn = btn; }
  let clips;
  try {
    clips = await Promise.all(segs.map(([a, b]) => invoke('clip', { path: t.path, start: a, end: b })));
  } catch (e) { toast(String(e), true); stopAudio(); return; }
  if (token !== player.token) return;
  const GAP = 0.4;
  const pcms = clips.map((buf) => {
    const ab = buf instanceof ArrayBuffer ? buf : new Uint8Array(buf).buffer;
    return { sr: new DataView(ab).getUint32(0, true), pcm: new Int16Array(ab, 4, (ab.byteLength - 4) >> 1) };
  });
  const sr = pcms[0].sr;
  const gapN = Math.round(GAP * sr);
  const total = pcms.reduce((n, p) => n + p.pcm.length, 0) + gapN * (pcms.length - 1);
  const audio = actx.createBuffer(1, Math.max(1, total), sr);
  const ch = audio.getChannelData(0);
  const map = [];
  let off = 0;
  pcms.forEach((p, k) => {
    for (let i = 0; i < p.pcm.length; i++) ch[off + i] = p.pcm[i] / 32768;
    map.push({ off: off / sr, len: p.pcm.length / sr, t0: segs[k][0] });
    off += p.pcm.length + gapN;
  });
  const src = actx.createBufferSource();
  src.buffer = audio;
  src.connect(actx.destination);
  src.onended = () => { if (player.src === src) stopAudio(); };
  player.src = src;
  player.start = actx.currentTime;
  if (btn) { btn.classList.add('playing'); player.btn = btn; }
  src.start();
  const tick = () => {
    if (player.src !== src) return;
    const e = actx.currentTime - player.start;
    const m = map.find((x) => e >= x.off && e < x.off + x.len);
    S.playhead = m ? m.t0 + (e - m.off) : null;
    drawAll();
    player.raf = requestAnimationFrame(tick);
  };
  tick();
}
const playRange = (t0, t1, btn) => playSegments([[t0, t1]], btn);
function playPreset(kind, btn) {
  const t = cur();
  if (!t) return;
  const c = t.cuts, o = S.album.options;
  if (player.src && player.btn === btn && btn) return stopAudio();
  switch (kind) {
    case 'stop': return stopAudio();
    case 'preview': {
      // Ce qu'entendra l'enfant : le titre seul, puis le début de l'histoire.
      const s = storyStartEff(t);
      const segs = [];
      if (o.removeIntro && o.extractTitle && c.titleEnd - c.introEnd > 0.1) segs.push([c.introEnd, c.titleEnd]);
      segs.push([s, s + 5]);
      return playSegments(segs, btn);
    }
    case 'introJoin': return playRange(c.introEnd - 2.5, c.introEnd + 2, btn);
    case 'title': return c.titleEnd - c.introEnd > 0.1 ? playRange(c.introEnd, c.titleEnd, btn) : toast('Pas de titre pour cette piste.');
    case 'storyStart': return playRange(storyStartEff(t), storyStartEff(t) + 6, btn);
    case 'storyEnd': { const e = o.removeOutro ? c.outroStart : t.duration; return playRange(e - 6, e, btn); }
    case 'outroJoin': return playRange(c.outroStart - 2, c.outroStart + 2.5, btn);
  }
}
$$('[data-play]').forEach((b) => (b.onclick = () => playPreset(b.dataset.play, b)));

// ------------------------------------------------------------------ formes d'onde
class WaveView {
  constructor(canvas, kind) {
    this.cv = canvas;
    this.kind = kind;
    this.ctx = canvas.getContext('2d');
    this.pointers = new Map();
    this.drag = null;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
  }
  setData(track, wave, duration) {
    this.track = track;
    this.wave = wave;
    this.duration = duration;
    this.dataT0 = Math.max(0, wave.t0 - wave.hop / 2);
    this.dataT1 = Math.min(duration, wave.t0 + wave.peaks.length * wave.hop);
    if (this.kind === 'tail') this.dataT1 = duration;
    this.fit();
  }
  markers() {
    const o = S.album.options;
    if (this.kind === 'head') {
      const m = [];
      if (o.removeIntro) m.push('introEnd');
      if (o.removeIntro && o.extractTitle) m.push('titleEnd', 'storyStart');
      return m;
    }
    return o.removeOutro ? ['outroStart'] : [];
  }
  fit() {
    const c = this.track.cuts;
    if (this.kind === 'head') {
      const o = S.album.options;
      const last = o.removeIntro ? (o.extractTitle ? c.storyStart : c.introEnd) : 0;
      this.v0 = this.dataT0;
      this.v1 = Math.min(this.dataT1, Math.max(last + 6, 15));
    } else {
      this.v1 = this.dataT1;
      this.v0 = Math.max(this.dataT0, Math.min(this.duration - (this.duration - c.outroStart) - 6, this.duration - 15));
    }
    this.clampView();
  }
  clampView() {
    const span = Math.max(0.5, Math.min(this.v1 - this.v0, this.dataT1 - this.dataT0));
    if (this.v0 < this.dataT0) { this.v0 = this.dataT0; this.v1 = this.v0 + span; }
    if (this.v1 > this.dataT1) { this.v1 = this.dataT1; this.v0 = Math.max(this.dataT0, this.v1 - span); }
  }
  zoom(f, center) {
    const c = center ?? (this.v0 + this.v1) / 2;
    const span = Math.max(0.5, Math.min((this.v1 - this.v0) * f, this.dataT1 - this.dataT0));
    const r = (c - this.v0) / (this.v1 - this.v0);
    this.v0 = c - r * span;
    this.v1 = this.v0 + span;
    this.clampView();
    this.draw();
  }
  ensureVisible(t) {
    if (t < this.v0 || t > this.v1) {
      const span = this.v1 - this.v0;
      this.v0 = t - span / 2;
      this.v1 = t + span / 2;
      this.clampView();
    }
  }
  x2t(x) { return this.v0 + (x / this.w) * (this.v1 - this.v0); }
  t2x(t) { return ((t - this.v0) / (this.v1 - this.v0)) * this.w; }
  resize() {
    const r = this.cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    this.w = r.width;
    this.h = r.height;
    this.cv.width = Math.max(1, Math.round(r.width * dpr));
    this.cv.height = Math.max(1, Math.round(r.height * dpr));
    this.draw();
  }
  localX(e) { return e.clientX - this.cv.getBoundingClientRect().left; }
  hitMarker(x) {
    let best = null, bd = 22;
    for (const m of this.markers()) {
      const d = Math.abs(this.t2x(this.track.cuts[m]) - x);
      if (d < bd || (d === bd && m === S.marker)) { bd = d; best = m; }
    }
    return best;
  }
  down(e) {
    this.cv.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, this.localX(e));
    if (this.pointers.size === 2) {
      const xs = [...this.pointers.values()];
      this.pinch = { d: Math.abs(xs[0] - xs[1]) || 1, v0: this.v0, v1: this.v1, c: this.x2t((xs[0] + xs[1]) / 2) };
      this.drag = null;
      return;
    }
    const x = this.localX(e);
    const m = this.hitMarker(x);
    if (m) {
      if (m !== S.marker) selectMarker(m);
      this.drag = { type: 'marker', m, x0: x, moved: false };
    } else {
      this.drag = { type: 'pan', x0: x, v0: this.v0, v1: this.v1, moved: false };
    }
  }
  move(e) {
    if (!this.pointers.has(e.pointerId)) {
      // Survol : curseur adapté.
      this.cv.style.cursor = this.hitMarker(this.localX(e)) ? 'ew-resize' : 'crosshair';
      return;
    }
    this.pointers.set(e.pointerId, this.localX(e));
    if (this.pinch && this.pointers.size === 2) {
      const xs = [...this.pointers.values()];
      const d = Math.abs(xs[0] - xs[1]) || 1;
      const f = this.pinch.d / d;
      const span = Math.max(0.5, (this.pinch.v1 - this.pinch.v0) * f);
      const r = (this.pinch.c - this.pinch.v0) / (this.pinch.v1 - this.pinch.v0);
      this.v0 = this.pinch.c - r * span;
      this.v1 = this.v0 + span;
      this.clampView();
      this.draw();
      return;
    }
    if (!this.drag) return;
    const x = this.localX(e);
    if (Math.abs(x - this.drag.x0) > 4) this.drag.moved = true;
    if (!this.drag.moved) return;
    if (this.drag.type === 'marker') {
      const t = Math.min(Math.max(this.x2t(x), this.dataT0), this.dataT1);
      setMarker(this.drag.m, t);
    } else {
      const dt = ((x - this.drag.x0) / this.w) * (this.drag.v1 - this.drag.v0);
      this.v0 = this.drag.v0 - dt;
      this.v1 = this.drag.v1 - dt;
      this.clampView();
      this.draw();
    }
  }
  up(e) {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (!d.moved) {
      // Simple appui : écoute à partir de ce point.
      const t = this.x2t(this.localX(e));
      playRange(t, t + 4);
    } else if (d.type === 'marker') {
      renderTrackRow();
    }
  }
  wheel(e) {
    e.preventDefault();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const dt = (e.deltaX / this.w) * (this.v1 - this.v0);
      this.v0 += dt; this.v1 += dt; this.clampView(); this.draw();
    } else {
      this.zoom(e.deltaY > 0 ? 1.25 : 0.8, this.x2t(this.localX(e)));
    }
  }
  draw() {
    if (!this.track || !this.w) return;
    const g = this.ctx, dpr = this.dpr, W = this.w, H = this.h;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const c = this.track.cuts;
    const o = S.album.options;
    const top = 16, bot = H - 16, mid = (top + bot) / 2, amp = (bot - top) / 2;
    // Régions
    const region = (a, b, col) => {
      const x0 = Math.max(0, this.t2x(a)), x1 = Math.min(W, this.t2x(b));
      if (x1 > x0) { g.fillStyle = col; g.fillRect(x0, top - 4, x1 - x0, bot - top + 8); }
    };
    const regions = [];
    if (this.kind === 'head') {
      if (o.removeIntro) {
        regions.push([0, c.introEnd, 'rgba(255,107,107,.16)', '#ff6b6b']);
        if (o.extractTitle) {
          regions.push([c.introEnd, c.titleEnd, 'rgba(255,196,68,.18)', '#ffc444']);
          regions.push([c.titleEnd, c.storyStart, 'rgba(142,155,192,.16)', '#8e9bc0']);
          regions.push([c.storyStart, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
        } else regions.push([c.introEnd, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
      } else regions.push([0, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
    } else {
      if (o.removeOutro) {
        regions.push([0, c.outroStart, 'rgba(111,184,255,.06)', '#6fb8ff']);
        regions.push([c.outroStart, this.duration, 'rgba(255,107,107,.16)', '#ff6b6b']);
      } else regions.push([0, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
    }
    regions.forEach(([a, b, col]) => region(a, b, col));
    // Forme d'onde : une barre par pixel (max des crêtes).
    const wv = this.wave, pk = wv.peaks;
    const colorAt = (t) => { for (const r of regions) if (t >= r[0] && t < r[1]) return r[3]; return '#6fb8ff'; };
    for (let x = 0; x < W; x += 1) {
      const ta = this.x2t(x), tb = this.x2t(x + 1);
      let i0 = Math.floor((ta - wv.t0) / wv.hop), i1 = Math.ceil((tb - wv.t0) / wv.hop);
      if (i1 < 0 || i0 >= pk.length) continue;
      i0 = Math.max(0, i0); i1 = Math.min(pk.length, Math.max(i1, i0 + 1));
      let m = 0;
      for (let i = i0; i < i1; i++) if (pk[i] > m) m = pk[i];
      const hgt = Math.max(1, (m / 255) * amp);
      g.fillStyle = colorAt((ta + tb) / 2);
      g.fillRect(x, mid - hgt, 1, hgt * 2);
    }
    // Graduation
    g.fillStyle = '#8e9bc0';
    g.font = '11px system-ui';
    const span = this.v1 - this.v0;
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = steps.find((s) => (W / span) * s > 70) || 60;
    const ref = this.kind === 'tail' ? this.duration : 0;
    for (let t = ref - Math.floor((ref - this.v0) / step) * step; t <= this.v1 + 1e-9; t += step) {
      const x = this.t2x(t);
      g.fillRect(x, bot + 2, 1, 4);
      const lbl = this.kind === 'tail' ? `-${fmtShort(this.duration - t)}` : fmtShort(t);
      g.fillText(lbl, x + 3, H - 3);
    }
    // Marqueurs
    for (const m of this.markers()) {
      const x = this.t2x(c[m]);
      if (x < -20 || x > W + 20) continue;
      const sel = m === S.marker;
      g.strokeStyle = MCOLORS[m];
      g.lineWidth = sel ? 3 : 2;
      g.beginPath(); g.moveTo(x, top - 4); g.lineTo(x, bot + 4); g.stroke();
      g.fillStyle = MCOLORS[m];
      g.beginPath();
      g.arc(x, 9, sel ? 9 : 7, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#10131f';
      g.font = 'bold 10px system-ui';
      g.textAlign = 'center';
      g.fillText(MLABEL[m], x, 12.5);
      g.textAlign = 'start';
    }
    // Tête de lecture
    if (S.playhead != null && S.playhead >= this.v0 && S.playhead <= this.v1) {
      const x = this.t2x(S.playhead);
      g.fillStyle = '#ffffff';
      g.fillRect(x - 0.75, top - 4, 1.5, bot - top + 8);
    }
  }
}

function setupWaves(track, view) {
  if (!S.wHead) S.wHead = new WaveView($('#wave-head'), 'head');
  if (!S.wTail) S.wTail = new WaveView($('#wave-tail'), 'tail');
  S.wHead.setData(track, view.head, view.duration);
  S.wTail.setData(track, view.tail, view.duration);
  resizeWaves();
}
function resizeWaves() { if (S.wHead && S.view === 'album') { S.wHead.resize(); if (!$('#tail-block').hidden) S.wTail.resize(); } }
function drawAll() { if (S.wHead) { S.wHead.draw(); S.wTail.draw(); } }
window.addEventListener('resize', () => requestAnimationFrame(() => { resizeWaves(); if (isWide()) drawer(false); }));
$$('[data-zoom]').forEach((b) => (b.onclick = () => {
  const [k, d] = b.dataset.zoom.split(':');
  const v = k === 'head' ? S.wHead : S.wTail;
  if (!v) return;
  if (d === '0') { v.fit(); v.draw(); } else v.zoom(d === '1' ? 0.5 : 2);
}));

// ------------------------------------------------------------------ clavier (bureau)
document.addEventListener('keydown', (e) => {
  if (S.view !== 'album' || !cur() || !$('#dlg').hidden) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const step = e.shiftKey ? 0.5 : e.altKey ? 0.01 : 0.05;
  switch (e.key) {
    case ' ': e.preventDefault(); player.src ? stopAudio() : playPreset('preview', $('[data-play="preview"]')); break;
    case 'ArrowLeft': case 'p': case 'P': e.preventDefault(); goTrack(-1); break;
    case 'ArrowRight': case 'n': case 'N': e.preventDefault(); goTrack(1); break;
    case ',': case '<': e.preventDefault(); setMarker(S.marker, cur().cuts[S.marker] - step); renderTrackRow(); break;
    case '.': case '>': e.preventDefault(); setMarker(S.marker, cur().cuts[S.marker] + step); renderTrackRow(); break;
    case '1': case '2': case '3': case '4': selectMarker(MARKERS[+e.key - 1]); break;
    case 'Enter': e.preventDefault(); $('#btn-validate').click(); break;
    case 't': case 'T': playPreset('title'); break;
    case 'Escape': stopAudio(); break;
  }
});

// ------------------------------------------------------------------ réglages
async function openSettings() {
  leaveAlbum();
  S.settings = await call('get_settings');
  const s = S.settings;
  $('#set-export-dir').value = s.exportDir || s.defaultExportDir;
  $('#set-lossless').checked = s.export.lossless;
  $('#set-titles').checked = s.export.exportTitles;
  $('#set-tags').checked = s.export.writeTags;
  $('#set-normalize').checked = s.export.normalize;
  $('#set-mono').checked = s.export.luniiFormat;
  $('#set-bitrate').value = String(s.export.bitrate);
  $('#set-fade').value = String(s.export.fadeMs);
  $('#set-start').value = s.detect.startWindow;
  $('#set-maxtitle').value = s.detect.maxTitle;
  $('#set-pause').value = s.detect.minPause;
  $('#set-minlen').value = s.detect.minLen;
  $('#about').textContent = `AlbumTrim ${S.info.version} · ${S.info.platform}. Les fichiers d'origine ne sont jamais modifiés : tout est écrit dans le dossier d'export.`;
  renderTemplates();
  show('settings');
}
async function renderTemplates() {
  const list = await call('list_templates');
  $('#template-list').innerHTML = list.length
    ? list.map((t) => `<div class="tpl"><span>${esc(t.name)} <span class="muted small">· ${t.kind} · ${t.duration.toFixed(1)} s</span></span><button class="btn small danger" data-id="${t.id}">Supprimer</button></div>`).join('')
    : '<p class="muted small">Aucun modèle.</p>';
  $$('#template-list [data-id]').forEach((b) => (b.onclick = async () => { await call('delete_template', { id: b.dataset.id }); renderTemplates(); }));
}
$('#btn-pick-export').onclick = async () => {
  const p = await pickFolder('Dossier d\'export');
  if (p) $('#set-export-dir').value = p;
};
$('#btn-save-settings').onclick = async () => {
  const s = S.settings;
  const dir = $('#set-export-dir').value.trim();
  const num = (id, def) => { const v = parseFloat(String($(id).value).replace(',', '.')); return isFinite(v) ? v : def; };
  const settings = {
    exportDir: dir && dir !== s.defaultExportDir ? dir : null,
    lastRoot: s.lastRoot,
    selected: [...S.selected],
    export: {
      ...s.export,
      lossless: $('#set-lossless').checked,
      exportTitles: $('#set-titles').checked,
      writeTags: $('#set-tags').checked,
      normalize: $('#set-normalize').checked,
      luniiFormat: $('#set-mono').checked,
      bitrate: parseInt($('#set-bitrate').value, 10),
      fadeMs: parseInt($('#set-fade').value, 10),
    },
    detect: {
      ...s.detect,
      startWindow: num('#set-start', 15),
      maxTitle: num('#set-maxtitle', 12),
      minPause: num('#set-pause', 0.3),
      minLen: num('#set-minlen', 1.5),
    },
  };
  await call('set_settings', { settings });
  toast('Réglages enregistrés.');
  if (S.root) await refreshAlbums();
  show(S.lastMainView === 'album' && S.album ? 'album' : 'library');
};

// ------------------------------------------------------------------ démarrage
(async function init() {
  S.info = await invoke('app_info');
  document.body.classList.toggle('mobile', !!S.info.mobile);
  $('#auto-play').checked = localStorage.getItem('autoPlay') !== '0';
  $('#auto-play').onchange = () => localStorage.setItem('autoPlay', $('#auto-play').checked ? '1' : '0');
  S.settings = await invoke('get_settings');
  S.selected = new Set(S.settings.selected || []);
  show('library');
  if (S.settings.lastRoot) {
    S.root = S.settings.lastRoot;
    await refreshAlbums();
  } else {
    renderLibrary();
  }
  // Reprise : dernier album ouvert s'il fait partie des albums retenus.
  const last = localStorage.getItem('lastAlbum');
  if (last && S.selected.has(last) && S.albums.some((a) => a.path === last)) openAlbum(last, false);
})();
