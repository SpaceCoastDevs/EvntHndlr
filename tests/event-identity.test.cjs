const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  readdir,
  rm,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const {
  getSourceIdentity,
  selectMeetupEvent,
} = require("../dist/event-identity");
const { writeEventRecords } = require("../dist/generate");
const {
  extractEventData,
  filterEventsByMonth,
  expandRecurringDates,
} = require("../dist/main");

const event = (id = "123", overrides = {}) => ({
  title: "Monthly Meetup",
  url: `https://www.meetup.com/group/events/${id}/`,
  date: "Wed, Nov 18",
  time: "6:00 PM",
  group_url: "https://www.meetup.com/group/",
  meetup_name: "Group",
  description: "Test event",
  datetime: "2026-11-18T18:00:00-05:00",
  endDatetime: "2026-11-18T20:00:00-05:00",
  isRecurring: false,
  recurrenceDescription: null,
  ...overrides,
});
const temp = async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "event-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};
const snapshot = async (dir) => {
  const files = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      for (const [name, text] of Object.entries(
        await snapshot(path.join(dir, entry.name)),
      ))
        files[`${entry.name}/${name}`] = text;
    } else
      files[entry.name] = await readFile(path.join(dir, entry.name), "utf8");
  }
  return files;
};

test("provider identity survives slug/query changes and namespaces identical numbers", () => {
  assert.deepEqual(
    getSourceIdentity("https://eventbrite.com/e/new-title-tickets-123/?ref=x"),
    { provider: "eventbrite", id: "123" },
  );
  assert.deepEqual(
    getSourceIdentity("https://www.meetup.com/group/events/123/?ref=x"),
    { provider: "meetup", id: "123" },
  );
  assert.deepEqual(getSourceIdentity("https://luma.com/abc"), {
    provider: "luma",
    id: "abc",
  });
  assert.equal(getSourceIdentity("https://www.meetup.com/group/events/"), null);
});

test("JSON-LD chooses matching occurrence, not a related event; supports graph and singleton fallback", () => {
  const target = event().url;
  const wrong = {
    url: event("999").url,
    startDate: "2026-12-16T18:00:00-05:00",
  };
  const right = { url: target, startDate: event().datetime };
  assert.equal(
    selectMeetupEvent([{ "@graph": [wrong, right] }], target),
    right,
  );
  assert.equal(selectMeetupEvent([wrong], target), null);
  assert.equal(
    selectMeetupEvent([{ startDate: "a" }, { startDate: "b" }], target),
    null,
  );
  assert.deepEqual(selectMeetupEvent([{ startDate: "a" }], target), {
    startDate: "a",
  });
});

test("Meetup extraction rejects foreign metadata instead of assigning its datetime", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  const html = (entries, next = {}) =>
    `<title>Example | Meetup</title><script type="application/ld+json">${JSON.stringify(entries)}</script><script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: { event: next } } })}</script>`;
  global.fetch = async () =>
    new Response(
      html([{ url: event("999").url, startDate: event().datetime }]),
    );
  assert.equal(
    await extractEventData(event().url, event().group_url, "Group"),
    null,
  );
  global.fetch = async () =>
    new Response(
      html([{ url: event().url, startDate: event().datetime }], { id: "999" }),
    );
  assert.equal(
    await extractEventData(event().url, event().group_url, "Group"),
    null,
  );
  global.fetch = async () =>
    new Response(
      html(
        [
          { url: event("999").url, startDate: "2026-12-16" },
          { url: event().url, startDate: event().datetime },
        ],
        { id: "123", title: "Monthly Meetup" },
      ),
    );
  assert.equal(
    (await extractEventData(event().url, event().group_url, "Group")).datetime,
    event().datetime,
  );
});

test("Nov/Dec retain distinct provider IDs; filtering does not invent recurring pages", async (t) => {
  const dir = await temp(t);
  const nov = event("123", {
    isRecurring: true,
    recurrenceDescription: "Every 3rd Wednesday of the month",
  });
  const dec = event("456", { datetime: "2026-12-16T18:00:00-05:00" });
  assert.deepEqual(
    filterEventsByMonth([nov, dec], "2026-12").map((e) => e.url),
    [dec.url],
  );
  assert.equal(
    expandRecurringDates(nov, 12, 2026)[0].url,
    "https://www.meetup.com/group/events/",
  );
  await writeEventRecords([nov, dec], dir);
  const records = Object.values(await snapshot(dir)).map(JSON.parse);
  assert.deepEqual(records.map((e) => e.sourceIdentity.id).sort(), [
    "123",
    "456",
  ]);
});

