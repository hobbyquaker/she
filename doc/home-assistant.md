# Home Assistant — state, actions and automation events

`she.ha` reads and follows entities, calls Home Assistant services/actions and follows automation triggers. One daemon-owned WebSocket, one unfiltered `subscribe_entities` subscription and one targeted `subscribe_events` subscription for `automation_triggered` serve every script and the frontend. she never subscribes to the whole event bus. HA's permissions determine what the token can read and control. MQTT and sheDB are not required.

This is separate from [`she.home`](home-model.md), which uses MQTT discovery. It does not import entities into the home model, create virtual entities, offer `setState`, or persist the HA cache.

## Configuration

### In the settings

**Settings → Home Assistant** connects she without editing files and without a restart:

1. **Find the instance.** Home Assistant announces itself on the network over mDNS/zeroconf
   (`_home-assistant._tcp`); the page lists what answers, with its name and version. Where multicast does
   not reach she (a container on a bridge network), `homeassistant.local:8123`, `homeassistant:8123` and
   `localhost:8123` are tried. You can always type the URL.
2. **Connect with the Home Assistant login.** A window opens Home Assistant's own login page. After you log
   in, she creates a long-lived access token for itself, named `she @ <host> (<date>)`, stores it encrypted
   in **Secrets** as `homeassistant/token`, writes the `homeAssistant` block and connects. The login's
   short-lived session is revoked again, so your HA profile lists only that one token. Pairing again
   replaces it.
3. **Or paste a token.** A long-lived access token from your HA profile (Security → Long-lived access
   tokens) works too; it is checked against the instance before it is stored.

The token belongs to the user who logged in: what that user may read and control in Home Assistant, scripts
may. The section shows the connection status, the instance and the user, can switch the connection off and on
(`"enabled": false` in the block, URL and token kept), and disconnects — optionally deleting the token from
Secrets and, when she created it, from Home Assistant.

The login uses Home Assistant's OAuth flow with the address of the she web UI as client id; nothing has to be
registered in Home Assistant. Both the browser and the she daemon must reach the URL you choose. Secrets must
be unlocked to store the token.

### By hand

The settings page writes the same configuration you can write yourself.

#### Access token

Create a long-lived access token in your Home Assistant user profile. In she's **Secrets** tab, store it in the group `homeassistant`, in a field named `token`. Keep the field marked **secret**, not plain.

