const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../library-core.js");
const { createLibraryStore, memoryBackend } = require("../library-store.js");
const { appendAfter } = require("../episode-source.js");
const { createLibraryAdapter } = require("../library-adapter.js");
const { createEmbyBridge, episodesOf } = require("../tools/emby-bridge/emby-bridge.js");

const NOW = Date.parse("2026-10-15T20:00:00Z");
const DAY = 86400000;
const MIN = 60000;
const iso = ms => new Date(ms).toISOString();
const TICKS_PER_MIN = 60 * 1e7;

// Library episode lists (TVMaze-style keys) by TMDB id.
const ep = (s, e, id) => ({ season: s, episode: e, date: iso(NOW - (10 - e) * DAY), hasTime: true, title: `E${e}`, keys: [`tvmaze:${id}`] });
const LISTS = {
  1: [ep(1, 1, 101), ep(1, 2, 102), ep(1, 3, 103), ep(1, 4, 104)],
  2: [ep(1, 1, 201), ep(1, 2, 202)],
};

function libShow(tmdb, status, watched = {}) {
  const s = core.createShow({ ids: { tmdb, imdb: `tt${tmdb}` }, title: `Show ${tmdb}`, status, now: NOW - 100 * DAY });
  s.watched = watched;
  return s;
}

// Emby's items: an episode of series `sid` (TMDB id `tmdb`).
const SERIES = { s1: { Name: "Show 1", ProductionYear: 2024, ProviderIds: { Tmdb: "1", Imdb: "tt1" } },
  s2: { Name: "Show 2", ProductionYear: 2024, ProviderIds: { Tmdb: "2" } },
  s9: { Name: "Brand New", ProductionYear: 2026, ProviderIds: { Tmdb: "9" } },
  s5: { Name: "Lo Kara Klum", ProductionYear: 2026, ProviderIds: { Tvdb: "485136" } } };
const embyEp = (id, sid, s, e, extra = {}) => ({ Id: id, Type: "Episode", SeriesId: sid, SeriesName: SERIES[sid].Name,
  ParentIndexNumber: s, IndexNumber: e, RunTimeTicks: 45 * TICKS_PER_MIN, ProviderIds: {}, ...extra });

function fakeEmby() {
  const state = { sessions: [], played: [], calls: [] };
  return {
    state,
    async sessions() { state.calls.push("sessions"); return state.sessions; },
    async playedSince(since) { state.calls.push(`played:${since}`); return state.played; },
    async series(id) { state.calls.push(`series:${id}`); return SERIES[id]; },
  };
}

async function setup(docs, { clock, lookupTvdb } = {}) {
  const backend = memoryBackend(docs);
  let loads = 0;
  const loadAll = backend.loadAll.bind(backend);
  backend.loadAll = async () => { loads++; return loadAll(); };
  const store = createLibraryStore({ core, backend, storage: null, sleep: async () => {} });
  await store.load();
  loads = 0;
  const source = { async getEpisodes(ids) { return { source: "tvmaze", episodes: LISTS[ids.tmdb] || [], errors: [] }; } };
  const now = clock || (() => NOW);
  const adapter = createLibraryAdapter({ core, store, source, appendAfter, now });
  const emby = fakeEmby();
  const bridge = createEmbyBridge({ core, store, adapter, backend, emby, lookupTvdb, now });
  return { backend, store, emby, bridge, loads: () => loads };
}

test("episodesOf: one file can hold several episodes", () => {
  assert.deepEqual(episodesOf({ ParentIndexNumber: 2, IndexNumber: 3, ProviderIds: { Tvdb: "77" } }), [{ s: 2, e: 3, tvdbId: "77" }]);
  assert.deepEqual(episodesOf({ ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2 }).map(x => x.e), [1, 2]);
  assert.deepEqual(episodesOf({ IndexNumber: 1 }), []);
});

test("first run: starts from now, never from the whole history", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") });
  emby.state.played = [embyEp("old", "s1", 1, 1, { UserData: { LastPlayedDate: iso(NOW - 300 * DAY) } })];
  const r = await bridge.run();
  assert.equal(r.started, true);
  assert.equal(backend.meta.get("embyBridge").since, iso(NOW));
  assert.deepEqual(backend.docs.get("1").watched, {});
});

