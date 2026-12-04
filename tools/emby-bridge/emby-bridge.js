// Emby auto-marking bridge: marks episodes watched on Emby (on this
// computer's Emby server) in the library, without SIMKL. Runs in Node,
// next to Emby (run.js); this file is the logic, testable with a fake Emby.
//
// Each pass (once a minute):
// - Live: what's playing now (Emby's sessions). An episode is marked once
//   at least `threshold` (90%, as SIMKL does) of it was played, at that
//   moment - while it plays, not only once it's stopped, as Emby marks it.
// - Safety net: episodes Emby itself marked played since the last pass
//   (its own rule - stopping past 90%, or marked by hand) - so a watch
//   while this bridge wasn't running still gets in, with its real time.
// Either way the episode goes in under the SIMKL bridge's rules
// (show-taker.js createShowTaker): matched by the series' TMDB / IMDb /
// TheTVDB ids, Plan to Watch / On Hold move to Watching, a series not in
// the library is added as Watching, nothing is recorded twice (the record
// says it came from Emby: by "emby"). How far the safety net has read is
// kept in the library (meta "embyBridge"); without it, it starts from now -
// never from the whole history.
// The library is read only when there's something to mark.
//
// It also tells the site what's on (meta "emby", for the "now watching"
// ribbon on the top cards): the episodes open on a TV right now, playing or
// paused, each with its position to the minute. Written only when that
// changes, or every minute while something is on (so the site can tell a
// stale report - the computer went off - from a live one).
// And what it just marked (meta "embyMarked": { at, episodes }), so a site
// open on a screen says so for a few seconds.
//
// Asking first: Emby can pin a file on the wrong show ("The Chef" S03E05
// taken for "The French Chef", 1963, which also has a season 3) and the
// bridge would add that show. So a series that isn't in the library is
// added on its own only when it starts at S01E01 and no library show has a
// like name. Otherwise, as soon as it's seen playing, the bridge asks the
// site (meta "embyAsk": { questions: { <Emby series id>: question } }),
// offering the library shows it may be: first a Watching show whose next
// episode is this one (Ready to Watch), then like names. Its watched
// episodes wait in the question. The site writes the answer to meta
// "embyAnswers" ({ <Emby series id>: { kind: "show", docId } | { kind:
// "new" } | { kind: "ignore" } }) - kept for good, so the series' later
// episodes go the same way without asking again.
"use strict";

const { createShowTaker } = require("../../show-taker.js");

const META = "embyBridge";
const NOW_META = "emby";
const MARKED_META = "embyMarked";
const ASK_META = "embyAsk";
const ANSWERS_META = "embyAnswers";
const TICKS_PER_SEC = 1e7;
// Words a like name doesn't count ("The Chef" / "The French Chef" share "chef").
const NAME_SKIP = new Set(["the", "a", "an", "of", "and", "in", "on", "to", "la", "le", "el", "les", "de"]);
const MAX_CANDIDATES = 4;
const OVERLAP_MS = 10 * 60 * 1000;
// A series that couldn't be marked is tried again after this long (each try
// reads the whole library, so not every minute).
const RETRY_MS = 30 * 60 * 1000;

// The episodes an Emby item stands for (a file can hold several: E01-E02).
function episodesOf(item) {
  if (item.ParentIndexNumber == null || item.IndexNumber == null) return [];
  const last = item.IndexNumberEnd != null && item.IndexNumberEnd > item.IndexNumber ? item.IndexNumberEnd : item.IndexNumber;
  const tvdb = item.ProviderIds && (item.ProviderIds.Tvdb || item.ProviderIds.tvdb);
  const out = [];
  for (let e = item.IndexNumber; e <= last; e++) {
    out.push({ s: item.ParentIndexNumber, e, tvdbId: last === item.IndexNumber && tvdb ? String(tvdb) : null });
  }
  return out;
}

function seriesIds(series) {
  const p = (series && series.ProviderIds) || {};
  const pick = k => p[k] || p[k.toLowerCase()] || p[k.toUpperCase()] || null;
  const tmdb = pick("Tmdb");
  return { tmdb: tmdb != null && !isNaN(Number(tmdb)) ? Number(tmdb) : null, imdb: pick("Imdb"), tvdb: pick("Tvdb") };
}