test("reruns are idempotent; reschedule/rename retains provider ID and local metadata", async (t) => {
  const dir = await temp(t);
  await writeEventRecords([event()], dir);
  const oldPath = path.join(dir, "group/2026-11-18-monthly-meetup.json");
  const record = JSON.parse(await readFile(oldPath, "utf8"));
  await writeFile(
    oldPath,
    JSON.stringify({
      ...record,
      featured: true,
      calendarId: "stable-local",
      imageUrl: "/local.png",
    }),
  );
  await writeEventRecords(
    [
      event("123", {
        title: "Renamed Meetup",
        datetime: "2026-11-19T18:00:00-05:00",
        imageUrl: "https://remote.test/new.png",
      }),
    ],
    dir,
  );
  const files = await snapshot(dir);
  assert.deepEqual(Object.keys(files), [
    "group/2026-11-19-renamed-meetup.json",
  ]);
  const saved = JSON.parse(Object.values(files)[0]);
  assert.deepEqual(saved.sourceIdentity, { provider: "meetup", id: "123" });
  assert.equal(saved.calendarId, "stable-local");
  assert.equal(saved.featured, true);
  assert.equal(saved.imageUrl, "/local.png");
  await writeEventRecords(
    [
      event("123", {
        title: "Renamed Meetup",
        datetime: "2026-11-19T18:00:00-05:00",
        imageUrl: "https://remote.test/new.png",
      }),
    ],
    dir,
  );
  assert.deepEqual(await snapshot(dir), files);
});

test("same title/date with different IDs and conflicting same ID input fail before writes", async (t) => {
  const dir = await temp(t);
  await writeEventRecords([event("111")], dir);
  const before = await snapshot(dir);
  await assert.rejects(
    writeEventRecords([event("333"), event("444")], dir),
    /Distinct occurrences/,
  );
  await assert.rejects(
    writeEventRecords(
      [event("333"), event("333", { datetime: "2026-12-16T18:00:00-05:00" })],
      dir,
    ),
    /Conflicting snapshots/,
  );
  await assert.rejects(
    writeEventRecords([event("222")], dir),
    /unrelated event/,
  );
  assert.deepEqual(await snapshot(dir), before);
});

test("ambiguous historical IDs refresh only exact target and preserve siblings/manual files", async (t) => {
  const dir = await temp(t);
  await writeEventRecords([event()], dir);
  const old = path.join(dir, "group/2026-11-18-monthly-meetup.json");
  const record = JSON.parse(await readFile(old, "utf8"));
  await writeFile(
    path.join(dir, "group/legacy.json"),
    JSON.stringify({ ...record, start: "2026-10-21T18:00:00-04:00" }),
  );
  await writeFile(
    path.join(dir, "group/manual.json"),
    JSON.stringify({
      sourceUrl: "https://www.meetup.com/group/events/",
      title: "Manual",
    }),
  );
  const before = await snapshot(dir);
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  assert.equal(await writeEventRecords([event("222", { title: "Unrelated" }), event()], dir), 2);
  const after = await snapshot(dir);
  for (const [name, text] of Object.entries(before)) assert.equal(after[name], text);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Refreshing exact target.*siblings preserved/);
});

test("relative metadata URLs resolve correctly and foreign redirects cannot use anonymous fallback", async (t) => {
  assert.deepEqual(
    selectMeetupEvent(
      [{ url: "/group/events/123/", startDate: "2026-11-18" }],
      event().url,
    ),
    { url: "/group/events/123/", startDate: "2026-11-18" },
  );
  assert.equal(
    getSourceIdentity("https://www.meetup.com/group/events/upcoming/"),
    null,
  );
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
  });
  global.fetch = async () => {
    const response = new Response(
      `<script type="application/ld+json">${JSON.stringify({ startDate: event().datetime })}</script>`,
    );
    Object.defineProperty(response, "url", { value: event("999").url });
    return response;
  };
  assert.equal(
    await extractEventData(event().url, event().group_url, "Group"),
    null,
  );
});


test("Hack The Box legacy pair refreshes Nov 25, skips ambiguous rename, and co-imports safely", async (t) => {
  const dir = await temp(t);
  const ht = event("312455076", {
    title: "Hack The Box Meetup #17",
    meetup_name: "Hack The Box Meetup Melbourne FL US",
    datetime: "2026-11-25T18:30:00-05:00",
  });
  await writeEventRecords([ht], dir);
  const folder = "hack-the-box-meetup-melbourne-fl-us";
  const current = `${folder}/2026-11-25-hack-the-box-meetup-17.json`;
  const sibling = `${folder}/2026-11-18-hack-the-box-meetup-17.json`;
  const record = JSON.parse(await readFile(path.join(dir, current), "utf8"));
  delete record.sourceIdentity; // Existing site records predate explicit metadata.
  record.calendarId = "curated-nov25";
  record.imageUrl = "/event-images/local.png";
  await writeFile(path.join(dir, current), JSON.stringify(record));
  await writeFile(path.join(dir, sibling), JSON.stringify({ ...record, start: "2026-11-18T18:30:00-05:00", calendarId: "curated-nov18" }));
  const before = await snapshot(dir);
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  assert.equal(await writeEventRecords([ht, event("222", { title: "Independent" })], dir), 2);
  let after = await snapshot(dir);
  assert.equal(after[sibling], before[sibling]);
  const refreshed = JSON.parse(after[current]);
  assert.equal(refreshed.calendarId, "curated-nov25");
  assert.equal(refreshed.imageUrl, "/event-images/local.png");
  assert.deepEqual(refreshed.sourceIdentity, { provider: "meetup", id: "312455076" });
  assert.match(warnings[0], /312455076.*Refreshing exact target/);
  const beforeRename = after;
  assert.equal(await writeEventRecords([{ ...ht, title: "Renamed ambiguous event" }, event("333", { title: "Another independent" })], dir), 1);
  after = await snapshot(dir);
  for (const [name, text] of Object.entries(beforeRename)) assert.equal(after[name], text);
  assert.equal(Object.keys(after).length, Object.keys(beforeRename).length + 1);
  assert.match(warnings[1], /Skipped occurrence.*no exact target.*all related files preserved/);
  // Ambiguity must not mask an unrelated destination or disagreeing metadata.
  await assert.rejects(writeEventRecords([{ ...ht, title: "Independent", meetup_name: "Group", datetime: event().datetime }], dir), /unrelated event/);
  const inconsistent = { ...refreshed, sourceIdentity: { provider: "meetup", id: "999" } };
  await writeFile(path.join(dir, current), JSON.stringify(inconsistent));
  const beforeFailure = await snapshot(dir);
  await assert.rejects(writeEventRecords([event("444"), ht], dir), /Source metadata disagrees/);
  assert.deepEqual(await snapshot(dir), beforeFailure);
});