test("live: an episode is marked once 90% of it was played, not before", async () => {
  const { bridge, backend, emby, loads } = await setup({ 1: libShow(1, "watching") });
  await bridge.run(); // starts the read point
  emby.state.sessions = [{ item: embyEp("e2", "s1", 1, 2), positionTicks: 40 * TICKS_PER_MIN }]; // 89%
  let r = await bridge.run();
  assert.equal(r.added, 0);
  assert.equal(loads(), 0, "nothing to mark: the library isn't read");
  assert.equal(Math.round(r.live[0].share * 100), 89);
  emby.state.sessions = [{ item: embyEp("e2", "s1", 1, 2), positionTicks: 41 * TICKS_PER_MIN }]; // 91%
  r = await bridge.run();
  assert.equal(r.added, 1);
  const rec = backend.docs.get("1").watched["tvmaze:102"];
  assert.equal(rec.by, "emby");
  assert.equal(rec.at, iso(NOW));
  // Still playing a minute later: nothing more, and no second read.
  const before = loads();
  r = await bridge.run();
  assert.equal(r.added, 0);
  assert.equal(loads(), before);
});

test("safety net: an episode Emby marked played while the bridge wasn't watching, with its real time", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") });
  await bridge.run();
  const playedAt = iso(NOW + 5 * MIN);
  emby.state.played = [embyEp("e3", "s1", 1, 3, { UserData: { LastPlayedDate: playedAt } })];
  const r = await bridge.run();
  assert.equal(r.added, 1);
  assert.equal(backend.docs.get("1").watched["tvmaze:103"].at, playedAt);
  assert.equal(backend.meta.get("embyBridge").since, playedAt);
});

test("marked live, then played by Emby: recorded once", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") });
  await bridge.run();
  emby.state.sessions = [{ item: embyEp("e2", "s1", 1, 2), positionTicks: 42 * TICKS_PER_MIN }];
  await bridge.run();
  emby.state.sessions = [];
  emby.state.played = [embyEp("e2", "s1", 1, 2, { UserData: { LastPlayedDate: iso(NOW + MIN) } })];
  const r = await bridge.run();
  assert.equal(r.added, 0);
  assert.equal(Object.keys(backend.docs.get("1").watched).length, 1);
});

test("Plan to Watch moves to Watching; a series not in the library is added as Watching", async () => {
  const { bridge, backend, emby } = await setup({ 2: libShow(2, "plantowatch") });
  await bridge.run();
  emby.state.played = [
    embyEp("a", "s2", 1, 1, { UserData: { LastPlayedDate: iso(NOW + MIN) } }),
    embyEp("b", "s9", 1, 1, { UserData: { LastPlayedDate: iso(NOW + MIN) } }),
  ];
  const r = await bridge.run();
  assert.equal(backend.docs.get("2").status, "watching");
  assert.deepEqual(r.created, ["Brand New"]);
  assert.equal(backend.docs.get("9").status, "watching");
});

test("On Hold moves to Watching; Completed and Dropped keep their status", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "completed"), 2: libShow(2, "hold") });
  await bridge.run();
  emby.state.played = [
    embyEp("a", "s1", 1, 3, { UserData: { LastPlayedDate: iso(NOW + MIN) } }),
    embyEp("b", "s2", 1, 1, { UserData: { LastPlayedDate: iso(NOW + MIN) } }),
  ];
  const r = await bridge.run();
  assert.equal(backend.docs.get("1").status, "completed");
  assert.equal(backend.docs.get("2").status, "watching");
  assert.equal(r.added, 2);
});

test("an episode the library doesn't list is kept by its number, never dropped", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") });
  await bridge.run();
  emby.state.played = [embyEp("x", "s1", 3, 7, { UserData: { LastPlayedDate: iso(NOW + MIN) } })];
  const r = await bridge.run();
  assert.deepEqual(r.unplaced, ["Show 1 S03E07"]);
  assert.ok(backend.docs.get("1").watched["num:3-7"]);
});

