# RFC — Ordered realtime snapshots for octane/data

**Draft for discussion.** This proposal adds an optional way to keep related
reads up to date. The [data reference](data.md) describes today's API.

A write tells Octane **what changed together**. Octane runs the existing read
handlers against one database snapshot and sends the results to the browsers
watching that data. Each browser installs the whole update at once. The
database makes the write atomic. Octane makes its effects visible together
and keeps successive snapshots in order.

The app supplies the transport and a way to read a consistent snapshot. It can
use a database without revision numbers or a built-in change stream. It does
need a way to notify the servers that have subscribers after a write commits.
If the existing realtime service can route those notifications and recover
lost ones, the design needs no separate queue service. Each interested server
can read once per batch of changes for viewers who share the same result.
A snapshot can require multiple database queries.

## Why send a snapshot?

A shelf holds at most one book. It starts with *Dune*. Two transactions remove
*Dune* and add *Emma*, in that order. The database enforces the limit. Each
handler waits for its own commit to succeed. Their replies can still arrive
in the opposite order.

| Time | Database | Handler or publisher | Screen |
| --- | --- | --- | --- |
| 1 | Dune | The browser subscribes and receives the shelf. | Dune |
| 2 | Empty | The remove handler is waiting for its database reply. | Dune |
| 3 | Emma | The add handler gets its reply and reports that the shelf changed. | Dune |
| 4 | Emma | Octane reads the shelf and sends `[Emma]`. | Emma |
| 5 | Emma | The remove handler finally reports a change. Octane reads `[Emma]` again. | Emma |

Appending *Emma* to the cached list at step 4 would put two books on the
shelf. Sending the remove transaction's saved empty list at step 5 would
erase *Emma*. Both mistakes survive a perfectly ordered network connection.

An empty shelf **is** a valid intermediate result. If Octane reads it before
the add commits, the screen can show *Dune*, then an empty shelf, then
*Emma*. The reader may skip intermediate results. It must never go backwards.

## Scope

