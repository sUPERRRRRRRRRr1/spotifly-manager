// ============== State ==============
const state = {
  me: null,
  playlists: [],              // [{ id, name, isLiked, trackCount, image, owner }]
  selectedPlaylistIds: new Set(),
  tracks: [],                 // deduped: { id, uri, name, durationMs, album, artists, artistIds, sources: Set<playlistId> }
  artists: new Map(),         // id -> { name, genres: [] }
  categories: {},             // { [name]: Set<trackId> }
  selectedTrackIds: new Set(),
  lastClickedIndex: null,     // for shift-click range select
  filters: { text: "", playlistId: "", categoryName: "" },
  visibleTracks: [],          // recomputed on filter change
  loading: false,
};

const LS_KEY = "spotifly:categories";

// ============== DOM helpers ==============
const $ = (id) => document.getElementById(id);
function setScreen(name) {
  document.body.dataset.screen = name;
}
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, "");
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}
function formatDuration(ms) {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// ============== Persistence ==============
function loadCategoriesFromLS() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return {};
    const obj = JSON.parse(raw);
    const out = {};
    for (const [k, arr] of Object.entries(obj)) {
      out[k] = new Set(Array.isArray(arr) ? arr : []);
    }
    return out;
  } catch {
    return {};
  }
}
function saveCategoriesToLS() {
  const out = {};
  for (const [k, set] of Object.entries(state.categories)) out[k] = Array.from(set);
  localStorage.setItem(LS_KEY, JSON.stringify(out));
}

