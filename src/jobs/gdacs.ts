
import { createHash } from 'node:crypto';

import type { Db } from '../db/pool.js';
import { recordJobFailure, recordJobSuccess } from '../metrics.js';

/**
 * GDACS publishes an RSS feed of ongoing disasters. We deliberately parse it
 * with the standard library to avoid introducing an XML parser dependency.
 */

const EVENT_TYPES: Record<string, string> = {
  EQ: 'earthquake',
  TC: 'cyclone',
  FL: 'flood',
  DR: 'drought',
  WF: 'wildfire',
  TS: 'tsunami',
  VO: 'volcano',
  LS: 'landslide',
};

const ACCEPTED_SEVERITIES = new Set(['orange', 'red']);

const FEED_HEADERS = {
  accept: 'application/rss+xml, application/xml, text/xml',
};

const FETCH_TIMEOUT_MS = 15_000;

export interface GdacsAlert {
  id: string;
  eventType: string;
  severity: 'orange' | 'red';
  title: string;
  location: string | null;
  country: string | null;
  url: string | null;
  description: string | null;
  publishedAt: Date | null;
  raw: Record<string, string>;
}

export interface JobLogger {
  info(msg: string, ...args: unknown[]): void;
  error(obj: unknown, msg: string): void;
}

export interface GdacsScheduler {
  stop(): void;
}

/** Upper bound for the delay between polls while the feed keeps failing. */
export const GDACS_MAX_BACKOFF_MS = 60 * 60_000;

/* -------------------------------------------------------------------------- */
/* XML helpers                                                                */
/* -------------------------------------------------------------------------- */

/** Decodes the XML entities used by the GDACS feed. */
function decodeEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCodePoint(Number(code)),
    )
    .replace(/&amp;/g, '&');
}

/** Matches an XML element, with or without a namespace prefix. */
function tag(block: string, name: string): string | null {
  const expression = new RegExp(
    `<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}>`,
    'i',
  );

  const value = expression.exec(block)?.[1];

  if (!value) return null;

  const decoded = decodeEntities(
    value.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim(),
  );

  return decoded || null;
}

/** Returns a truncated string or null. */
function text(value: string | null, max: number): string | null {
  return value ? value.slice(0, max) : null;
}

/** Extracts RSS items from the feed. */
function extractItems(xml: string): string[] {
  return xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) ?? [];
}

/** Returns whether an alert severity should be processed. */
function isAcceptedSeverity(
  value: string,
): value is GdacsAlert['severity'] {
  return ACCEPTED_SEVERITIES.has(value);
}

/** Parses a publication date without allowing invalid dates through. */
function parsePublishedAt(value: string | null): Date | null {
  if (!value) return null;

  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? null : date;
}