The [original data RFC](https://github.com/octanejs/octane/issues/2362)
gives reads, writes and recovery a shared owner in the browser. This proposal
adds a way for that owner to receive consistent updates from the server.
It uses the same read handlers for initial load, refresh and live delivery.

The proposal covers confirmed data in active subscriptions. It does not
serialize database writes, decide whether a timed-out write committed, infer
session identity after a browser freeze or guarantee a global order across
unrelated libraries. Apps that need every intermediate event, such as an
audit log, should keep an event stream.

## What has to agree?

Call the set of data that must agree a **group**. The app chooses its identity.
For independent shelves, the shelf ID is enough. If a transaction can move a
book between shelves, use the library ID within the organization that owns
the data. Two organizations with a library numbered 42 share no state.
Within one library, authorization still determines what each reader can see.

### Move Dune without losing it or showing it twice

A librarian moves *Dune* from Fiction to Returns in one transaction.
Someone watching both shelves must see the book exactly once throughout.

| What the browser shows | Fiction | Returns | Valid? |
| --- | --- | --- | --- |
| Before the move | Dune | Empty | Yes |
| Only the source shelf updated | Empty | Empty | No. The book disappeared. |
| Only the destination updated | Dune | Dune | No. The book appears twice. |
| Both shelves updated | Empty | Dune | Yes |

Now suppose a second librarian moves it from Returns to Display before
Octane handles the first notification.
A fresh read of Fiction and Returns now finds *Dune* on neither shelf.
A browser still showing the old Display shelf would lose *Dune* altogether.

For this reason a notification names a stable group. Octane refreshes **all
watched results in that group** from one snapshot, including Display if the
browser has it open. The app can report exactly which rows changed, but that
alone cannot tell Octane what a later database read will see.

### Guarantees

While the group has a live subscription, each confirmed update must
satisfy three rules.

- **Real.** The visible books, list membership, order and counts come from
  the same committed snapshot. A move appears on both shelves in one update.
- **Ordered.** A later update can skip commits or repeat the same state.
  It cannot use an older snapshot than the last one shown.
- **Eventually current.** Once writes stop and delivery and reads recover,
  active subscribers see the final state, even if nobody writes again.

Independent groups can advance separately. A move across libraries needs a
larger group or a backend that can publish that transaction atomically across
both. Choosing a group that is too small breaks the guarantee. Choosing one
that is too large increases the cost of each update.

## Proposed app code

The examples sketch new APIs. The app keeps its ordinary [contracts](data.md#contracts)
and read handlers. Here the app already has a `books` view, a `counts`
read and writes for adding, removing and moving books. All read inputs include
a library ID. The server verifies access to the library and its shelves.

```ts
// library.server.ts
import * as Library from './library.data.ts';

const library = realtimeGroup('library', {
  reads: [Library.books, Library.counts],
  targets: ['shelf', 'book'],
  key: (input) => input.libraryId,
  snapshot: (context, run) =>
    context.db.readSnapshot((db) => run({ ...context, db })),
});

export const handler = createDataHandler(
  { context, realtime: { groups: [library], transport: events } },
  (_, define) =>
    define(Library, {
      books: (input, { db }) => db.listBooks(input),
      counts: (input, { db }) => db.countBooks(input),

      async addBook(input, { db, invalidate }) {
        const saved = await db.addBook(input);
        invalidate(library(saved.libraryId));
        return saved;
      },

      async removeBook(input, { db, invalidate }) {
        const removed = await db.removeBook(input);
        invalidate(library(removed.libraryId));
      },

      async moveBook(input, { db, invalidate }) {
        const move = await db.moveBook(input);
        const { shelf, book } = library(move.libraryId);
        invalidate(shelf(move.from), shelf(move.to), book(move.book.id));
        return move.book;
      },
    }),
);
```

Here `key` answers “which library does this read belong to?” For example,
requests for Fiction and Returns in library 42 have different shelf IDs but
the same key, `42`. Octane can run work for library 73 at the same time.
The names in `targets` give the handler `shelf(id)` and `book(id)` bound to
that library. These calls identify affected data. They do no I/O.

Each database write finishes one transaction before it returns. The move
checks the source and destination and changes both in that transaction. One
`invalidate(library(id))` covers the entire library. A move can name its
source, destination and book in one call instead. Both forms schedule a
snapshot of the watched results in that library. The server derives the
account from authenticated context. Code that writes outside Octane needs
the same operation, for example
`events.invalidate({ account }, library(id))`, after commit.

### One call describes one atomic change

Use `invalidate(...targets)` for one or more targets. A move from Fiction
to Returns needs one call.

```ts
invalidate(shelf(fictionId), shelf(returnsId), book(duneId));
```

For a list collected during a transaction, call `invalidate(...changed)`
after commit if the list is nonempty. The developer lists what changed.
Octane keeps those results together automatically. There is no `atomic`
flag or separate method for multiple targets. The targets in one call
must belong to the same group. Reject a mixed group before dispatching
anything. A rollback emits nothing.

Do not infer a transaction boundary from a JavaScript tick. Two independent
writes can finish in the same tick. A single transaction can span several
`await` calls. A timer can also separate work that belongs together.

Octane can still **combine work**. Two calls for library 42 can share a
snapshot taken after both commits. The calls make no promise that the writes
committed together. Calls for different libraries do not block each other
just because they arrived in the same tick.

`invalidate` can dispatch immediately after commit. It adds no timer or
end-of-tick wait. Showing a complete result does mean waiting for the slowest
read. If shelf and count queries run in parallel and take 10 ms and 40 ms
respectively, the shelves wait 30 ms for the counts. A database that runs
the queries serially in one transaction would take 50 ms in this example.

For the first implementation, only the group ID needs to travel between
servers. Reporting individual targets can help identify a group or describe
a change to an existing application feed. It cannot justify leaving other
watched results out of the snapshot. If the group is already clear, prefer
the single `invalidate(library(id))` form.

### Reading the group

The `snapshot` callback gives every handler in the batch the same read
transaction. It must see every write committed before the snapshot starts.
Separate queries on the same connection are insufficient if they can see
different commits. An app that can fetch the whole result in a single
consistent request can expose that as one read instead.

Octane already knows that a write which creates or removes a `Book` can
change a view of `Book`. Existing `invalidates` and `tags` can describe other
dependencies such as counts. Where those declarations identify the group
and its ID unambiguously, Octane can schedule the invalidation automatically.
The explicit call covers information known only inside the transaction.
Either way the app writes each read handler once. It never constructs a
realtime frame or places a marker in a read handler.

```ts
// data-client.ts
export default defineDataClient({
  transport: http,
  realtime: {
    connect: ({ onMessage, onClose }) => socket.connect({ onMessage, onClose }),
  },
});
```

Omitting `realtime` preserves the existing HTTP path. There are no automatic
subscriptions, marker messages or extra reads for this feature. Existing
application-defined [feeds](data.md#feeds) can continue to serve independent
data. One source owns each confirmed value at a time.

### Return a book and assign it to the next reader

The library has one copy of *Dune*. Ada has it on loan. Ben and Cleo are
waiting, in that order. When Ada returns it, one transaction closes her loan,
reserves the copy for Ben and moves Cleo up the list. The book never becomes
available for a walk-in borrower.

| Viewer | Before the return | First complete update after the return |
| --- | --- | --- |
| Ada | Dune is on loan to me. I have one loan. | Dune leaves my loans. My loan count is zero. |
| Ben | I am first in line. | Dune leaves my waiting list and appears in my pickups. |
| Cleo | I am second in line. | I am first in line. |
| Public catalogue | On loan · 0 available | Reserved · 0 available |
| Librarian | Ada has the copy. Ben and Cleo are waiting. | Ben has a reservation. Cleo is waiting. |

The server learns who gets the reservation inside the transaction. The
browser that submitted the return cannot list all the affected readers.
Extend the example group's targets with `loans`, `waitingList` and
`pickups`, and register the corresponding reads.

```ts
async function returnBook(input, { db, invalidate }) {
  const receipt = await db.returnAndReserve(input);
  const { book, loans, waitingList, pickups } = library(receipt.libraryId);
  invalidate(
    book(receipt.bookId),
    loans(receipt.borrowerId),
    waitingList(receipt.bookId),
    pickups(receipt.nextReaderId),
  );
  return { returned: receipt.bookId };
}
```

This example assumes a waiting reader. With an empty queue, omit the pickup
target and make the copy available. Either way, only the library identity
needs to reach the publishers. Each publisher runs the watched reads with
the viewer's permissions. It can reuse the public availability result.
It must never send a list of borrowers to every browser for local filtering.

Ben may collect the book before the publisher reads. His screen can go
straight from “first in line” to “on loan to me”. It must never show the
same copy in both his loans and pickups. Ada and Ben can receive their
updates at different times. Atomicity applies to what one viewer sees
together, without synchronizing screens across the network.

## What the transport must do

There are two different messages. A small **invalidation** travels between
servers. A **snapshot** travels to the browser. A deployment with one server
can deliver the first message in memory.

```mermaid
sequenceDiagram
    participant App as Write handler
    participant DB as Database
    participant Bus as Realtime service
    participant Server as Server with subscribers
    participant Client as Browser worker
    App->>DB: Move Dune in one transaction
    DB-->>App: Committed
    App->>Bus: Library 42 changed
    Bus->>Server: Library 42 changed
    Server->>DB: Read watched shelves and counts in one snapshot
    DB-->>Server: Books and counts
    Server->>Client: One complete update for library 42
    Client->>Client: Replace results together, then notify tabs
```

The app supplies an adapter for its socket, server-sent events or other
ordered server-to-client stream. Octane encodes and decodes messages. The
adapter also routes invalidations to every process serving that group, or
routes them to a single publisher that can reach all its subscribers.
A one-way socket alone cannot tell another server that a write committed.

| Operation | Responsibility |
| --- | --- |
| Connect and close | Bind an opaque connection ID to the authenticated session. Signal disconnects and gaps. |
| Subscribe and unsubscribe | The browser worker sends read names and validated inputs over HTTP. The receiving server routes them to the process serving that connection. |
| Publish a change | Deliver the group identity to the relevant servers. Duplicates and reordering are safe. Silent loss needs recovery. |
| Send a snapshot | Deliver one complete batch in order on that subscription. Report failure if the stream cannot preserve that order. |

A connection ID is never proof of access. The server authenticates each
subscription and authorizes each read. It can share a result only among
viewers entitled to identical data, including filters and field visibility.
Several transports can serve different groups. Each subscription receives
its group through one ordered stream at a time.

## How Octane orders the work

A publisher is the server code that reads and sends snapshots. For each
group with subscribers, it remembers whether a read is running and whether
another pass is needed. It does not need a job per write.

1. Register each subscription and start receiving invalidations **before**
   taking its initial snapshot. Registration itself requests a pass. So does
   adding a page or changing the inputs a subscriber watches.
2. On a subscription request, refresh or invalidation, set “changed again”.
   If a pass is running, let it finish. A subscriber that joined after the
   pass captured its reads waits for the next complete batch. It must receive
   that batch even if nobody writes again. When starting a pass, capture the
   active reads and clear the flag before opening a fresh snapshot.
3. Run the read handlers inside that snapshot. Close the database transaction
   before sending. Enqueue a complete result for each authorized subscription
   on its ordered stream. A slow connection must not hold the transaction open.
4. If anything changed during the pass, repeat once for all pending changes.
   Check for more work and release ownership without a gap in which a wakeup
   can be lost. Stop when the last subscriber leaves.

For example, while Octane is reading library 42, ten moves arrive. The first
sets “changed again” and the next nine leave it set. Octane sends the first
snapshot, then reads the library once more. The only scheduling state needed
per group is “running” and “changed again”. Subscriptions and outstanding
refresh calls have their own lifetimes.

The publisher orders the **read and send**. Writes can run concurrently.
A delayed notification can only schedule a fresh read. A second snapshot
starts after the first has been read and put in delivery order. With the
freshness requirement above, it cannot observe an earlier state.

The same rule covers an explicit `refresh()`. If a pass has already started,
queue a follow-up pass. Refresh calls received before that pass starts share
it. Acknowledge each call only after the browser installs its requested batch,
or report failure. Carry the request ID with the batch. An unrelated response
or a cached value cannot satisfy it.

### What reaches the screen

The [browser worker](data-cross-tab-plan.md) shares subscriptions across tabs.
It validates batches in delivery order. A slow validation cannot let an older
batch finish last and overwrite a newer one. The worker replaces the group's
confirmed records, pages, list membership and counts. Each tab applies the batch before notifying
observers. Tabs can paint at different times. A partial batch never becomes
visible. A newly watched page joins the next complete snapshot.

A write acknowledgement can settle the caller's request. While live, a returned book,
an older HTTP response, a disk restore or a forwarded tab reply must never
patch the confirmed group independently. Octane must isolate or reject
overlapping data sources that would bypass this rule, including views that
share entity records. Unwatched results become stale and must rejoin through
a fresh snapshot before appearing alongside the active group.

Optimistic edits are predictions. The guarantee above applies to confirmed
state. A screen that requires only states that existed on the server must
wait for confirmation. If an app enables a preview, it must present the
whole move together and reconcile it with a batch known to follow the commit.
A write acknowledgement alone cannot establish that an in-flight batch saw it.

### When realtime is unavailable

Keep the app usable over HTTP. A deployment without a realtime adapter starts
in this mode. If an adapter cannot connect or a live connection fails, use
the same HTTP behavior until a fresh subscription is ready.

| Behavior | Live subscription | HTTP fallback |
| --- | --- | --- |
| Local write | Commit and publish a complete snapshot | Use the normal write reply and invalidate affected reads |
| Another user's write | Arrives through the subscription | May remain invisible until a refresh |
| Related reads | Installed together in snapshot order | Can finish independently and temporarily disagree |
| Explicit refresh | Wait for a new group snapshot | Use the normal HTTP read path |

For example, during an outage the Fiction shelf might refresh before Returns.
*Dune* can briefly appear on neither shelf. The database move is still atomic.
The client has temporarily lost the guarantee that its two reads agree. A
screen that needs that guarantee even offline can show the last complete
snapshot as stale and withhold partial results.

1. On disconnect or a detected gap, stop accepting the old subscription's
   messages, including batches still being validated. Mark watched results
   stale. Let active reads and pending refreshes use HTTP. Avoid an immediate
   retry from every browser at once. Never repeat a write solely because its
   notification was lost.
2. Retry the connection with backoff and jitter while there is demand. Keep
   HTTP available during setup. Renew authorization and subscribe before
   taking the recovery snapshot.
3. To switch back, stop applying independent HTTP results to the group
   before requesting its replacement snapshot. Ignore older replies still
   in flight. Keep accepting writes and capture their invalidations. Install
   the complete batch, then resume ordered delivery. If recovery fails,
   return to HTTP and try again later.

Fallback relaxes freshness and ordering only. Both paths enforce account
isolation and permissions. If access is revoked, clear the affected data.

### Other failures

- **Read or validation fails.** Keep the last complete result, mark it stale
  and retry with bounded backoff while there is demand. Retain the pending
  invalidation. Never install just the successful reads.
- **Output backs up.** Bound the pending output per connection. If a client
  falls too far behind, signal a gap and use the recovery path above.
- **A server crashes after commit.** Calling `invalidate` after commit leaves
  a window where the final update can be lost. For guaranteed convergence,
  write the invalidation in the same transaction as the change and retry
  delivery from that durable record, or provide equivalent recovery. A
  best-effort adapter needs periodic reconciliation while watched. Reconnecting
  alone cannot repair a silent loss on a healthy connection.

## Cost and alternatives

For 10,000 browsers watching the same shelf, sending an invalidation to
each browser can start 10,000 HTTP reads. The proposed path has no browser
round trip between the write and the pushed result. It adds server routing,
any wait for the current pass, a database snapshot and delivery to clients.
Once the commit and its notification are durably recorded, the write can
return without waiting for that work. The extra latency affects when the
confirmed change appears on screen.

With five realtime servers, each serving its own clients, one isolated change
can take five snapshot passes. That setup needs no separate queue service.
Each subscription must have exactly one publisher. One publisher for the
whole library can reduce that to one pass, at the cost of routing ownership
and recovery. Both still deliver
10,000 results. A pass can run several queries, especially for different
permissions or pages. Coalescing limits concurrent work per group. It does
not cap sustained load across many groups.

An ordered database change stream is another option. It can deliver exact
transaction results or deltas. Combining that stream with an independent
HTTP snapshot requires a reliable boundary, such as a
[read end marker](https://github.com/octanejs/octane/issues/3391) ordered
with the commits the snapshot observed. A marker sent after an arbitrary
handler returns cannot establish commit order. This proposal avoids that
merge by sending the initial snapshot and subsequent snapshots on the same
ordered subscription. It trades more reads and bytes for simpler ordering.

## Phased delivery and acceptance

1. **One shelf, one server.** Use the Shelf example to replace one complete
   list through an optional adapter. Check both handler reply orders, refresh
   during a read and unchanged behavior when the adapter is absent.
2. **Atomic moves.** Add library groups and `invalidate(...targets)`. Run
   the same move through two browser tabs. Observe every change to both
   shelves and their counts, including failed validation and late replies.
3. **Multiple servers and recovery.** Route changes between two processes,
   disconnect a browser during a move and kill the writer after commit.
   Verify recovery without a second write. Compare the per-server and
   single-publisher options at the same subscriber count and write rate.

Before enabling an app's live path, measure time from commit to visible
change, database queries and bytes sent per update. Include a burst on one
popular library, steady writes across many libraries and an idle period
after the last viewer leaves. Check that no publisher continues reading
an unwatched group.

### Acceptance tests

| Scenario | Required observation |
| --- | --- |
| The add handler finishes before the remove handler | The shelf ends at Emma. No subscriber sees two books or goes back to empty after Emma. |
| A move commits while shelf and count handlers are running | The batch contains either the whole move or none of it. |
| Fiction → Returns → Display commits before the first notification arrives | A subscriber watching all three shelves sees Dune exactly once. |
| Ada returns Dune while Ben and Cleo wait | Availability stays at zero. Ben sees a pickup and Cleo moves to first. Neither receives the other's private data. |
| Ten writes and two refreshes arrive during one pass | One follow-up pass covers them when no more work arrives. Neither refresh completes from the first pass. |
| A second tab opens a new page while the publisher reads the first page | The next pass includes both pages even if no further writes occur. |
| Two independent library writes finish in the same tick | Each can publish as soon as its own reads finish. |
| One move spans several awaits and calls `invalidate` once with three targets | Both shelves and the book update together. A rolled-back move sends nothing. |
| One count fails validation or an old HTTP reply arrives | Observers see no partial update. The last complete snapshot stays intact. |
| The last invalidation is lost after commit | Durable redelivery or reconciliation repairs the view without another write. |
| A connection changes servers during a read | Late results from the old connection cannot overwrite the new snapshot. |
| The stream fails during a move | HTTP reads and writes still work. A fresh snapshot restores agreement, and a delayed HTTP reply cannot undo it. |
| Two viewers have different access to the same library | Neither receives rows or fields visible only to the other. |
| No realtime adapter is configured | Existing HTTP calls keep their behavior and cost. |

## Questions for review

- Should the first release require a group to be one composite read, or
  support multiple existing handlers through the snapshot callback?
- How should the adapter expose durable publication for an app that already
  manages its own transactions?
- What limits should trigger a fresh subscription for a slow client? Measure
  bytes per batch, database time, pending sends and time from commit to paint
  for one publisher and for one per server.