The resulting reference is `homeassistant/token`. The token itself does not belong in the configuration or in a script. See [Secrets](sandbox-api.md#shesecrets) if you prefer to manage it through the CLI.

#### Connection

Add `homeAssistant` to your existing daemon configuration:

```json
{
    "homeAssistant": {
        "url": "http://homeassistant.local:8123",
        "tokenSecret": "homeassistant/token"
    }
}
```

| Key           | Value                                                                                   |
| ------------- | --------------------------------------------------------------------------------------- |
| `url`         | Your Home Assistant base URL. Prefer HTTPS when available.                               |
| `tokenSecret` | The `group/field` reference of the token stored in **Secrets**.                          |
| `enabled`     | Optional; `false` keeps the block but does not connect.                                  |
| `tokenName`, `pairedAt` | Written by the settings page: the name of the token she created, and when.      |

The default configuration file is `~/.she/config/config.json`. With `--data-dir`, it is `<data-dir>/config/config.json`; `--config` can select another file.

A block written by hand takes effect at the next daemon start. The token is read when the connection starts:
if Secrets is locked then, unlock it and restart the daemon (or pair again from the settings).

## Status and synchronization

The web UI's **HA** tab appears when HA configuration is present, even if it is invalid
or the connection is offline. An empty `homeAssistant: {}` block is treated as not configured.
The page shows browser/daemon connectivity, HA state readiness and the targeted
automation event subscription separately. Cached entities remain visible during
disconnection or reconciliation, explicitly marked stale rather than live.

Search by entity ID or friendly name (case-insensitive; multiple words narrow the results).
Expand an entity to inspect its attributes, context and original HA timestamps. **Refresh**
reloads the snapshot; normal additions, changes and deletions arrive live. Browser
reconnection replaces the entity list authoritatively, including entities removed while
offline.

The **Live journal** below the entities shows real entity additions, updates and removals,
plus automation triggers. Expand an entry for old/new records, attribute changes or the
automation payload and HA trigger time. Row times are daemon receipt times, displayed
in your browser's local time; newest entries are first.

Filter the journal independently by entity/automation ID or name and by event type.
It keeps the latest **1,000 entries**, showing at most **200 matching entries**. Drag
the divider to resize it (or focus the divider and use arrow keys, Home or End),
collapse it, or use **Clear** to empty it. Collapsing does not pause collection.

Collection runs only while the HA tab is open; leaving it unsubscribes that browser
from HA updates. Existing entries stay in that browser page's memory: a reload or logout clears them.
Returning to HA replaces the entity snapshot without replaying missed journal events.
Reconnection preserves the entries already seen but cannot recover missed events.
Initial snapshots, manual refreshes and reconnection reconciliation never create
journal entries; the daemon stores no HA journal.

`she.ha.status()` returns the integration status, also available as `/she/status.homeAssistant`:

| Status     | Meaning                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled` | No `homeAssistant` configuration, including an empty JSON block `{}`.                                                                                         |
| `loading`  | Connection started; waiting for the first complete snapshot.                                                                                                  |
| `ready`    | Connected and the subscription snapshot has been applied, even if it is empty.                                                                                |
| `stale`    | Connection/authentication failure, reconnection, invalid configuration, or an unavailable token secret (missing, locked, invalid reference, or marked plain). |

HA never gates daemon startup. Connection failures retry with exponential delays capped at 30 seconds; configuration/secret problems require correction and restart. During reconnection the previous cache remains readable but **stale**, until the new snapshot arrives. A daemon restart starts with an empty cache.

- The **first snapshot is silent**, including an empty one: its initial entities do not trigger callbacks.
- Later additions and changes do notify subscribers. Partial updates preserve untouched fields and remove attributes explicitly deleted by HA.
- Each reconnect snapshot is authoritative: missing entities are removed. Only records that differ from the cache notify, comparing state, attributes, context **and timestamps**.
- The entire cache is reconciled, and status is `ready`, before those callbacks run; reads of other entities already see the new snapshot.
- Subscriptions do not replay the current value when registered, even after `ready`. They are not status-change notifications. Read explicitly when you need the current state; first hydration alone will not call your callback.
- SIGINT/SIGTERM stop the connection and cancel its timers.

## Script API

### `she.ha.getState(entityId)`

Synchronous: returns an independent deep copy, or `undefined` if the entity is unknown, deleted, not yet hydrated, or the integration is disabled. A stale record can still be returned: check `status()` separately.

The record has this shape, **not** MQTT's `{ val, ts, lc }` wrapper:

```json
{
    "entity_id": "light.desk",
    "state": "on",
    "attributes": { "brightness": 128, "friendly_name": "Desk" },
    "last_changed": "2026-12-05T12:00:00.125Z",
    "last_updated": "2026-12-05T12:00:05.250Z",
    "context": { "id": "example-context", "parent_id": null, "user_id": null }
}
```

`state` is an HA string; `"unknown"` and `"unavailable"` are entity states, not `undefined` or an integration status. Attributes are HA-provided values. Context IDs are strings or `null`.

Both timestamps come from HA, represented as UTC ISO strings with millisecond precision. `last_changed` tracks the state string; `last_updated` also advances for attribute changes. On a full state, an omitted update time inherits the change time; a new change time also sets the update time. Partial updates otherwise preserve omitted timestamps. Internally, the shared StateStore uses `ha::<entity_id>` keys with `val` holding this record and `ts`/`lc` holding those HA update/change times as epoch milliseconds, not local receipt times. These entries are not persisted or exported as MQTT state.

```js
const status = she.ha.status();
const light = she.ha.getState('light.desk');

if (status !== 'ready') {
    she.warn('HA state is not current:', status);
} else if (light === undefined) {
    she.info('light.desk is not known to HA');
} else {
    she.info('Desk:', light.state, 'brightness:', light.attributes.brightness);
}
```

### `she.ha.sub(entityId, callback)`

Follows one exact entity ID, including one not yet known. Calls `callback(current, previous)` with independent deep copies for each subscriber. An addition has `previous === undefined`; deletion delivers `(undefined, previous)`. Mutating returned records, nested attributes, or callback arguments affects neither HA, the cache, nor another subscriber.

```js
const follow = she.ha.sub('light.desk', (current, previous) => {
    if (current === undefined) {
        she.info('Desk entity removed; previous state:', previous?.state);

        return;
    }

    // Attribute-only changes also arrive while state stays "on".
    she.info('Desk:', current.state, 'brightness:', current.attributes.brightness);
});
```

The first snapshot does not invoke this callback. The read example above reports only the cache at that moment; if it runs during `loading`, read again after synchronization when you need an initial value.

The handle exposes only `cancel()`. To stop following manually:

```js
follow.cancel();
follow.cancel(); // Safe to call more than once.
```

Callbacks run in the script's domain. Saving/reloading, stopping, or deleting a script cancels its subscriptions automatically. Manual cancellation also removes its unload hook. Other scripts keep their subscriptions and the shared HA connection. When disabled, `sub()` returns an inert cancellable handle without calling the callback, and `getState()` returns `undefined`.

### `she.ha.subEvent('automation_triggered', callback)`

Follows **live automation triggers**, not entity changes. Only the exact string `automation_triggered` is supported; any other event type or a non-function callback throws `TypeError`, even when HA is disabled.

```js
const triggers = she.ha.subEvent('automation_triggered', (event) => {
    she.info(event.data.entity_id, event.data.name, event.time_fired);
});
// Optional; script unload also cancels it automatically.
triggers.cancel();
```

The callback receives a fresh independent deep copy:

```json
{
    "event_type": "automation_triggered",
    "data": { "entity_id": "automation.evening", "name": "Evening" },
    "origin": "LOCAL",
    "time_fired": "2026-12-12T12:00:00.123Z",
    "context": { "id": "trigger-context", "parent_id": null, "user_id": null }
}
```

`data` is HA's object, including integration-specific fields; `time_fired` is HA's original timestamp, not receipt time. Top-level fields are limited to the five shown above.

Each received valid event is delivered once to each active subscription; duplicate frames from HA are not deduplicated. There is no initial replay, reconnect replay, queue, persistence or delivery guarantee during a disconnect. A trigger does not confirm that an automation completed successfully. Scripts registered while disconnected start receiving future events once the subscription is restored.

The handle exposes idempotent `cancel()`. Unload cancels only that script's listeners, not other scripts or the UI. Callbacks run in the script domain, like `sub()`. Cancellation during dispatch suppresses listeners not yet called; no new subscriptions or callbacks are accepted from an unloaded script. Disabled or stopped integrations return inert handles.

Event subscription failures are independent of `she.ha.status()`: states/actions can remain `ready` while events are unavailable. See the [HTTP API](http-api.md#home-assistant-state-and-events) for the separate event subscription status.
Malformed automation events are dropped with a credential-safe warning; later valid events continue to be delivered.

### `she.ha.callService(domain, service, { target, data })`

Calls an HA action over the existing WebSocket connection and returns a Promise of **HA's result**, normally `{ context: { id, parent_id, user_id } }`. Success means HA processed the call, **not that the physical device confirmed the requested state**.

`domain` and `service` are non-empty names containing lowercase letters, digits or underscores, such as `'light'` and `'turn_on'`. The options object can be omitted. Its optional `target` object selects entities, devices or areas using HA's target fields; its optional `data` object contains action parameters (sent as HA's `service_data`). Values must be JSON-serializable. she checks basic argument shape once; HA validates action-specific parameters.

For example, turn on a lamp and set a thermostat each evening. Replace the entity IDs and schedule with your own:

```js
she.schedule('0 18 * * *', async () => {
    try {
        const result = await she.ha.callService('light', 'turn_on', {
            target: { entity_id: 'light.desk' },
            data: { brightness: 128 },
        });
        she.info('HA processed lamp action; context:', result.context);

        await she.ha.callService('climate', 'set_temperature', {
            target: { entity_id: 'climate.living_room' },
            data: { temperature: 21 },
        });
    } catch (error) {
        she.warn('HA action failed:', error.code, error.message);
        // Check the outcome before deciding whether another call is safe.
    }
});
```

Action success does not optimistically write the cache or invoke `sub()` callbacks. Incoming HA state events remain authoritative; they can arrive before or after the action result. Use `getState()` and `sub()` to observe HA's reported state, not the action result as a device acknowledgement.

#### Failures and lifecycle

- Calls require `ready`. While `disabled`, `loading` or `stale`, or after shutdown, they return a rejected Promise without sending or queueing an action. A status check is not a guarantee: still catch the call's rejection.
- Each sent call has its own **10-second response timeout**, independent of heartbeats. There is no public timeout, retry or cancellation-signal option.
- Actions are **never automatically resent**, whether after timeout, disconnection or reconnection. After a sent call times out, disconnects, is cancelled or is stopped, its outcome is **unknown**: HA may already have executed it. Check current state when available and consider the action's effects before retrying; blindly retrying could repeat a toggle, notification or other side effect.
- Saving/reloading, stopping or deleting a script cancels only that script's pending local waits, releasing their timers and unload hooks. It **does not cancel or undo actions in HA**. Other scripts and the shared connection keep working. Async continuations from an unloaded script cannot send new actions.

Failures reject with an `Error` named `HaServiceError` and a safe `error.code`:

| Code                | Meaning                                                                                |
| ------------------- | -------------------------------------------------------------------------------------- |
| `not_ready`         | Client unavailable or not synchronized; action was not sent.                           |
| `invalid_arguments` | Invalid names, option shapes or JSON values; action was not sent.                      |
| `timeout`           | No response within 10 seconds, or HA reported a timeout; outcome unknown.              |
| `disconnected`      | Connection lost or send failed; a sent action's outcome is unknown.                    |
| `cancelled`         | Script unloaded: pending local wait cancelled, or a later call refused before sending. |
| `stopped`           | Client shut down while waiting; outcome unknown.                                       |
| HA codes            | HA rejected the call; check permissions, action name and parameters.                   |

Known HA codes include `unauthorized`, `not_allowed`, `not_found`, `service_validation_error` and `invalid_format`. Unrecognized remote codes become `unknown_error`.

Error messages use local explanations rather than raw remote diagnostics, which could contain credentials. An ignored call does not produce an extra unhandled rejection, but catch failures as above to decide what your automation should do; action failures are not automatically logged individually.

## Security and implementation choice

`she.ha` exposes neither the token nor connection internals. It is **not a security boundary for scripts**: scripts are trusted code with the daemon's privileges and can already read `she.secrets.get('homeassistant/token')`. Protect script editing and the secrets key; see [Security](security.md#secrets).

Use a dedicated HA account with the least privileges needed for the intended reads and actions. A token previously used only for state access may already authorize action calls: enabling this API does not reduce its HA permissions. Use a base URL without embedded credentials, query strings, or fragments; the client rejects these.

The client uses the existing `ws` dependency. Published `home-assistant-js-websocket` **9.9.0** was evaluated using a local WebSocket test server: its public API did not cancel stalled authentication, closing left retry/collection teardown timers pending, and some remote payloads escaped through warnings or unhandled subscription rejections. Those version-specific findings motivated the small custom client; reconsider the official library when those lifecycle and diagnostic guarantees are available. Current validation uses simulated HA servers, not a live installation.
