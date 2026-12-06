import { promises as fs } from "fs";
import path from "path";
import { getSourceIdentity, sourceIdentityKey, SourceIdentity } from "./event-identity";
import {
  extractAllEvents,
  extractEventData,
  filterEventsByMonth,
  getMeetupGroupList,
  groupRecurringEvents,
  renderEvents,
} from "./main";
import { EventCost, EventData } from "./types";

interface GeneratedEventRecord {
  slug: string;
  title: string;
  start: string;
  end?: string;
  attendanceMode: "inPerson" | "online" | "mixed";
  organizer: { name: string; url: string };
  sourceUrl: string;
  sourceIdentity: SourceIdentity;
  description: string;
  imageUrl?: string;
  cost?: EventCost;
  tags: string[];
}

const slugify = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");

const groupDirectoryOverrides: Record<string, string> = {
  "spacecoastsec-space-coast-s-information-security-community": "spacecoastsec",
};

const getGroupDirectory = (organizerName: string): string => {
  const organizerSlug = slugify(organizerName);
  return groupDirectoryOverrides[organizerSlug] || organizerSlug;
};

const getEasternDate = (date: Date): string => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const getPart = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || "";
  return `${getPart("year")}-${getPart("month")}-${getPart("day")}`;
};

const toEventRecord = (event: EventData): GeneratedEventRecord | null => {
  if (!event.datetime) return null;
  const start = new Date(event.datetime);
  if (Number.isNaN(start.getTime())) return null;

  const sourceIdentity = getSourceIdentity(event.url);
  if (!sourceIdentity) throw new Error(`Cannot export event without a provider occurrence ID: ${event.url}`);

  return {
    sourceIdentity,
    slug: slugify(event.title),
    title: event.title,
    start: event.datetime,
    ...(event.endDatetime ? { end: event.endDatetime } : {}),
    attendanceMode: event.attendanceMode || "inPerson",
    organizer: { name: event.meetup_name, url: event.group_url },
    sourceUrl: event.url,
    description: event.description || "",
    ...(event.imageUrl ? { imageUrl: event.imageUrl } : {}),
    ...(event.cost ? { cost: event.cost } : {}),
    tags: ["community"],
  };
};

