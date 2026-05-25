require("dotenv").config();
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const session = require("express-session");

const {
  SPOTIFY_CLIENT_ID,
  SPOTIFY_REDIRECT_URI,
  PORT = 8888,
  SESSION_SECRET,
} = process.env;

if (!SPOTIFY_CLIENT_ID || !SPOTIFY_REDIRECT_URI || !SESSION_SECRET) {
  console.error(
    "Missing required env vars. Copy .env.example to .env and fill them in."
  );
  process.exit(1);
}

const SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "user-library-read",
  "playlist-modify-private",
  "playlist-modify-public",
].join(" ");

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", maxAge: 24 * 60 * 60 * 1000 },
  })
);
app.use(express.static(path.join(__dirname, "public")));

// ---------- PKCE helpers ----------
function base64url(buf) {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}
function randomString(bytes = 48) {
  return base64url(crypto.randomBytes(bytes));
}
function challengeFor(verifier) {
  return base64url(crypto.createHash("sha256").update(verifier).digest());
}

// ---------- Spotify token helpers ----------
async function exchangeCodeForToken({ code, verifier }) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: SPOTIFY_REDIRECT_URI,
    client_id: SPOTIFY_CLIENT_ID,
    code_verifier: verifier,
  });
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!r.ok) throw new Error(`Token exchange failed: ${r.status} ${await r.text()}`);
  return r.json();
}

async function refreshToken(refresh_token) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token,
    client_id: SPOTIFY_CLIENT_ID,
  });
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!r.ok) throw new Error(`Refresh failed: ${r.status} ${await r.text()}`);
  return r.json();
}

async function ensureFreshToken(req) {
  const auth = req.session.auth;
  if (!auth) return null;
  if (Date.now() < auth.expiresAt - 60_000) return auth.accessToken;
  if (!auth.refreshToken) return null;
  const data = await refreshToken(auth.refreshToken);
  auth.accessToken = data.access_token;
  if (data.refresh_token) auth.refreshToken = data.refresh_token;
  auth.expiresAt = Date.now() + data.expires_in * 1000;
  await new Promise((res, rej) =>
    req.session.save((e) => (e ? rej(e) : res()))
  );
  return auth.accessToken;
}

// Wrapper for Spotify API calls. Handles 429 by surfacing Retry-After.
async function spotifyFetch(token, url, init = {}) {
  const r = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  if (r.status === 429) {
    const retryAfter = r.headers.get("Retry-After") || "1";
    const err = new Error(`Rate limited; retry after ${retryAfter}s`);
    err.status = 429;
    err.retryAfter = Number(retryAfter);
    throw err;
  }
  if (!r.ok) {
    const text = await r.text();
    const err = new Error(`Spotify ${r.status}: ${text}`);
    err.status = r.status;
    throw err;
  }
  if (r.status === 204) return null;
  return r.json();
}

// Auth middleware for /api/* routes (except /api/login, which is handled separately).
async function requireAuth(req, res, next) {
  try {
    const token = await ensureFreshToken(req);
    if (!token) return res.status(401).json({ error: "Not authenticated" });
    req.spotifyToken = token;
    next();
  } catch (e) {
    res.status(401).json({ error: e.message });
  }
}

// ---------- OAuth routes ----------
app.get("/api/login", (req, res) => {
  const verifier = randomString(48);
  const state = randomString(16);
  req.session.pkce = { verifier, state };
  const params = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: "code",
    redirect_uri: SPOTIFY_REDIRECT_URI,
    code_challenge_method: "S256",
    code_challenge: challengeFor(verifier),
    state,
    scope: SCOPES,
  });
  res.redirect(`https://accounts.spotify.com/authorize?${params}`);
});

