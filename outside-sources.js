// The outside services the page reads from, besides the episode lists
// (episode-source.js): TMDB's show details, seasons, credits and ids;
// MDBList's ratings; and the image picker's extra pictures - TVMaze and
// Metahub (no key), Fanart.tv and TheTVDB (a key from Settings).
//
// What the page provides is passed in - how to fetch, the kept copies
// (readPersistedCache / writePersistedCache), the keys, what to say when a
// key is refused - so this runs (and is tested) in Node as well. Answers are
// kept per their own time, a request already on its way is shared, and a
// failure is never kept (the next look asks again). Runs in the browser
// (window.OutsideSources) and in Node.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.OutsideSources = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DAY = 24 * 60 * 60 * 1000;

  // A value from the kept copy, else fetched and kept - one request per key
  // even when asked for again while it's on its way; null on failure.
  function memo(map, key, load) {
    if (!map.has(key)) map.set(key, Promise.resolve().then(load).catch(() => null));
    return map.get(key);
  }
  const keptOrFetched = (persisted, cacheKey, ttl, fetchIt) =>
    persisted.read(cacheKey, ttl).then(cached => (cached !== undefined ? cached : fetchIt().then(data => {
      if (data) persisted.write(cacheKey, data);
      return data;
    })));

  // ---- TMDB ---------------------------------------------------------------
  // get(path, params): TMDB's JSON (or null). Same methods as the page's
  // TmdbCache always had.
  const TMDB_TTL = { show: DAY, season: 6 * 3600 * 1000, episodeIds: 7 * DAY, credits: DAY, personIds: 7 * DAY };
  // fillNetwork(detail) -> a network name or null (optional): asked when
  // TMDB lists no network for a show (Israeli shows, now and then, that
  // TVMaze does know); the answer stands in as the show's one network.
  function createTmdbClient({ get, persisted, ttl = {}, fillNetwork = null }) {
    const t = { ...TMDB_TTL, ...ttl };
    const maps = { show: new Map(), filled: new Map(), season: new Map(), episodeIds: new Map(), credits: new Map(), personIds: new Map() };
    const one = (kind, key, cacheKey, path, params) =>
      memo(maps[kind], key, () => keptOrFetched(persisted, cacheKey, t[kind], () => get(path, params)));
    // tmdbshow2: the cache key went up when content_ratings joined the
    // request, so copies from before it (without the age rating) aren't
    // served for a day. Images (all, for the picker), external ids and age
    // ratings come with the one request every show needs anyway; English
    // and untagged pictures, Hebrew as the fallback.
    const rawShow = id => one("show", id, `tmdbshow2:${id}`, `/tv/${id}`, {
      append_to_response: "images,external_ids,content_ratings", language: "en-US", include_image_language: "en,null,he",
    });
    const withNetwork = id => memo(maps.filled, id, async () => {
      const d = await rawShow(id);
      if (!d || !fillNetwork || (d.networks && d.networks.length)) return d;
      const name = await Promise.resolve().then(() => fillNetwork(d)).catch(() => null);
      return name ? { ...d, networks: [{ id: null, name, logo_path: null, origin_country: "", from: "tvmaze" }] } : d;
    });
    return {
      getShow: id => withNetwork(id),
      getSeason: (id, season) => one("season", `${id}:${season}`, `tmdbseason:${id}:${season}`, `/tv/${id}/season/${season}`),
      // Per-episode IMDb ids have an endpoint of their own: asked lazily.
      getEpisodeExternalIds: (id, season, episode) => one("episodeIds", `${id}:${season}:${episode}`,
        `tmdbepids:${id}:${season}:${episode}`, `/tv/${id}/season/${season}/episode/${episode}/external_ids`),
      // aggregate_credits counts every season, so long-running main cast
      // rank near the top in a show's later seasons too.
      getCredits: id => one("credits", id, `tmdbcredits:${id}`, `/tv/${id}/aggregate_credits`),
      getPersonExternalIds: id => one("personIds", id, `tmdbpersonids:${id}`, `/person/${id}/external_ids`),
    };
  }

  // ---- MDBList ratings -----------------------------------------------------
  // get(imdbId, recent) -> { imdb, tomatoes, popcorn, trakt } or null. Five
  // requests at a time. A refused key stops all requests (onRejected says
  // so once) until `disabled` is set back to false (a new key in Settings).
  function createMdblist({ fetch, key, persisted, ttlMs = DAY, recentTtlMs = 6 * 3600 * 1000, onRejected = () => {}, parallel = 5 }) {
    const map = new Map();
    let active = 0;
    const waiting = [];
    const api = { disabled: false };
    async function fetchOne(imdbId, k) {
      if (active >= parallel) await new Promise(r => waiting.push(r));
      active++;
      try {
        const res = await fetch(`https://api.mdblist.com/imdb/show/${imdbId}?apikey=${encodeURIComponent(k)}`);
        if (res.status === 401 || res.status === 403) {
          if (!api.disabled) onRejected();
          api.disabled = true;
          return null;
        }
        // Unknown to MDBList: "nothing", kept, rather than asked every load.
        if (res.status === 404) return { imdb: null, tomatoes: null, popcorn: null, trakt: null };
        if (!res.ok) return null;
        const by = {};
        for (const r of (await res.json()).ratings || []) if (r && typeof r.value === "number") by[r.source] = r.value;
        const pick = s => (by[s] != null ? by[s] : null);
        return { imdb: pick("imdb"), tomatoes: pick("tomatoes"), popcorn: pick("popcorn"), trakt: pick("trakt") };
      } finally {
        active--;
        const next = waiting.shift();
        if (next) next();
      }
    }
    // `recent`: a show in its first month is read again sooner.
    api.get = (imdbId, recent) => {
      const k = key();
      if (!k || !imdbId || api.disabled) return Promise.resolve(null);
      return memo(map, imdbId, () => keptOrFetched(persisted, `mdblist:${imdbId}`, recent ? recentTtlMs : ttlMs, () => fetchOne(imdbId, k)));
    };
    // Lets go of the answers held for this session, so the next look reads
    // the kept copies again (by their age) - after the page's quick pass.
    api.forget = () => map.clear();
    return api;
  }

  // ---- The image picker's extra pictures ------------------------------------
  // wsrv.nl: a free, caching image resizer. Some sources only serve huge
  // originals (TVMaze backgrounds are 1920x1080, 400-500 KB each); resized, a
  // thumbnail is ~8 KB and the banner actually shown ~45 KB.
  const resizedImage = (url, width) => `https://wsrv.nl/?output=jpg&q=75&w=${width}&url=${encodeURIComponent(url)}`;
  const isImdbId = id => /^tt\d+$/.test(String(id || ""));

  // Metahub: at most one poster and one background, by IMDb id - plain links,
  // nothing to ask first.
  function metahubImages(imdbId) {
    if (!isImdbId(imdbId)) return { poster: [], banner: [] };
    const meta = "https://images.metahub.space";
    return {
      poster: [{ url: resizedImage(`${meta}/poster/medium/${imdbId}/img`, 342), thumb: `${meta}/poster/small/${imdbId}/img`, src: "Metahub" }],
      banner: [{ url: resizedImage(`${meta}/background/medium/${imdbId}/img`, 780), thumb: resizedImage(`${meta}/background/medium/${imdbId}/img`, 300), src: "Metahub" }],
    };
  }

  const TVDB_API = "https://api4.thetvdb.com/v4";
  const TVDB_TOKEN_MS = 25 * DAY;
  const IMAGES_TTL_MS = 7 * DAY;

  // createImageSources({ fetchWithTimeout, tvmazeGet, persisted, fanartKey,
  //   tvdbKey, tokenStore, onRejected, now })
  // - fetchWithTimeout(url, options): gives up after a while (other people's
  //   servers, now and then not answering)
  // - tvmazeGet(url, timeoutMs): TVMaze, paced and retried (the page's)
  // - tokenStore: { read(), write(v) } - TheTVDB's month-long read token
  // - onRejected(name): a key was refused ("Fanart.tv" / "TheTVDB")
  // Each list holds { url, thumb, src }: `url` is what a card shows once
  // picked, `thumb` what the gallery shows.
  function createImageSources({ fetchWithTimeout, tvmazeGet, persisted, fanartKey, tvdbKey, tokenStore, onRejected = () => {}, now = () => Date.now() }) {
    const rejected = { fanart: false, tvdb: false };
    let loginPending = null;

    // TVMaze (many posters and 16:9 backgrounds) and Metahub (by IMDb id).
    // The show is found on TVMaze by its IMDb id, else TheTVDB's, else its
    // name when the premiere year agrees (a new Israeli show often has no
    // IMDb id yet - Barkoni). `ids`: an IMDb id, or { imdb, tvdb, name, year }.
    // { poster, banner, tvdbId }; kept a week, but not when TVMaze's picture
    // list didn't come (the next opening asks again) or the lookup failed.
    async function keyless(ids) {
      const { imdb: imdbId = null, tvdb = null, name = null, year = null } = typeof ids === "string" ? { imdb: ids } : ids || {};
      const out = { poster: [], banner: [], tvdbId: null };
      const tries = [
        imdbId && `lookup/shows?imdb=${encodeURIComponent(imdbId)}`,
        tvdb && `lookup/shows?thetvdb=${encodeURIComponent(tvdb)}`,
        name && year && `singlesearch/shows?q=${encodeURIComponent(name)}`,
      ].filter(Boolean);
      if (!tries.length) return out;
      // 2: TVMaze poster tiles from the full-size file
      const cacheKey = imdbId ? `extraimages2:${imdbId}` : tvdb ? `extraimages2:tvdb:${tvdb}` : `extraimages2:q:${name}:${year}`;
      const cached = await persisted.read(cacheKey, IMAGES_TTL_MS);
      if (cached !== undefined) return cached;
      let partial = false;
      try {
        let show = null;
        for (const path of tries) {
          const lookup = await tvmazeGet(`https://api.tvmaze.com/${path}`);
          if (lookup.status === 404) continue;
          if (!lookup.ok) return out; // a TVMaze hiccup: what we have, asked again next time
          const found = await lookup.json();
          if (found && (!path.startsWith("singlesearch") || String(found.premiered || "").slice(0, 4) === String(year))) { show = found; break; }
        }
        if (show) {
          out.tvdbId = (show.externals && show.externals.thetvdb) || null; // lets Fanart.tv find the show too
          // TVMaze builds a show's picture list on the first request in a
          // while, which takes 5-10 seconds: a longer wait for this one.
          const res = await tvmazeGet(`https://api.tvmaze.com/shows/${show.id}/images`, 25000);
          if (res.ok) {
            for (const img of await res.json()) {
              const original = img.resolutions && img.resolutions.original && img.resolutions.original.url;
              if (!original) continue;
              // Tiles from the same full-size file the card will show: TVMaze
              // has dropped the full size of some posters but kept the small
              // one, which made a fine tile that broke once picked.
              if (img.type === "poster") out.poster.push({ url: resizedImage(original, 342), thumb: resizedImage(original, 200), src: "TVMaze" });
              else if (img.type === "background") out.banner.push({ url: resizedImage(original, 780), thumb: resizedImage(original, 300), src: "TVMaze" });
            }
          } else {
            partial = true;
          }
        }
      } catch (e) {
        return out; // offline / blocked
      }
      if (imdbId) {
        const meta = metahubImages(imdbId);
        out.poster.push(...meta.poster);
        out.banner.push(...meta.banner);
      }
      if (!partial) persisted.write(cacheKey, out);
      return out;
    }

    // Fanart.tv: community-curated, the richest of them; full-size
    // originals plus a small /preview/ copy for the gallery. By TheTVDB id.
    async function fanart(tvdbId) {
      const out = { poster: [], banner: [] };
      const key = fanartKey();
      if (!key || !tvdbId || rejected.fanart) return out;
      const cacheKey = `fanart:${tvdbId}`;
      const cached = await persisted.read(cacheKey, IMAGES_TTL_MS);
      if (cached !== undefined) return cached;
      try {
        const res = await fetchWithTimeout(`https://webservice.fanart.tv/v3/tv/${tvdbId}?api_key=${encodeURIComponent(key)}`);
        if (res.status === 401 || res.status === 403) { rejected.fanart = true; onRejected("Fanart.tv"); return out; }
        if (res.status === 404) { persisted.write(cacheKey, out); return out; } // not in their database
        if (!res.ok) return out;
        const d = await res.json();
        const usable = x => x && x.url;
        const english = x => !x.lang || x.lang === "en" || x.lang === "00";
        const byLikes = (a, b) => (Number(b.likes) || 0) - (Number(a.likes) || 0);
        const preview = u => u.replace("/fanart/", "/preview/");
        for (const img of (d.tvposter || []).filter(usable).filter(english).sort(byLikes)) {
          out.poster.push({ url: resizedImage(img.url, 342), thumb: preview(img.url), src: "Fanart.tv" });
        }
        // Backgrounds and the 16:9 "thumbs" both work as banners.
        for (const img of (d.showbackground || []).concat(d.tvthumb || []).filter(usable).sort(byLikes)) {
          out.banner.push({ url: resizedImage(img.url, 780), thumb: preview(img.url), src: "Fanart.tv" });
        }
        persisted.write(cacheKey, out);
      } catch (e) {
        // offline / blocked: none from Fanart.tv this time
      }
      return out;
    }

    // TheTVDB's read token: bought with the key, good for a month, kept with
    // the key it belongs to; one login shared by lookups at the same time.
    async function login(key) {
      const res = await fetchWithTimeout(`${TVDB_API}/login`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apikey: key }),
      });
      if (res.status === 401 || res.status === 403) { rejected.tvdb = true; onRejected("TheTVDB"); return null; }
      if (!res.ok) return null;
      const token = ((await res.json()).data || {}).token;
      if (token) tokenStore.write({ key, token, at: now() });
      return token || null;
    }
    function tvdbToken(key, fresh) {
      const saved = tokenStore.read();
      if (!fresh && saved && saved.key === key && saved.token && now() - saved.at < TVDB_TOKEN_MS) return Promise.resolve(saved.token);
      if (!loginPending) loginPending = login(key).finally(() => { loginPending = null; });
      return loginPending;
    }

    // TheTVDB: the artwork SIMKL and Emby show (often the newest key art).
    // Posters (type 2) and 16:9 backgrounds (type 3) only - their "banners"
    // are 758x140 strips a 16:9 card would crop to nothing. A 401: the token
    // ran out - one fresh login and a retry.
    async function tvdb(tvdbId) {
      const out = { poster: [], banner: [] };
      const key = tvdbKey();
      if (!key || !tvdbId || rejected.tvdb) return out;
      const cacheKey = `tvdb2:${tvdbId}`;
      const cached = await persisted.read(cacheKey, IMAGES_TTL_MS);
      if (cached !== undefined) return cached;
      try {
        let token = await tvdbToken(key, false);
        if (!token) return out;
        const artworks = async type => {
          const url = `${TVDB_API}/series/${tvdbId}/artworks?type=${type}`;
          let res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } });
          if (res.status === 401 && (token = await tvdbToken(key, true))) {
            res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } });
          }
          if (res.status === 404) return [];
          if (!res.ok) throw new Error(`TheTVDB ${res.status}`);
          return ((await res.json()).data || {}).artworks || [];
        };
        const [posters, backgrounds] = await Promise.all([artworks(2), artworks(3)]);
        // English or no-language ones first, then Hebrew ones (a new Israeli
        // show may have only those).
        const usable = x => x && x.image && (!x.language || x.language === "eng");
        const hebrew = x => x && x.image && x.language === "heb";
        const byScore = (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0);
        const ordered = list => list.filter(usable).sort(byScore).concat(list.filter(hebrew).sort(byScore));
        for (const img of ordered(posters)) {
          out.poster.push({ url: resizedImage(img.image, 342), thumb: img.thumbnail || resizedImage(img.image, 200), src: "TheTVDB" });
        }
        for (const img of ordered(backgrounds)) {
          out.banner.push({ url: resizedImage(img.image, 780), thumb: img.thumbnail || resizedImage(img.image, 300), src: "TheTVDB" });
        }
        persisted.write(cacheKey, out);
      } catch (e) {
        // offline / blocked: none from TheTVDB this time
      }
      return out;
    }

    // TheTVDB's second shelf, for a show with few pictures: season posters
    // (artwork type 7) and the episodes' own pictures (frames from the
    // episode, 16:9 - usable as banners). Two more requests, so the picker
    // asks only when the usual sources came back thin. At most `cap` of each.
    async function tvdbMore(tvdbId, cap = 60) {
      const out = { poster: [], banner: [] };
      const key = tvdbKey();
      if (!key || !tvdbId || rejected.tvdb) return out;
      const cacheKey = `tvdbmore:${tvdbId}`;
      const cached = await persisted.read(cacheKey, IMAGES_TTL_MS);
      if (cached !== undefined) return cached;
      try {
        let token = await tvdbToken(key, false);
        if (!token) return out;
        const get = async url => {
          let res = await fetchWithTimeout(`${TVDB_API}${url}`, { headers: { Authorization: `Bearer ${token}` } });
          if (res.status === 401 && (token = await tvdbToken(key, true))) {
            res = await fetchWithTimeout(`${TVDB_API}${url}`, { headers: { Authorization: `Bearer ${token}` } });
          }
          if (res.status === 404) return {};
          if (!res.ok) throw new Error(`TheTVDB ${res.status}`);
          return (await res.json()).data || {};
        };
        const [art, eps] = await Promise.all([get(`/series/${tvdbId}/artworks?type=7`), get(`/series/${tvdbId}/episodes/default?page=0`)]);
        const fit = x => x && x.image && (!x.language || x.language === "eng" || x.language === "heb");
        const byScore = (a, b) => (Number(b.score) || 0) - (Number(a.score) || 0);
        for (const img of (art.artworks || []).filter(fit).sort(byScore).slice(0, cap)) {
          out.poster.push({ url: resizedImage(img.image, 342), thumb: img.thumbnail || resizedImage(img.image, 200), src: "TheTVDB", group: "season" });
        }
        // Newest seasons first: their pictures are the show as it is now.
        const shots = (eps.episodes || []).filter(e => e && e.image && e.seasonNumber > 0)
          .sort((a, b) => b.seasonNumber - a.seasonNumber || a.number - b.number);
        for (const e of shots.slice(0, cap)) {
          out.banner.push({ url: resizedImage(e.image, 780), thumb: resizedImage(e.image, 300), src: "TheTVDB", group: "episode" });
        }
        persisted.write(cacheKey, out);
      } catch (e) {
        // offline / blocked: none this time
      }
      return out;
    }

    // findArt(detail): a picture for a show TMDB has none of, from TMDB's
    // details of it (external_ids, names, premiere): { banner, poster }, each
    // the first that Fanart.tv, then TheTVDB, then TVMaze has, or null.
    // Metahub's links aren't checked, so they're left out.
    async function findArt(detail) {
      const empty = { poster: [], banner: [] };
      const ext = (detail && detail.external_ids) || {};
      const k = await keyless({
        imdb: ext.imdb_id || null, tvdb: ext.tvdb_id || null,
        name: detail ? detail.original_name || detail.name || null : null,
        year: detail && detail.first_air_date ? detail.first_air_date.slice(0, 4) : null,
      }).catch(() => ({ ...empty, tvdbId: null }));
      const tvdbId = ext.tvdb_id || k.tvdbId;
      const [f, t] = tvdbId ? await Promise.all([fanart(tvdbId).catch(() => empty), tvdb(tvdbId).catch(() => empty)]) : [empty, empty];
      const fromKeyless = kind => (k[kind] || []).filter(e => e.src !== "Metahub");
      const first = kind => (f[kind].concat(t[kind], fromKeyless(kind))[0] || {}).url || null;
      return { banner: first("banner"), poster: first("poster") };
    }

    return {
      keyless, fanart, tvdb, tvdbMore, tvdbToken, findArt,
      rejected: name => !!rejected[name],
      // A new key in Settings: try again.
      resetRejected: () => { rejected.fanart = false; rejected.tvdb = false; },
    };
  }

  // ---- Episode ratings: IMDb (through OMDb) and Trakt ----------------------
  // getSeason({ imdb, tmdb }, season, recent) -> { [episode]: { imdb: {r, v},
  // trakt: {r, v} } } - r out of 10, v the number of people who rated. Either
  // source is left out without its key (or after the key was refused).
  // - OMDb: one request per season lists the episodes with their IMDb rating
  //   but not the vote count, so each rated episode is asked once more for
  //   its votes. OMDb lags IMDb by a few weeks on new episodes (no rating
  //   yet); Trakt is current, which is why both are shown.
  // - Trakt: the show's Trakt id from its TMDB id, then one request per
  //   season (ratings and votes together).
  // `recent` (an episode of that season aired in the last two months, or is
  // still to come): read again after a day, else after a week.
  const RATING_RECENT_MS = 60 * DAY;
  function createEpisodeRatings({ fetch, omdbKey, traktKey, persisted, onRejected = () => {}, parallel = 4, now = () => Date.now() }) {
    const maps = { omdbSeason: new Map(), omdbEp: new Map(), traktId: new Map(), traktSeason: new Map() };
    const rejected = { omdb: false, trakt: false };
    let active = 0;
    const waiting = [];
    async function limited(run) {
      if (active >= parallel) await new Promise(r => waiting.push(r));
      active++;
      try { return await run(); } finally {
        active--;
        const next = waiting.shift();
        if (next) next();
      }
    }
    const refuse = name => {
      if (!rejected[name]) onRejected(name);
      rejected[name] = true;
    };
    const num = v => {
      const n = parseFloat(String(v).replace(/,/g, ""));
      return isFinite(n) ? n : null;
    };

    async function omdbGet(params) {
      const k = omdbKey();
      if (!k || rejected.omdb) return null;
      return limited(async () => {
        const res = await fetch(`https://www.omdbapi.com/?${params}&apikey=${encodeURIComponent(k)}`);
        if (res.status === 401) { refuse("omdb"); return null; }
        if (!res.ok) return null;
        const d = await res.json();
        if (d && d.Response === "False" && /key|limit/i.test(d.Error || "")) { refuse("omdb"); return null; }
        return d;
      });
    }
    // { [episode]: { id, r, released } } - only episodes IMDb has rated.
    const omdbSeason = (imdb, season, recent) => memo(maps.omdbSeason, `${imdb}:${season}`, () =>
      keptOrFetched(persisted, `omdbseason:${imdb}:${season}`, recent ? DAY : 7 * DAY, async () => {
        const d = await omdbGet(`i=${encodeURIComponent(imdb)}&Season=${encodeURIComponent(season)}`);
        if (!d) return null;
        const out = {};
        for (const e of d.Episodes || []) {
          const r = num(e.imdbRating);
          if (r != null && e.imdbID && e.Episode) out[e.Episode] = { id: e.imdbID, r, released: e.Released || null };
        }
        return out;
      }));
    const omdbEpisode = (id, recent) => memo(maps.omdbEp, id, () =>
      keptOrFetched(persisted, `omdbep:${id}`, recent ? DAY : 7 * DAY, async () => {
        const d = await omdbGet(`i=${encodeURIComponent(id)}`);
        return d && d.Response !== "False" ? { r: num(d.imdbRating), v: num(d.imdbVotes) } : null;
      }));
    async function imdbRatings(imdb, season, recent) {
      if (!isImdbId(imdb) || !omdbKey() || rejected.omdb) return {};
      const list = await omdbSeason(imdb, season, recent);
      if (!list) return {};
      const out = {};
      await Promise.all(Object.entries(list).map(async ([ep, e]) => {
        const released = e.released ? Date.parse(e.released) : NaN;
        const epRecent = !isFinite(released) || now() - released < RATING_RECENT_MS;
        const got = await omdbEpisode(e.id, epRecent);
        if (got && got.r != null) out[ep] = { r: got.r, v: got.v || 0 };
      }));
      return out;
    }

    async function traktGet(path) {
      const k = traktKey();
      if (!k || rejected.trakt) return null;
      return limited(async () => {
        const res = await fetch(`https://api.trakt.tv${path}`, {
          headers: { "Content-Type": "application/json", "trakt-api-version": "2", "trakt-api-key": k },
        });
        if (res.status === 401 || res.status === 403) { refuse("trakt"); return null; }
        if (res.status === 404) return [];
        return res.ok ? res.json() : null;
      });
    }
    // { id } - 0 when Trakt doesn't know the show (kept, not asked every time).
    const traktId = tmdb => memo(maps.traktId, tmdb, () =>
      keptOrFetched(persisted, `traktid:${tmdb}`, 7 * DAY, async () => {
        const d = await traktGet(`/search/tmdb/${encodeURIComponent(tmdb)}?type=show`);
        if (!d) return null;
        const hit = d.find(x => x && x.show && x.show.ids);
        return { id: hit ? hit.show.ids.trakt : 0 };
      }));
    const traktSeason = (id, season, recent) => memo(maps.traktSeason, `${id}:${season}`, () =>
      keptOrFetched(persisted, `traktseason:${id}:${season}`, recent ? DAY : 7 * DAY, async () => {
        const d = await traktGet(`/shows/${encodeURIComponent(id)}/seasons/${encodeURIComponent(season)}?extended=full`);
        if (!d) return null;
        const out = {};
        for (const e of d) if (e && e.number != null && e.votes > 0) out[e.number] = { r: e.rating, v: e.votes };
        return out;
      }));
    async function traktRatings(tmdb, season, recent) {
      if (tmdb == null || !traktKey() || rejected.trakt) return {};
      const t = await traktId(tmdb);
      if (!t || !t.id) return {};
      return (await traktSeason(t.id, season, recent)) || {};
    }

    return {
      async getSeason({ imdb, tmdb }, season, recent) {
        const [i, t] = await Promise.all([
          imdbRatings(imdb, season, recent).catch(() => ({})),
          traktRatings(tmdb, season, recent).catch(() => ({})),
        ]);
        const out = {};
        for (const [ep, v] of Object.entries(i)) (out[ep] = out[ep] || {}).imdb = v;
        for (const [ep, v] of Object.entries(t)) (out[ep] = out[ep] || {}).trakt = v;
        return out;
      },
      rejected: name => !!rejected[name],
      resetRejected: () => { rejected.omdb = false; rejected.trakt = false; },
    };
  }

  return { createTmdbClient, createMdblist, createImageSources, createEpisodeRatings, metahubImages, resizedImage, isImdbId, TMDB_TTL };
});