test("a series that can't be marked is retried later, not every minute", async () => {
  let t = NOW;
  const { bridge, emby, loads } = await setup({ 1: libShow(1, "watching") }, { clock: () => t });
  await bridge.run();
  SERIES.bad = { Name: "No Ids", ProviderIds: {} };
  emby.state.played = [{ ...embyEp("z", "s1", 1, 1), SeriesId: "bad", SeriesName: "No Ids", UserData: { LastPlayedDate: iso(NOW + MIN) } }];
  t = NOW + 2 * MIN;
  let r = await bridge.run();
  assert.equal(r.problems.length, 1);
  const after = loads();
  t = NOW + 3 * MIN;
  r = await bridge.run();
  assert.equal(r.problems.length, 0);
  assert.equal(loads(), after, "not read again within the retry wait");
  t = NOW + 40 * MIN;
  r = await bridge.run();
  assert.equal(r.problems.length, 1, "tried again after the wait");
  delete SERIES.bad;
});

test("now watching: what's playing goes to the site, to the minute, with the library show", async () => {
  let t = NOW;
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") }, { clock: () => t });
  emby.state.sessions = [{ item: embyEp("e2", "s1", 1, 2), positionTicks: 23.6 * TICKS_PER_MIN }];
  await bridge.run();
  const m = backend.meta.get("emby");
  assert.equal(m.playing.length, 1);
  assert.deepEqual({ docId: m.playing[0].docId, s: m.playing[0].s, e: m.playing[0].e, pos: m.playing[0].pos, len: m.playing[0].len },
    { docId: "1", s: 1, e: 2, pos: 23 * 60, len: 45 * 60 });
  assert.equal(m.updatedAt, iso(NOW));
  // Still on a minute later (paused, same position): written again, so the
  // site knows it's live.
  emby.state.sessions = [{ item: embyEp("e2", "s1", 1, 2), positionTicks: 23.6 * TICKS_PER_MIN, paused: true }];
  t = NOW + MIN;
  await bridge.run();
  assert.equal(backend.meta.get("emby").updatedAt, iso(NOW + MIN));
  assert.equal(backend.meta.get("emby").playing[0].paused, true);
});

test("now watching: only what's open on a TV - no old stopping points; nothing on, nothing rewritten", async () => {
  let t = NOW;
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") }, { clock: () => t });
  emby.resume = async () => [embyEp("e3", "s1", 1, 3, { UserData: { PlaybackPositionTicks: 12.2 * TICKS_PER_MIN } })];
  await bridge.run();
  const first = backend.meta.get("emby");
  assert.deepEqual(first.playing, []);
  assert.equal(first.resume, undefined);
  t = NOW + 5 * MIN;
  await bridge.run();
  assert.equal(backend.meta.get("emby").updatedAt, first.updatedAt, "unchanged: not written again");
});

test("marked live, then Emby marks it played: the library isn't read a second time", async () => {
  const { bridge, emby, loads } = await setup({ 1: libShow(1, "watching") });
  await bridge.run();
  emby.state.sessions = [{ item: embyEp("e2", "s1", 1, 2), positionTicks: 42 * TICKS_PER_MIN }];
  await bridge.run();
  const after = loads();
  emby.state.sessions = [];
  emby.state.played = [embyEp("e2", "s1", 1, 2, { UserData: { LastPlayedDate: iso(NOW + MIN) } })];
  await bridge.run();
  assert.equal(loads(), after);
});

test("what was just marked goes to meta embyMarked, for a site open on a screen", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") });
  await bridge.run(); // starts the read point
  assert.equal(backend.meta.get("embyMarked"), undefined);
  emby.state.sessions = [{ item: embyEp("e3", "s1", 1, 3), positionTicks: 41 * TICKS_PER_MIN }];
  await bridge.run();
  assert.deepEqual(backend.meta.get("embyMarked"), { at: iso(NOW), episodes: [{ title: "Show 1", s: 1, e: 3, tmdb: 1, imdb: "tt1" }] });
  // Already marked: nothing new to say.
  backend.meta.delete("embyMarked");
  await bridge.run();
  assert.equal(backend.meta.get("embyMarked"), undefined);
});

