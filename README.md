# she - smart home engine

Your home, your rules - written in plain JavaScript.

**she** is a Node.js daemon that loads your `.js` scripts into a sandboxed VM and wires them up to MQTT, Matter, and everything else your smart home throws at them. No cloud, no lock-in, no YAML sprawl, no opinionated bloated schemata. Just scripts that do exactly what you (if you want: with the help of the integrated AI assistant) tell them.

- **Scripts** — Monaco-based script editor with dockable panels (files, log, the script's live handlers and timers, AI chat), autocompletion, git integration with an optional AI-written commit message, hot-reload without process restart
- **AI assistant** — writes and changes scripts with an inline diff, uses tools to read your topics, scripts, timers, Matter devices and Home Assistant entities, and shows each conversation's tokens, cost and context fill; Anthropic, OpenAI-compatible providers or a local Ollama
- **MQTT** — subscribe, publish, react to state changes with wildcards, conditions and delays; combiners (`and`, `or`, `min`, `max`, `timer`, `link`); `she.mqtt.command` waits until the device's status confirms a command, with retries
- **Multiple brokers** — one primary broker plus additional ones for scripts (`she.mqtt('<name>')`), with mirror rules between them
- **Home Assistant** — a direct connection over Home Assistant's WebSocket API, set up in the settings: instances found on the network, paired through Home Assistant's own login (or a pasted token), no restart; scripts read entity states, follow entities and automation triggers and call actions through `she.ha`, with a shared live cache; an HA page lists the entities with a live journal
- **Timing and time** — debounce, throttle, restartable timeouts, retry; cron expressions and solar events (`sunrise`, `sunset`, …); `she.time` for time windows, weekends, public holidays and formatting, correct across daylight-saving changes
- **Matter** — a built-in Matter controller: control devices from scripts, device health, bindings and groups, multi-admin, firmware updates from the CSA ledger, a Matter ↔ MQTT bridge, and Thread network insight
- **sheDB** — lightweight document store with map/reduce views, right in the daemon
- **Home model** — every device announced through Home Assistant MQTT discovery (zigbee2mqtt, ESPHome, Tasmota, Shelly, Z-Wave JS UI, the mqtt-smarthome adapters, Matter devices through she's bridge) in floors, rooms, functions and labels; scripts address rooms and functions (`she.home`), read and command entities in Home Assistant's terms, and get per-room aggregates (light on, window open, temperature, power)
- **Scenes** — stored states of entities that are datapoints themselves: `true` while everything is as stored, recalled by sending only what differs, with deactivate modes, groups and Home Assistant discovery
- **Script HTTP routes** — scripts can register their own REST endpoints under `/api/<scriptName>/`
- **`require()`** — load npm packages from `~/.she/node_modules/` (installed from the Packages page) or relative files inside scripts
- **InfluxDB and Elasticsearch** — query and write time series (`she.influx`) and search indices (`she.elastic`) from scripts
- **Secrets** — encrypted store for the passwords and tokens scripts need (`she.secrets.get('smtp/password')`), write-only from the UI, redacted in logs
- **Runtime insight** — a Runtime page with memory, CPU, event loop and MQTT figures over the last day and every handler, timer and schedule with its timings; she publishes its own metrics on `<name>/maintenance/stats`
- **Services** — optional management of the `xyz2mqtt` adapter instances of your home ([mqtt-smarthome](https://github.com/mqtt-smarthome/mqtt-smarthome) convention): inventory, restart and log level over MQTT, systemd control, journal logs, config forms generated from the adapter's `--config-schema`, install/uninstall/update on the she host
- **Broker management** — optional Mosquitto management: dynamic user/ACL management via the dynsec plugin (`she.broker.*` script API), listener and TLS configuration, TLS certificate management (server cert self-signed / CSR / import, trusted CA store), bridges to other brokers with a live preview and rollback, SSH-based remote file deployment
- **Web UI** — script editor, Runtime page, MQTT browser, Matter device manager, Home Assistant entities, sheDB frontend, package manager, secrets, log viewer, broker manager, services manager; optional login (password or reverse proxy)
- **Updates** — stable or beta channel, one-click update from the web UI; also as a Docker image

## Documentation

### Getting started
- [Getting started](doc/getting-started.md) — install, first script, systemd service, Docker
- [Concepts](doc/concept.md) — zero-boilerplate scripting, MQTT vs. sheDB, broker access control, git integration

### Scripting
- [Script Engine](doc/script-engine.md) — execution model, hot-reload, module system, ESM limitations
- [Sandbox API](doc/sandbox-api.md) — everything available inside a script (`she.mqtt`, `she.schedule`, `she.db`, …)
- [Examples](doc/examples.md) — real-world script patterns
- [Matter](doc/matter.md) — enabling the controller, pairing devices, Thread, `she.matter` in scripts, troubleshooting
- [Home model](doc/home-model.md) — devices and entities from Home Assistant discovery in floors, rooms, functions and labels; `she.home`, standard views, room aggregates
- [Home Assistant](doc/home-assistant.md) — setup and pairing in the settings, token storage, `she.ha` state, subscriptions and action calls
- [Scenes](doc/scenes.md) — stored states of entities that are datapoints themselves: matching, recall, deactivate, groups, topics

### sheDB
- [sheDB overview](doc/db/README.md) — when and why to use the embedded document store
- [Documents](doc/db/documents.md) — CRUD, deep merge, nested property mutations
- [Views](doc/db/views.md) — map/reduce queries
- [View examples](doc/db/view-examples.md)
- [Sandbox API](doc/db/sandbox.md) — `she.db.*` reference

### Operations & integration
- [Security](doc/security.md) — trust model, auth modes, reverse proxy, Mosquitto ACLs, network segmentation
- [Broker management](doc/broker-management.md) — Mosquitto, dynsec, TLS, certificates, SSH deploy
- [Primary and additional brokers](doc/brokers.md) — more than one MQTT broker: `she.mqtt('<name>')`, mirror rules, when a Mosquitto bridge is the better tool
- [AI assistant](doc/ai.md) — providers, tools, prompt profiles
- [Services](doc/services.md) — managing xyz2mqtt adapter instances: MQTT inventory, systemd, config forms, the `she-servicectl` helper
- [HTTP API](doc/http-api.md) — REST API reference
- [CLI](doc/cli.md) — all command-line flags

## Quick look

![The Scripts page: file tree, editor, script log, runtime panel and the AI assistant docked around the code](doc/screenshots/scripts-editor.png)

| | |
| --- | --- |
| ![The AI assistant's proposed change as a diff in the editor](doc/screenshots/ai-script-diff.png) | ![The Runtime page with memory, CPU, event loop, MQTT and script callbacks](doc/screenshots/runtime.png) |

[More screenshots: a walkthrough of every page](doc/screenshots.md)

## Motivation

She is built around a simple idea: home automation should stay understandable, even as it grows. Instead of collecting adapters, bindings, integrations, and configuration layers, you work directly with devices, events, and logic. The result is a system that scales with your home without turning into a project of its own.

At some point every smart home platform starts promising simplicity and ends up teaching you its own ecosystem. She takes a different approach. She's built around devices, messages, and automation logic - not around ever-growing collections of adapters, bindings, and abstractions.

Spend your time automating your home, not maintaining your automation software. Less clicking through configuration screens, fewer plugins talking to plugins, and no need for YAML archaeology when something stops working. Just a straightforward path from devices to automations, built on open standards and designed for people who prefer understanding their system over managing it.

The ideas behind **she** are the result of more than a decade of building smart home software. I started publishing home automation projects on GitHub in 2012 with ccu.io and later initiated the ioBroker project before leaving it in 2014. Shortly after I worked on [mqtt-smarthome](https://github.com/mqtt-smarthome/mqtt-smarthome), contributed to the Node-RED ecosystem and created [mqtt-scripts](https://github.com/hobbyquaker/mqtt-scripts), which has been running my own home automation ever since. Over the years I have continued working professionally in the smart home industry.

Recently, while experimenting with AI Assistance, I started modernizing parts of my existing software stack. What began as a small refactoring exercise quickly evolved into a bigger idea: replacing my twelve-year-old automation engine with a modern successor. The result is **she** - a combination of the proven concepts from mqtt-scripts, the architecture of mqttDB, a built-in Matter controller and a modern web interface with AI assistance. A system that embraces open standards, integrates the growing Matter ecosystem, and remains true to the principles that made mqtt-scripts reliable enough to run a home for more than a decade.

The goal is simple: a smart home that remains understandable years later. No migration-guide marathons, no plugin jungles. Just automation infrastructure that grows with your home instead of growing into a hobby of its own.

##  Trademark and Certification Notices

> [!IMPORTANT]
> This project implements/supports the Matter protocol. Matter™ is a trademark of the Connectivity Standards Alliance.
>
> This project is **not** certified by, endorsed by, supported by, or affiliated with the Connectivity Standards Alliance.

## License

GPL-3.0 © [Sebastian Raff](https://github.com/hobbyquaker)

[license-badge]: https://img.shields.io/badge/License-GPL--3.0-blue.svg?style=flat
[license-url]: LICENSE