// createEmbyBridge({ core, store, adapter, backend, emby, now, threshold })
// - emby.sessions(): what's playing now - [{ item, positionTicks }] (the
//   configured user's only)
// - emby.playedSince(iso): episodes marked played since then, each with
//   UserData.LastPlayedDate
// - emby.series(id): a series item (Name, ProductionYear, ProviderIds)
// - backend: getMeta(name) / setMeta(name, data)
// - lookupTvdb(tvdbId): optional, { name, premiered } of the show with that
//   TheTVDB id (TVMaze's), or null - see libraryIds
function createEmbyBridge({ core, store, adapter, backend, emby, lookupTvdb = null, now = () => Date.now(), threshold = 0.9 }) {
  const takeShow = createShowTaker({ core, store, adapter, prefix: "emby-bridge", by: "emby" });
  const handled = new Set(); // this session: what was already taken in
  const retryAt = new Map();  // key -> when a failed one may be tried again
  const seriesCache = new Map();
  let since = null;

  async function seriesFor(id) {
    if (!seriesCache.has(id)) seriesCache.set(id, emby.series(id));
    return seriesCache.get(id);
  }

  // The series' ids, plus the library show it is when its ids don't say so
  // (`library`): Emby may know a new Israeli show by TheTVDB's id alone
  // ("Lo Kara Klum", 485136) while TMDB - the library's - has no TheTVDB id
  // for it. Then TVMaze's name and premiere year for that TheTVDB id find it
  // ("Nothing Happened", 2026). Without that it was neither shown as playing
  // nor marked, and at 90% it would have been added again as a new show.
  const idsCache = new Map();
  const titleKey = s => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  // Then the answer the site gave for this Emby series, if any: { library }
  // alone for a show picked in the library (its own ids, not the wrong
  // show's), `decided` for "new" or "ignore".
  async function libraryIds(series, seriesId) {
    const ids = await tvdbIds(series);
    if (ids.library != null || adapter.find(ids) || seriesId == null) return ids;
    const d = (await getAnswers())[String(seriesId)];
    if (d && d.kind === "show" && d.docId != null && store.view().has(String(d.docId))) {
      return { tmdb: null, imdb: null, tvdb: null, library: String(d.docId), picked: true };
    }
    if (d && (d.kind === "new" || d.kind === "ignore")) return { ...ids, decided: d.kind };
    return ids;
  }

  async function tvdbIds(series) {
    const ids = seriesIds(series);
    if (adapter.find(ids) || !ids.tvdb || !lookupTvdb) return ids;
    const key = String(ids.tvdb);
    if (!idsCache.has(key)) {
      idsCache.set(key, (async () => {
        const tv = await lookupTvdb(ids.tvdb).catch(() => null);
        if (!tv || !tv.name) return null;
        const name = titleKey(tv.name), year = String(tv.premiered || "").slice(0, 4);
        for (const [docId, show] of store.view()) {
          if (titleKey(show.title) === name && (!show.year || !year || String(show.year) === year)) return docId;
        }
        return null;
      })().catch(() => null));
    }
    const docId = await idsCache.get(key);
    if (docId == null) idsCache.delete(key); // asked again next time (the show may be added meanwhile)
    return docId != null ? { ...ids, library: docId } : ids;
  }

  const waiting = key => handled.has(key) || (retryAt.get(key) || 0) > now();

  // ---- asking which show it is (see the top) ----
  let answersPass = null; // this pass's read of meta embyAnswers
  const getAnswers = () => answersPass || (answersPass = backend.getMeta(ANSWERS_META).then(m => m || {}).catch(() => ({})));
  let asks = null; // the open questions, as in meta embyAsk
  async function loadAsks() {
    if (asks == null) asks = ((await backend.getMeta(ASK_META).catch(() => null)) || {}).questions || {};
    return asks;
  }
  const saveAsks = () => backend.setMeta(ASK_META, { questions: asks, updatedAt: new Date(now()).toISOString() });

  const nameWords = t => titleKey(t).split(" ").filter(w => w && !NAME_SKIP.has(w));
  // A Watching show whose next episode is S{s}E{e}: the one before it is
  // watched (the season before, for an E01), this one isn't.
  function nextUpIs(show, s, e) {
    const recs = Object.values(show.watched || {}).filter(r => r && r.s != null && r.e != null);
    if (recs.some(r => r.s === s && r.e === e)) return false;
    if (e > 1) return recs.some(r => r.s === s && r.e === e - 1);
    return s > 1 && recs.some(r => r.s === s - 1) && !recs.some(r => r.s === s);
  }
  // The library shows this may be, likeliest first.
  function candidatesFor(title, s, e) {
    const mine = nameWords(title);
    const out = [];
    for (const [docId, show] of store.view()) {
      const nextUp = show.status === "watching" && nextUpIs(show, s, e);
      const theirs = nameWords(show.title);
      const shared = mine.filter(w => w.length >= 3 && theirs.includes(w)).length;
      const alike = shared > 0 && shared / Math.min(mine.length, theirs.length) >= 0.5;
      if (!nextUp && !alike) continue;
      const rank = nextUp ? (alike ? 0 : 1) : show.status === "watching" ? 2 : 3;
      out.push({ docId, title: show.title, year: show.year || null, status: show.status, nextUp, rank });
    }
    return out.sort((a, b) => a.rank - b.rank || String(a.title).localeCompare(String(b.title)))
      .slice(0, MAX_CANDIDATES).map(({ rank, ...c }) => c);
  }
  // A series not in the library that may be a show that is: not from its
  // very start, or a like name - asked, not added.
  function doubtful(title, s, e, candidates) {
    return !(s === 1 && e === 1) || candidates.length > 0;
  }
  // Asks (or adds to the question): newly = watched episodes to keep.
  async function ask(seriesId, series, item, newly, summary) {
    await loadAsks();
    const key = String(seriesId);
    const s = item.ParentIndexNumber, e = item.IndexNumber;
    const title = (series && series.Name) || item.SeriesName || "?";
    const before = JSON.stringify(asks[key] || null);
    const q = asks[key] || { seriesId: key, title, year: (series && series.ProductionYear) || null, ids: seriesIds(series),
      askedAt: new Date(now()).toISOString(), episodes: [] };
    if (!asks[key] || q.s !== s || q.e !== e) Object.assign(q, { s, e, candidates: candidatesFor(title, s, e) });
    for (const w of newly) {
      if (!q.episodes.some(x => x.s === w.s && x.e === w.e)) q.episodes.push({ s: w.s, e: w.e, at: w.at });
    }
    asks[key] = q;
    if (JSON.stringify(q) === before) return;
    await saveAsks();
    if (!before || before === "null") summary.asked.push(`${title} ${core.episodeCode(s, e)}`);
  }

  // What was just marked, for meta embyMarked and the log - by the
  // library's name and ids for the show, not Emby's: the site finds its row
  // (poster, season so far) by them.
  function noteMarked(ids, label, eps, summary, justMarked) {
    const found = adapter.find(ids);
    const own = (found && found.show.ids) || {};
    const name = (found && found.show.title) || label;
    for (const x of eps) {
      summary.marked = (summary.marked || []).concat(`${name} ${core.episodeCode(x.s, x.e)} (${x.how})`);
      justMarked.push({ title: name, s: x.s, e: x.e,
        tmdb: own.tmdb != null ? own.tmdb : ids.tmdb != null ? ids.tmdb : null, imdb: own.imdb || ids.imdb || null });
    }
  }

  // The site's answers to open questions: the waiting episodes go in.
  async function applyAnswers(summary, justMarked) {
    await loadAsks();
    if (!Object.keys(asks).length) return;
    const answers = await getAnswers();
    const ready = Object.values(asks).filter(q => answers[q.seriesId] && answers[q.seriesId].kind);
    if (!ready.length) return;
    await store.load();
    if (adapter.reset) adapter.reset();
    for (const q of ready) {
      const a = answers[q.seriesId];
      try {
        let ids = null;
        if (a.kind === "show" && a.docId != null && store.view().has(String(a.docId))) ids = { library: String(a.docId) };
        else if (a.kind === "new") ids = q.ids;
        if (ids && q.episodes.length) {
          // A picked show: the wrong show's TheTVDB episode ids stay out.
          const newly = q.episodes.map(x => ({ s: x.s, e: x.e, at: x.at, tvdbId: null }));
          const before = summary.added;
          const show = adapter.find(ids);
          await takeShow({ title: show ? show.show.title : q.title, year: show ? show.show.year : q.year, ids }, newly, summary);
          if (summary.added > before) noteMarked(ids, q.title, q.episodes.map(x => ({ ...x, how: "your answer" })), summary, justMarked);
        }
        summary.answered.push(`${q.title}: ${a.kind === "show" ? `it's ${(adapter.find({ library: String(a.docId) }) || { show: { title: "?" } }).show.title}` : a.kind}`);
        delete asks[q.seriesId];
      } catch (e) {
        summary.problems.push(`${q.title} (your answer): ${e.message}`);
      }
    }
    await saveAsks();
  }

  // ---- what's on, for the site ----
  let lastNow = null, lastNowAt = 0;
  async function entryFor(item, positionTicks, paused) {
    if (!item || item.Type !== "Episode" || !item.SeriesId || !item.RunTimeTicks) return null;
    const ids = await libraryIds(await seriesFor(item.SeriesId), item.SeriesId);
    const found = ids.decided === "ignore" ? null : adapter.find(ids);
    return {
      docId: found ? found.docId : null, ...ids, title: item.SeriesName || null,
      s: item.ParentIndexNumber, e: item.IndexNumber,
      pos: Math.floor((positionTicks || 0) / TICKS_PER_SEC / 60) * 60, len: Math.round(item.RunTimeTicks / TICKS_PER_SEC),
      ...(paused ? { paused: true } : {}),
    };
  }
  async function reportNow(sessions) {
    const playing = [];
    for (const s of sessions) {
      const e = await entryFor(s.item, s.positionTicks, s.paused).catch(() => null);
      if (e) playing.push(e);
    }
    const state = JSON.stringify({ playing });
    if (state === lastNow && !(playing.length && now() - lastNowAt >= 55000)) return;
    await backend.setMeta(NOW_META, { playing, updatedAt: new Date(now()).toISOString() });
    lastNow = state;
    lastNowAt = now();
  }

  // A series playing that isn't in the library and may be one that is:
  // asked as soon as it's seen, not at 90%.
  async function askForPlaying(sessions, summary) {
    for (const s of sessions) {
      const item = s.item;
      if (!item || item.Type !== "Episode" || !item.SeriesId || item.ParentIndexNumber == null || item.IndexNumber == null) continue;
      const series = await seriesFor(item.SeriesId);
      const ids = await libraryIds(series, item.SeriesId);
      if (ids.decided || adapter.find(ids)) continue;
      if (ids.tmdb == null && !ids.imdb && !ids.tvdb) continue;
      const title = (series && series.Name) || item.SeriesName;
      if (!doubtful(title, item.ParentIndexNumber, item.IndexNumber, candidatesFor(title, item.ParentIndexNumber, item.IndexNumber))) continue;
      await ask(item.SeriesId, series, item, [], summary);
    }
  }

  // One pass. Resolves to { added, shows, created, moved, unplaced,
  // problems, live: [...], asked, answered, started? }.
  async function run() {
    const summary = { added: 0, shows: [], created: [], moved: [], unplaced: [], problems: [], live: [], asked: [], answered: [] };
    const nowIso = new Date(now()).toISOString();
    answersPass = null;
    const justMarked = [];
    await applyAnswers(summary, justMarked).catch(e => summary.problems.push(`answers: ${e.message}`));
    if (since == null) {
      const meta = (await backend.getMeta(META)) || {};
      since = meta.since || null;
      if (!since) {
        since = nowIso;
        await backend.setMeta(META, { since, checkedAt: nowIso });
        summary.started = true;
      }
    }

    // What to take in: [{ item, at, how }].
    const take = [];
    const sessions = (await emby.sessions()) || [];
    await reportNow(sessions).catch(e => summary.problems.push(`now watching: ${e.message}`));
    await askForPlaying(sessions, summary).catch(e => summary.problems.push(`asking: ${e.message}`));
    for (const s of sessions) {
      const item = s.item;
      if (!item || item.Type !== "Episode" || !item.RunTimeTicks) continue;
      const share = (s.positionTicks || 0) / item.RunTimeTicks;
      summary.live.push({ series: item.SeriesName, s: item.ParentIndexNumber, e: item.IndexNumber, share });
      const key = `live:${item.Id}`;
      if (share >= threshold && !waiting(key)) take.push({ item, at: nowIso, key, how: `live ${Math.round(share * 100)}%` });
    }
    const cutoff = Date.parse(since) - OVERLAP_MS;
    let newest = since;
    for (const item of (await emby.playedSince(new Date(cutoff).toISOString())) || []) {
      const at = item.UserData && item.UserData.LastPlayedDate;
      if (!at || Date.parse(at) <= cutoff) continue;
      if (at > newest) newest = at;
      const key = `played:${item.Id}:${at}`;
      // Already marked this session (live, at 90%): Emby's own mark later
      // needs no second look at the library.
      if (handled.has(`done:${item.Id}`)) { handled.add(key); continue; }
      if (!waiting(key)) take.push({ item, at: new Date(Date.parse(at)).toISOString(), key, how: "played" });
    }
    if (!take.length) {
      await sayMarked(justMarked, nowIso);
      if (newest !== since) { since = newest; await backend.setMeta(META, { since, checkedAt: nowIso }); }
      return summary;
    }

    // Something to mark: a fresh look at the library first.
    await store.load();
    if (adapter.reset) adapter.reset();
    const bySeries = new Map();
    for (const t of take) {
      if (!t.item.SeriesId) { handled.add(t.key); continue; }
      if (!bySeries.has(t.item.SeriesId)) bySeries.set(t.item.SeriesId, []);
      bySeries.get(t.item.SeriesId).push(t);
    }
    for (const [seriesId, list] of bySeries) {
      const label = list[0].item.SeriesName || "?";
      try {
        const series = await seriesFor(seriesId);
        const ids = await libraryIds(series, seriesId);
        if (ids.library == null && ids.tmdb == null && !ids.imdb && !ids.tvdb) throw new Error("Emby has no TMDB / IMDb / TheTVDB id for this series");
        const done = () => list.forEach(t => { handled.add(t.key); handled.add(`done:${t.item.Id}`); });
        if (ids.decided === "ignore") { done(); continue; }
        const newly = [];
        // A show picked on the site: the wrong show's TheTVDB episode ids stay out.
        for (const t of list) for (const ep of episodesOf(t.item)) newly.push({ ...ep, at: t.at, ...(ids.picked ? { tvdbId: null } : {}) });
        const title = (series && series.Name) || label;
        if (!ids.decided && !adapter.find(ids)) {
          const first = list[0].item;
          if (doubtful(title, first.ParentIndexNumber, first.IndexNumber, candidatesFor(title, first.ParentIndexNumber, first.IndexNumber))) {
            // Not added: the episodes wait in the question for the answer.
            await ask(seriesId, series, list[list.length - 1].item, newly, summary);
            done();
            continue;
          }
        }
        const before = summary.added;
        await takeShow({ title, year: series && series.ProductionYear, ids }, newly, summary);
        // Emby's "Lo Kara Klum" has TheTVDB's id alone: noteMarked names it as the library does.
        if (summary.added > before) noteMarked(ids, label, list.map(t => ({ s: t.item.ParentIndexNumber, e: t.item.IndexNumber, how: t.how })), summary, justMarked);
        done();
      } catch (e) {
        summary.problems.push(`${label}: ${e.message}`);
        list.forEach(t => retryAt.set(t.key, now() + RETRY_MS));
      }
    }
    await sayMarked(justMarked, nowIso);
    // Only a clean pass moves the starting point on; otherwise the same
    // episodes are tried again next time (nothing is ever recorded twice).
    if (!summary.problems.length && newest !== since) {
      since = newest;
      await backend.setMeta(META, { since, checkedAt: nowIso });
    }
    return summary;
  }

  // Only a message for the site: a failure here changes nothing else.
  async function sayMarked(justMarked, nowIso) {
    if (justMarked.length) await backend.setMeta(MARKED_META, { at: nowIso, episodes: justMarked }).catch(() => {});
  }

  return { run };
}

module.exports = { createEmbyBridge, episodesOf, seriesIds, META, NOW_META, MARKED_META, ASK_META, ANSWERS_META };
