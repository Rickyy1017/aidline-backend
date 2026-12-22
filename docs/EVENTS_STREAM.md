# Event stream guide

`GET /events` is a [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) (SSE) stream. The server pushes donations, refunds, milestone releases and campaign creations as the indexer commits them, with no polling needed. This guide shows how to connect from a browser and from Node.js, how to filter by campaign, how to resume after a dropped connection, and what each event looks like.

## Wire format

Each event is a standard SSE message with three fields:

```
id: 0000001234-0000000002
event: donation
data: {"campaignId":"3","actor":"GABC...","amount":"500000000","milestoneIndex":null,"txHash":"a1b2...","createdAt":"2026-11-01T12:00:00.000Z"}

```

The blank line after `data:` ends the message. When the connection opens, the server immediately sends one `retry:` hint:

```
retry: 5000

```

This tells the browser's `EventSource` to wait 5 seconds before reconnecting after a drop. Idle connections receive a comment line every `STREAM_HEARTBEAT_MS` (default 15 seconds) to keep proxies from timing out:

```
: heartbeat

```

Comment lines are not events and do not set `lastEventId`.

## Event shapes

Every event has this envelope in `data`:

| Field            | Type             | Meaning                                                                    |
| ---------------- | ---------------- | -------------------------------------------------------------------------- |
| `campaignId`     | string           | Numeric campaign id as a string                                            |
| `actor`          | string \| `null` | Stellar address of the donor; `null` for releases                          |
| `amount`         | string \| `null` | Token amount in the smallest unit (stroops); `null` for `campaign_created` |
| `milestoneIndex` | number \| `null` | Zero-based milestone index; non-null only for `release`                    |
| `txHash`         | string \| `null` | Transaction hash; `null` for `campaign_created`                            |
| `createdAt`      | string           | ISO 8601 ledger close time                                                 |

Amounts are decimal integer strings, not JavaScript numbers, because they can exceed `Number.MAX_SAFE_INTEGER`. Parse them with `BigInt()`.

The `event` field on the SSE frame determines the type. The four types and their field values:

| `event`            | `actor` | `amount` | `milestoneIndex` | `txHash` |
| ------------------ | ------- | -------- | ---------------- | -------- |
| `donation`         | donor   | yes      | `null`           | yes      |
| `refund`           | donor   | yes      | `null`           | yes      |
| `release`          | `null`  | yes      | index            | yes      |
| `campaign_created` | `null`  | `null`   | `null`           | `null`   |

The `id` on the SSE frame is the on-chain event id. It sorts in commit order (zero-padded `ledger-index` string) and is what you pass back as `Last-Event-ID` to resume.

## Browser example

The browser's built-in `EventSource` handles reconnection, heartbeats and `Last-Event-ID` automatically.

```html
<script>
  const es = new EventSource('https://api.example.org/events');

  es.addEventListener('donation', (e) => {
    const { campaignId, actor, amount } = JSON.parse(e.data);
    console.log(`Campaign ${campaignId}: ${actor} donated ${BigInt(amount)} stroops`);
  });

  es.addEventListener('refund', (e) => {
    const { campaignId, actor, amount } = JSON.parse(e.data);
    console.log(`Campaign ${campaignId}: ${actor} refunded ${BigInt(amount)} stroops`);
  });

  es.addEventListener('release', (e) => {
    const { campaignId, milestoneIndex, amount } = JSON.parse(e.data);
    console.log(
      `Campaign ${campaignId}: milestone ${milestoneIndex} released ${BigInt(amount)} stroops`,
    );
  });

  es.addEventListener('campaign_created', (e) => {
    const { campaignId } = JSON.parse(e.data);
    console.log(`New campaign: ${campaignId}`);
  });

  es.addEventListener('error', () => {
    // EventSource reconnects automatically; this fires on each attempt.
    console.warn('stream error, will retry');
  });
</script>
```

`EventSource` uses `addEventListener(eventName, ...)` rather than `onmessage` here because the server sends a named `event:` field. `onmessage` only fires for unnamed messages (those without an `event:` line).

## Node.js example

Node.js does not have a built-in `EventSource`. Use the native `fetch` API (Node 18+) and read the response body as a stream, or install a library. The example below uses the native approach with no extra dependencies:

