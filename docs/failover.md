# Backup mode: team PCs carry Baton when Cloudflare is out

Status: design, not built. Written 2026-11-28 after the free-tier read limit took Baton down.

## What the user asked for

When Cloudflare's free daily limit runs out, the team's PCs act as the server while they are on,
with a notification. If both PCs are on, both stay up to date. If one is off, the one that is on
keeps working and catches the other up as soon as Baton opens there. When Cloudflare is back, it
gets everything that happened in the meantime.

## How it works

1. **Every app keeps a full copy.** The desktop app keeps a local SQLite copy of each project it
   is in, kept current from the server while Cloudflare is up (one sync per change ping, not a
   full reload). Pictures are copied on first view.
2. **The same project code runs on the PC.** `server/src/project.ts` runs on Cloudflare's
   `SqlStorage`. The app runs the same file against SQLite (an adapter with the same `exec()`
   shape), so tasks, notes, messages, locks and the brief behave identically offline.
3. **Every change is an operation.** Each write (add task, write page, post, status, lock…) is
   recorded as `{id, project, actor, method, args, hlc}`. The HLC is a hybrid logical clock:
   wall time + counter + PC id, so every operation has one global order.
4. **Backup mode starts on its own.** When the server answers with the quota error (or is
   unreachable for 60 s), the app switches the project to backup mode. It shows a banner and a
   system notification: "Cloudflare is out of free reads until 01:00. Baton is running on the
   team's PCs."
5. **PCs find each other without Cloudflare.** The apps connect peer to peer over WebRTC (built
   into the app's WebView2, no install). To find each other they need a meeting point that is
   not Cloudflare: a free public signaling channel (ntfy.sh topic named by a project secret,
   messages encrypted with a key only members have) plus public STUN servers. This works on most
   home routers. Some routers block it (symmetric NAT); then that PC works on its own copy and
   syncs later.
6. **Sync = swap missing operations.** Peers exchange "what is the newest HLC you have from each
   PC" and send the operations the other lacks. Operations replay in HLC order, so every copy
   ends in the same state. A PC that was off gets the backlog when it opens.
7. **Claudes keep working.** The hooks (`Baton.exe --hook`) and MCP talk to the local app
   (`http://127.0.0.1:<port>`) while in backup mode, with the same key. The local app answers
   from its copy.
8. **Cloudflare catches up.** When the server answers again, each app uploads the operations
   it has that the server lacks (`POST /api/projects/:slug/ops`). The server replays them in HLC
   order and the apps leave backup mode with a "Back on Cloudflare" notice.

## Conflicts

- Different things changed: no conflict (operations touch different rows).
- Same note edited in two places: the later HLC wins, and the losing text is kept as an older
  version of the page (pages already keep versions), with a note in the feed.
- Same to-do moved twice: later HLC wins.
- Locks: in backup mode, locks only hold among connected PCs; when copies merge, the earlier lock
  wins and the other Claude gets a message.

## Limits

- Only PCs with the Baton desktop app open can carry the project. The web app cannot.
- If no PC can reach another (all routers block peer to peer), each works alone and they merge
  when Cloudflare is back.
- New people can't join, and keys can't be made while in backup mode (those live in the
  directory on Cloudflare).

## Build order

1. Op log + HLC on the server (every write recorded); `ops` endpoint to fetch and to replay.
2. Local copy in the app: SQLite + `SqlStorage` adapter + `project.ts` running locally; app reads
   from the copy, writes go to the server and the copy.
3. Backup mode switch, banner and notification; hooks/MCP routed to the local app.
4. Peer to peer: signaling over ntfy.sh, WebRTC data channel, op exchange.
5. Catch-up to Cloudflare, conflict notes, tests (two apps, kill the server, edit both, restore).

## Cheaper first step (done 2026-11-28)

Cut the server's database reads about 38x (indexes, batched live pings). A busy day should now
stay under the free 5M reads; the admin can watch usage at `GET /api/admin/reads?project=<slug>`.