/** Extracts namespaced fields into the raw payload. */
function extractRawFields(item: string): Record<string, string> {
  const raw: Record<string, string> = {};

  const matches = item.matchAll(
    /<([\w.-]+):([\w.-]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1:\2>/g,
  );

  for (const match of matches) {
    const key = match[2];
    const value = match[3];

    if (key && value) {
      raw[key] = decodeEntities(value.trim()).slice(0, 500);
    }
  }

  return raw;
}

/* -------------------------------------------------------------------------- */
/* Alert mapping                                                              */
/* -------------------------------------------------------------------------- */

function resolveEventType(code: string): string {
  const normalized = code.toUpperCase();

  return EVENT_TYPES[normalized] ?? code.toLowerCase() || 'unknown';
}

function resolveAlertId(
  guid: string | null,
  code: string,
  link: string | null,
  title: string,
): string {
  if (guid) return guid;

  return createHash('sha256')
    .update(`${code}:${link ?? title}`)
    .digest('hex');
}

function parseAlert(item: string): GdacsAlert | null {
  const severity = tag(item, 'alertlevel')?.toLowerCase() ?? '';

  if (!isAcceptedSeverity(severity)) return null;

  const code = tag(item, 'eventtype') ?? '';
  const title = tag(item, 'title') ?? 'Disaster alert';
  const country = text(tag(item, 'country'), 200);
  const link = tag(item, 'link');
  const guid = tag(item, 'guid');

  return {
    id: resolveAlertId(guid, code, link, title),
    eventType: resolveEventType(code),
    severity,
    title: title.slice(0, 500),
    location:
      text(tag(item, 'location'), 300) ??
      country ??
      text(title, 300),
    country,
    url: link ? link.slice(0, 2000) : null,
    description: text(tag(item, 'description'), 4000),
    publishedAt: parsePublishedAt(tag(item, 'pubDate')),
    raw: extractRawFields(item),
  };
}

/** Extracts only new orange and red alerts from a recorded or live GDACS feed. */
export function parseGdacsFeed(xml: string): GdacsAlert[] {
  const alerts: GdacsAlert[] = [];

  for (const item of extractItems(xml)) {
    const alert = parseAlert(item);

    if (alert) alerts.push(alert);
  }

  return alerts;
}

/* -------------------------------------------------------------------------- */
/* Database persistence                                                       */
/* -------------------------------------------------------------------------- */

async function insertAlert(db: Db, alert: GdacsAlert): Promise<number> {
  const { rowCount } = await db.query(
    `INSERT INTO gdacs_alerts
         (id, event_type, severity, title, location, country, url, description, published_at, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO NOTHING`,
    [
      alert.id,
      alert.eventType,
      alert.severity,
      alert.title,
      alert.location,
      alert.country,
      alert.url,
      alert.description,
      alert.publishedAt,
      JSON.stringify(alert.raw),
    ],
  );

  return rowCount ?? 0;
}

async function persistAlerts(db: Db, alerts: GdacsAlert[]): Promise<number> {
  let inserted = 0;

  for (const alert of alerts) {
    inserted += await insertAlert(db, alert);
  }

  return inserted;
}

/* -------------------------------------------------------------------------- */
/* Feed polling                                                               */
/* -------------------------------------------------------------------------- */

/** Fetches one feed snapshot and stores new alerts. Returns how many were inserted. */
export async function pollGdacs(
  db: Db,
  feedUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  const response = await fetchFn(feedUrl, {
    headers: FEED_HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`GDACS feed returned HTTP ${response.status}`);
  }

  const xml = await response.text();
  const alerts = parseGdacsFeed(xml);

  return persistAlerts(db, alerts);
}

/* -------------------------------------------------------------------------- */
/* Poll scheduling                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Delay before the next poll. A success keeps the base interval. Each
 * consecutive failure doubles it, up to maxMs.
 */
export function nextGdacsDelay(
  pollMs: number,
  consecutiveFailures: number,
  maxMs = GDACS_MAX_BACKOFF_MS,
): number {
  if (consecutiveFailures === 0) return pollMs;

  return Math.min(
    pollMs * 2 ** consecutiveFailures,
    Math.max(pollMs, maxMs),
  );
}

function logPollFailure(log: JobLogger, failures: number, err: unknown): void {
  // Only log the first failure of an outage.
  if (failures === 1) {
    log.error(
      { err },
      'GDACS poll failed; backing off until the feed recovers',
    );
  }
}

function logPollRecovery(log: JobLogger, failures: number): void {
  if (failures > 0) {
    log.info(`GDACS feed recovered after ${failures} failed poll(s)`);
  }
}

function logInsertedAlerts(log: JobLogger, inserted: number): void {
  if (inserted > 0) {
    log.info(`stored ${inserted} new GDACS alert(s)`);
  }
}

/**
 * Starts the poller as an isolated job. Every failure is caught, so a slow or
 * broken GDACS feed can never take the API or the indexer down.
 */
export function startGdacsScheduler(
  db: Db,
  feedUrl: string,
  pollMs: number,
  log: JobLogger,
  fetchFn: typeof fetch = fetch,
  maxBackoffMs = GDACS_MAX_BACKOFF_MS,
): GdacsScheduler {
  let failures = 0;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const schedule = (delay: number): void => {
    if (stopped) return;

    timer = setTimeout(() => void tick(), delay);
  };

  const handleSuccess = (inserted: number): void => {
    recordJobSuccess('gdacs');

    logPollRecovery(log, failures);

    failures = 0;

    logInsertedAlerts(log, inserted);
  };

  const handleFailure = (err: unknown): void => {
    recordJobFailure('gdacs');

    failures += 1;

    logPollFailure(log, failures, err);
  };

  const tick = async (): Promise<void> => {
    try {
      const inserted = await pollGdacs(db, feedUrl, fetchFn);

      handleSuccess(inserted);
    } catch (err) {
      handleFailure(err);
    }

    schedule(nextGdacsDelay(pollMs, failures, maxBackoffMs));
  };

  void tick();

  return {
    stop(): void {
      stopped = true;

      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