```js
async function connectStream(baseUrl, campaignId) {
  const url = campaignId ? `${baseUrl}/events?campaignId=${campaignId}` : `${baseUrl}/events`;

  const res = await fetch(url, {
    headers: { Accept: 'text/event-stream' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    const text = decoder.decode(chunk, { stream: true });
    // Split on the double-newline that ends each SSE message.
    for (const block of text.split('\n\n')) {
      const lines = block.trim().split('\n');
      const fields = Object.fromEntries(lines.map((l) => l.split(': ', 2)));
      if (!fields.event || !fields.data) continue; // comment or empty
      const payload = JSON.parse(fields.data);
      console.log(fields.event, payload);
    }
  }
}

connectStream('http://localhost:4000', null);
```

For production use, track the last received `id:` value and pass it back on reconnect (see the next section).

## Filtering by campaign

Add `?campaignId=<id>` to receive events for one campaign only:

```
GET /events?campaignId=42
```

The server filters the live stream and the replay history to that campaign. Omit the parameter for all campaigns.

## Resuming after a dropped connection

Each SSE message carries an `id:` equal to the on-chain event id. If the connection drops, reconnect with that id in the `Last-Event-ID` header and the server replays every event after that id before switching to live delivery. No events are lost and no event is sent twice.

**Browser** — `EventSource` stores the last `id:` it saw and sends it automatically as `Last-Event-ID` on every reconnect. No extra code is needed.

**Node.js** — track the id yourself and include it on reconnect:

```js
let lastEventId = '';

async function connect(baseUrl) {
  const headers = { Accept: 'text/event-stream' };
  if (lastEventId) headers['Last-Event-ID'] = lastEventId;

  const res = await fetch(`${baseUrl}/events`, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    const text = decoder.decode(chunk, { stream: true });
    for (const block of text.split('\n\n')) {
      const lines = block.trim().split('\n');
      const id = lines.find((l) => l.startsWith('id: '))?.slice(4);
      const eventLine = lines.find((l) => l.startsWith('event: '))?.slice(7);
      const dataLine = lines.find((l) => l.startsWith('data: '))?.slice(6);

      if (id) lastEventId = id;
      if (eventLine && dataLine) {
        const payload = JSON.parse(dataLine);
        console.log(eventLine, payload);
      }
    }
  }
}

async function connectWithRetry(baseUrl) {
  while (true) {
    try {
      await connect(baseUrl);
    } catch (err) {
      console.error('stream error, reconnecting in 5 s:', err.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

connectWithRetry('http://localhost:4000');
```

### How the replay works

When the server receives `Last-Event-ID`, it queries the database for every stored event after that id before attaching the client to the live stream. Events that arrive during the replay are held back and delivered immediately after, with any overlap deduplicated. This means a client that reconnects within the database's retention window will not miss a single event.

One caveat: campaigns indexed before the stream feature shipped have no stored `created_event_id`. Their `campaign_created` events are not replayed.

## Connection limits and errors

At most `STREAM_MAX_CLIENTS` concurrent streams are open (default 100), and at most `STREAM_MAX_PER_CLIENT` from one client IP (default 10). Above either limit, the server returns `429` with `Retry-After: 5`:

```json
{
  "error": "too_many_streams",
  "message": "Too many open event streams from this client",
  "requestId": "..."
}
```

Wait at least 5 seconds and try again. The browser's `EventSource` does not retry after an error status, so open a new one after the delay; in Node.js, honor the `Retry-After` header value.

The server closes all open streams cleanly on shutdown. `EventSource` and the Node.js retry loop above will reconnect once the server is back up. Because each reconnect sends `Last-Event-ID`, no events are lost during a rolling restart.

## Reference

| Item                 | Value                                                                                |
| -------------------- | ------------------------------------------------------------------------------------ |
| Path                 | `GET /events`                                                                        |
| Query parameter      | `campaignId` (optional, numeric)                                                     |
| Response type        | `text/event-stream; charset=utf-8`                                                   |
| Resume header        | `Last-Event-ID`                                                                      |
| Retry hint           | `retry: 5000` (milliseconds)                                                         |
| Heartbeat interval   | `STREAM_HEARTBEAT_MS`, default 15 000 ms                                             |
| Max open connections | `STREAM_MAX_CLIENTS`, default 100; `STREAM_MAX_PER_CLIENT`, default 10 per client IP |
| At-limit response    | `429` with `Retry-After: 5` and `error: too_many_streams`                            |
