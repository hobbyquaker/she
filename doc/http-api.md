# HTTP API

The HTTP server is always started. Control the port with `--port <n>` (default `8080`).  
Use `--port 0` to let the OS assign a free port — the actual port is logged at startup:

```
INFO: http server listening on :8080
```

The built-in web UI is served from the same port as an SPA (Single-Page Application).

---

## URL scheme

| Prefix | Purpose |
|---|---|
| `/she/*` | System endpoints: scripts, MQTT, Matter, DB, home model, scenes, config, WebSocket |

---

## Authentication

she supports three authentication modes, configured via `auth` in `config.json` (or `--auth` on the CLI):

| Mode | Description |
|------|-------------|
| `none` | No authentication — all `/she/*` endpoints are open. **Default.** Suitable for a private LAN. |
| `password` | Single-user login. A hashed password is stored in `config.json`. The web UI shows a login form; successful login sets an HttpOnly session cookie valid for 7 days; sessions survive a daemon restart (see [Security → Sessions](security.md#sessions)). |
| `proxy` | Trust an HTTP header set by an upstream reverse proxy (e.g. nginx + authentik). The header name defaults to `X-Remote-User` and is configurable via `proxyHeader`. |

**Important:** Routes under `/api/*` (user-script endpoints) are intentionally **not** covered by she-level auth — scripts are responsible for their own access control on those paths.

### Auth endpoints (always public)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/she/auth/mode` | Returns `{ "mode": "none" \| "password" \| "proxy" }` |
| `POST` | `/she/auth/login` | `{ "password": "..." }` — sets `she_session` cookie on success |
| `POST` | `/she/auth/logout` | Ends the session on the server and clears the session cookie |
| `GET` | `/she/health` | Health probe — see [below](#get-shehealth) |
| `POST` | `/she/auth/setup` | Change auth mode / password / proxyHeader at runtime (see Config tab in web UI) |

### Setting up password mode

Use the **Config → Authentication** section in the web UI to set a password and switch to `password` mode. Changes take effect immediately without a restart.

Alternatively, set the hashed password in `config.json` directly:

```bash
node -e "const b=require('bcryptjs');console.log(b.hashSync('my-password',10))" 
```

Then in `config.json`:

```json
{
  "auth": "password",
  "password": "$2a$10$..."
}
```

### Setting up proxy mode

Configure nginx (or another proxy) to authenticate requests and forward the username in a header. Set she to bind on `127.0.0.1` so only the proxy can reach it:

```json
{
  "auth": "proxy",
  "proxyHeader": "X-Remote-User",
  "bindAddress": "127.0.0.1"
}
```

See [nginx.conf](nginx.conf) for a full example with TLS and authentik forward auth.

### Unauthorized response

```
HTTP 401
{ "error": "Unauthorized" }
```

---

## Scripts — `/she/scripts`

Every `:path` is relative to the script directory and has to stay inside it: `..` is refused, and so is a path that leaves the directory through a symbolic link — **400** `{ "error": "Invalid path" }`. A link whose target is inside the script directory works like the file or directory it points to; a link to a target that does not exist is refused, too. `DELETE` and rename act on a link itself, never on its target, so a link that points outside can be removed or moved. See [security.md](security.md#the-script-directory-and-symbolic-links).

### GET /she/scripts

List all files in the script directory, recursively. Includes `.js` scripts and any other stored files (markdown, yaml, json, etc.).

**Response (HTTP 200):**

```json
[
  { "path": "lights.js", "size": 512, "mtime": 1718000000000 },
  { "path": "lib/utils.js", "size": 128, "mtime": 1718000000000 }
]
```

An entry that is a symbolic link leaving the script directory carries `"outside": true` — here and on the file nodes of `GET /she/scripts/tree`. The engine does not load it and the routes below refuse it; other entries do not have the key.

### GET /she/scripts/:path

Read a script file.

**Response (HTTP 200):**

```json
{ "path": "lights.js", "content": "she.log('hello');" }
```

### PUT /she/scripts/:path

Create or overwrite a file. Any file extension is accepted. The daemon only auto-loads `.js` files; other file types are stored for manual use.

**Request body:**

```json
{ "content": "she.log('updated');" }
```

**Response (HTTP 200):**

```json
{ "ok": true, "path": "lights.js", "size": 20, "mtime": 1718000000000 }
```

### DELETE /she/scripts/:path

Delete a script file, or a directory with everything in it. A symbolic link is removed as a link; what it points to stays.

**Response (HTTP 200):** `{ "ok": true }`

### POST /she/scripts/:path/rename

Rename or move a script file within the script directory.

**Request body:**

```json
{ "newPath": "archive/lights.js" }
```

**Response (HTTP 200):** `{ "ok": true, "path": "archive/lights.js" }`

---

## MQTT — `/she/mqtt`

### GET /she/mqtt/state

Returns all known MQTT topic states, sorted alphabetically. `?broker=<name>` returns the topics of an [additional broker](brokers.md) instead of the primary's (**404** for an unknown name).

**Response (HTTP 200):**

```json
[
  { "topic": "home/light/hall", "val": 1, "ts": 1718000000000 },
  { "topic": "home/sensor/temp", "val": 21.5, "ts": 1718000000000 }
]
```

### POST /she/mqtt/publish

Publish a message to the MQTT broker.

**Request body:**

```json
{ "topic": "home/light/hall", "payload": "1", "retain": false, "qos": 0 }
```

`retain` and `qos` are optional (default `false` and `0`). `"broker": "<name>"` publishes on an [additional broker](brokers.md) instead of the primary (**404** for an unknown name, **503** while it is not connected).

**Response (HTTP 200):** `{ "ok": true }`

### GET /she/mqtt/ha-discovery

Analyse the retained Home Assistant MQTT discovery announcements (`<prefix>/<component>/[<node_id>/]<object_id>/config`, plus the device-level `<prefix>/device/<id>/config` format) and group them by device. Query parameter `prefix` (default `homeassistant`) selects the discovery prefix; wildcards are rejected.

**Response (HTTP 200):**

```json
{
  "prefix": "homeassistant",
  "entityCount": 2,
  "devices": [
    {
      "id": "zigbee2mqtt_0x00124b001f8e2a11",
      "name": "Kitchen Lamp",
      "manufacturer": "IKEA", "model": "LED1545G12",
      "identifiers": ["zigbee2mqtt_0x00124b001f8e2a11"],
      "entities": [ { "component": "light", "objectId": "light", "name": "Kitchen Lamp", "uniqueId": "…", "configTopic": "homeassistant/light/0x00124b001f8e2a11/light/config", "ts": 1700000000000, "topics": ["zigbee2mqtt/kitchen_lamp", "zigbee2mqtt/kitchen_lamp/set"] } ],
      "configTopics": ["homeassistant/light/0x00124b001f8e2a11/light/config"],
      "refTopics": ["zigbee2mqtt/bridge/state", "zigbee2mqtt/kitchen_lamp", "zigbee2mqtt/kitchen_lamp/set"],
      "statePrefixes": ["zigbee2mqtt/kitchen_lamp"],
      "stateTopics": ["zigbee2mqtt/kitchen_lamp", "zigbee2mqtt/kitchen_lamp/availability"],
      "orphaned": false,
      "duplicate": false,
      "lastSeen": 1700000000000,
      "configTs": 1700000000000
    }
  ]
}
```

- `stateTopics` — retained topics that can be wiped together with the device: the device's own state/command topics plus everything below its derived topic prefix(es). Availability topics and any topic or prefix referenced by more than one device (e.g. `zigbee2mqtt/bridge/state`) are never included; prefixes must have at least two segments.
- `orphaned` — none of the device's own state/command topics exist in the retained state any more.
- `duplicate` — another announced device has the same name (typical after a `*2mqtt` base-topic change).

### DELETE /she/mqtt/ha-discovery

Clear retained messages by publishing an empty retained payload to every listed topic (used by the *HA Discovery* view of the MQTT page).

**Request body:** `{ "topics": ["homeassistant/light/0x…/light/config", "zigbee2mqtt/kitchen_lamp"] }` — topics must not contain wildcards.

**Response (HTTP 200):** `{ "ok": true, "cleared": 2, "errors": [] }` — `errors` lists `{ topic, error }` for topics whose publish failed; HTTP 503 when not connected to a broker.

---

## sheDB — `/she/db`

sheDB must be enabled via `--db-path`. All endpoints return HTTP 503 if sheDB is not initialised.

Document IDs may contain slashes (MQTT-topic style, e.g. `devices/kitchen/light`).

### GET /she/db/docs

List all document IDs.

**Response (HTTP 200):** `["devices/hall/pir", "devices/kitchen/light"]`

### GET /she/db/docs/:id

Get a document.

**Response (HTTP 200):** `{ "name": "Hall PIR", "location": "hall" }`

### PUT /she/db/docs/:id

Create or overwrite a document (full replace).

**Request body:** any JSON object  
**Response (HTTP 200):** `{ "ok": true }`

### PATCH /she/db/docs/:id

Deep-merge a partial update into an existing document.

**Request body:** partial JSON object  
**Response (HTTP 200):** `{ "ok": true }`

### DELETE /she/db/docs/:id

Delete a document.

**Response (HTTP 200):** `{ "ok": true }`

### GET /she/db/views

List all view IDs.

**Response (HTTP 200):** `["by-location", "by-type"]`

### GET /she/db/views/:id

Get a view definition.

**Response (HTTP 200):**

```json
{
  "filter": "devices/#",
  "map": "function(doc, emit) { emit({ name: doc.name }); }",
  "reduce": null
}
```

### PUT /she/db/views/:id

Create or update a view.

**Request body:**

```json
{
  "filter": "devices/#",
  "map": "function(doc, emit) { emit({ name: doc.name }); }"
}
```

**Response (HTTP 200):** `{ "ok": true }`

### DELETE /she/db/views/:id

Delete a view.

**Response (HTTP 200):** `{ "ok": true }`

### GET /she/db/views/:id/result

Execute a view and return its results.

**Response (HTTP 200):** `[{ "name": "Hall PIR" }, { "name": "Kitchen Light" }]`

---

## Home model — `/she/home`

The home model keeps a document in sheDB for every device and entity announced through Home Assistant MQTT discovery
(`she/device/…`, `she/entity/…`) and the floors, rooms, functions and labels they are organised in. It needs sheDB;
without it every route answers that it is not available. Changes are refused with **HTTP 409** while the model is
switched off. The web UI's **Meta** page is built on these routes.

### GET /she/home · PUT /she/home

The status: `{ available, enabled, decided, language, enabled_at, live, counts: { devices, entities, floors, rooms,
functions, labels, gone } }`. `decided: false` is an installation that has never switched the model on or off (it existed
before the model did, and is asked). `PUT { "enabled": true, "language": "en" }` switches it on; `language` (`en` or
`de`) names the ten default functions and is required until they exist. `PUT { "enabled": false }` switches it off and
keeps every document.

### GET /she/home/model

Everything at once: `{ status, floors, rooms, rejected, functions, labels, devices, entities }`. Floors, rooms,
functions and labels carry their short `id`; `rejected` lists the deleted discovery areas. Devices and entities come as
`{ id, ha, user, eff }` — `ha` what discovery announced (without the entity's full config), `user` what was assigned,
`eff` the effective values (rooms inherited from the device or its announced area, functions from the rules).

### POST /she/home/:kind · PATCH /she/home/:kind/:id · DELETE /she/home/:kind/:id

`kind` is `floors`, `rooms`, `functions` or `labels`. `POST { "name": "Kitchen", "floor": "ground", "aliases": [] }` →
**HTTP 201** `{ "id": "kitchen" }` (the id is made from the name unless given; **HTTP 409** when it exists). `PATCH` sets
the fields given; `null` clears `floor`, `icon`, `order` and `level`. A floor has `name`, `level`, `order`, `icon`; a
room `name`, `floor`, `order`, `icon`, `aliases`; a function `name`, `icon`, `order`, `rules`
(`[{ component, device_class?, entity_category?, not? }]`, each field a value or a list, `null` = not set); a label
`name`, `icon`, `order`. `DELETE` on a room keeps its names as a rejected area, so discovery does not create it again;
`?purge=1` forgets it. Deleting a floor leaves its rooms without one; deleting a function or a label removes the
assignments of it.

### POST /she/home/rooms/merge · POST /she/home/rooms/restore

`merge { "keep": "kitchen", "others": ["kueche"] }`: the others' names and ids become aliases of the kept room, and
every device, entity and scene in them moves over. **Response:** the kept room. `restore { "id": "bath" }` turns a
rejected area back into a room.

### POST /she/home/assign

`{ "ids": ["she/entity/…", "she/device/…"], "set": { … }, "add": { … }, "remove": { … } }` — one or more of the three.
`set` writes the `user` fields as given: `name`, `rooms`, `functions` (entities only), `labels`, `hidden`, `notes`;
`null` removes the assignment, so the value is inherited again; `[]` is "none, on purpose". `add` and `remove` take
`rooms`, `functions` and `labels` lists and start from what the item has now (its own list, or the inherited one), so
adding a second room keeps the first. Rooms may be named by id, name or alias; a label that does not exist is created.
**Response:** `{ "updated": 2, "errors": [ { "id": "…", "error": "…" } ] }` — HTTP 400 when nothing could be changed.

### POST /she/home/remove

`{ "ids": [ … ] }` deletes devices (with their entities) and entities that are gone from discovery; what is still
announced is refused. **Response:** `{ "removed": [ … ], "errors": [ … ] }`.

---

## Scenes — `/she/scenes`

A scene stores the state of some entities of the home model and is itself a datapoint: `true` while every member is in
that state (see [`she.scene`](sandbox-api.md) for the documents, the topics and what recall and deactivate do). These
routes are what the **Scenes** tab of the Meta page uses; without sheDB and the home model they answer **HTTP 503**
(`GET /she/scenes` says `available: false`).

### GET /she/scenes

`{ available, scenes, groups }`. A scene: `{ id, name, area, icon, deactivate, sensitive, groups, members, val, matched,
total }`; a group: `{ id, name, area, scenes, default, val }` (`val` the active scene's id, or `""`).

### GET /she/scenes/:id

`{ doc, state, members }`: the document; the state now — `{ val, matched, total, mismatch: [{ entity, name, attribute,
is, want }], unknown: [{ entity, name, attribute?, reason }], recalled, settling }`, `reason` being `missing`,
`unavailable` or `no value`; and per member entity what it is now — `{ component, stateless, attributes, state,
snapshot, available }` (`attributes` says what it tells and takes, `snapshot` what a scene would store now), `null` for an
entity that is not announced.

### PUT /she/scenes/:id · POST /she/scenes/:id/snapshot · DELETE /she/scenes/:id

`PUT { "doc": { name, area?, icon?, deactivate, settle, members: [{ entity, attributes, tolerance?, role?, order?,
delay? }] }, "confirmSensitive": false }` creates or replaces a scene. A scene that commands a lock or an alarm panel is
refused with **HTTP 409** `{ error, confirm: [names] }` until it is sent with `"confirmSensitive": true`, which marks
those members confirmed. `snapshot { entities?, fields?, confirmSensitive? }` takes the members' states now (all of the
scene's members when `entities` is left out). Both answer with the stored document, **HTTP 400** with what is wrong.
`DELETE` removes the scene (and takes it out of its groups).

### POST /she/scenes/:id/recall · /deactivate · /toggle

`recall { "force": true }` commands every member; without `force` only those that differ. **Response:** `{ ok, sent,
skipped, problems }` or, for deactivate, `{ ok, mode, reason?, sent }`; **HTTP 409** when the engine refused (the loop
guard).

### POST /she/scenes/entities

`{ "ids": [ … ] }` → `{ <entity id>: { component, stateless, attributes, state, snapshot, available } | null }` — the
editor's view of entities that are not members yet.

### PUT /she/scenes/groups/:id · DELETE /she/scenes/groups/:id · POST /she/scenes/groups/:id/set

`PUT { "doc": { name, area?, scenes: [ids], default? } }`; `set { "scene": "evening" }` recalls that scene of the group,
`{ "scene": "" }` is the group's deactivation (its default scene, else the active scene's deactivation).

**Live:** the WebSocket carries `{ type: "scenes:scene", id, state }` (as `GET /she/scenes/:id` gives `state`; `null`
when the scene was deleted) and `{ type: "scenes:group", id, state }`.

---

## Runtime — `/she/runtime`

What every script has registered, with statistics and pending timers — what the Runtime page and the editor's Runtime panel show.

### GET /she/runtime

Query: `script=<label>` limits the answer to one script (its path relative to the script directory, e.g. `lights/hallway.js`).

```json
{
  "ts": 1794142764736,
  "gauges": { "ts": 1794142760000, "mqttMsgPerSec": 14, "cpuPercent": 0.8, "eluPercent": 1, "elMeanMs": 20, "elMaxMs": 21, "memMb": 157, "heapMb": 59, "topics": 17, "handlers": 19, "pendingTimers": 17 },
  "commandsFailed": 0,
  "scripts": [
    {
      "file": "/home/she/.she/scripts/lights/hallway.js", "label": "lights/hallway.js", "origin": "user",
      "handlers": [
        { "id": "h3", "kind": "sub", "name": "zigbee/status/hall/motion", "detail": null, "line": 5, "next": null,
          "actions": { "run": false, "cancel": false },
          "fires": 119, "errors": 0, "totalMs": 3.6, "maxMs": 0.29, "lastFire": 1794142764100, "lastMs": 0.02, "lastError": null,
          "recent": { "fires": 119, "errors": 0, "totalMs": 3.6 }, "pending": [] },
        { "id": "h5", "kind": "timeout", "name": "hall off", "line": 4, "fires": 0, "pending": [ { "id": "t41", "due": 1794142880000, "start": 1794142760000, "every": null } ] }
      ]
    }
  ]
}
```

`kind` is `sub`, `var`, `schedule`, `sun`, `interval`, `timer` (a plain `setTimeout`), `shift` (a delayed subscription delivery), `timeout`, `debounce`, `debounce maxWait`, `throttle`, `retry`, `schedule random` or `command` (a pending `she.mqtt.command`, whose pending entries carry `topic`, `payload`, `tries` and `confirm`). `recent` is the last five minutes. Timers are grouped by kind, name and the registering line; `line` is the script line of the registration (null when it could not be determined).

### GET /she/runtime/history

The daemon's gauges at two resolutions, both kept in memory and lost at a restart:

```json
{
  "intervalMs": 10000,
  "samples": [ { "ts": 1794142760000, "mqttMsgPerSec": 14, "cpuPercent": 0.8, "eluPercent": 1, "elMeanMs": 20, "elMaxMs": 21, "memMb": 157, "heapMb": 59, "topics": 17, "handlers": 19, "pendingTimers": 17 } ],
  "minutes": {
    "intervalMs": 60000,
    "samples": [ { "ts": 1794142740000, "mqttMsgPerSec": 31, "cpuPercent": 9.4, "eluPercent": 4, "elMeanMs": 20.3, "elMaxMs": 46, "memMb": 157, "heapMb": 59, "topics": 17, "handlers": 19, "pendingTimers": 17, "callbacks": 26, "errors": 0 } ]
  }
}
```

- `samples` — one sample per 10 s for the last hour (at most 360).
- `minutes.samples` — one sample per minute for the last 24 hours (at most 1440), oldest first. `ts` is the start of the minute; a minute in which the daemon took no sample is missing, not zero. The last entry is the minute still running and changes until it is over. Every gauge sample of a minute is folded into it: `mqttMsgPerSec`, `cpuPercent`, `eluPercent` and `elMaxMs` are the **highest** value of the minute, `elMeanMs` is the mean, `memMb`, `heapMb`, `topics`, `handlers` and `pendingTimers` are the last value. `callbacks` is the number of script callbacks run in that minute, `errors` the number of script errors (a callback that threw or rejected, a script that failed to compile or threw while loading).

Query: `since=<ms>` limits `minutes.samples` to the minutes that start at or after that time — a client that already holds the day asks with the `ts` of its last sample and replaces that one. `samples` is not affected.

### POST /she/runtime/action

Body: `{ "id": "t41", "action": "cancel" | "run" }`. On a pending timer's id: `cancel` removes it without running it, `run` fires it now (a debounce: its flush). On a handler's id: `run` runs a schedule, a sun event or an interval once (they stay), `cancel` clears an interval. The action is written to the script's log. Answers `{ "ok": true, "script", "kind", "name", "what" }`; `400` when the action is not possible for that entry, `404` when the id is unknown — the script was reloaded in between.

### WebSocket `runtime:subscribe`

A client of `/she/ws` sends `{ "type": "runtime:subscribe" }` (optionally with `"script": "<label>"`) and receives `{ "type": "runtime", ...snapshot }` about once a second until it sends `{ "type": "runtime:unsubscribe" }` or disconnects. One subscription per socket.

---

## Matter — `/she/matter`

Matter must be enabled via `--matter-storage`. All endpoints return HTTP 503 if the Matter controller is not initialised.

### GET /she/matter/devices

List all paired Matter nodes.

**Response (HTTP 200):**

```json
[
  { "nodeId": "1", "name": "Bulb A", "online": true, "state": "online", "fabricLostSince": null },
  { "nodeId": "2", "name": "Plug", "online": false, "state": "fabric_lost", "fabricLostSince": 1761155601000 }
]
```

`state` is `online`, `offline` or `fabric_lost`. A node is **fabric_lost** when it answers she's connection attempts with the status `NoSharedTrustRoots`: it does not carry she's fabric any more — it was factory-reset, or another administrator removed she's fabric — and cannot come back without re-commissioning. `fabricLostSince` is the time of the first such answer. she pauses such a node after three consecutive answers (no connection attempts, no log noise), probes it once an hour for two minutes, and clears the state when it comes online again. The state is kept in `fabric-lost.json` in the Matter storage across restarts; the pause itself is matter.js's node state. The health alert `fabric_lost` (see `/she/matter/health`) replaces the `offline` alert for the node.

### POST /she/matter/commission

Commission a new Matter device.

**Request body (manual code):**

```json
{ "passcode": 20202021, "discriminator": 3840 }
```

**Request body (QR pairing code):**

```json
{ "pairingCode": "MT:Y.K9042C00KA0648G00" }
```

**Response (HTTP 200):** `{ "nodeId": "2" }`

### GET /she/matter/devices/:nodeId

Get details for a paired node.

**Response (HTTP 200):**

```json
{ "nodeId": "1", "name": "Bulb A", "endpoints": [...] }
```

### DELETE /she/matter/devices/:nodeId

Unpair a Matter device: she's fabric is removed from the device (decommissioning), then the node from she. A device that cannot be reached is force-deleted locally after the connection timeout (about 90 s); a node in state `fabric_lost` is forgotten locally right away, without a decommissioning attempt.

**Response (HTTP 200):** `{ "ok": true }`

### POST /she/matter/devices/:nodeId/forget

Forget a node locally: remove it from she's controller storage without decommissioning the device. For a node that has lost she's fabric or cannot be reached any more. A device that still carries she's fabric keeps it until it is factory-reset or another administrator removes the fabric.

**Response (HTTP 200):** `{ "ok": true }` · HTTP 404 when the node is unknown.

### POST /she/matter/devices/:nodeId/rename

Rename a device by writing `basicInformation.nodeLabel` (the Matter-standard writable user label, max 32 characters) on the device. she prefers `nodeLabel` over `productName` wherever device names are shown or matched, so scripts can address the node by the new name (or, as always, by node id).

**Request body:**

```json
{ "name": "Hexagon Panels" }
```

**Response (HTTP 200):** `{ "ok": true }`

### POST /she/matter/devices/:nodeId/command

Invoke a cluster command on a device endpoint.

**Request body:**

```json
{
  "endpointId": 1,
  "clusterName": "onOff",
  "command": "toggle",
  "args": {}
}
```

**Response (HTTP 200):** `{ "result": null }`

---

### GET /she/matter/devices/:nodeId/dcl

What the CSA Distributed Compliance Ledger (the public registry of certified Matter products) says about the device's vendor and product IDs, next to what the device reports about itself. Vendor names come from a bundled snapshot (`@matter/dcl-data`) refreshed daily from the ledger; product details are fetched on demand and cached for 30 days in the Matter storage directory, so the answer works offline once seen. With `--matter-dcl-offline` the ledger is never contacted.

**Response (HTTP 200):**

```json
{
  "vendorId": 4874,
  "productId": 16641,
  "vendor": { "vendorId": 4874, "vendorName": "IKEA of Sweden AB", "companyPreferredName": "IKEA", "companyLegalName": "IKEA of Sweden AB", "vendorLandingPageUrl": "https://www.ikea.com" },
  "vendorName": "IKEA",
  "product": { "productName": "TRADFRI bulb E27", "productLabel": null, "partNumber": null, "deviceTypeId": 257, "productUrl": "https://…", "userManualUrl": null, "supportUrl": null, "commissioningFallbackUrl": null },
  "productStatus": "found",
  "fetchedAt": 1760000000000,
  "offline": false,
  "live": true,
  "reported": { "vendorName": "IKEA of Sweden AB", "productName": "TRADFRI bulb E27 WW 806lm", "softwareVersionString": "1.0.21", "...": "…" }
}
```

`product` is `null` when the ledger has no entry (`productStatus` says why: `not in the ledger`, `offline — not cached`, `ledger not reachable yet`).

---

### GET /she/matter/thread/networks

The Thread networks on the LAN, from the border agents' `_meshcop._udp` mDNS announcements (passive discovery on the controller's mDNS): per network (extended PAN ID) its border routers — Apple TV, HomePod, OpenThread border routers, the ESP router — with vendor, model, Thread version, the decoded state bitmap (role, interface status, connection mode, BBR flags, ePSKc), addresses, partition ID and last seen; border routers that name no PAN ID under `unknown`. A border router with the classic OpenThread REST API (OTBR on 8081, esp-thread-br on 80) is probed once and shows `rest.manageable` with its role, RLOC16 and leader data. Nothing is written to any border router.

**Response (HTTP 200):**

```json
{
  "running": true,
  "networks": [
    { "extPanId": "1122334455667788", "networkName": "Home", "routerCount": 2, "partitions": ["0a0b0c0d"], "datasetKnown": false,
      "borderRouters": [
        { "extAddress": "AABBCCDDEEFF0011", "vendorName": "Apple Inc.", "modelName": "AppleTV14,1", "hostname": "Wohnzimmer.local.", "addresses": ["192.168.1.20"], "meshcopPort": 49153, "threadVersion": "1.3.0",
          "state": { "connectionMode": "PSKc", "interfaceStatus": "active", "availability": "high", "bbrActive": false, "bbrPrimary": true, "role": "leader", "epskcSupported": false, "threadActive": true },
          "lastSeen": 1760000000000, "rest": { "manageable": false, "port": null, "node": null, "probedAt": 1760000000000, "error": null } }
      ] }
  ],
  "unknown": []
}
```

### POST /she/matter/thread/refresh · POST /she/matter/thread/routers/:extAddress/probe

Probe every border router's REST API again, or one. **Response (HTTP 200):** as `GET …/networks`, or the border router.

### GET /she/matter/thread/datasets

The Thread datasets (network credentials) she knows, one per extended PAN ID, kept encrypted in the Matter storage (`thread-datasets.enc`, the secrets store's key) and never handed to scripts. Listed **redacted**: name, channel, PAN ID, mesh-local prefix, active timestamp, channel mask, security policy, whether a network key and a PSKc are present — never the key or the PSKc. A known dataset marks its network on the Thread tab and, with `meshcop` switched on, lets she ask the network's nodes for their diagnostics through a border router (as the network's commissioner — one at a time per network, so it is off by default).

**Response (HTTP 200):** `{ "available": true, "error": null, "datasets": [ { "extPanId": "DEAD00BEEF00CAFE", "networkName": "Lab", "channel": 25, "panId": 4660, "meshLocalPrefix": "FD00DEAD00BEEF00", "activeTimestamp": "0000000000010000", "channelMask": null, "securityPolicy": null, "hasNetworkKey": true, "hasPskc": true, "source": "pasted", "note": "", "added": 1760000000000, "meshcop": false, "meshcopRouter": null, "meshcopSelection": { "mode": "automatic", "router": { "extAddress": "0011223344556677", "name": "Espressif esp-thread-br" }, "reason": null } } ] }`

`meshcopRouter` is the border router chosen for the MeshCoP queries (`{ extAddress, name }`), `null` for **automatic**: a border router that is not Apple's. A Thread network has one commissioner at a time, so an Apple TV or HomePod is asked only when it is chosen. `meshcopSelection` is what a query would do now — the `router` it goes through, or `router: null` with the `reason`: `only Apple border routers — choose one explicitly`, the chosen router is not on the LAN (there is no fallback to another one), no border router announces a MeshCoP port with a routable address.

### POST /she/matter/thread/datasets

Import a dataset: `{ "tlv": "0e080000…", "source": "pasted", "note": "" }` — the hex TLV (as `ot-ctl dataset active -x` prints it, or decoded from a border router's dataset QR; `0x`, spaces and colons are tolerated). **Response (HTTP 201):** the redacted entry. **HTTP 400** when it does not decode.

### PUT /she/matter/thread/datasets/:extPanId · DELETE /she/matter/thread/datasets/:extPanId

`{ "meshcop": true }` switches the MeshCoP diagnostics for that network on or off; `{ "meshcopRouter": "0011223344556677" }` chooses the border router they go through by its extended address (one that announces the network now), `{ "meshcopRouter": null }` is automatic. Both may be sent together. **Response (HTTP 200):** the redacted entry with its `meshcopSelection`. **HTTP 400** for a border router that does not announce the network, **HTTP 404** for an unknown dataset. `DELETE` forgets the dataset.

### POST /she/matter/thread/datasets/:extPanId/reveal

The full TLV — the UI asks for a confirmation first. **Response (HTTP 200):** `{ "extPanId": "…", "tlv": "0e08…" }`

### POST /she/matter/thread/routers/:extAddress/import-dataset

Read the active dataset from a border router with the OpenThread REST API (probed as manageable) and import it. **HTTP 409** when the router has no REST API.

### GET /she/matter/thread/health

Thread health alerts, evaluated once a minute from the border routers and the mesh: a leader change (`leader_changed`, a one-off event), a network whose border routers or devices announce more than one partition ID (`partition`), a border router not seen for 15 minutes or gone from mDNS (`border_router_offline`), a router that dropped to a child or end device (`role_dropped`), a neighbour link whose quality fell from good to poor (`link_degraded`). Raised alerts are logged at warn, cleared ones at info; the state is published retained on `<name>/status/thread/health` as `{ "val": "ok" | "warning", "ts", "lc", "alerts": [ { kind, subject, message, since, network } ] }` for scripts and notifications.

**Response (HTTP 200):** `{ "val": "ok", "active": [], "history": [ { "key": "partition:…", "kind": "partition", "subject": "…", "message": "…", "since": 1760000000000, "event": "raised", "at": 1760000000000 } ], "checkedAt": 1760000000000, "topic": "she/status/thread/health" }`

### POST /she/matter/thread/health/check · DELETE /she/matter/thread/health/history

Evaluate now; forget the history. **Response (HTTP 200):** as `GET`.

### GET /she/matter/thread/mesh

The Thread mesh as a graph: every Thread device in she's fabric (role, RLOC16, extended address, channel, partition, the sizes of its neighbour and route tables), the Wi-Fi devices (RSSI, access point), the border routers from mDNS joined by extended address, neighbours nobody in the fabric knows as `external` nodes; `links` from the neighbour tables (LQI, average RSSI, child flag, whether both sides see it) and the bindings as `binding` links. The neighbour and route tables come from the subscriptions until they are re-read (most devices report them only when a subscription is set up).

**Response (HTTP 200):** `{ "nodes": [ { "id": "node:4", "kind": "thread", "nodeId": "4", "name": "Bulb", "online": true, "role": "router", "roleCode": 5, "rloc16": 21504, "extAddress": "0011223344556677", "channel": 25, "partitionId": 7, "networkName": "Home", "neighbours": 2, "routes": 1, "readAt": null } ], "links": [ { "kind": "neighbour", "source": "node:4", "target": "br:AABBCCDDEEFF0011", "lqi": 3, "lqiBack": null, "rssi": -60, "isChild": false, "bidirectional": false, "quality": "good" } ], "networks": [ { "networkName": "Home", "partitions": ["7"], "channel": 25, "nodes": 2 } ], "lastRefresh": null, "nodeCount": 3 }`

### POST /she/matter/thread/mesh/refresh · POST /she/matter/thread/mesh/refresh/:nodeId

Re-read the neighbour and route tables of every online Thread device, or of one (sleepy devices answer slowly); for every network whose dataset is known with `meshcop` on, the nodes are also asked through a border router (MeshCoP; the network's chosen one, else one that is not Apple's — with none, the network's `error` says why) — those appear as `meshcop` nodes with `meshcop.{vendorName, vendorModel, version, children}`, non-Matter nodes included. **Response (HTTP 200):** as `GET …/mesh`, with `meshcop: { nodes, networks: [ { extPanId, nodes, readAt, via, error } ], enabled: [extPanId…] }`. The tables are also re-read once a day.

### GET /she/matter/bridge

The Matter ↔ MQTT bridge: every paired node's application attributes (endpoints ≥ 1, the diagnostics and commissioning clusters left out) published to MQTT, cluster events too, commands and writes accepted on `set`, reads on `get`. Off until switched on. Defaults are mqtt-smarthome: `matter/connected` (2 while she runs, 0 on shutdown), `matter/status/<device>/<endpoint>/<cluster>/<attribute>` retained as `{ "val", "ts", "lc" }` (`lc` = last change), `matter/status/<device>/online`, `matter/set/<device>/<endpoint>/<cluster>/<attribute-or-command>`, `matter/get/<device>/<endpoint>/<cluster>/<attribute>`. Cluster, attribute, event and command names are matter.js's camelCase turned into snake_case (`level_control/current_level`), values in Matter's own units. `<device>` is the node's MQTT name — its device name as snake_case when it first appears, kept across renames in Apple Home or she, editable here; inbound topics accept the MQTT name or the node ID.

**Response (HTTP 200):**

```json
{
  "enabled": true, "format": "basic",
  "templates": { "connected": "matter/connected", "attribute": "matter/status/${device}/${endpoint}/${cluster}/${attribute}", "event": "matter/status/${device}/${endpoint}/${cluster}/${event}", "online": "matter/status/${device}/online", "set": "matter/set/${device}/${endpoint}/${cluster}/${attributeOrCommand}", "get": "matter/get/${device}/${endpoint}/${cluster}/${attribute}" },
  "defaults": { "…": "the same set" },
  "placeholders": ["device", "nodeId", "endpoint", "cluster", "attribute", "event", "attributeOrCommand"],
  "formats": ["plain", "basic", "extended"],
  "devices": [ { "nodeId": "4", "deviceName": "Bad Licht", "online": true, "name": "bad_licht", "publish": true, "assigned": true, "announced": 1 } ],
  "discovery": { "enabled": true, "prefix": "homeassistant", "active": true, "announced": 1 },
  "status": { "started": true, "connected": true, "published": 23 }
}
```

`discovery` is the Home Assistant discovery announcement of the bridged devices ([Matter](matter.md#announce-the-devices-through-home-assistant-discovery)): `enabled` the switch, `active` whether it announces (the switch and the bridge both on), `announced` the device configs published this run under `<prefix>/device/she_matter_<id>/config` (`prefix`: she's `--ha-prefix`); a device's `announced` counts its configs (one, or one per bridged device of a Matter bridge).

### PUT /she/matter/bridge

`{ "enabled": true, "format": "basic", "templates": { "attribute": "…" }, "discovery": true }` — any subset. `discovery` switches the announcement on or off (off clears the configs; so does switching the bridge off). The prefix is she's `--ha-prefix`. Formats: `plain` (the value; structs and lists as JSON), `basic` (`{ val, ts, lc }`, the default), `extended` (`{ val, ts, lc, matter: { nodeId, device, endpoint, cluster, attribute | event } }`). Inbound payloads are accepted plain or as `{ "val": … }` in every format. A template is validated (known placeholders only, no wildcards, an inbound template must not overlap an outbound one; an empty template disables that topic); a changed template or format clears the bridge's old retained topics and republishes. On `set`, an attribute with a mapped command runs the command (`on_off/on_off` true/false → `on`/`off`, `"toggle"` → `toggle`; `level_control/current_level` → `moveToLevel`; `window_covering/current_position_lift_percent100ths` → `goToLiftPercentage`; `color_control/color_temperature_mireds` → `moveToColorTemperature`; `window_covering/operational_status` `OPEN` / `CLOSE` / `STOP` → `upOrOpen` / `downOrClose` / `stopMotion`; `door_lock/lock_state` `LOCK` / `UNLOCK` / `OPEN` → `lockDoor` / `unlockDoor` / `unboltDoor`; `rvc_operational_state/operational_state` `start` / `pause` / `stop` / `return_to_base` → `resume` / `pause` / `pause` / `goHome`), a command name runs that command with the payload object as its fields, anything else is an attribute write (the device refuses non-writable ones — logged at warn). **Response (HTTP 200):** as `GET`. **HTTP 400** with the validation problems.

### PUT /she/matter/bridge/devices/:nodeId

`{ "name": "licht_bad", "publish": false }` — the MQTT name (lower-case letters, digits, underscores, unique) and whether the node is bridged at all. A rename moves the topics and clears the old retained ones; the discovery config keeps its id and points at the new topics. `publish: false` also clears the node's discovery config. **Response (HTTP 200):** as `GET`.

Note: she's MQTT last will covers her own `<name>/connected` topic only; after a crash `matter/connected` keeps its `2` until she is back.

### GET /she/matter/groups

she's Matter groups: one multicast command reaches every member. A group has an application group ID, a name, a key set (the shared one by default, or its own — devices hold only a few key sets, often 3 including the fabric's IPK) and members (endpoints). The derived state comes from the members' subscribed attributes — groups cannot be read. The key sets are listed without their keys (they are kept encrypted in the Matter storage, `groups.enc`, with the secrets store's key).

**Response (HTTP 200):**

```json
{
  "available": true, "error": null, "sharedKeySetId": 1,
  "keySets": [ { "id": 1, "name": "shared", "shared": true, "created": 1760000000000 } ],
  "groups": [
    { "id": 1, "name": "Wohnzimmer", "keySetId": 1, "keySet": { "id": 1, "name": "shared", "shared": true, "created": 1760000000000 },
      "members": [ { "nodeId": "4", "endpointId": 1, "name": "Bulb", "endpointName": null, "online": true, "paired": true, "clusters": [6, 8], "clusterNames": ["onOff", "levelControl"], "status": "ok", "error": null, "state": { "onOff": true, "level": 200 } } ],
      "state": { "on": "all", "onCount": 1, "memberCount": 1, "level": 200 }, "created": 1760000000000 }
  ]
}
```

### POST /she/matter/groups

Create a group. **Request body:** `{ "name": "Wohnzimmer", "keySet": "shared" }` (`"own"` for a key set of its own). **Response (HTTP 201):** the group.

### PATCH /she/matter/groups/:id · DELETE /she/matter/groups/:id

Rename (`{ "name": "…" }`; the name devices hold is cosmetic and stays) or delete a group. Deleting deprovisions every online member (an offline one keeps the group until it is removed again — listed in `problems`) and drops an own key set no other group uses. **Response (HTTP 200):** the group, or `{ "ok": true, "problems": [] }`.

### POST /she/matter/groups/:id/members

Add an endpoint: `KeySetWrite` when the device lacks the key set, the `groupKeyMap` entry, Groups `AddGroup` on the endpoint, and an ACL entry (auth mode Group, Operate on the endpoint's controllable clusters — guarded like a binding's). Refused (HTTP 409) when the device's `maxGroupKeysPerFabric` or `maxGroupsPerFabric` would be exceeded; a failed step is recorded on the member (`status: "error"`).

**Request body:** `{ "nodeId": "4", "endpointId": 1, "clusters": ["onOff", "levelControl"] }` (`clusters` optional: every controllable server cluster of the endpoint). **Response (HTTP 201):** the group.

### DELETE /she/matter/groups/:id/members/:nodeId/:endpointId

Remove a member; the device is cleaned (`RemoveGroup`, the ACL entry, the map entry and the key set when nothing else uses them) — best effort, `problems` lists what did not work. **Response (HTTP 200):** `{ "ok": true, "problems": [], "group": { … } }`

### POST /she/matter/groups/:id/command

One multicast command to the group: `{ "clusterName": "onOff", "command": "on" }` or `{ "clusterName": "levelControl", "command": "moveToLevel", "args": { "level": 128 } }`. No device answers a group message — best effort; on Thread a lost multicast is not retried. Scripts do the same with `she.matter.send('group:Wohnzimmer', null, 'onOff', 'on')`. **Response (HTTP 200):** `{ "ok": true }`

A **group binding** is `POST /she/matter/bindings` with `"target": { "group": 1 }`: the source gets the group's key set and map entry and a `{ group, cluster }` binding entry; the members already grant the group.

### GET /she/matter/health · GET /she/matter/devices/:nodeId/health

Device health: per node the battery from the Power Source cluster (`percent`, `level` ok/warning/critical, `state`, `voltageMv`), when it was last heard from (any attribute report or event), its online/offline history (`offlineCount7d`, `offlineMs7d`, `lastOffline`), its Thread role changes, whether it lost she's fabric (`fabricLost`: the time of the first `NoSharedTrustRoots` answer, else `null`), and the alerts — `low_battery` (level warning/critical or ≤ 20 %), `offline` (longer than an hour) and `fabric_lost` (the device does not carry she's fabric any more; replaces `offline` for that node, with the hint to re-commission the device or forget the node). Kept in `device-health.json` in the Matter storage across restarts. Alerts are logged at warn and published retained on `<name>/status/matter/health` as `{ "val": "ok" | "warning", "ts", "lc", "alerts": [ { kind, nodeId, name, message, since } ] }`; the device list marks the node, the device page shows the Health line.

**Response (HTTP 200):** `{ "val": "ok", "nodes": [ { "nodeId": "4", "name": "Bulb", "lastSeen": 1760000000000, "online": true, "since": 1760000000000, "battery": null, "fabricLost": null, "offlineNow": 0, "offlineCount7d": 1, "offlineMs7d": 120000, "lastOffline": { "from": …, "to": …, "ms": 120000 }, "roles": [ { "role": 5, "ts": … } ], "alerts": [] } ], "alerts": [], "topic": "she/status/matter/health", "thresholds": { "offlineAlertMs": 3600000, "lowBatteryPercent": 20 } }`

`POST /she/matter/health/check` evaluates the alerts now.

### GET /she/matter/updates

Firmware state of every paired node and the updates the CSA ledger offers. she runs a Matter OTA provider (matter.js's `SoftwareUpdateManager`): the ledger is asked daily and on request, the image is served to the device over BDX when the user starts the update — **never automatically**. Not available with `--matter-dcl-offline`.

**Response (HTTP 200):**

```json
{
  "available": true,
  "nodes": [
    { "nodeId": "4", "name": "Bulb", "online": true, "vendorId": 4874, "productId": 7, "softwareVersion": 10021, "softwareVersionString": "1.0.21", "hasRequestor": true,
      "available": { "softwareVersion": 10030, "softwareVersionString": "1.0.30", "releaseNotesUrl": "https://…", "vendorId": 4874, "productId": 7, "source": "ProductionDcl" },
      "checkedAt": 1760000000000, "updateState": 1, "updateStateName": "idle", "updateStateProgress": null, "pending": null, "outcome": null }
  ]
}
```

`updateState` is the device's OTA requestor state (0 unknown, 1 idle, 2 querying, 3 delayed on query, 4 downloading, 5 applying, 6 delayed on apply, 7 rolling back, 8 delayed on user consent); `pending` describes she's queue entry while an update runs (`queued`, `in-progress`, `stalled`); the requestor's attributes also arrive as `matter:attr` websocket events.

### POST /she/matter/updates/check · POST /she/matter/devices/:nodeId/update/check

Ask the ledger now, for every online node or for one. **Response (HTTP 200):** as `GET /she/matter/updates`.

### POST /she/matter/devices/:nodeId/update

Start the update to the version the ledger offered (or `{ "softwareVersion": N }`). Refused (HTTP 409) when the device is offline, busy, has no OTA requestor, no update is known, or an update is already queued. The device fetches the image from she and restarts at the end — 10–30 minutes on Thread, 5–15 on Wi-Fi.

**Response (HTTP 202):** `{ "ok": true, "nodeId": "4", "targetSoftwareVersion": 10030 }`

### DELETE /she/matter/devices/:nodeId/update

Cancel a queued or running update (possible while querying or downloading). **Response (HTTP 200):** `{ "ok": true, "nodeId": "4" }`

### GET /she/matter/devices/:nodeId/fabrics

The controllers (fabrics) a device belongs to — Apple Home, Home Assistant, she, … — read from its Operational Credentials cluster with fabric filtering off, each named after its fabric label or its vendor (from the CSA ledger), she's own marked; plus the device's pairing-window state.

**Response (HTTP 200):**

```json
{
  "nodeId": "4", "fresh": true, "supportedFabrics": 5, "commissionedFabrics": 2,
  "fabrics": [
    { "fabricIndex": 1, "fabricId": "1", "nodeId": "100", "vendorId": 4937, "vendorName": "Apple", "label": "Apple Home", "own": false, "name": "Apple Home" },
    { "fabricIndex": 2, "fabricId": "2", "nodeId": "4", "vendorId": 65521, "vendorName": "matter.js (test vendor)", "label": "", "own": true, "name": "she" }
  ],
  "window": { "status": 0, "adminFabricIndex": null, "adminVendorId": null, "codes": null }
}
```

`window.status`: `0` closed, `1` enhanced window open, `2` basic window open; `codes` holds the codes of a window she opened while it lasts.

### POST /she/matter/devices/:nodeId/commissioning-window

Open an enhanced commissioning window on the device so another app can add it: she generates a passcode and discriminator, computes the PAKE verifier and sends the timed `OpenCommissioningWindow` command. The device stays in she; the other app gets a fabric of its own.

**Request body:** `{ "timeoutSeconds": 900 }` (optional, 180 … 900)

**Response (HTTP 201):** `{ "passcode": 20202021, "discriminator": 3840, "qrCode": "MT:…", "manualCode": "34970112332", "openedAt": 1760000000000, "expiresAt": 1760000900000, "timeoutSeconds": 900 }`

### DELETE /she/matter/devices/:nodeId/commissioning-window

Close the window early (`RevokeCommissioning`). **Response (HTTP 200):** `{ "ok": true }`

### DELETE /she/matter/devices/:nodeId/fabrics/:fabricIndex

Remove another controller's fabric from the device (`RemoveFabric`); that controller loses the device. she's own fabric cannot be removed this way (HTTP 409) — unpair the device instead.

**Response (HTTP 200):** `{ "ok": true, "fabricIndex": 1 }`

---

### GET /she/matter/bindings

Every binding of every paired node. A binding lets one device (a switch) drive another (a light) directly, without she in the loop. Entries of she's own fabric are resolved to device names; entries made by other controllers (Apple Home, Home Assistant, …) are listed with `own: false` and node IDs in that fabric's numbering — she shows them but cannot edit them.

**Response (HTTP 200):**

```json
[
  { "sourceNodeId": "2", "sourceName": "Wall switch", "sourceEndpointId": 1, "sourceEndpointName": null, "own": true, "fabricIndex": 1,
    "node": "4", "group": null, "endpoint": 1, "cluster": 6, "clusterName": "onOff", "targetName": "Kitchen light", "targetEndpointName": null }
]
```

### GET /she/matter/bindings/candidates

Which endpoints can be binding sources (a Binding cluster plus an On/Off, Level Control, Color Control, Window Covering, Thermostat, Fan Control or Door Lock *client*), which can be targets (the matching *server* cluster), and which cannot bind — Generic Switch devices only send button events; use `she.matter.sub` for those.

**Response (HTTP 200):** `{ "sources": [ { "nodeId", "nodeName", "online", "endpointId", "name", "deviceTypes", "deviceTypeName", "clusters": [ { "name": "onOff", "id": 6, "label": "on/off" } ] } ], "targets": [ … ], "notBindable": [ { …, "reason": "…" } ] }`

### POST /she/matter/bindings

Create a binding. she reads the target's Access Control list fresh, adds an *Operate* grant for the source node on the bound clusters of that endpoint (never *Administer*), refuses to write a list that lost she's own Administer entry, writes it and reads it back; then appends the entries to the source's Binding list and reads that back. A failed binding write rolls the grant back. Both devices must be online and in she's fabric.

**Request body:**

```json
{ "source": { "nodeId": "2", "endpointId": 1 }, "target": { "nodeId": "4", "endpointId": 1 }, "clusters": ["onOff", "levelControl"] }
```

Clusters are named (`onOff`, `levelControl`, `colorControl`, `windowCovering`, `thermostat`, `fanControl`, `doorLock`) or numeric IDs.

**Response (HTTP 201):** `{ "ok": true, "clusters": [6, 8], "aclChanged": true, "bindingsAdded": [6, 8] }`

**Errors:** `400` bad body · `404` unknown node · `409` a device offline, different fabrics, same endpoint, or the device's access-control limits reached · `500` the device refused a write (the message says which).

### DELETE /she/matter/bindings

Remove a binding (same body as `POST`). The entries leave the source's Binding list; the target's grant is revoked for the clusters no other binding of that source still needs. An offline target keeps its grant until the binding is removed again (`warning` says so).

**Response (HTTP 200):** `{ "ok": true, "clusters": [6], "bindingsRemoved": [6], "aclRevoked": true, "warning": null }`

---

## Git — `/she/git`

The scripts directory's git repository, when it is one (every route answers **404** `{ "error": "Not a git repository" }`
otherwise). File paths are relative to the scripts directory.

| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/she/git/status` | — | `{ branch, changes: [{ status, file }], ahead, behind }` |
| GET | `/she/git/remotes` | — | `[{ name, fetch, push }]` |
| POST | `/she/git/commit` | `{ path?, files?, message, ai? }` | stage and commit, see below |
| POST | `/she/git/commit-message` | `{ path?, files? }` | the AI's commit message for the staged diff, see below |
| POST | `/she/git/push` | `{ remote? }` (default `origin`) | `{ ok, stdout, stderr }` |
| GET | `/she/git/log` | `?path=<file>&limit=<n>` | `[{ hash, subject, author, date }]` |
| GET | `/she/git/show` | `?hash=<hash>&path=<file>` | `{ content, binary }` — the file at that commit, renames followed |
| GET | `/she/git/diff` | `?path=<file>` | `{ path, head, work, added, deleted, binary, tooLarge }` — the file's text in HEAD and in the working tree, for a diff before the commit. `added`: not in HEAD (`head` is null); `deleted`: not in the working tree (`work` is null). A binary file or one over 512 KB sends neither side; a symlink is shown as its target. **404** when neither has the file |

### POST /she/git/commit

Stages `path` (one file), `files` (several) or — with neither — the whole scripts directory, and commits. A deleted
file is staged as its removal.

**Request body:**

```json
{ "files": ["lights.js"], "message": "update lights.js", "ai": true }
```

With `"ai": true` the configured [AI assistant](ai.md) writes the message from the staged diff — best effort with an
eight second timeout; `message` is the fallback and is used as it is when no AI is configured, the model fails or is
late. The commit never fails because of the AI.

**Response (HTTP 200):** `{ "ok": true, "message": "Add a five second off timer to the hallway light", "source": "ai" }` —
`source` is `"ai"` or `"default"`.

### POST /she/git/commit-message

Stages the given files like `/commit` does and asks the configured AI for a commit message for the staged diff.
Nothing is committed. The model sees the diff only, truncated to about 12 000 characters; the answer is capped.

**Request body:** `{ "files": ["lights.js"] }` (or `path`, or `{}` for everything uncommitted)

**Response (HTTP 200):**

```json
{ "message": "Add a five second off timer to the hallway light", "source": "ai", "model": "claude-opus-5-5", "truncated": false }
```

**503** `{ "error": "No AI provider configured", "code": "ai_not_configured", "fallback": "update lights.js (2026-11-08 17:29)" }`
when no provider is configured — the UI disables its *Generate with AI* buttons then. **502** `{ "error", "code", "fallback" }`
when the model fails (`ai_error`), returns nothing (`ai_empty`) or does not answer within twenty seconds (`ai_timeout`);
`fallback` is the default message, the changed files and the date and time.

The daemon's own commits after a rename or delete in `auto` mode are announced to WebSocket clients as
`{ "type": "git:changed" }`. The config keys (`gitCommitMode`, `gitCommitAi`, `gitCommitAiProvider`, `gitCommitAiModel`, `gitAutoPush`) are described in
[getting-started.md](getting-started.md#commits-of-script-changes).

---

## Config — `/she/config`

### GET /she/config

Returns the currently active config file as JSON. Returns `{}` if no config file exists yet.

**Response (HTTP 200):**

```json
{
  "url": "mqtt://192.168.1.10",
  "dir": "/opt/scripts",
  "name": "logic",
  "port": 8080
}
```

### PUT /she/config

Writes a new config file. All CLI option keys are accepted (camelCase).

**Request body (JSON):**

```json
{
  "url": "mqtt://192.168.1.10",
  "dir": "/opt/scripts",
  "verbosity": "debug",
  "port": 8080,
  "auth": "none"
}
```

**Response (HTTP 200):**

```json
{ "ok": true, "restartRequired": true, "configPath": "/home/user/.she/config.json" }
```

A daemon restart is required for the new config to take effect.

### PATCH /she/config

Writes a single branch of the config and leaves the rest of the file untouched. Pages that
edit one section use this instead of PUT: sending the whole document back would carry the
snapshot the page loaded when it was opened and silently revert what another page saved in
the meantime.

**Request body (JSON):** `{ "path": "broker.ssh", "value": { "host": "192.168.1.10", "user": "she" } }`

`path` is a dotted key path (at most five segments, each `[A-Za-z0-9_-]+`); missing parents
are created. Omitting `value` deletes the key. The response is the same as PUT's.

---

## Daemon — `/she/health`, `/she/status`, `/she/restart`

### GET /she/health

Liveness/readiness probe for Docker `HEALTHCHECK`, nginx upstream checks and monitoring agents. **Public** — it answers in every auth mode without a session, because a probe cannot log in.

**HTTP 200** while the daemon can do its job, **HTTP 503** while it cannot: still starting up (waiting for the retained MQTT state or, when enabled, for the Matter controller), or an MQTT broker is configured but not connected. Never cached.

```json
{ "status": "ok", "uptime": 3812, "started": true, "mqtt": "connected", "scripts": 7, "version": "1.36.1" }
```

| Field | Description |
|-------|-------------|
| `status` | `ok` (200) or `degraded` (503) |
| `uptime` | Seconds since the HTTP server started |
| `started` | Whether scripts have been started (`false` while the startup gates are still closed) |
| `mqtt` | `connected`, `disconnected`, or `disabled` when no broker URL is configured |
| `scripts` | Number of loaded user scripts |
| `safeMode` | Only present, and `true`, in [safe mode](script-engine.md#safe-mode) |
| `version` | Only for authenticated callers — an unauthenticated probe gets no version to fingerprint |

Safe mode answers **200**: it is a state the user has to reach the web UI to get out of, so a probe must not pull the daemon out of an upstream pool while it lasts. Watch the `safeMode` field to alert on it.

```bash
curl -fsS http://localhost:8080/she/health   # exit code 22 when degraded
```

### GET /she/status

Returns a snapshot of runtime counters.

**Response (HTTP 200):**

```json
{ "scripts": 3, "topics": 142 }
```

| Field | Description |
|-------|-------------|
| `scripts` | Number of user scripts currently loaded |
| `topics` | Number of MQTT topics tracked in the state store |
| `safeMode` | `true` when the daemon runs in [safe mode](script-engine.md#safe-mode) — the web UI shows a banner |
| `mqttMsgPerSec`, `cpuPercent`, `eluPercent`, `elMeanMs`, `elMaxMs`, `memMb`, `heapMb` | The daemon's gauges from the latest sample (taken every 10 s, every second while a Runtime page is open — see [`/she/runtime/history`](#get-sheruntimehistory)) |
| `handlers`, `pendingTimers`, `schedules`, `commandsFailed` | Registered handlers, timers pending right now, schedule and sun-event handlers, `she.mqtt.command` failures (timeout, offline) since start |
| `memory` | `process.memoryUsage()` in bytes: `{ rss, heapTotal, heapUsed, external, arrayBuffers }` — `heapUsed` is the figure that shows a leak; the RSS breathes with the garbage collector |
| `resources` | `process.getActiveResourcesInfo()` counted by type: `{ "Timeout": 12, "TCPSocketWrap": 3, … }` |
| `heapLimit`, `cpus` | What the Runtime page measures against: V8's heap size limit in bytes (`v8.getHeapStatistics().heap_size_limit`) and the cores available to the process |
| `mqttConnected` | `true` while the connection to the main broker is up (`false` without a broker configured) |
| `heartbeatThreshold` | The event-loop lag in ms above which the heartbeat names the blocking script; `null` when the heartbeat is not enabled |
| `stats`, `statsTopic`, `statsInterval` | The last [`<name>/maintenance/stats`](services.md#shes-own-topics) sample she published (`null` until the first one), the topic it goes to (`null` without MQTT or with `statsInterval` 0) and the interval in seconds |
| `brokers` | The [additional brokers](brokers.md): `{ name, url, connected, everConnected, since, error, queued, messages, rules, topics, mirror: { in, out } }` each; empty when none is configured |
| `matterEnabled`, `matterNodes`, `matterEndpoints`, `dbEnabled`, `dbDocs`, `dbViews`, `startedAt`, `dataDir`, `user` | What the web UI's header needs |
| `updateChannel` | The update channel in use: `stable` or `beta` (config key `updateChannel`) |
| `latestVersion` | The version the channel offers — newer than the running one and published on npm; absent when there is none. `latestPrerelease: true` marks a pre-release |
| `latestStable` / `latestBeta` | The newest release and the newest pre-release, whatever the channel (when known). For information only: `latestBeta` stays the last pre-release after its stable release is out (`5.0.0-beta.0` next to `5.0.0`), and is then older than `latestStable`. What is offered is `latestVersion` alone — on `beta` the higher of the two by semver precedence, and only when it is newer than the running version |
| `updateSource` | Who named these versions: `github` (the releases) or `npm` (the dist-tags `latest` and `next`, taken when GitHub did not answer); absent when the check found neither |
| `updateError` | Why the last check could not offer anything (GitHub and npm unreachable, a release missing on npm); with `updateSource: "npm"` why GitHub was not the source, which is no failure — `latestVersion` is offered all the same; or, with `updateFailed: true`, why the last `POST /she/update` failed (npm's exit code and its last output lines; the helper too old), until the next attempt |
| `updateFailed` | `true` when `updateError` is a failed update, not a remark of the check |
| `updating` | `true` while `POST /she/update` is installing |
| `docker` | `true` in a Docker container — the daemon does not update itself there |

### POST /she/restart

Sends a graceful shutdown signal. The process exits with code 0 so the process manager (systemd, Docker restart policy, etc.) restarts it automatically.

**Response (HTTP 200):**

```json
{ "ok": true }
```

The connection will drop immediately after the response. The daemon is typically back within a second or two.

### POST /she/check-update

Asks GitHub for the releases of she and answers what the configured channel offers: `stable` — the newest release — or `beta` — the newest release or pre-release, whichever is higher. A version is offered only when it is newer than the running one (never a downgrade) and published on npm. The daemon runs this check at start and every 24 hours by itself.

GitHub's API allows 60 unauthenticated requests an hour per public IP address, shared by every machine behind it. When GitHub refuses (403, 429), fails or cannot be reached, the versions come from npm's dist-tags instead — `latest` is the stable release, `next` the pre-release: the answer then carries `updateSource: "npm"` and `updateError` says why GitHub was not used. A release list GitHub delivered is reused for a minute. Best-effort: when neither GitHub nor npm answers, `latestVersion` is `null` and `updateError` says why.

The same fields are part of `GET /she/status`.

```json
{ "latestVersion": "3.0.0-beta.1", "updateChannel": "beta", "latestPrerelease": true, "latestStable": "2.1.0", "latestBeta": "3.0.0-beta.1", "updateSource": "github" }
```

With GitHub's rate limit used up:

```json
{ "latestVersion": "3.0.0-beta.1", "updateChannel": "beta", "latestPrerelease": true, "latestStable": "2.1.0", "latestBeta": "3.0.0-beta.1", "updateSource": "npm", "updateError": "release list not available: GitHub answered 403 — versions taken from npm's dist-tags instead" }
```

### POST /she/update

Installs the offered version exactly and restarts the daemon once npm has exited 0. The install runs as root through the helper, `she-servicectl she-update <version>` (`via: "helper"`, always — helper v16 and later, see [services.md](services.md)); there is no other way, a host whose helper is older is refused with 409. While npm runs, `GET /she/status` says `updating: true`; when npm fails the daemon keeps running, `updating` goes away and `updateError` carries npm's exit code and last lines. **409** `{ ok: false, error }` when no update is known (run the check first), in a Docker container (updated by pulling a new image), while an update is already running, or when the host needs its helper updated first (*Update helper* on the Services → Hosts tab, or `sudo she --install` once) — that reason is also put into `updateError`. A helper of v17 or later also removes the npm sudoers rule of earlier versions once npm has succeeded ([security.md](security.md#service-management-helper-she-servicectl)); that never changes the result of the update.

```json
{ "ok": true, "version": "3.0.0-beta.2", "via": "helper" }
```

---

## Secrets — `/she/secrets`

Store for values scripts read with `she.secrets` ([sandbox-api.md](sandbox-api.md#shesecrets)). Fields are **secret** (write-only: names and change times come back, the value never does — there is no GET for it, by design) or **plain** (a user name, a host: listed in clear). The kind is chosen when a field is created; marking a plain field secret is one-way.

| Method | Path | Body | Description |
|---|---|---|---|
| GET | `/she/secrets` | | `{ status: "empty" \| "ok" \| "locked" \| "error", error, keySource: "env" \| "file" \| null, file, keyFile, groups: [{ name, changed, fields: [{ name, changed, secret, value? }] }] }` — `value` only for plain fields |
| PUT | `/she/secrets/:group/:field` | `{ value, secret? }` | create or replace; `secret` (default `true`) sets the kind of a *new* field and can only raise an existing one; names `[A-Za-z0-9_.-]{1,64}`, value a non-empty string up to 64 KB (400 `INVALID_NAME` / `INVALID_VALUE`); 409 `LOCKED` when the key is missing |
| POST | `/she/secrets/:group/:field/secret` | | mark a plain field secret — one-way (404 when absent) |
| DELETE | `/she/secrets/:group` · `/she/secrets/:group/:field` | | remove a group or one field (404 when absent) |

## Services — `/she/services`

Management of xyz2mqtt adapter instances (see [services.md](services.md)). Available whether or not `services.enabled` is set; the flag only controls the page. Host routes go through the `she-servicectl` helper — locally via `sudo`, on remote hosts via `ssh` — and answer **503** `{ code: "HELPER_MISSING" }` when it is not installed, **403** `{ code: "SUDO_DENIED" }` when sudoers does not allow it, **400** `{ code: "HELPER_FAILED" }` when the helper rejected the arguments, **502** `{ code: "SSH_FAILED" }` when the SSH connection fails. Instance names are `[A-Za-z0-9_.-]+`, adapter names lower-case npm names.

### GET /she/services/instances

Inventory derived from the retained `<name>/info` and `<name>/connected` topics, one entry per instance, sorted by name; `legacy` rows have only a `connected` topic. `latestVersion`/`updateAvailable` come from the npm registry (cached 24 h, `null` when unknown).

```json
{
  "enabled": true, "coreCount": 1, "legacyCount": 0,
  "instances": [ { "instance": "cul", "legacy": false, "adapter": "cul2mqtt", "version": "1.1.1", "spec": "2.0", "host": "zigbee", "node": "v22.12.0", "pid": 1234, "started": 1700000000000, "uptime": 5400000, "maintenance": true, "connected": 2, "connectedTs": 1700000000000, "connectedLc": 1700000000000, "infoTs": 1700000000000, "statusTopics": 12, "info": { "…": "…" }, "latestVersion": "1.2.0", "updateAvailable": true } ]
}
```

### POST /she/services/instances/:name/restart · POST /she/services/instances/:name/loglevel

Publish to `<name>/maintenance/set/restart` / `…/loglevel` (body `{ "level": "error" | "warn" | "info" | "debug" }`). **409** for legacy instances and instances running with `--no-maintenance`, **404** unknown instance, **503** without MQTT.

### POST /she/services/instances/:name/login

Asks an adapter with a vendor login for a new login link (publishes to `<name>/set/bridge/login`). The state of the login is the field `auth` of the instance: `{ "state": "ok" | "pending" | "required", "url", "code", "expires", "error" }` from the retained `<name>/status/bridge/auth`, `null` for an adapter without a login or one that is not running. **409** when `auth` is `null`, **404** unknown instance, **503** without MQTT.

### GET /she/services/instances/:name/retained · DELETE /she/services/instances/:name/retained

What a wipe would clear — `{ "own": ["cul/connected", "cul/info", "cul/status/…"], "discovery": ["homeassistant/device/cul2mqtt_cul/config"] }` — and the wipe itself (empty retained publishes; body `{ "discovery": false }` keeps the HA announcements; `haPrefix` selects a non-default discovery prefix). **409** while the instance is connected.

### GET /she/services/hosts

Every configured host (`services.hosts`, default the she host as `local`) with the helper's `list`: `{ "hosts": [ { "name": "local", "local": true, "ok": true, "hostname": "zigbee", "helper": 1, "helperOutdated": false, "node": "v22.12.0", "brokerEnv": true, "adapters": [ { "name": "cul2mqtt", "version": "1.1.1", "origin": "registry" | "manual", "path": "/usr/local/lib/node_modules/cul2mqtt", "node": "/usr/bin/node" } ], "instances": [ { "adapter": "cul2mqtt", "instance": "cul", "active": "active", "sub": "running", "unitFile": "enabled", "since": "…", "restarts": 0 } ] } ] }`; unreachable hosts carry `ok: false, code, error`. instances carry `pid`, `memory` (systemd MemoryCurrent) and `cpuNs` (CPUUsageNSec) from helper v10, plus `cpu` — the share of one core between this and the previous listing (`null` on the first). `legacy` lists pre-core single-instance units (`{ adapter, unit, active, sub, unitFile, since, restarts, envFile }`); the unit, logs and env routes accept `-` as `:instance` for them. Adapters carry `latestVersion` / `updateAvailable` (npm registry, cached 24 h) and `unit: false` when the package is installed with npm but has no template unit — no instance — yet. A remote entry without `name` is addressed by its ssh host. Cached for a minute; `?refresh=1` asks every host again.

### Host routes

| Method | Path | Body / query | Result |
| --- | --- | --- | --- |
| GET | `/she/services/hosts/:host/adapters/:adapter/schema` | `?refresh=1` | `{ schema, secrets, envPrefix, sheBroker, dynsec: { available } }` — the adapter's `--config-schema` (cached 10 min), the env variable names to mask, she's broker settings as the host would need them (`{ url, username, hasPassword }`), whether dynsec identities can be created |
| POST | `/she/services/hosts/:host/adapters/:adapter/discover` | `{ timeout?: 1-120, address?: "10.0.1.5" \| "10.0.1.0/24" \| [...], needs?: { option: value } }` | scan for devices with the adapter's own `--discover --discover-json` **on that host** (helper v11; `needs` v12) — see [below](#device-discovery); **400** `{ code: "NO_DISCOVERY" }` unless the schema marks a property with `x-discover`, **400** `{ code: "DISCOVERY_NEEDS", needs: [...] }` when a `cloud` scan is missing the options it signs in with |
| POST | `/she/services/hosts/:host/adapters/:adapter/install` | `{ instance, env: { "<ADAPTER>_X": "…" }, brokerMode?, acl? }` | `<adapter> --install --name <instance>` with the options as environment; `brokerMode` `own` (default) \| `she` (she's broker URL/username/password + `SHE_USE_BROKER=1`) \| `dynsec` (creates client + role `svc-<instance>`, default or given `acl`, writes the credentials + `SHE_DYNSEC_CLIENT`); `{ ok, output }` |
| POST | `/she/services/hosts/:host/adapters/:adapter/update` | `{ force? }` | `npm install -g <adapter>@latest`, then restarts the adapter's active instances; **409** `{ code: "MANUAL_DEPLOY" }` for manually deployed adapters unless `force` |
| POST | `/she/services/hosts/:host/adapters/:adapter/uninstall` | | every instance of the adapter (`--uninstall` + dynsec identity), then `npm uninstall -g`, the template unit, `/etc/<adapter>`, `/var/lib/<adapter>`; `{ ok, removedInstances, output }`; **409** `LEGACY` while a pre-core `<adapter>.service` exists |
| POST | `/she/services/hosts/:host/units/:adapter/:instance/:action` | action `start|stop|restart|enable|disable` | `systemctl <action> <adapter>@<instance>` |
| DELETE | `/she/services/hosts/:host/units/:adapter/:instance` | | `<adapter> --uninstall --name <instance>`; a dynsec identity the instance had is deleted too (`dynsecRemoved`). **400** for the legacy sentinel |
| POST | `/she/services/hosts/:host/units/:adapter/-/migrate` | `{ name }` | legacy `<adapter>.service` → `<adapter>@<name>` (the adapter's own `--install` with the old env, old unit disabled and kept as `.migrated`) |
| GET | `/she/services/hosts/:host/units/:adapter/:instance/logs` | `?n=200` | `{ entries: [ { ts, level, msg, pid } ] }` from `journalctl -o json` |
| POST / DELETE | `/she/services/hosts/:host/units/:adapter/:instance/logs/follow` | | start/renew (expires after 10 min without renewal) / stop a journal follower; lines arrive on the WebSocket as `serviceLog` |
| GET | `/she/services/hosts/:host/units/:adapter/:instance/env` | | `{ env, secrets, schema, envPrefix, brokerMode, sheBroker, dynsec: { available, client, acl } }` — the env file with secrets masked as `***`, the current broker credentials mode and what a dynsec identity would look like |
| PUT | `/she/services/hosts/:host/units/:adapter/:instance/env` | `{ env, restart?, brokerMode?, acl?, rotate? }` | writes the env file (`***` keeps the stored secret, empty removes a variable). `brokerMode` (default: the stored one): `own` leaves the values; `she` overwrites the prefixed MQTT URL/username/password with she's; `dynsec` creates the identity on first use (or when `rotate`), else keeps it — leaving `dynsec` deletes client and role. **400** when dynsec is not available. Optional restart |
| GET / PUT | `/she/services/hosts/:host/broker-env` | `{ env }` | `/etc/mqtt-interfaces/broker.env` (core convention, not used by the UI), same masking rules |
| GET | `/she/services/hosts/:host/units/:adapter/:instance/files` | | `{ options: [{ key, envName, path, managed, editable, declared, format, example, schema, describe, exists }], files: [{ path, kind, size, mtime, format, editable }], dirs }` — file options (`x-file` or guessed) and the listing of `/etc/<adapter>/` + `/var/lib/<adapter>/<instance>/` |
| GET / PUT | `/she/services/hosts/:host/units/:adapter/:instance/file` | `?path=` · `{ path, content, restart? }` | read / write a file inside those two directories (**400** elsewhere, for `..`, or for the env file); write keeps a `.bak`; max 2 MB |
| POST | `/she/services/hosts/:host/units/:adapter/:instance/file/create` | `{ option, path? }` | create the option's file (from the adapter's example when it ships one, else empty) at `path` or `/etc/<adapter>/<instance>.<option>.<ext>`, and set the option to it |


#### Device discovery

`POST /she/services/hosts/:host/adapters/:adapter/discover` runs the scan where the devices are: broadcast, multicast, ARP and `/dev/serial` only reach the network and the usb bus of the machine running it, which is the adapter's host, not necessarily she's. The adapter owns the protocols (mqtt-interfaces-core 0.9 discovery hints); she shapes the answer.

```json
{
  "property": "address",
  "envName": "WIIM2MQTT_ADDRESS",
  "kinds": ["network"],
  "devices": [
    {
      "value": "kueche.lan",
      "address": "10.0.1.5",
      "fqdn": "kueche.lan",
      "name": "Küche",
      "model": "WiiM Pro Plus",
      "sources": ["ssdp"],
      "services": { "upnp": true },
      "suggestName": "kueche",
      "usedBy": null
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `property` / `envName` | the schema property marked `x-discover` and its environment variable — where `value` belongs |
| `kinds` | `network`, `serial`, `cloud`, or several: what the adapter's hint asks for. `cloud` scans nothing — it lists the devices a vendor account owns, which is the only discovery for hardware that never speaks to the LAN (an EcoFlow inverter talks to EcoFlow and to nobody else), so `value` is a serial number rather than an address and none of the cross-subnet options apply |
| `needs` | option keys the scan signs in with, from `x-discover-needs` on the marked property (core 0.12+). Send them as `needs: { email, password }`; they are options of the instance being created, so the form has them already. They reach the helper on **stdin** as an env file — the same channel `install` uses — and never in argv, where a process list would show them. A `cloud` scan without them is refused before the host is touched (`DISCOVERY_NEEDS`), and only the options the schema itself named are forwarded, under the env names it gave them |
| `value` | the identity of the result and the default to configure: the qualified DNS name when the device has one (it outlives a DHCP lease), the address otherwise; for a serial scan the stable `/dev/serial/by-id/…` path, which survives a replug where `/dev/ttyACM0` may not |
| `address` / `fqdn` / `hostname` | the forms the device answers to; `fqdn` and `hostname` only when they round-trip (reverse the address, resolve the name back, find the address among the answers) as checked on the host that ran the scan. The UI offers them as `IP` / `host` / `FQDN`; the short name resolves through the search list of whoever asks, so it is offered but never preselected |
| `name` | the name the *user* gave the device (UPnP `friendlyName`, Chromecast label); `model`/`type` say what it is |
| `suggestName` | a free instance name derived from `name` (slugged: *"Küche Oben"* → `kueche-oben`), unique against every instance she knows of — an instance name is an MQTT topic prefix — falling back to the schema's `name` default |
| `usedBy` | the instance on that host already configured with this device, matched against every identifier it answers to (by-id path *and* device node, name *and* address) |

Everything a device sent is untrusted: strings are capped and stripped of control characters, service values coerced to booleans, unknown fields dropped, at most 50 devices.
| GET | `/she/services/hosts/:host/adapters/:adapter/asset` | `?path=` | a file shipped in the adapter package (example, JSON schema); relative path, no `..` |
| GET | `/she/services/catalog` | `?refresh=1` | `{ packages: [{ name, version, coreRange, publisher, description, homepage, repository, mqttInterfaces, maintainers, published }], others, publishers, errors, fetchedAt, cached, stale? }` — the trusted publishers' npm packages whose latest version depends on `mqtt-interfaces-core` (registry search + packuments, cached 24 h) — answered from the cache (memory + `<data-dir>/services/catalog.json`) at once; `refreshing: true` = a sweep runs in the background (ask again), `fetchedAt`, `stale` when the last sweep failed; the daemon sweeps once a day. `others` has the same shape: adapters found by the npm keyword `mqtt-interfaces` whose maintainers are not trusted, not installable |
| POST | `/she/services/catalog/trust` | `{ publisher }` | adds the npm user to `services.trustedPublishers` and returns the catalog, in which their adapters are now in `packages`; **404** unless they maintain an adapter in `others` |
| POST | `/she/services/hosts/:host/adapters/:adapter/install-package` | | `npm install -g <adapter>@latest` on the host; **403** `{ code: "NOT_IN_CATALOG" }` for anything that is not a catalog member |
| POST | `/she/services/ssh/test` | `{ host, port?, user?, identityFile? }` | test unsaved host settings: always 200 with `{ ok, helper }` or `{ ok: false, code, error }` |
| POST | `/she/services/setup/token` | `{ origin }` | mint a one-time remote-host bootstrap: `{ token, command, scriptUrl, sha256, expires, user }` (valid 15 min) |
| GET | `/she/services/setup/token/:token` | | `{ status: "pending" \| "fetched" \| "done" \| "expired", host? }` |
| GET | `/she/services/setup.sh?token=…` | **no auth** | the generated POSIX bootstrap script, served once; 410 afterwards |
| POST | `/she/services/setup/done?token=…` | **no auth**, `{ hostname, user }` | callback from the script: adds `{ hostname, ssh: { host: <caller address>, user: "she-services" } }` to `services.hosts` (or updates an existing entry); single use |
| POST | `/she/services/hosts/:host/test` | | always 200: `{ ok: true, helper }` or `{ ok: false, code, error }` |
| GET | `/she/services/node/releases` | `?refresh=1` | what a node update would install: `{ lts, ltsName, latest, fetchedAt, stale }` from nodejs.org's `index.json`, cached 6 h; `stale` = the fetch failed and these are the last known versions (or nulls) |
| POST | `/she/services/hosts/:host/node/update` | `{ channel?: "lts" \| "latest" }` | update Node.js on the host with [tj/n](https://github.com/tj/n) (the pinned `n` script is downloaded and verified when the host does not have it — no npm involved): `{ ok, spec, before, after, installed, installedPath, activePath, mismatch, n, nInstalled, restartRequired }`; `mismatch` = another node still wins on PATH; `stable` is accepted as n's old alias for `lts`; **400** `{ code: "HELPER_OUTDATED" }` below helper v13 |
| POST | `/she/services/hosts/:host/instances/restart-all` | | restart every *running* instance on the host (what a node update needs afterwards): `{ ok, restarted: [{ adapter, instance }], failed: [{ adapter, instance, error }] }` |
| POST | `/she/services/hosts/:host/helper/deploy` | | remote hosts only: scp the shipped helper, try `sudo -n install`; `{ ok, uploaded, installed, sudoers, helper?, code?, instructions?, user }` — `instructions` are the commands an admin runs when sudo refused |
| POST | `/she/services/hosts/:host/helper/remove` | `{ mode: "key" \| "all", force? }` | remove she from the host: `key` = only this she's public key leaves the SSH user's `authorized_keys`; `all` = key, sudoers rule, helper and the `she-services` user (`{ ok: false, code: "OTHER_KEYS" }` while other keys remain, unless `force`); adapters and instances stay. On success the host entry is removed from config.json: `{ ok, mode, output, removedHost }` |
| GET / POST | `/she/services/ssh/pubkey` · `/she/services/ssh/keygen` | | the services SSH identity (`<data-dir>/ssh/services_id_ed25519`): read the public key / generate the keypair |

---

## WebSocket — `ws://host/she/ws`

Connect to the WebSocket endpoint for a live stream of logs, MQTT state changes, and sheDB events.

In `password` mode the WebSocket connection is authenticated via the same session cookie the browser sends automatically. No extra token parameter is needed.

### Messages from server

All messages are JSON.

| `type` | Fields | Description |
|--------|--------|-------------|
| `ping` | — | Keepalive; no reply needed |
| `log` | `level`, `msg`, `ts` | Structured log line from the daemon |
| `mqtt` | `topic`, `val`, `ts` | MQTT topic state changed |
| `db:ids` | `ids` | Full list of sheDB document IDs (sent on connect and on any change) |
| `db:change` | `id`, `doc` | A sheDB document was created, updated, or deleted (`doc` is `null` on delete) |
| `serviceLog` | `host`, `unit`, `level`, `msg`, `ts`, `pid` | Journal line of an adapter instance while a follower is active (`POST …/logs/follow`, see Services) |

### Example

```js
const ws = new WebSocket('ws://localhost:8080/she/ws');
ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'mqtt') console.log(msg.topic, '->', msg.val);
    if (msg.type === 'log')  console.log('[' + msg.level + ']', msg.msg);
    if (msg.type === 'runtime') console.log('handlers of', msg.scripts.length, 'scripts'); // after { type: 'runtime:subscribe' }
};
```

---

## curl examples

```bash
# List scripts
curl http://localhost:8080/she/scripts

# Read a script
curl http://localhost:8080/she/scripts/lights.js

# Write a script
curl -X PUT -H "Content-Type: application/json" \
     -d '{"content":"she.log(\"hello\");"}' \
     http://localhost:8080/she/scripts/hello.js

# Get MQTT state
curl http://localhost:8080/she/mqtt/state

# Publish MQTT message
curl -X POST -H "Content-Type: application/json" \
     -d '{"topic":"home/light/hall","payload":"1","retain":true}' \
     http://localhost:8080/she/mqtt/publish

# List sheDB documents
curl http://localhost:8080/she/db/docs

# Read a document
curl http://localhost:8080/she/db/docs/devices/hall/pir

# List paired Matter devices
curl http://localhost:8080/she/matter/devices

# Read config (no auth / none mode)
curl http://localhost:8080/she/config

# Write config
curl -X PUT -H "Content-Type: application/json" \
     -d '{"url":"mqtt://newbroker","dir":"/opt/scripts"}' \
     http://localhost:8080/she/config

# Login and keep the session cookie
curl -c cookies.txt -X POST -H "Content-Type: application/json" \
     -d '{"password":"my-password"}' \
     http://localhost:8080/she/auth/login

# Use the session cookie for subsequent requests
curl -b cookies.txt http://localhost:8080/she/scripts
```

## Home Assistant state and events

Authenticated read-only endpoints: `GET /she/ha/status` returns
`{ configured, status, eventStatus, eventError }`; `GET /she/ha/state` adds
`{ revision, entities }`. `/she/status.homeAssistant` exposes the integration status;
`homeAssistantConfigured` and `homeAssistantEvents` expose presence and event status.
Clients opt in with `{ type: 'ha:subscribe' }` and stop with `{ type: 'ha:unsubscribe' }`.
Only subscribed clients receive HA messages; subscribing sends an immediate snapshot,
and reconnecting clients must subscribe again. Subscription/reconciliation uses `ha:snapshot`; live updates use
`ha:status`, `ha:entities`, and `ha:event`. No HA journal is stored by the daemon.
`configured` reflects nonempty configuration presence at startup, independently of connection success.
`status` is `disabled | loading | ready | stale`; `eventStatus` also supports `error`.
`eventError` is `subscription_rejected | timeout`, or `null`. Malformed events are dropped
without changing subscription readiness.
Event-subscription failure does not interrupt states/actions; it is retried on the next HA reconnect.

| WebSocket type | Fields | Meaning |
| -------------- | ------ | ------- |
| `ha:snapshot` | REST `/she/ha/state` response fields | Authoritative entity replacement on subscription and HA synchronization; not a journal event. |
| `ha:status` | `configured, status, eventStatus, eventError` | Connection/subscription metadata. |
| `ha:entities` | `configured, revision, ts, changes` | Atomic live batch: `[{ entity_id, current, previous }]`. Missing previous/current states are `null`. |
| `ha:event` | `configured, ts, event` | Automation trigger with the [`subEvent()` payload](home-assistant.md#shehasubeventautomation_triggered-callback). |

Entity records have the [`getState()` shape](home-assistant.md#shehagetstateentityid).
`ts` is daemon receipt time in epoch milliseconds; entity/event timestamps come from HA.
`revision` increases for each snapshot or nonempty live batch and resets on daemon restart.
Reset revision tracking on browser reconnect, ignore older revisions within a socket session,
and fetch a new snapshot after a revision gap. Older REST responses must not overwrite newer
WebSocket state. HA credentials are never included; HA-provided entity/event data is not redacted.