export async function writeEventRecords(
  events: EventData[],
  eventsDirectory: string,
): Promise<number> {
  // A confirmed cancellation reconciles an existing provider ID, but never claims a new path.
  const cancelled = new Set<string>();
  const records: GeneratedEventRecord[] = [];
  for (const event of events) {
    const record = toEventRecord(event);
    if (!record) continue;
    if (event.isCancelled && record.sourceIdentity.provider === "meetup") {
      cancelled.add(sourceIdentityKey(record.sourceIdentity));
    } else {
      records.push(record);
    }
  }
  const byIdentity = new Map<string, GeneratedEventRecord>();
  const byPath = new Map<string, string>();
  const outputPath = (record: GeneratedEventRecord) =>
    `${getGroupDirectory(record.organizer.name)}/${getEasternDate(new Date(record.start))}-${slugify(record.title)}.json`;
  // Preflight the entire batch before changing any files. Same title/date is not identity.
  for (const record of records) {
    const key = sourceIdentityKey(record.sourceIdentity);
    if (cancelled.has(key)) throw new Error(`Conflicting snapshots for provider occurrence ${key}`);
    const previous = byIdentity.get(key);
    if (previous && JSON.stringify(previous) !== JSON.stringify(record)) {
      throw new Error(`Conflicting snapshots for provider occurrence ${key}`);
    }
    const filename = outputPath(record);
    const pathOwner = byPath.get(filename);
    if (pathOwner && pathOwner !== key) throw new Error(`Distinct occurrences would overwrite ${filename}`);
    byIdentity.set(key, record);
    byPath.set(filename, key);
  }

  const existingFiles = new Map<string, Record<string, any>>();
  const existingByIdentity = new Map<string, string[]>();
  const scan = async (directory: string): Promise<void> => {
    let entries: import("fs").Dirent[];
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error: any) { if (error?.code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) { await scan(fullPath); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const relativePath = path.relative(eventsDirectory, fullPath);
      let existing: Record<string, any>;
      try { existing = JSON.parse(await fs.readFile(fullPath, "utf8")); }
      catch { throw new Error(`Cannot safely reconcile unreadable event record ${relativePath}`); }
      existingFiles.set(relativePath, existing);
      let identity: SourceIdentity | null = null;
      try { identity = getSourceIdentity(existing.sourceUrl); } catch { /* Preserve manual records. */ }
      if (!identity) continue;
      const key = sourceIdentityKey(identity);
      if (!byIdentity.has(key) && !cancelled.has(key)) continue;
      if (existing.sourceIdentity && sourceIdentityKey(existing.sourceIdentity) !== key) {
        throw new Error(`Source metadata disagrees with URL in ${relativePath}`);
      }
      existingByIdentity.set(key, [...(existingByIdentity.get(key) || []), relativePath]);
    }
  };
  await scan(eventsDirectory);

  const warnings: string[] = [];
  const removals = new Set<string>();
  for (const key of cancelled) {
    const matches = existingByIdentity.get(key) || [];
    if (matches.length === 1) {
      removals.add(matches[0]);
    } else if (matches.length > 1) {
      warnings.push(`Ambiguous cancelled provider occurrence ${key}: ${matches.join(", ")}. Related files preserved for manual review.`);
    }
  }
  const plan: Array<{ relativePath: string; oldPath?: string; record: Record<string, any> }> = [];
  for (const [key, record] of byIdentity) {
    const matches = existingByIdentity.get(key) || [];
    const relativePath = outputPath(record);
    // Only a confirmed cancellation can release a path owned by a different ID.
    if (existingFiles.has(relativePath) && !matches.includes(relativePath) && !removals.has(relativePath)) {
      throw new Error(`Refusing to overwrite an unrelated event at ${relativePath}`);
    }
    let oldPath = matches[0];
    if (matches.length > 1) {
      // Exact path is the only safe refresh target; never infer a rename among siblings.
      const detail = `Ambiguous existing provider occurrence ${key}: ${matches.join(", ")}`;
      if (!matches.includes(relativePath)) {
        warnings.push(`${detail}. Skipped occurrence (no exact target ${relativePath}); all related files preserved. Review source identities manually.`);
        continue;
      }
      oldPath = relativePath;
      warnings.push(`${detail}. Refreshing exact target ${relativePath} only; siblings preserved. Review source identities manually.`);
    }
    const existing = oldPath ? existingFiles.get(oldPath)! : {};
    plan.push({ relativePath, oldPath, record: {
      ...existing,
      ...record,
      // Preserve locally cached/curated images and unknown manual fields, including calendarId.
      ...(typeof existing.imageUrl === "string" && existing.imageUrl.startsWith("/") ? { imageUrl: existing.imageUrl } : {}),
    } });
  }
  for (const warning of warnings) console.warn(`[event-export] WARNING: ${warning}`);
  for (const { relativePath, oldPath, record } of plan) {
    const outputFile = path.join(eventsDirectory, relativePath);
    await fs.mkdir(path.dirname(outputFile), { recursive: true });
    await fs.writeFile(outputFile, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    removals.delete(relativePath); // A live occurrence now occupies this path.
    // Remove only the unambiguously matched old path, and only after its replacement exists.
    if (oldPath && oldPath !== relativePath) await fs.unlink(path.join(eventsDirectory, oldPath));
  }
  for (const relativePath of removals) {
    await fs.unlink(path.join(eventsDirectory, relativePath));
  }
  return plan.length;
}

function generatePostFilename(month?: string): string {
  const now = new Date();
  const easternFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const easternDateParts = easternFormatter.formatToParts(now);
  const easternYear = parseInt(
    easternDateParts.find((p) => p.type === "year")?.value || "0",
    10,
  );
  const easternMonth =
    parseInt(
      easternDateParts.find((p) => p.type === "month")?.value || "0",
      10,
    ) - 1;
  const easternDay = parseInt(
    easternDateParts.find((p) => p.type === "day")?.value || "0",
    10,
  );

  let targetDate: Date;
  if (month) {
    if (month.includes("-")) {
      const [year, monthNum] = month.split("-");
      targetDate = new Date(parseInt(year, 10), parseInt(monthNum, 10) - 1, 1);
    } else {
      targetDate = new Date(easternYear, parseInt(month, 10) - 1, 1);
    }
  } else {
    targetDate = new Date(easternYear, easternMonth, 1);
  }

  const year = targetDate.getFullYear();
  const monthName = targetDate
    .toLocaleString("en-US", { month: "long", timeZone: "America/New_York" })
    .toLowerCase();

  const datePrefix = `${easternYear}-${String(easternMonth + 1).padStart(2, "0")}-${String(easternDay).padStart(2, "0")}`;
  return `src/content/post/${datePrefix}-space-coast-tech-events-${monthName}-${year}.mdx`;
}

interface EventCollectionOptions {
  month?: string;
  sourceUrls?: string[];
  futureOnly?: boolean;
}

async function collectEvents({
  month,
  sourceUrls,
  futureOnly = false,
}: EventCollectionOptions = {}): Promise<EventData[]> {
  const groupLinks = getMeetupGroupList().filter(
    (groupLink) => !sourceUrls || sourceUrls.includes(groupLink),
  );
  const eventData: EventData[] = [];

  for (const groupLink of groupLinks) {
    console.error(`Processing group: ${groupLink}`);
    const allEventLinks = await extractAllEvents(groupLink);

    for (const eventLink of allEventLinks) {
      const event = await extractEventData(
        eventLink.href,
        groupLink,
        eventLink.meetupName,
      );
      if (event) {
        eventData.push(event);
      }
    }
  }

  const filteredEvents = futureOnly
    ? eventData.filter((event) => {
        if (!event.datetime) return false;
        return new Date(event.datetime).getTime() >= Date.now();
      })
    : filterEventsByMonth(eventData, month);
  const sortedEventData = filteredEvents.sort((a, b) => {
    if (!a.datetime || !b.datetime) return 0;
    return new Date(a.datetime).getTime() - new Date(b.datetime).getTime();
  });

  return sortedEventData;
}

async function generateEventsMarkdown(month?: string): Promise<string> {
  const sortedEventData = await collectEvents({ month });
  const { singles, groups } = groupRecurringEvents(sortedEventData);
  return renderEvents(singles, groups, month);
}

export async function generateFromCLI(): Promise<void> {
  const args = process.argv.slice(2);

  const monthArg =
    args.find((arg) => arg.startsWith("--month="))?.split("=")[1] ||
    args.find((arg) => arg.startsWith("-m="))?.split("=")[1];

  const targetFileArg =
    args.find((arg) => arg.startsWith("--file="))?.split("=")[1] ||
    args.find((arg) => arg.startsWith("-f="))?.split("=")[1];

  const stdout = args.includes("--stdout");
  const noMarkdown = args.includes("--no-markdown");
  const eventsDirectoryArg =
    args.find((arg) => arg.startsWith("--event-dir="))?.split("=")[1] ||
    args.find((arg) => arg.startsWith("--events-dir="))?.split("=")[1];
  const sourceUrls = args
    .filter((arg) => arg.startsWith("--source="))
    .flatMap((arg) => arg.slice("--source=".length).split(","))
    .filter(Boolean);
  const futureOnly = args.includes("--all-future");

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
Usage: npm run generate [options]

Options:
  --month=YYYY-MM        Filter events for specific month/year (e.g., --month=2026-09)
  --month=MM             Filter events for specific month in current year (e.g., --month=09)
  -m=YYYY-MM             Short form of --month

  --file=path            Output file path (default: auto-generated post path)
  -f=path                Short form of --file

  --event-dir=path       Write canonical event JSON records to this directory
  --events-dir=path      Alias for --event-dir
  --source=url           Limit extraction to one source (may be repeated)
  --all-future           Keep every currently upcoming event, not just one month
  --no-markdown          Skip the legacy Markdown post output

  --stdout               Print markdown to stdout instead of writing a file
  -h, --help             Show this help message

Examples:
  npm run generate -- --month=2026-09
  npm run generate -- --month=09 --file=src/content/post/events.mdx
  npm run generate -- --stdout
`);
    return;
  }

  const events = await collectEvents({
    month: monthArg,
    sourceUrls: sourceUrls.length > 0 ? sourceUrls : undefined,
    futureOnly,
  });
  const { singles, groups } = groupRecurringEvents(events);
  const markdown = await renderEvents(singles, groups, monthArg);

  if (stdout) {
    console.log(markdown);
    return;
  }

  if (!noMarkdown) {
    const outputFile = targetFileArg || generatePostFilename(monthArg);
    const outputDir = path.dirname(outputFile);
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(outputFile, markdown, "utf8");

    console.log(`Wrote events markdown to ${outputFile}`);
  }

  if (eventsDirectoryArg) {
    const count = await writeEventRecords(events, eventsDirectoryArg);
    console.log(`Wrote ${count} event records to ${eventsDirectoryArg}`);
  }
}

if (require.main === module) {
  generateFromCLI().catch((error: any) => {
    console.error(
      "Failed to generate events markdown:",
      error.message || error,
    );
    process.exit(1);
  });
}