test("confirmed Meetup cancellations replace the Dec 25 record and remove the Jan 1 record", async (t) => {
  const dir = await temp(t);
  const source = "https://www.meetup.com/melbourne-sci-fi-live-action-role-play-larp-meetup-group/";
  const group = "Xelseor Mission Protocol Sim Crew Meetups";
  const title = "Melbourne Crew Night";
  const listing = (id, date) => event(id, {
    title,
    meetup_name: group,
    group_url: source,
    url: `${source}events/${id}/`,
    datetime: `${date}T18:00:00-05:00`,
    endDatetime: `${date}T21:00:00-05:00`,
  });
  const old = listing("317621104", "2026-12-25");
  const replacement = listing("317718006", "2026-12-25");
  const jan = listing("317621110", "2027-01-01");
  const protectedRecord = listing("317622150", "2026-12-18");
  await writeEventRecords([old, jan, protectedRecord], dir);
  const before = await snapshot(dir);
  t.mock.method(global, "fetch", async (url) => {
    const incoming = [old, replacement, jan].find((e) => e.url === url);
    assert.ok(incoming);
    const eventStatus = incoming === replacement ? "EventScheduled" : "EventCancelled";
    const metadata = { url, startDate: incoming.datetime, eventStatus: `https://schema.org/${eventStatus}` };
    return new Response(`<title>${title} | Meetup</title><script type="application/ld+json">${JSON.stringify(metadata)}</script>`);
  });
  const parsed = await Promise.all(
    [old, replacement, jan].map((e) => extractEventData(e.url, source, group)),
  );
  assert.deepEqual(parsed.map((e) => !!e.isCancelled), [true, false, true]);
  const { singles } = require("../dist/main").groupRecurringEvents(parsed);
  assert.deepEqual(singles.map((e) => e.url), [replacement.url]);

  assert.equal(await writeEventRecords(parsed, dir), 1);
  const after = await snapshot(dir);
  const folder = "xelseor-mission-protocol-sim-crew-meetups";
  const pathFor = (date) => `${folder}/${date}-melbourne-crew-night.json`;
  assert.equal(JSON.parse(after[pathFor("2026-12-25")]).sourceIdentity.id, "317718006");
  assert.ok(!Object.hasOwn(after, pathFor("2027-01-01")));
  assert.equal(after[pathFor("2026-12-18")], before[pathFor("2026-12-18")]);
  await writeEventRecords([...parsed].reverse(), dir);
  assert.deepEqual(await snapshot(dir), after);
});

test("ambiguous cancellation evidence does not authorize deletions", async (t) => {
  const dir = await temp(t);
  const active = event();
  const cancelled = { ...active, isCancelled: true };
  const meta = { url: active.url, startDate: active.datetime };
  assert.equal(selectMeetupEvent([
    meta, { ...meta, eventStatus: "http://schema.org/EventCancelled" },
  ], active.url), null);
  assert.equal(selectMeetupEvent([{
    startDate: active.datetime, eventStatus: "EventCancelled",
  }], active.url), null);

  await writeEventRecords([active], dir);
  const before = await snapshot(dir);
  await assert.rejects(
    writeEventRecords([active, cancelled], dir),
    /Conflicting snapshots/,
  );
  assert.deepEqual(await snapshot(dir), before);
});

test("a cancellation does not guess which legacy duplicate to remove", async (t) => {
  const dir = await temp(t);
  const original = event();
  await writeEventRecords([original], dir);
  const record = await readFile(path.join(dir, "group/2026-11-18-monthly-meetup.json"));
  await writeFile(path.join(dir, "group/legacy.json"), record);
  const before = await snapshot(dir);
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  assert.equal(await writeEventRecords([{ ...original, isCancelled: true }], dir), 0);
  assert.deepEqual(await snapshot(dir), before);
  assert.match(warnings[0], /Ambiguous cancelled provider occurrence/);
});