app.get("/callback", async (req, res) => {
  const { code, state, error } = req.query;
  const pkce = req.session.pkce;
  if (error) return res.status(400).send(`Spotify error: ${error}`);
  if (!pkce || !code || state !== pkce.state) {
    return res.status(400).send("Invalid OAuth callback (state mismatch).");
  }
  try {
    const data = await exchangeCodeForToken({
      code: String(code),
      verifier: pkce.verifier,
    });
    req.session.auth = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
    delete req.session.pkce;
    res.redirect("/");
  } catch (e) {
    res.status(500).send(`Token exchange failed: ${e.message}`);
  }
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// ---------- API routes ----------
app.get("/api/me", requireAuth, async (req, res, next) => {
  try {
    const me = await spotifyFetch(req.spotifyToken, "https://api.spotify.com/v1/me");
    res.json({
      id: me.id,
      displayName: me.display_name,
      image: me.images?.[0]?.url || null,
    });
  } catch (e) { next(e); }
});

async function fetchAllPages(token, firstUrl) {
  const items = [];
  let url = firstUrl;
  while (url) {
    const page = await spotifyFetch(token, url);
    if (page.items) items.push(...page.items);
    url = page.next;
  }
  return items;
}

app.get("/api/playlists", requireAuth, async (req, res, next) => {
  try {
    const [playlists, likedHead] = await Promise.all([
      fetchAllPages(req.spotifyToken, "https://api.spotify.com/v1/me/playlists?limit=50"),
      spotifyFetch(req.spotifyToken, "https://api.spotify.com/v1/me/tracks?limit=1"),
    ]);
    const liked = {
      id: "liked",
      name: "Liked Songs",
      isLiked: true,
      trackCount: likedHead.total,
      image: null,
      owner: "You",
    };
    const slim = playlists
      .filter(Boolean)
      .map((p) => ({
        id: p.id,
        name: p.name,
        isLiked: false,
        trackCount: p.tracks?.total ?? 0,
        image: p.images?.[0]?.url || null,
        owner: p.owner?.display_name || p.owner?.id || "",
      }));
    res.json([liked, ...slim]);
  } catch (e) { next(e); }
});

function slimTrack(track, sourceId) {
  if (!track || track.is_local || !track.id) return null;
  return {
    id: track.id,
    uri: track.uri,
    name: track.name,
    durationMs: track.duration_ms,
    album: {
      name: track.album?.name || "",
      image:
        track.album?.images?.[track.album.images.length - 1]?.url ||
        track.album?.images?.[0]?.url ||
        null,
    },
    artists: (track.artists || []).map((a) => ({ id: a.id, name: a.name })),
    sourceId,
  };
}

app.get("/api/playlists/:id/tracks", requireAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    const firstUrl =
      id === "liked"
        ? "https://api.spotify.com/v1/me/tracks?limit=50"
        : `https://api.spotify.com/v1/playlists/${encodeURIComponent(id)}/tracks?limit=100`;
    const items = await fetchAllPages(req.spotifyToken, firstUrl);
    const tracks = items
      .map((it) => slimTrack(it.track, id))
      .filter(Boolean);
    res.json(tracks);
  } catch (e) { next(e); }
});

app.get("/api/artists", requireAuth, async (req, res, next) => {
  try {
    const ids = String(req.query.ids || "").split(",").filter(Boolean);
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50).join(",");
      const data = await spotifyFetch(
        req.spotifyToken,
        `https://api.spotify.com/v1/artists?ids=${encodeURIComponent(chunk)}`
      );
      for (const a of data.artists || []) {
        if (!a) continue;
        out.push({ id: a.id, name: a.name, genres: a.genres || [] });
      }
    }
    res.json(out);
  } catch (e) { next(e); }
});

app.post("/api/playlists", requireAuth, async (req, res, next) => {
  try {
    const { name, public: isPublic = false, description, trackUris } = req.body || {};
    if (!name || !Array.isArray(trackUris) || trackUris.length === 0) {
      return res.status(400).json({ error: "name and non-empty trackUris required" });
    }
    const me = await spotifyFetch(req.spotifyToken, "https://api.spotify.com/v1/me");
    const created = await spotifyFetch(
      req.spotifyToken,
      `https://api.spotify.com/v1/users/${encodeURIComponent(me.id)}/playlists`,
      {
        method: "POST",
        body: JSON.stringify({
          name,
          public: !!isPublic,
          description: description || "Created by Spotify Playlist Manager",
        }),
      }
    );
    // Add tracks in chunks of 100.
    for (let i = 0; i < trackUris.length; i += 100) {
      const chunk = trackUris.slice(i, i + 100);
      await spotifyFetch(
        req.spotifyToken,
        `https://api.spotify.com/v1/playlists/${created.id}/tracks`,
        { method: "POST", body: JSON.stringify({ uris: chunk }) }
      );
    }
    res.json({
      id: created.id,
      name: created.name,
      url: created.external_urls?.spotify || null,
      tracksAdded: trackUris.length,
    });
  } catch (e) { next(e); }
});

// ---------- Error handler ----------
app.use((err, req, res, next) => {
  console.error(err);
  const status = err.status || 500;
  res.status(status).json({
    error: err.message || "Server error",
    retryAfter: err.retryAfter,
  });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Spotify Playlist Manager listening on http://127.0.0.1:${PORT}`);
});
