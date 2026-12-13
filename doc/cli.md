# Command-Line Reference

```
Usage: she [options]
```

## Options

| Short | Long | Default | Description |
|---|---|---|---|
| `-c` | `--config` | auto | Path to JSON config file. Auto-loaded from `~/.she/config/config.json` if present. |
| `-d` | `--dir` | `~/.she` | Root directory for scripts. Scanned recursively for `.js` files. |
| `-p` | `--port` | `8080` | HTTP server port. `0` = OS-assigned random port. |
| | `--url` | — | MQTT broker URL (e.g. `mqtt://localhost`). MQTT is disabled when omitted. |
| | `--name` | `logic` | Instance name — used as MQTT client ID and `connected` topic prefix. |
| | `--verbosity` | `info` | Log level: `error`, `warn`, `info`, `debug`. |
| | `--variable-prefix` | `var` | Topic prefix for the variable system. |
| | `--disable-variables` | `false` | Disable variable feedback loop. Useful when running multiple instances. |
| | `--disable-watch` | `false` | Disable file watching (scripts are not reloaded on change). |
| | `--latitude` | `48.7408` | Latitude for solar-event scheduling (`she.schedule('sunrise', ...)`). |
| | `--longitude` | `9.1778` | Longitude for solar-event scheduling. |
| | `--timezone` | system | IANA time zone for `she.schedule` and `she.time` (e.g. `Europe/Berlin`). Default: the system zone. |
| | `--locale` | `de-DE` | Locale of the names `she.time.format` writes and of `she.time.humanize`'s long form. |
| | `--holidays` | — | Public-holiday region for `she.time.isHoliday()`: `DE`, a German state (`DE-BW`, …) or `AT`. |
| | `--holidays-extra` | — | Additional holidays for `she.time`: `MM-DD` or `YYYY-MM-DD`, each optionally followed by a name (a list in the config file). |
| | `--update-channel` | `stable` | Which GitHub releases the update check offers: `stable` (releases) or `beta` (pre-releases too). Read from the config file at every check, so a change on the Config page needs no restart. |
| | `--auth` | `none` | Authentication mode: `none` (open), `password` (single-user login), `proxy` (trust HTTP header set by nginx/authentik). |
| | `--proxy-header` | `X-Remote-User` | HTTP header carrying the authenticated user in `proxy` mode. |
| | `--bind-address` | `0.0.0.0` | Interface the HTTP server binds to. Use `127.0.0.1` when behind nginx. |
| | `--db-path` | — | Path to sheDB storage file. sheDB is disabled when omitted. |
| | `--db-retain` | `false` | Publish sheDB document changes as retained MQTT messages. |
| | `--ha-prefix` | `homeassistant` | Home Assistant discovery prefix of the entities scripts announce with [`she.mqtt.announce()`](sandbox-api.md#shemqttannounceentity) and of the Matter devices the bridge announces ([Matter](matter.md#announce-the-devices-through-home-assistant-discovery)). |
| | `--matter-storage` | — | Enable the Matter controller. Pass a directory path or `true` (uses `~/.she/matter`). |
| | `--matter-dcl-offline` | `false` | Never contact the CSA Distributed Compliance Ledger. Vendor names then come from the bundled snapshot, product details from the cache only. |
| | `--safe-mode` | `false` | Start without loading any user script — recovery from a script that blocks the event loop. See [safe mode](script-engine.md#safe-mode). |
| | `--safe-mode-auto-detect` | `true` | Enter safe mode automatically when the daemon was killed shortly after start several times in a row (leftover `<data-dir>/.she-running`, counted in `.she-crashes.json`). Disable with `--no-safe-mode-auto-detect`. |
| | `--safe-mode-early-crash` | `300` | Seconds after start within which an unclean end counts as an *early* crash. |
| | `--safe-mode-crash-count` | `3` | How many early crashes in a row put the next start into safe mode. |
| | `--safe-mode-crash-window` | `1800` | Seconds within which those crashes must have happened. |
| | `--script-timeout` | `5000` | Milliseconds a script's synchronous top-level code may run before it is terminated; the other scripts load anyway. `0` = no limit. |
| | `--sentinel-timeout` | `5000` | Milliseconds to wait for the retained-state sentinel after connecting to MQTT before starting scripts anyway. |
| | `--stats-interval` | `60` | Seconds between the retained `<name>/maintenance/stats` publishes — she's own memory, CPU and event-loop figures in the mqtt-smarthome shape (see [services.md](services.md#shes-own-topics)). `0` disables the topic. |
| `-h` | `--help` | — | Show help. |
| | `--version` | — | Print version. |
| | `--secret-set <group>/<field> [--plain]` | — | Store a secret; the value is read from stdin (`printf '%s' 'pw' \| she --secret-set smtp/password`). `--plain` creates a field whose value the UI shows in clear (a user name, a host). See [Secrets](sandbox-api.md#shesecrets). |
| | `--secret-delete <group>[/<field>]` | — | Delete one secret or a whole group. |
| | `--secret-list` | — | List secret names and change times (never values). |

## Optional integrations

The following integrations are activated only when configured:

| Config key | Description |
|---|---|
| `brokers` | Additional MQTT brokers next to the primary `url`: `{ "<name>": { url, username, password, ca, cert, key, mqttVersion, mirror } }`. Scripts reach them with `she.mqtt('<name>')`; `mirror` rules copy topics into the primary and back. See [brokers.md](brokers.md) |
| `homeAssistant` | HA state access and action calls: `{ "url": "http://homeassistant.local:8123", "tokenSecret": "homeassistant/token" }`. Store the token in secrets, edit the config manually, then restart the daemon. See [Home Assistant](home-assistant.md) for configuration and `she.ha`. |
| `influx` | InfluxDB connection config — enables time-series write-through. 2.x: `url`, `token`, `org`, `bucket`. 1.x: `url`, `database`, optional `username`, `password`, `retentionPolicy`, `timeout` (ms, default 10000; version inferred from the keys, or forced with `version: 1`) |
| `elastic` | Elasticsearch connection: `node` (URL) and optional `auth` (`{ apiKey }` or `{ username, password }`; further keys go to the client as they are). Enables `she.elastic.*` and the AI assistant's message tools; she writes nothing to it on its own. Also in the web UI under Config → Elasticsearch |
| `services.enabled` | Shows the Services page — management of xyz2mqtt adapter instances (MQTT inventory, systemd via the `she-servicectl` helper); `services.hosts[]` lists managed hosts, default the she host. See [services.md](services.md) |

## Environment variables

Every option can be provided as an environment variable with the `SHE_` prefix in SCREAMING_SNAKE_CASE — the option name uppercased with `-` replaced by `_`:

```bash
SHE_URL=mqtt://192.168.1.10 SHE_PORT=8081 SHE_VERBOSITY=debug she
```

| Option | Environment variable |
|---|---|
| `--url` | `SHE_URL` |
| `--dir` | `SHE_DIR` |
| `--data-dir` | `SHE_DATA_DIR` |
| `--name` | `SHE_NAME` |
| `--verbosity` | `SHE_VERBOSITY` |
| `--variable-prefix` | `SHE_VARIABLE_PREFIX` |
| `--port` | `SHE_PORT` |
| `--auth` | `SHE_AUTH` |
| `--proxy-header` | `SHE_PROXY_HEADER` |
| `--bind-address` | `SHE_BIND_ADDRESS` |
| `--db-path` | `SHE_DB_PATH` |
| `--db-retain` | `SHE_DB_RETAIN` |
| `--ha-prefix` | `SHE_HA_PREFIX` |
| `--matter-storage` | `SHE_MATTER_STORAGE` |
| `--matter-dcl-offline` | `SHE_MATTER_DCL_OFFLINE` |
| `--disable-variables` | `SHE_DISABLE_VARIABLES` |
| `--disable-watch` | `SHE_DISABLE_WATCH` |
| `--latitude` | `SHE_LATITUDE` |
| `--longitude` | `SHE_LONGITUDE` |
| `--safe-mode` | `SHE_SAFE_MODE` |
| `--safe-mode-auto-detect` | `SHE_SAFE_MODE_AUTO_DETECT` |
| `--safe-mode-early-crash` | `SHE_SAFE_MODE_EARLY_CRASH` |
| `--safe-mode-crash-count` | `SHE_SAFE_MODE_CRASH_COUNT` |
| `--safe-mode-crash-window` | `SHE_SAFE_MODE_CRASH_WINDOW` |
| `--script-timeout` | `SHE_SCRIPT_TIMEOUT` |
| `--sentinel-timeout` | `SHE_SENTINEL_TIMEOUT` |
| `--stats-interval` | `SHE_STATS_INTERVAL` |
| `--config` | `SHE_CONFIG` |

Boolean options take `true` / `false` (`SHE_DISABLE_WATCH=false` really is false — an empty value is not a way to unset an option, use the config file default instead). Nested config keys (`heartbeat.enabled`, `influx.url`) have no environment equivalent; use the config file for those.

One environment variable is **not** an option and never becomes part of the config:

| | |
|---|---|
| `SHE_SECRETS_KEY` | Encryption key for the secrets store — 32 bytes as hex or base64. When set, `~/.she/config/secrets.key` is neither used nor created. See [Secrets](sandbox-api.md#shesecrets). |

## Config file format

The config file is plain JSON. Keys match long option names in camelCase:

```json
{
  "url": "mqtt://192.168.1.10",
  "dir": "/opt/scripts",
  "name": "logic",
  "verbosity": "info",
  "latitude": 52.52,
  "longitude": 13.405,
  "port": 8080,
  "bindAddress": "0.0.0.0",
  "auth": "none",
  "dbPath": "/opt/she/db.json",
  "matterStorage": "/opt/she/matter",
  "brokers": {
    "shed": { "url": "mqtt://192.168.2.10", "mirror": [{ "dir": "in", "from": "tele/#", "to": "shed/tele/#" }] }
  }
}
```

`brokers` holds additional MQTT brokers next to the primary `url` — see [brokers.md](brokers.md).

**Default config path:** `~/.she/config/config.json` (`<data-dir>/config/config.json` with `--data-dir`).

The file is loaded automatically at startup if it exists. It can be read and written at runtime via the **Config** tab in the web UI or via `PUT /she/config` — see [http-api.md](http-api.md).

## Precedence

CLI flags > environment variables > config file > built-in defaults.

## Multiple instances

When running more than one instance against the same broker, give each a unique `--name` and disable the variable feedback loop on all but one instance with `--disable-variables`.