test("a series Emby knows by TheTVDB's id alone: found by TVMaze's name and year, shown playing, marked - not added again", async () => {
  const lib = core.createShow({ ids: { tmdb: 2 }, title: "Nothing Happened", year: "2026", status: "watching", now: NOW - 10 * DAY });
  const asked = [];
  const lookupTvdb = async id => { asked.push(id); return { name: "Nothing Happened", premiered: "2026-11-12" }; };
  const { bridge, backend, emby } = await setup({ 2: lib }, { lookupTvdb });
  await bridge.run();
  emby.state.sessions = [{ item: embyEp("n1", "s5", 1, 1), positionTicks: 10 * TICKS_PER_MIN }];
  await bridge.run();
  assert.equal(backend.meta.get("emby").playing[0].docId, "2", "the site's \"now watching\" finds the show");
  emby.state.sessions = [{ item: embyEp("n1", "s5", 1, 1), positionTicks: 41 * TICKS_PER_MIN }];
  const r = await bridge.run();
  assert.deepEqual(r.created, [], "no second show");
  assert.equal(backend.docs.size, 1);
  assert.ok(Object.keys(backend.docs.get("2").watched).length, "the episode is marked on the show");
  assert.deepEqual(asked, ["485136"], "TVMaze asked once");
  const told = backend.meta.get("embyMarked").episodes[0];
  assert.equal(told.title, "Nothing Happened", "the site's message: the library's name...");
  assert.equal(told.tmdb, 2, "...and TMDB id, so it finds the show's row");
});

test("TheTVDB's id alone, TVMaze's name matching no show: added as before", async () => {
  const { bridge, backend, emby } = await setup({ 1: libShow(1, "watching") }, { lookupTvdb: async () => ({ name: "Something Else", premiered: "2026-01-01" }) });
  await bridge.run();
  emby.state.sessions = [{ item: embyEp("n1", "s5", 1, 1), positionTicks: 41 * TICKS_PER_MIN }];
  const r = await bridge.run();
  assert.deepEqual(r.created.length, 1);
});

// ---- asking which show it is ----
// "The Chef" (2020) in the library, S03E01-04 watched; Emby pins the file
// on "The French Chef" (1963), which has a season 3 too.
LISTS[30] = [ep(3, 4, 304), ep(3, 5, 305), ep(3, 6, 306)];
LISTS[63] = [ep(3, 5, 635), ep(3, 6, 636)];
SERIES.fc = { Name: "The French Chef", ProductionYear: 1963, ProviderIds: { Tmdb: "63", Tvdb: "275195" } };
SERIES.nw = { Name: "Something Else", ProductionYear: 2026, ProviderIds: { Tmdb: "77" } };
LISTS[77] = [ep(2, 3, 773)];
function theChef() {
  const s = core.createShow({ ids: { tmdb: 30, imdb: "tt30" }, title: "The Chef", year: 2020, status: "watching", now: NOW - 100 * DAY });
  s.watched = Object.fromEntries([1, 2, 3, 4].map(e => [`tvmaze:30${e}`, { s: 3, e, at: iso(NOW - DAY), keys: [`tvmaze:30${e}`] }]));
  return s;
}
const playing = (id, sid, s, e, min) => [{ item: embyEp(id, sid, s, e, { ProviderIds: { Tvdb: "999" } }), positionTicks: min * TICKS_PER_MIN }];

test("a series not in the library, seen mid-show: asked on the site as soon as it plays, nothing added", async () => {
  const { bridge, backend, emby } = await setup({ 30: theChef() });
  await bridge.run();
  emby.state.sessions = playing("f5", "fc", 3, 5, 3);
  const r = await bridge.run();
  const q = backend.meta.get("embyAsk").questions.fc;
  assert.equal(q.title, "The French Chef");
  assert.deepEqual([q.s, q.e], [3, 5]);
  assert.equal(q.candidates[0].docId, "30");
  assert.equal(q.candidates[0].nextUp, true, "Ready to Watch: its next episode is this one");
  assert.deepEqual(r.asked, ["The French Chef S03E05"]);
  assert.equal(backend.docs.has("63"), false);
  // Still playing: not asked again.
  assert.deepEqual((await bridge.run()).asked, []);
});