// ============== API ==============
async function api(path, opts = {}) {
  const r = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (r.status === 401) return { __unauthorized: true };
  if (!r.ok) {
    let msg = `Request failed: ${r.status}`;
    try { const j = await r.json(); if (j.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  return r.status === 204 ? null : r.json();
}

// ============== Boot ==============
async function boot() {
  state.categories = loadCategoriesFromLS();
  try {
    const me = await api("/api/me");
    if (me.__unauthorized) { setScreen("login"); return; }
    state.me = me;
    paintUser();
    await loadPlaylists();
    setScreen("picker");
  } catch (e) {
    console.error(e);
    setScreen("login");
  }
}

function paintUser() {
  const name = state.me?.displayName || "";
  const img = state.me?.image || "";
  ["user-name", "user-name-2"].forEach((id) => { const n = $(id); if (n) n.textContent = name; });
  ["user-avatar", "user-avatar-2"].forEach((id) => {
    const n = $(id);
    if (!n) return;
    if (img) { n.src = img; n.style.display = "block"; } else { n.style.display = "none"; }
  });
}

// ============== Playlists picker ==============
async function loadPlaylists() {
  state.playlists = await api("/api/playlists");
  renderPlaylistGrid();
}
function renderPlaylistGrid() {
  const grid = $("playlist-grid");
  grid.innerHTML = "";
  for (const p of state.playlists) {
    const selected = state.selectedPlaylistIds.has(p.id);
    const thumb = p.image
      ? el("img", { class: "thumb", src: p.image, alt: "" })
      : el("div", { class: "thumb" }, p.isLiked ? "♥" : "♪");
    const card = el("div", {
      class: "playlist-card" + (selected ? " selected" : "") + (p.isLiked ? " liked" : ""),
      dataset: { id: p.id },
      onclick: () => togglePlaylist(p.id),
    },
      thumb,
      el("div", { class: "meta" },
        el("div", { class: "name" }, p.name),
        el("div", { class: "sub" }, `${p.trackCount} tracks · ${p.owner || ""}`),
      ),
    );
    grid.appendChild(card);
  }
  updatePickerCount();
}
function togglePlaylist(id) {
  if (state.selectedPlaylistIds.has(id)) state.selectedPlaylistIds.delete(id);
  else state.selectedPlaylistIds.add(id);
  renderPlaylistGrid();
}
function updatePickerCount() {
  const n = state.selectedPlaylistIds.size;
  const totalTracks = state.playlists
    .filter((p) => state.selectedPlaylistIds.has(p.id))
    .reduce((sum, p) => sum + p.trackCount, 0);
  $("picker-count").textContent = n ? `${n} playlist${n === 1 ? "" : "s"} · ~${totalTracks} tracks` : "";
  $("load-btn").disabled = n === 0;
}

// ============== Load tracks ==============
async function loadSelectedTracks() {
  if (state.loading) return;
  state.loading = true;
  const btn = $("load-btn");
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Loading...";
  try {
    const ids = Array.from(state.selectedPlaylistIds);
    const results = await Promise.all(
      ids.map((id) => api(`/api/playlists/${encodeURIComponent(id)}/tracks`))
    );
    // Dedupe by track id, union sources.
    const byId = new Map();
    for (const tracks of results) {
      for (const t of tracks) {
        if (!t || !t.id) continue;
        const existing = byId.get(t.id);
        if (existing) {
          existing.sources.add(t.sourceId);
        } else {
          byId.set(t.id, {
            id: t.id,
            uri: t.uri,
            name: t.name,
            durationMs: t.durationMs,
            album: t.album,
            artists: t.artists,
            artistIds: t.artists.map((a) => a.id).filter(Boolean),
            sources: new Set([t.sourceId]),
          });
        }
      }
    }
    state.tracks = Array.from(byId.values());
    // Fetch artist genres in batches of 50.
    const uniqueArtistIds = [...new Set(state.tracks.flatMap((t) => t.artistIds))];
    state.artists = new Map();
    btn.textContent = `Fetching genres...`;
    for (let i = 0; i < uniqueArtistIds.length; i += 50) {
      const chunk = uniqueArtistIds.slice(i, i + 50);
      const data = await api(`/api/artists?ids=${chunk.join(",")}`);
      for (const a of data) state.artists.set(a.id, { name: a.name, genres: a.genres });
    }
    // Drop categories that reference tracks not in this load? No — keep them; user may reload.
    setScreen("workspace");
    renderWorkspace();
  } catch (e) {
    alert(`Failed to load tracks: ${e.message}`);
  } finally {
    state.loading = false;
    btn.textContent = originalText;
    btn.disabled = state.selectedPlaylistIds.size === 0;
  }
}

// ============== Filtering ==============
function computeVisible() {
  const { text, playlistId, categoryName } = state.filters;
  const txt = text.trim().toLowerCase();
  state.visibleTracks = state.tracks.filter((t) => {
    if (playlistId && !t.sources.has(playlistId)) return false;
    if (categoryName === "__none") {
      const inAny = Object.values(state.categories).some((s) => s.has(t.id));
      if (inAny) return false;
    } else if (categoryName) {
      const set = state.categories[categoryName];
      if (!set || !set.has(t.id)) return false;
    }
    if (!txt) return true;
    const hay = (t.name + " " + t.artists.map((a) => a.name).join(" ") + " " + t.album.name).toLowerCase();
    return hay.includes(txt);
  });
}

// ============== Workspace render ==============
function renderWorkspace() {
  renderFilters();
  renderStats();
  renderCharts();
  renderCategories();
  computeVisible();
  renderTable();
}

function renderFilters() {
  const fp = $("filter-playlist");
  // preserve current selection
  const cur = state.filters.playlistId;
  fp.innerHTML = "";
  fp.appendChild(el("option", { value: "" }, "All source playlists"));
  for (const p of state.playlists.filter((p) => state.selectedPlaylistIds.has(p.id))) {
    fp.appendChild(el("option", { value: p.id }, p.name));
  }
  fp.value = cur;

  const fc = $("filter-category");
  const curC = state.filters.categoryName;
  fc.innerHTML = "";
  fc.appendChild(el("option", { value: "" }, "All categories"));
  fc.appendChild(el("option", { value: "__none" }, "Uncategorized only"));
  for (const name of Object.keys(state.categories).sort()) {
    fc.appendChild(el("option", { value: name }, name));
  }
  fc.value = curC;
}

function renderStats() {
  const total = state.tracks.reduce((s, t) => s + t.sources.size, 0);
  const unique = state.tracks.length;
  const dupes = state.tracks.filter((t) => t.sources.size > 1).length;
  const categorizedIds = new Set();
  for (const set of Object.values(state.categories)) for (const id of set) categorizedIds.add(id);
  const categorized = state.tracks.filter((t) => categorizedIds.has(t.id)).length;
  $("stat-total").textContent = total;
  $("stat-unique").textContent = unique;
  $("stat-categorized").textContent = `${categorized} / ${unique}`;
  $("stat-dupes").textContent = dupes;
}

function renderBars(container, rows) {
  container.innerHTML = "";
  if (rows.length === 0) {
    container.appendChild(el("div", { class: "bar-empty" }, "No data yet."));
    return;
  }
  const max = Math.max(...rows.map((r) => r.value), 1);
  for (const r of rows) {
    const pct = (r.value / max) * 100;
    const row = el("div", { class: "bar-row" },
      el("div", { class: "label", title: r.label }, r.label),
      el("div", { class: "val" }, r.display ?? String(r.value)),
      el("div", { class: "track" }, el("div", { class: "fill", style: `width:${pct}%` })),
    );
    container.appendChild(row);
  }
}

function renderCharts() {
  // Categories — share of unique songs.
  const unique = state.tracks.length || 1;
  const catRows = Object.entries(state.categories)
    .map(([name, set]) => {
      const count = state.tracks.filter((t) => set.has(t.id)).length;
      return { label: name, value: count, display: `${count} (${Math.round((count / unique) * 100)}%)` };
    })
    .sort((a, b) => b.value - a.value);
  renderBars($("chart-categories"), catRows);

  // Top artists.
  const artistCount = new Map();
  for (const t of state.tracks) {
    for (const a of t.artists) {
      artistCount.set(a.name, (artistCount.get(a.name) || 0) + 1);
    }
  }
  const artistRows = [...artistCount.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([name, count]) => ({ label: name, value: count }));
  renderBars($("chart-artists"), artistRows);

  // Top genres (from artists).
  const genreCount = new Map();
  for (const t of state.tracks) {
    const seen = new Set();
    for (const a of t.artists) {
      const info = state.artists.get(a.id);
      if (!info) continue;
      for (const g of info.genres) {
        if (seen.has(g)) continue;
        seen.add(g);
        genreCount.set(g, (genreCount.get(g) || 0) + 1);
      }
    }
  }
  const genreRows = [...genreCount.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([name, count]) => ({ label: name, value: count }));
  renderBars($("chart-genres"), genreRows);
}

function renderCategories() {
  const list = $("cat-list");
  list.innerHTML = "";
  const names = Object.keys(state.categories).sort();
  if (names.length === 0) {
    list.appendChild(el("div", { class: "muted small" }, "No categories yet — add one above."));
    return;
  }
  const selectedCount = state.selectedTrackIds.size;
  for (const name of names) {
    const set = state.categories[name];
    const chip = el("div", {
      class: "cat-chip" + (selectedCount > 0 ? " assignable" : ""),
      title: selectedCount > 0
        ? `Toggle "${name}" on ${selectedCount} selected song${selectedCount === 1 ? "" : "s"}`
        : `Select songs first, then click to assign to "${name}"`,
      onclick: () => assignSelectedToCategory(name),
    },
      el("span", { class: "cat-name" }, name),
      el("span", { class: "cat-count" }, String(set.size)),
      el("button", {
        class: "cat-del",
        title: "Delete category",
        onclick: (e) => { e.stopPropagation(); deleteCategory(name); },
      }, "×"),
    );
    list.appendChild(chip);
  }
}

function assignSelectedToCategory(name) {
  if (state.selectedTrackIds.size === 0) return;
  const set = state.categories[name];
  // Toggle: if every selected is already in the cat, remove all; otherwise add all.
  const allIn = [...state.selectedTrackIds].every((id) => set.has(id));
  if (allIn) {
    for (const id of state.selectedTrackIds) set.delete(id);
  } else {
    for (const id of state.selectedTrackIds) set.add(id);
  }
  saveCategoriesToLS();
  renderStats();
  renderCharts();
  renderCategories();
  renderTable(); // category tags change
}

function deleteCategory(name) {
  if (!confirm(`Delete category "${name}"? Songs are not removed from Spotify.`)) return;
  delete state.categories[name];
  saveCategoriesToLS();
  renderFilters();
  renderStats();
  renderCharts();
  renderCategories();
  renderTable();
}

function addCategory(name) {
  name = name.trim();
  if (!name) return;
  if (state.categories[name]) { alert(`Category "${name}" already exists.`); return; }
  state.categories[name] = new Set();
  saveCategoriesToLS();
  renderFilters();
  renderCategories();
  renderCharts();
}

// ============== Songs table ==============
function renderTable() {
  computeVisible();
  const body = $("songs-body");
  body.innerHTML = "";
  const playlistNameById = new Map(state.playlists.map((p) => [p.id, p.name]));
  for (let i = 0; i < state.visibleTracks.length; i++) {
    const t = state.visibleTracks[i];
    const isSel = state.selectedTrackIds.has(t.id);
    const tr = el("tr", {
      class: isSel ? "selected" : "",
      dataset: { id: t.id, index: String(i) },
    });
    const cb = el("input", { type: "checkbox" });
    cb.checked = isSel;
    cb.addEventListener("click", (e) => {
      e.stopPropagation();
      handleRowSelect(i, e.shiftKey);
    });
    tr.appendChild(el("td", { class: "check-col" }, cb));

    const art = t.album.image
      ? el("img", { class: "art", src: t.album.image, alt: "" })
      : el("div", { class: "art" });
    tr.appendChild(el("td", { class: "art-col" }, art));

    const isDup = t.sources.size > 1;
    const title = el("td", {},
      el("span", {}, t.name),
      isDup ? el("span", { class: "dup-badge", title: `Appears in ${t.sources.size} selected playlists` }, `×${t.sources.size}`) : null,
    );
    tr.appendChild(title);

    tr.appendChild(el("td", {}, t.artists.map((a) => a.name).join(", ")));
    tr.appendChild(el("td", { class: "num" }, formatDuration(t.durationMs)));

    const sources = [...t.sources].map((id) => playlistNameById.get(id) || id).join(", ");
    tr.appendChild(el("td", { title: sources }, sources));

    const cats = Object.entries(state.categories)
      .filter(([, set]) => set.has(t.id))
      .map(([name]) => name);
    const catsCell = el("td", {},
      ...cats.map((c) => el("span", { class: "cat-tag" }, c)),
    );
    tr.appendChild(catsCell);

    tr.addEventListener("click", (e) => {
      if (e.target.tagName === "INPUT") return;
      handleRowSelect(i, e.shiftKey);
    });

    body.appendChild(tr);
  }
  $("results-count").textContent =
    state.visibleTracks.length === state.tracks.length
      ? `${state.tracks.length} songs`
      : `${state.visibleTracks.length} of ${state.tracks.length} songs`;
  $("check-all").checked =
    state.visibleTracks.length > 0 &&
    state.visibleTracks.every((t) => state.selectedTrackIds.has(t.id));
}

function handleRowSelect(visibleIndex, shift) {
  const list = state.visibleTracks;
  const t = list[visibleIndex];
  if (!t) return;
  if (shift && state.lastClickedIndex != null) {
    const [a, b] = [state.lastClickedIndex, visibleIndex].sort((x, y) => x - y);
    const targetSelected = !state.selectedTrackIds.has(t.id);
    for (let i = a; i <= b; i++) {
      const id = list[i].id;
      if (targetSelected) state.selectedTrackIds.add(id);
      else state.selectedTrackIds.delete(id);
    }
  } else {
    if (state.selectedTrackIds.has(t.id)) state.selectedTrackIds.delete(t.id);
    else state.selectedTrackIds.add(t.id);
  }
  state.lastClickedIndex = visibleIndex;
  renderCategories();
  renderTable();
}

// ============== Create playlists ==============
async function createPlaylistsFromCategories() {
  const entries = Object.entries(state.categories).filter(([, set]) => set.size > 0);
  if (entries.length === 0) {
    alert("No categories with songs to create.");
    return;
  }
  const isPublic = $("public-toggle").checked;
  const btn = $("create-playlists-btn");
  const status = $("create-status");
  btn.disabled = true;
  status.innerHTML = "";
  const ul = el("ul");
  status.appendChild(el("div", { class: "muted small" }, `Creating ${entries.length} playlist${entries.length === 1 ? "" : "s"}...`));
  status.appendChild(ul);
  const byId = new Map(state.tracks.map((t) => [t.id, t]));
  let okCount = 0;
  for (const [name, set] of entries) {
    const uris = [...set].map((id) => byId.get(id)?.uri).filter(Boolean);
    const li = el("li", {}, `${name} (${uris.length}) ... `);
    ul.appendChild(li);
    if (uris.length === 0) {
      li.appendChild(el("span", { class: "err" }, "skipped (no tracks loaded)"));
      continue;
    }
    try {
      const res = await api("/api/playlists", {
        method: "POST",
        body: JSON.stringify({ name, public: isPublic, trackUris: uris }),
      });
      li.appendChild(el("span", { class: "ok" }, "done "));
      if (res.url) li.appendChild(el("a", { href: res.url, target: "_blank", rel: "noopener" }, "open"));
      okCount++;
    } catch (e) {
      li.appendChild(el("span", { class: "err" }, `failed: ${e.message}`));
    }
  }
  status.appendChild(el("div", { class: okCount === entries.length ? "ok" : "err" },
    `Created ${okCount} of ${entries.length}.`));
  btn.disabled = false;
}

// ============== Event wiring ==============
function wire() {
  $("logout-btn").addEventListener("click", logout);
  $("logout-btn-2").addEventListener("click", logout);
  $("back-btn").addEventListener("click", () => {
    state.selectedTrackIds.clear();
    state.lastClickedIndex = null;
    setScreen("picker");
  });
  $("load-btn").addEventListener("click", loadSelectedTracks);
  $("select-all-btn").addEventListener("click", () => {
    state.selectedPlaylistIds = new Set(state.playlists.map((p) => p.id));
    renderPlaylistGrid();
  });
  $("select-none-btn").addEventListener("click", () => {
    state.selectedPlaylistIds.clear();
    renderPlaylistGrid();
  });

  $("new-cat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    addCategory($("new-cat-input").value);
    $("new-cat-input").value = "";
  });
  $("create-playlists-btn").addEventListener("click", createPlaylistsFromCategories);

  $("search-input").addEventListener("input", (e) => {
    state.filters.text = e.target.value;
    renderTable();
  });
  $("filter-playlist").addEventListener("change", (e) => {
    state.filters.playlistId = e.target.value;
    renderTable();
  });
  $("filter-category").addEventListener("change", (e) => {
    state.filters.categoryName = e.target.value;
    renderTable();
  });
  $("check-all").addEventListener("click", (e) => {
    const check = e.target.checked;
    for (const t of state.visibleTracks) {
      if (check) state.selectedTrackIds.add(t.id);
      else state.selectedTrackIds.delete(t.id);
    }
    renderCategories();
    renderTable();
  });
}

async function logout() {
  await api("/api/logout", { method: "POST" });
  state.me = null;
  state.playlists = [];
  state.selectedPlaylistIds.clear();
  state.tracks = [];
  state.selectedTrackIds.clear();
  setScreen("login");
}

wire();
boot();
