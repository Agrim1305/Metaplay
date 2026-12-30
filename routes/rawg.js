// Routes for interacting with RAWG.io API

const express = require("express");
const router = express.Router();
const { ensureAuth } = require("../utils/auth");
const { logError } = require("../utils/log-error");
const { visitorDay, homeQuery, homeGames } = require("../utils/home-lists");

// Get API key from environment. RAWG_BASE_URL points the proxy at a local
// RAWG mock for load tests (scripts/scale/rawg-mock.js); unset in production.
const { RAWG_API_KEY } = process.env;
const RAWG = process.env.RAWG_BASE_URL || "https://api.rawg.io/api";

// Simple in-memory cache with TTL and a size cap
const cache = new Map();
const CACHE_TTL = 1000 * 60 * 60; // 1 hour
const GENRES_TTL = CACHE_TTL * 24;
const MISSING_TTL = 1000 * 60 * 10; // games RAWG answers 404 for: 10 minutes
const CACHE_MAX = 300;

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() > item.expires) {
    cache.delete(key);
    return null;
  }
  return item.data;
}

function setCached(key, data, ttl = CACHE_TTL) {
  // A Map keeps insertion order: delete first so a refreshed entry counts as
  // new, then the first key is always the oldest.
  cache.delete(key);
  cache.set(key, { data, expires: Date.now() + ttl });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

// 401 and 403 from RAWG are about our API key, not the user. Passed on, a 401
// would make the pages send a signed-in user to the login page.
const refusedKey = (status) => status === 401 || status === 403;
const statusFor = (upstream) => (refusedKey(upstream) ? 502 : upstream);

// Fetch with a hard timeout so a slow/hanging RAWG upstream fails fast with a
// clean error instead of stalling until Railway's gateway returns a 502.
// (This is the root cause of the intermittent 502 on the date-range /games
// query — high latency to RAWG let the request hang with no upper bound.)
async function fetchWithTimeout(url, ms = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// RAWG list responses carry `next`/`previous` URLs that embed our API key.
// Strip it before anything reaches the browser.
function stripKey(data) {
  for (const k of ["next", "previous"]) {
    if (typeof data[k] === "string") {
      const u = new URL(data[k]);
      u.searchParams.delete("key");
      data[k] = u.search;
    }
  }
  return data;
}

// Public (no login): cover art for the landing page's cover wall.
// Returns only names and images so it can't be used as an open RAWG proxy.
router.get("/public/trending", async (req, res) => {
  const cached = getCached("public:trending");
  if (cached) return res.json(cached);
  const params = new URLSearchParams({
    key: RAWG_API_KEY,
    ordering: "-added",
    page_size: "24",
    dates: `${new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10)},${new Date().toISOString().slice(0, 10)}`,
  });
  try {
    const rawgResp = await fetchWithTimeout(`${RAWG}/games?${params}`);
    if (!rawgResp.ok) return res.status(statusFor(rawgResp.status)).json({ error: "RAWG fetch failed" });
    const data = await rawgResp.json();
    const games = (data.results || [])
      .filter((g) => g.background_image)
      .map((g) => ({ id: g.id, name: g.name, background_image: g.background_image }));
    setCached("public:trending", games);
    return res.json(games);
  } catch (err) {
    return res.status(err.name === "AbortError" ? 504 : 502).json({ error: "RAWG upstream error" });
  }
});

// Everything below needs a logged-in user.
router.use(ensureAuth);

// Genres with RAWG's own picture for each, for Discover's filter tiles.
router.get("/genres", async (req, res) => {
  const cached = getCached("genres");
  if (cached) return res.json(cached);
  try {
    const rawgResp = await fetchWithTimeout(`${RAWG}/genres?key=${RAWG_API_KEY}`);
    if (!rawgResp.ok) return res.status(statusFor(rawgResp.status)).json({ error: "RAWG fetch failed" });
    const data = await rawgResp.json();
    const genres = (data.results || []).map((g) => ({ slug: g.slug, name: g.name, image_background: g.image_background }));
    setCached("genres", genres, GENRES_TTL);
    return res.json(genres);
  } catch (err) {
    return res.status(err.name === "AbortError" ? 504 : 502).json({ error: "RAWG upstream error" });
  }
});

// The lists on Home, the same for everyone: /home/week?today=2026-12-28, where
// today is the visitor's own date. The key has the dates in it, so yesterday's
// list is never served as today's. Each entry is the request itself, so people
// arriving together share one call to RAWG. They have their own cache: the 300
// entries above turn over quickly, and there are only a few of these.
const homeCache = new Map(); // key -> { games: promise, expires }
async function askHome(list, query) {
  const rawgResp = await fetchWithTimeout(`${RAWG}/games?${new URLSearchParams({ ...query, key: RAWG_API_KEY })}`);
  if (!rawgResp.ok) throw Object.assign(new Error("RAWG fetch failed"), { status: statusFor(rawgResp.status) });
  return homeGames(list, (await rawgResp.json()).results || []);
}
router.get("/home/:list", async (req, res) => {
  const { list } = req.params;
  const query = homeQuery(list, visitorDay(req.query.today));
  if (!query) return res.status(404).json({ error: "No such list" });
  const key = `${list}:${query.dates || ""}`;
  for (const [k, { expires }] of homeCache) if (Date.now() > expires) homeCache.delete(k);
  if (!homeCache.has(key)) {
    const entry = { games: askHome(list, query), expires: Date.now() + CACHE_TTL };
    homeCache.set(key, entry);
    // A failure isn't kept: the next request asks again.
    entry.games.catch(() => { if (homeCache.get(key) === entry) homeCache.delete(key); });
  }
  try {
    return res.json(await homeCache.get(key).games);
  } catch (err) {
    return res.status(err.status || (err.name === "AbortError" ? 504 : 502)).json({ error: "RAWG fetch failed" });
  }
});

// Screenshots for a game (same cache + timeout pattern as the others)
router.get("/games/:id/screenshots", async (req, res) => {
  const gameId = parseInt(req.params.id, 10);
  if (isNaN(gameId) || gameId < 1) {
    return res.status(400).json({ error: "Invalid game ID" });
  }
  const cached = getCached(`shots:${gameId}`);
  if (cached) return res.json(cached);
  try {
    const rawgResp = await fetchWithTimeout(
      `${RAWG}/games/${gameId}/screenshots?key=${RAWG_API_KEY}`,
    );
    if (!rawgResp.ok) {
      return res
        .status(statusFor(rawgResp.status))
        .json({ error: "RAWG fetch failed", status: statusFor(rawgResp.status) });
    }
    const data = stripKey(await rawgResp.json());
    setCached(`shots:${gameId}`, data);
    return res.json(data);
  } catch (err) {
    const isTimeout = err.name === "AbortError";
    return res
      .status(isTimeout ? 504 : 502)
      .json({ error: isTimeout ? "RAWG request timed out" : "RAWG upstream error" });
  }
});

// Fetch details for a single game by ID
router.get("/games/:id", async (req, res) => {
  const rawId = req.params.id;
  const gameId = parseInt(rawId, 10);

  if (isNaN(gameId) || gameId < 1) {
    return res.status(400).json({ error: "Invalid game ID" });
  }

  // Check cache first
  const cached = getCached(`game:${gameId}`);
  if (cached) {
    return res.json(cached);
  }

  const url = `${RAWG}/games/${gameId}?key=${RAWG_API_KEY}`;

  try {
    const rawgResp = await fetchWithTimeout(url);
    if (!rawgResp.ok) {
      // Forward RAWG's status code (e.g. 404 or 429)
      return res
        .status(statusFor(rawgResp.status))
        .json({ error: "RAWG fetch failed", status: statusFor(rawgResp.status) });
    }
    const data = await rawgResp.json();
    setCached(`game:${gameId}`, data);
    return res.json(data);
  } catch (err) {
    const isTimeout = err.name === "AbortError";
    return res
      .status(isTimeout ? 504 : 502)
      .json({ error: isTimeout ? "RAWG request timed out" : "RAWG upstream error" });
  }
});

// Batch fetch multiple games by IDs. Games that could not be fetched are left
// out of the answer; when RAWG answered for none of them, that is an error.
// The time limit is for the whole batch, so a hanging RAWG can't hold it open
// for one timeout per game.
const BATCH_MAX = 40;
const BATCH_PARALLEL = 5; // per request
const BATCH_TIMEOUT_MS = 20000;
router.post("/games/batch", async (req, res) => {
  const { ids } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: "Invalid game IDs" });
  }

  // Positive integers only, each once
  const validIds = [...new Set(
    ids.filter((id) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))).map(Number),
  )];
  if (validIds.length > BATCH_MAX) {
    return res.status(400).json({ error: `At most ${BATCH_MAX} games per request` });
  }

  const results = {};
  const queue = [];
  let answered = 0; // loaded, or RAWG said it doesn't have it
  validIds.forEach((id) => {
    const cached = getCached(`game:${id}`);
    if (cached) results[id] = cached;
    else if (!getCached(`missing:${id}`)) { queue.push(id); return; }
    answered += 1;
  });

  const deadline = Date.now() + BATCH_TIMEOUT_MS;
  let refused = false;
  const worker = async () => {
    while (queue.length && !refused && Date.now() < deadline) {
      const id = queue.shift();
      try {
        const response = await fetchWithTimeout(
          `${RAWG}/games/${id}?key=${RAWG_API_KEY}`,
          deadline - Date.now(),
        );
        if (refusedKey(response.status)) refused = true;
        else if (response.status === 404) { setCached(`missing:${id}`, true, MISSING_TTL); answered += 1; }
        else if (response.ok) {
          const data = await response.json();
          if (data && data.id) {
            setCached(`game:${id}`, data);
            results[id] = data;
            answered += 1;
          }
        }
      } catch (err) {
        // Timeout or network failure: leave this game out
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: BATCH_PARALLEL }, worker));
    if (refused || (validIds.length && !answered)) return res.status(502).json({ error: "RAWG fetch failed", status: 502 });
    return res.json(results);
  } catch (err) {
    logError(req, err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// The listing parameters public/js sends (discover.js, game.js,
// ui/shortGames.js). A page that needs another one must add it here.
const LIST_PARAMS = [
  "page", "page_size", "search", "search_precise", "genres", "parent_platforms", "dates", "ordering",
];

// Proxy a search or listing request to RAWG.io, forwarding only LIST_PARAMS.
// Now cached (keyed by the full query) and timeout-bounded — this is the
// route that was returning 502 on the slow date-range "Trending" query.
router.get("/games", async (req, res) => {
  const query = new URLSearchParams(
    LIST_PARAMS.filter((name) => typeof req.query[name] === "string")
      .map((name) => [name, req.query[name]]),
  );

  // Cache key = the forwarded query (exclude the API key so it isn't stored).
  const cacheKey = `games:${query}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return res.json(cached);
  }

  query.set("key", RAWG_API_KEY);
  try {
    const rawgResp = await fetchWithTimeout(`${RAWG}/games?${query}`);
    if (!rawgResp.ok) {
      return res
        .status(statusFor(rawgResp.status))
        .json({ error: "RAWG fetch failed", status: statusFor(rawgResp.status) });
    }
    const data = stripKey(await rawgResp.json());
    setCached(cacheKey, data);
    return res.json(data);
  } catch (err) {
    // AbortError (timeout) or network failure: respond fast and clearly
    // rather than letting the request hang into a gateway 502.
    const isTimeout = err.name === "AbortError";
    return res
      .status(isTimeout ? 504 : 502)
      .json({
        error: isTimeout ? "RAWG request timed out" : "RAWG upstream error",
      });
  }
});

module.exports = router;