test("asked, then watched to 90%: the episode waits in the question; the answer marks it on the picked show", async () => {
  const { bridge, backend, emby } = await setup({ 30: theChef() });
  await bridge.run();
  emby.state.sessions = playing("f5", "fc", 3, 5, 41);
  let r = await bridge.run();
  assert.equal(r.added, 0);
  assert.deepEqual(r.created, []);
  assert.deepEqual(backend.meta.get("embyAsk").questions.fc.episodes.map(x => [x.s, x.e]), [[3, 5]]);
  assert.equal(backend.docs.has("63"), false);
  emby.state.sessions = [];
  await backend.setMeta("embyAnswers", { fc: { kind: "show", docId: "30" } });
  r = await bridge.run();
  assert.equal(r.added, 1);
  const rec = backend.docs.get("30").watched["tvmaze:305"];
  assert.ok(rec, "S03E05 on The Chef");
  assert.ok(!rec.keys.includes("tvdb:999"), "not the wrong show's episode id");
  assert.deepEqual(backend.meta.get("embyAsk").questions, {});
  assert.equal(backend.meta.get("embyMarked").episodes[0].title, "The Chef");
  assert.equal(backend.docs.has("63"), false);
  // Its next episode goes there too, without asking.
  emby.state.sessions = playing("f6", "fc", 3, 6, 41);
  r = await bridge.run();
  assert.deepEqual(r.asked, []);
  assert.ok(backend.docs.get("30").watched["tvmaze:306"]);
});

test("answered while still playing: the ribbon shows on the picked show, and 90% marks it there", async () => {
  const { bridge, backend, emby } = await setup({ 30: theChef() });
  await bridge.run();
  emby.state.sessions = playing("f5", "fc", 3, 5, 5);
  await bridge.run();
  await backend.setMeta("embyAnswers", { fc: { kind: "show", docId: "30" } });
  await bridge.run();
  assert.equal(backend.meta.get("emby").playing[0].docId, "30");
  emby.state.sessions = playing("f5", "fc", 3, 5, 41);
  const r = await bridge.run();
  assert.equal(r.added, 1);
  assert.ok(backend.docs.get("30").watched["tvmaze:305"]);
});

test("answer 'new': added as before; answer 'ignore': nothing, now or later", async () => {
  let { bridge, backend, emby } = await setup({ 30: theChef() });
  await bridge.run();
  emby.state.sessions = playing("f5", "fc", 3, 5, 41);
  await bridge.run();
  await backend.setMeta("embyAnswers", { fc: { kind: "new" } });
  emby.state.sessions = [];
  let r = await bridge.run();
  assert.equal(r.created.length, 1, "added");
  assert.ok(backend.docs.get("63").watched["tvmaze:635"]);

  ({ bridge, backend, emby } = await setup({ 30: theChef() }));
  await bridge.run();
  emby.state.sessions = playing("f5", "fc", 3, 5, 41);
  await bridge.run();
  await backend.setMeta("embyAnswers", { fc: { kind: "ignore" } });
  emby.state.sessions = [];
  r = await bridge.run();
  assert.equal(backend.docs.has("63"), false);
  assert.deepEqual(backend.meta.get("embyAsk").questions, {});
  emby.state.sessions = playing("f6", "fc", 3, 6, 41);
  r = await bridge.run();
  assert.deepEqual(r.asked, []);
  assert.equal(backend.docs.has("63"), false);
});

test("not from the start, no like name: still asked, with no shows to offer", async () => {
  const { bridge, backend, emby } = await setup({ 30: theChef() });
  await bridge.run();
  emby.state.sessions = playing("x", "nw", 2, 3, 41);
  const r = await bridge.run();
  assert.deepEqual(r.created, []);
  assert.deepEqual(backend.meta.get("embyAsk").questions.nw.candidates, []);
});

test("a like name in the library makes even an S01E01 a question", async () => {
  const lib = theChef();
  const { bridge, backend, emby } = await setup({ 30: lib });
  await bridge.run();
  emby.state.sessions = playing("f1", "fc", 1, 1, 41);
  const r = await bridge.run();
  assert.deepEqual(r.created, []);
  const q = backend.meta.get("embyAsk").questions.fc;
  assert.equal(q.candidates[0].docId, "30");
  assert.equal(q.candidates[0].nextUp, false);
});
