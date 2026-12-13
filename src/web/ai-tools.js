'use strict';

/**
 * AI tool definitions and executor for the she AI assistant.
 *
 * Available tools:
 *   search_mqtt_topics  — fuzzy-search known MQTT topics in the state store
 *   read_script         — read a script file from the scripts directory
 *   get_script_logs     — retrieve recent log entries, optionally filtered by script name
 *   she_fetch           — fetch a URL and return its text content
 */

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const net = require('net');
const readline = require('readline');
const { getLogBuffer } = require('./log-ws');
const mqttWildcard = require('../lib/mqtt-wildcards');
const StateStore = require('../lib/state-store');
const { LOGS_DIR } = require('../lib/storage');
const { resolveInside } = require('../lib/safe-path');
const { unifiedDiff } = require('../lib/text-diff');

// A tool result goes into the conversation and stays there for every later turn (roadmap I21):
// above this many characters it is cut with a note; lists page with offset/limit instead.
const DEFAULT_RESULT_CHARS = 6000;

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

/** Tool definitions in OpenAI function-calling format. */
const TOOL_DEFINITIONS = [
    {
        type: 'function',
        function: {
            name: 'search_mqtt_topics',
            description:
                'Search for MQTT topics currently tracked by the she daemon. ' +
                'Returns matching topic names and their current values. ' +
                'Use this to discover real topic names before writing scripts. ' +
                'For everything about a room (its devices, variables and scripts) call describe_room once instead of several searches. ' +
                'Homematic related topics (under the topic tree hm/) end with STATE for switching actuators and with LEVEL for dimmers.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description:
                            'An MQTT filter with wildcards (+ one level, # the rest: "hm/status/+/LEVEL", "zigbee2mqtt/#") or a case-insensitive substring of the topic name ("bad"). Empty string lists all topics.',
                    },
                    queries: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Several queries in one call (filters or substrings), each answered as with "query"; use this instead of one call per query.',
                    },
                    value: {
                        type: 'string',
                        description: 'Optional filter on the current value: a plain value for equality ("true", "on", "0"), or a comparison ("> 0", ">= 20", "!= off").',
                    },
                    changed_within: {
                        type: 'string',
                        description: 'Optional: only topics whose value changed within this time ("30m", "2h", "1d").',
                    },
                    offset: { type: 'integer', description: 'Skip this many matches (paging; default 0).' },
                    limit: {
                        type: 'integer',
                        description: 'Maximum number of topics to return (1-500, default 50). The result says how many matched in total.',
                    },
                    broker: {
                        type: 'string',
                        description: 'The name of an additional broker (she.mqtt("<name>")) to search instead of the primary broker; omit for the primary.',
                    },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'read_script',
            description:
                'Read a script file from the she scripts directory, with a header of what the daemon knows about it: its subscriptions, what it publishes, its schedules and the scripts wired to it. Use this to review a script before suggesting changes.',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'Script file path relative to the scripts directory, e.g. "lights.js" or "lib/utils.js".',
                    },
                    paths: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Several scripts in one call (up to 10), each with its header; use this instead of one call per file.',
                    },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_script_logs',
            description:
                'Read the daemon log: the log files on disk (every line since the last restarts, rotated at 10 MB) within a time window, or the last lines without one. ' +
                'Filter by script name to diagnose errors or trace what a script has been doing; "from"/"to" take an ISO time or a relative one ("-2h", "-1d").',
            parameters: {
                type: 'object',
                properties: {
                    script_name: {
                        type: 'string',
                        description: 'Filter lines to those mentioning this script name (file name without extension). Empty string: all lines.',
                    },
                    from: { type: 'string', description: 'Start of the time window: ISO 8601 or relative ("-30m", "-2h", "-1d"). Default: the newest lines only.' },
                    to: { type: 'string', description: 'End of the time window: ISO 8601 or relative. Default: now.' },
                    level: { type: 'string', description: 'Minimum level: debug, info, warn or error (default debug).' },
                    limit: {
                        type: 'integer',
                        description: 'Maximum number of log lines to return (1-200, default 50), the newest within the window.',
                    },
                    offset: { type: 'integer', description: 'Skip this many lines from the newest end (paging into older lines; default 0).' },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'she_fetch',
            description:
                'Fetch the content of a URL and return it as plain text. ' +
                'Use this to retrieve documentation, data sheets, or any web resource relevant to the user request. ' +
                'HTML is stripped to plain text automatically.',
            parameters: {
                type: 'object',
                properties: {
                    url: {
                        type: 'string',
                        description: 'The URL to fetch (http or https).',
                    },
                },
                required: ['url'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_mqtt_topic',
            description:
                'Get the current value and timestamps of a specific MQTT topic from the she state store. ' + 'Use this when you need the exact current state of a known topic.',
            parameters: {
                type: 'object',
                properties: {
                    topic: {
                        type: 'string',
                        description: 'The exact MQTT topic path, e.g. "home/livingroom/light/state".',
                    },
                    topics: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Several topics in one call, or one MQTT filter ("var/status/presence/#", up to 20 resolved); use this instead of one call per topic.',
                    },
                    broker: {
                        type: 'string',
                        description: 'The name of an additional broker (she.mqtt("<name>")) whose state store to read; omit for the primary broker.',
                    },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_shedb_docs',
            description: 'List document IDs in the sheDB document store. ' + 'Use this to discover what documents exist before fetching their content.',
            parameters: {
                type: 'object',
                properties: {
                    filter: {
                        type: 'string',
                        description: 'Optional case-insensitive substring to filter IDs. Pass empty string to list all.',
                    },
                    offset: { type: 'integer', description: 'Skip this many matching IDs (paging; default 0).' },
                    limit: { type: 'integer', description: 'Maximum IDs to return (1-500, default 200). The result says how many matched in total.' },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_shedb_doc',
            description: 'Retrieve a specific document from the sheDB document store by its ID. ' + 'Use list_shedb_docs first to discover valid IDs.',
            parameters: {
                type: 'object',
                properties: {
                    id: {
                        type: 'string',
                        description: 'The exact document ID to retrieve.',
                    },
                    path: {
                        type: 'string',
                        description: 'Optional dotted path into the document (e.g. "rooms.bath.lights") to read a part of a large document.',
                    },
                },
                required: ['id'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_matter_devices',
            description:
                'List the paired Matter devices with their endpoints and clusters, and (with_state, default true) the common state attributes per endpoint: OnOff, LevelControl, the measurement clusters. ' +
                'Use get_matter_attribute for any other attribute.',
            parameters: {
                type: 'object',
                properties: {
                    with_state: { type: 'boolean', description: 'Read the state attributes of online devices (default true).' },
                    offset: { type: 'integer', description: 'Skip this many devices (paging; default 0).' },
                    limit: { type: 'integer', description: 'Maximum devices to list (default 50).' },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_matter_attribute',
            description: 'Read one attribute of a Matter device: node (id or name), endpoint (id or name), cluster name and attribute name, as she.matter.get does.',
            parameters: {
                type: 'object',
                properties: {
                    node: { type: 'string', description: 'Node id or device name.' },
                    endpoint: { type: 'string', description: 'Endpoint id or name.' },
                    cluster: { type: 'string', description: 'Cluster name, e.g. "OnOff", "LevelControl", "TemperatureMeasurement".' },
                    attribute: { type: 'string', description: 'Attribute name, e.g. "onOff", "currentLevel", "measuredValue".' },
                },
                required: ['node', 'endpoint', 'cluster', 'attribute'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_matter_device',
            description:
                'One Matter device in full: every endpoint with its clusters and attribute values (what list_matter_devices leaves out), the device types, the CSA ledger vendor/product. Narrow with cluster.',
            parameters: {
                type: 'object',
                properties: {
                    node: { type: 'string', description: 'Node id or device name.' },
                    endpoint: { type: 'string', description: 'Only this endpoint (id or name).' },
                    cluster: { type: 'string', description: 'Only this cluster (camelCase, e.g. "onOff"); then every attribute of it is listed.' },
                },
                required: ['node'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_matter_bindings',
            description:
                'The Matter bindings (a switch controlling a device directly, without she): per source endpoint its targets and clusters, whether she or another controller made it; and which endpoints can be binding sources or targets.',
            parameters: { type: 'object', properties: { node: { type: 'string', description: 'Only bindings of this source or target node (id or name).' } }, required: [] },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_matter_groups',
            description: "she's Matter groups (one multicast command for several devices): members with their state and provisioning status, the derived group state, the key set.",
            parameters: { type: 'object', properties: {}, required: [] },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_matter_fabrics',
            description: 'Which controllers (fabrics — Apple Home, Home Assistant, she, …) a Matter device belongs to, and whether a pairing window is open.',
            parameters: { type: 'object', properties: { node: { type: 'string', description: 'Node id or device name.' } }, required: ['node'] },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_thread_networks',
            description:
                'The Thread networks on the LAN with their border routers (Apple TV, HomePod, OpenThread, the ESP router): vendor, model, Thread version, role, state, addresses, last seen; whether she knows the network credentials.',
            parameters: { type: 'object', properties: {}, required: [] },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_thread_mesh',
            description:
                'The Thread mesh: every Thread device in she\'s fabric with its routing role, RLOC16 and partition, its neighbours with link quality (LQI 3 good, 2 fair, 1 poor) and RSSI, the border routers, Wi-Fi devices by RSSI, bindings. For "why is X offline", "which devices route over Y", "where is the weak link".',
            parameters: {
                type: 'object',
                properties: {
                    node: { type: 'string', description: 'Only this device and its links (id or name).' },
                    refresh: {
                        type: 'boolean',
                        description: 'Re-read the neighbour tables from the devices first (slow — sleepy devices answer late). Default false: the last read.',
                    },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_matter_health',
            description:
                'The health of the Matter devices and the Thread mesh: battery, last seen, offline periods, active alerts (low battery, offline, leader change, partition, border router offline, degraded link), firmware updates the ledger offers.',
            parameters: { type: 'object', properties: { node: { type: 'string', description: 'Only this device (id or name).' } }, required: [] },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_topic_history',
            description:
                'The values of one or several MQTT topics over time from InfluxDB (when she has an Influx integration configured), as compact time series: change points, downsampled when long. Several topics or an MQTT filter ("radar-x/status/#") in one call share the window and the point cap. ' +
                'Use it for every "why", "when", "how often", "since when" question about a topic; search_mqtt_topics only knows the current value.',
            parameters: {
                type: 'object',
                properties: {
                    topic: {
                        type: 'string',
                        description: 'The MQTT topic, e.g. "hm/status/Licht Bad/LEVEL" (the measurement is derived from it; a measurement name is accepted too).',
                    },
                    topics: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                            'Several topics in one call, or one MQTT filter with + or # ("radar-x/status/#", "zigbee2mqtt/tfk_x/+"); up to 20 topics are resolved from the known topics. Use instead of "topic" for a device or a room.',
                    },
                    from: { type: 'string', description: 'Start: ISO 8601 or relative ("-2h", "-1d", "-7d"). Default "-24h".' },
                    to: { type: 'string', description: 'End: ISO 8601 or relative. Default now.' },
                    limit: { type: 'integer', description: 'Maximum points to return (1-500, default 200); longer series are reduced to change points, then thinned.' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_timeline',
            description:
                'The changes of several MQTT topics merged into one chronological list from InfluxDB (when configured): one line per change with the time, the gap to the previous line, the topic and old → new. ' +
                'Use it to reconstruct what happened in a room or around an event (a presence script, a heating cycle) instead of fetching the topics one by one and merging in your head.',
            parameters: {
                type: 'object',
                properties: {
                    topics: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'The topics: a list, or one MQTT filter with + or # ("radar-x/status/#"); up to 20 topics are resolved from the known topics.',
                    },
                    from: { type: 'string', description: 'Start: ISO 8601 or relative ("-2h", "-1d"). Default "-24h".' },
                    to: { type: 'string', description: 'End: ISO 8601 or relative. Default now.' },
                    limit: {
                        type: 'integer',
                        description: 'Maximum lines (1-500, default 200); when there are more changes, the ones closest to a previous change of the same topic are dropped first.',
                    },
                },
                required: ['topics'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_topic_messages',
            description:
                'The raw MQTT messages of a topic (every publish with its payload, newest first) from Elasticsearch, when she has an Elastic integration configured. ' +
                'For values over time prefer get_topic_history; use this for the exact messages, repeated publishes and non-numeric payloads.',
            parameters: {
                type: 'object',
                properties: {
                    topic: { type: 'string', description: 'The exact MQTT topic.' },
                    topics: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Several topics in one call, or one MQTT filter (up to 10 topics resolved); the messages of all of them in one list, newest first.',
                    },
                    from: { type: 'string', description: 'Start: ISO 8601 or relative ("-2h"). Default "-24h".' },
                    to: { type: 'string', description: 'End: ISO 8601 or relative. Default now.' },
                    limit: { type: 'integer', description: 'Maximum messages (1-500, default 100), the newest within the window.' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_scripts',
            description:
                'The loaded scripts with what each one subscribes to, publishes to (as seen since the daemon started), and schedules. ' +
                'Use it to find the script behind a topic or a behaviour before reading files; filter matches the script path or a topic.',
            parameters: {
                type: 'object',
                properties: {
                    filter: { type: 'string', description: 'Substring of the script path or of a topic it uses. Empty: all scripts.' },
                    offset: { type: 'integer', description: 'Skip this many scripts (paging; default 0).' },
                    limit: { type: 'integer', description: 'Maximum scripts (1-200, default 50).' },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'who_publishes',
            description: 'Which script publishes a topic (as seen since the daemon started) and which adapter instance owns it (the first topic segment is the instance name).',
            parameters: {
                type: 'object',
                properties: { topic: { type: 'string', description: 'The exact MQTT topic.' } },
                required: ['topic'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'describe_device',
            description:
                'Everything known about one device: its topics grouped into status, set and maintenance with values and change ages, and its Home Assistant discovery entities when announced. ' +
                'The name matches a topic segment (e.g. "Licht Bad", "echo_bad") or a discovery device name.',
            parameters: {
                type: 'object',
                properties: {
                    names: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Several device names in one call (each answered as with "name").',
                    },
                    name: { type: 'string', description: 'Device name as it appears in topics or in the discovery.' },
                    limit: { type: 'integer', description: 'Maximum topics per group (default 40).' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_scenes',
            description:
                'The scenes of the scene controller: stored states of entities (lamp at 40 %, blind at 30 %) that are datapoints themselves — true while every member is in the stored state, whoever brought it there. ' +
                'Without id: every scene with its state (active or not, how many members match), its room, its deactivate mode and its groups, and the scene groups with the scene that is active in each. ' +
                'With id: why that scene is on or off — the members, and for each mismatch what the entity is and what the scene wants; "unknown" lists members without a value, offline or no longer announced. ' +
                'Use it for "which scenes are active", "why is evening off". To recall or deactivate a scene, publish_mqtt true, false or "toggle" to the set topic the result names (a group takes a scene id, or "none").',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'A scene id for the details of one scene; omit for the list.' },
                },
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'describe_room',
            description:
                'Everything about a room in one call: every device whose topics carry the room word (grouped per device with values and change ages), the variables with the word, the scripts that subscribe to or publish any of it, and the discovery devices. ' +
                'Start here for a question about a room ("why does the light in the workshop …"); then narrow with describe_device, get_timeline or get_topic_history.',
            parameters: {
                type: 'object',
                properties: {
                    name: {
                        type: 'string',
                        description:
                            'The room word as it appears in topic segments: "hobbyraum", "bad", "kitchen". Matched case-insensitively inside a segment ("radar_hobbyraum", "Licht Hobbyraum").',
                    },
                    limit: { type: 'integer', description: 'Maximum topics per device (default 15; the note says how many more there are).' },
                },
                required: ['name'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_services',
            description:
                'The adapter instances (xyz2mqtt services) she sees on the broker: name, adapter, version, host, connected state, uptime. Use it for "is X running" and "which adapters are there".',
            parameters: {
                type: 'object',
                properties: { filter: { type: 'string', description: 'Substring of the instance name, adapter or host. Empty: all.' } },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_health',
            description:
                'The daemon\'s own state: started, MQTT connected, scripts loaded, safe mode, topics, message rate, handlers, memory, CPU, event-loop lag, Matter and sheDB counts. Use it first for "why is nothing happening".',
            parameters: { type: 'object', properties: {}, required: [] },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_timers',
            description:
                'Pending one-shot timers, intervals, schedule jobs, sun events, timing helpers (debounce, throttle, timeout, retry) and commands waiting for confirmation (she.mqtt.command) per script with their next fire time. Use it for "why did it switch at …" and "what is still going to happen".',
            parameters: {
                type: 'object',
                properties: { script: { type: 'string', description: 'Substring of a script path. Empty: every script with something pending.' } },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remember',
            description:
                "Store a durable fact about this installation for every later chat (shown and editable in the chat's memory panel). One short sentence, no secrets. " +
                'Use it on your own when you learn something no topic tells — a sensor\'s blind spot ("the PIR in the bathroom cannot see the shower"), what a room or variable is for, a habit of the household, a cause found after a long search — and when the user corrects you or states a preference. Not for what a tool can look up.',
            parameters: {
                type: 'object',
                properties: { text: { type: 'string', description: 'The fact, at most 200 characters.' } },
                required: ['text'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'forget',
            description: 'Remove a remembered fact by its id (the [n…] in the "This installation" section) when the user says it is wrong or outdated.',
            parameters: {
                type: 'object',
                properties: { id: { type: 'string', description: 'The note id, e.g. "n1a2b3c4".' } },
                required: ['id'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'propose_script',
            description:
                'Propose a new or changed script as a draft: the user sees the diff in the chat and applies it with a click; nothing is written without that. ' +
                'Read the current file first (read_script) and pass the complete new content. This is how code is handed over: never paste the file into the answer as well; describe the change in a few lines instead.',
            parameters: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Script path relative to the scripts directory, e.g. "licht/bad.js".' },
                    content: { type: 'string', description: 'The complete new file content.' },
                    note: { type: 'string', description: 'One sentence on what the change does.' },
                },
                required: ['path', 'content'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'run_analysis',
            description:
                'Run a short piece of JavaScript you write, in a sandbox with read-only access to the data, and get its return value back as JSON. ' +
                'Use it for research that would take many tool calls or arithmetic over long lists: counts per hour, correlations between topics, gaps, durations. ' +
                'The code is the body of an async function; `return` the result (an object or array, kept small). Every data call must be awaited. Available: `await data.topics(filter)` → [{topic, value, ts, lc}] (filter: an MQTT filter or a substring; ts/lc epoch ms); ' +
                '`await data.history(topics, from, to)` → {topic: [{time, value}]} from InfluxDB (topics: a list or an MQTT filter); `await data.messages(topics, from, to, limit)` → [{time, topic, payload}] from Elasticsearch, newest first (limit up to 5000); ' +
                '`await data.log(filter, from, to, level, limit)` → [{ts, level, msg}] from the log files; `await data.script(path)` → the source; `data.from`/`data.to` → the window you passed; `await data.time("-2h")` → epoch ms. ' +
                'from/to are ISO 8601 or relative ("-6h", "-7d"). No require, no network, no publishing, no she object; console.log lines come back with the result; 10 seconds at most.',
            parameters: {
                type: 'object',
                properties: {
                    description: {
                        type: 'string',
                        description:
                            'What this analysis looks at, for the user: one or two short sentences in the language the user writes in (not the code, no result). The chat shows only this line.',
                    },
                    code: { type: 'string', description: 'The JavaScript to run, as the body of an async function; must `return` the result.' },
                    from: { type: 'string', description: 'Optional window start handed to the code as data.from ("-24h").' },
                    to: { type: 'string', description: 'Optional window end handed to the code as data.to.' },
                },
                required: ['description', 'code'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'publish_mqtt',
            description:
                'Publish an MQTT message to a command topic (<name>/set/…, var/set/…, zigbee2mqtt/<device>/set), e.g. to test a device. ' +
                'Depending on the switch in the chat the user confirms each publish first. Never publish to a status topic.',
            parameters: {
                type: 'object',
                properties: {
                    topic: { type: 'string', description: 'The command topic.' },
                    payload: { type: 'string', description: 'The payload as a string (JSON for objects).' },
                    retain: { type: 'boolean', description: 'Retain the message (only for state, never for commands; default false).' },
                    broker: { type: 'string', description: 'The name of an additional broker to publish on; omit for the primary broker.' },
                },
                required: ['topic', 'payload'],
            },
        },
    },
];

// Home Assistant's entities through the direct connection (she.ha); offered only while HA is configured
TOOL_DEFINITIONS.push(
    {
        type: 'function',
        function: {
            name: 'search_ha_entities',
            description:
                'Search the Home Assistant entities of the direct HA connection (she.ha): entity id, friendly name, state. ' +
                'Words narrow the result (all must match the id or the name, case-insensitive). Not MQTT topics: HA entities are read with she.ha in scripts.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Words that must all occur in the entity id or friendly name, e.g. "kitchen light".' },
                    domain: { type: 'string', description: 'Only this domain, e.g. "light", "sensor", "binary_sensor", "climate".' },
                    state: { type: 'string', description: 'Only entities in this state, e.g. "on", "unavailable".' },
                    offset: { type: 'number', description: 'Skip this many results (paging).' },
                    limit: { type: 'number', description: 'At most this many results (default 50, max 200).' },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_ha_entity',
            description: 'The full record of Home Assistant entities (state, every attribute, last_changed, last_updated) from the direct HA connection.',
            parameters: {
                type: 'object',
                properties: {
                    entity_id: { type: 'string', description: 'The entity id, e.g. "light.kitchen".' },
                    entity_ids: { type: 'array', items: { type: 'string' }, description: 'Several entity ids in one call (up to 20).' },
                },
                required: [],
            },
        },
    },
);

/** the tools that need the Home Assistant connection */
const HA_TOOLS = new Set(['search_ha_entities', 'get_ha_entity']);

/** Same definitions in Anthropic tool format. */
const TOOL_DEFINITIONS_ANTHROPIC = TOOL_DEFINITIONS.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
}));

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

/**
 * Execute a named tool and return its result as a plain string.
 * @param {string} name  — tool function name
 * @param {object} args  — parsed arguments from LLM
 * @param {{ store: import('../lib/state-store')|null, scriptDir: string|null }} ctx
 * @returns {string}
 */
async function executeTool(name, args, ctx) {
    const cap = Math.max(500, Number(ctx?.resultChars) || DEFAULT_RESULT_CHARS);
    const result = await runTool(name, args || {}, ctx || {});
    // a tool may return { text, event }: the text goes to the model, the event to the chat
    if (typeof result === 'string' && result.length > cap) {
        return result.slice(0, cap) + `\n… cut after ${cap} characters (${result.length} total); narrow the query or page with offset/limit.`;
    }
    return result;
}

async function runTool(name, args, ctx) {
    try {
        switch (name) {
            case 'search_mqtt_topics':
                return toolSearchMqttTopicsMulti(args, ctx.store);
            case 'get_mqtt_topic':
                return toolGetMqttTopics(args, ctx.store);
            case 'search_ha_entities':
                return toolSearchHaEntities(args, ctx);
            case 'get_ha_entity':
                return toolGetHaEntity(args, ctx);
            case 'read_script':
                return toolReadScripts(args, ctx.scriptDir, ctx.introspect);
            case 'get_script_logs':
                return toolGetScriptLogs(args);
            case 'she_fetch':
                return await toolSheFetch(args, ctx);
            case 'list_shedb_docs':
                return toolListShedbDocs(args);
            case 'get_shedb_doc':
                return toolGetShedbDoc(args);
            case 'list_matter_devices':
                return await toolListMatterDevices(args);
            case 'get_matter_attribute':
                return await toolGetMatterAttribute(args);
            case 'get_matter_device':
                return await toolGetMatterDevice(args);
            case 'list_matter_bindings':
                return await toolListMatterBindings(args);
            case 'list_matter_groups':
                return toolListMatterGroups(args);
            case 'get_matter_fabrics':
                return await toolGetMatterFabrics(args);
            case 'get_thread_networks':
                return toolGetThreadNetworks(args);
            case 'get_thread_mesh':
                return await toolGetThreadMesh(args);
            case 'get_matter_health':
                return await toolGetMatterHealth(args);
            case 'get_topic_history':
                return await toolGetTopicHistory(args, ctx);
            case 'get_timeline':
                return await toolGetTimeline(args, ctx);
            case 'get_topic_messages':
                return await toolGetTopicMessages(args, ctx);
            case 'list_scripts':
                return toolListScripts(args, ctx);
            case 'who_publishes':
                return toolWhoPublishes(args, ctx);
            case 'describe_device':
                return toolDescribeDevices(args, ctx);
            case 'list_scenes':
                return toolListScenes(args);
            case 'describe_room':
                return toolDescribeRoom(args, ctx);
            case 'list_services':
                return toolListServices(args, ctx);
            case 'get_health':
                return toolGetHealth(ctx);
            case 'list_timers':
                return toolListTimers(args, ctx);
            case 'propose_script':
                return toolProposeScript(args, ctx);
            case 'run_analysis':
                return await toolRunAnalysis(args, ctx);
            case 'publish_mqtt':
                return await toolPublishMqtt(args, ctx);
            case 'remember':
                return toolRemember(args, ctx);
            case 'forget':
                return toolForget(args, ctx);
            default:
                return `Unknown tool: ${name}`;
        }
    } catch (e) {
        return `Tool error (${name}): ${e.message}`;
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** a page of a list with the note the model needs to ask for the rest */
function pageOf(list, offset, limit, maxLimit, defaultLimit) {
    const skip = Math.max(0, Number(offset) || 0);
    const cap = Math.min(Math.max(1, Number(limit) || defaultLimit), maxLimit);
    const page = list.slice(skip, skip + cap);
    const rest = list.length - skip - page.length;
    const note = rest > 0 ? ` (offset ${skip}; ${rest} more: offset ${skip + page.length})` : skip > 0 ? ` (offset ${skip})` : '';
    return { page, note };
}

/** "30m", "2h", "1d", "90s" or a number of seconds → milliseconds; NaN when unreadable */
function parseDuration(v) {
    if (typeof v === 'number') return v * 1000;
    const m = String(v || '')
        .trim()
        .match(/^(\d+(?:\.\d+)?)\s*([smhd]?)$/i);
    if (!m) return NaN;
    const n = parseFloat(m[1]);
    return n * { '': 1000, 's': 1000, 'm': 60000, 'h': 3600000, 'd': 86400000 }[m[2].toLowerCase()];
}

/** "> 0", ">= 1", "< 5", "!= off", "== true", "= on" or a plain value (equality) → predicate on a value */
function valueMatcher(spec) {
    const m = String(spec)
        .trim()
        .match(/^(>=|<=|!=|==|=|>|<)?\s*(.*)$/);
    const op = m[1] || '=';
    const rhsRaw = m[2];
    let rhs = rhsRaw;
    try {
        rhs = JSON.parse(rhsRaw);
    } catch {
        /* a bare word stays a string */
    }
    const num = (x) => (typeof x === 'boolean' ? Number(x) : typeof x === 'number' ? x : parseFloat(x));
    return (val) => {
        if (op === '=' || op === '==') return val === rhs || String(val) === String(rhs);
        if (op === '!=') return !(val === rhs || String(val) === String(rhs));
        const a = num(val);
        const b = num(rhs);
        if (Number.isNaN(a) || Number.isNaN(b)) return false;
        return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b;
    };
}

/** ISO 8601, epoch ms, "now", or relative "-2h"/"-30m"/"-1d" → epoch ms; NaN when unreadable */
function parseTime(v, now = Date.now()) {
    if (v === undefined || v === null || v === '' || v === 'now') return now;
    if (typeof v === 'number') return v;
    const str = String(v).trim();
    if (/^-\s*\d/.test(str)) {
        const d = parseDuration(str.slice(1).trim());
        return Number.isNaN(d) ? NaN : now - d;
    }
    const t = Date.parse(str);
    return Number.isNaN(t) ? NaN : t;
}

function isoShort(ms) {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function ago(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    return Math.floor(s / 86400) + 'd';
}

// ---------------------------------------------------------------------------
// Individual tools
// ---------------------------------------------------------------------------

/** search_mqtt_topics with "queries" (roadmap I39): one search per query, the results one after another */
function toolSearchMqttTopicsMulti(args, store) {
    const { queries, ...rest } = args || {};
    const list = Array.isArray(queries) ? queries.map((q) => String(q)) : typeof queries === 'string' ? [queries] : null;
    if (!list || list.length === 0) return toolSearchMqttTopics(rest, store);
    const cap = 10;
    const out = list.slice(0, cap).map((q) => `# "${q}"\n${toolSearchMqttTopics({ ...rest, query: q }, store)}`);
    if (list.length > cap) out.push(`… ${list.length - cap} more queries not run; call again with them.`);
    return out.join('\n\n');
}

function toolSearchMqttTopics({ query = '', value, changed_within, offset = 0, limit = 50, broker }, store) {
    if (!store) return 'MQTT state store not available.';
    const on = brokerName(broker);
    const pattern = String(query).trim();
    const isFilter = /[+#]/.test(pattern);
    const q = pattern.toLowerCase();
    const matchValue = value !== undefined && value !== null && String(value) !== '' ? valueMatcher(value) : null;
    const withinMs = changed_within ? parseDuration(changed_within) : NaN;
    if (changed_within && Number.isNaN(withinMs)) return `changed_within "${changed_within}" is not a duration; use e.g. "30m", "2h" or "1d".`;
    const now = Date.now();
    const hits = [];
    for (const [topic, obj] of store.mqttEntries(on)) {
        if (isFilter ? !mqttWildcard(topic, pattern) : q && !topic.toLowerCase().includes(q)) continue;
        if (matchValue && !matchValue(obj.val)) continue;
        const lc = obj.lc ?? obj.ts;
        if (!Number.isNaN(withinMs) && !(lc && now - lc <= withinMs)) continue;
        hits.push(`${topic}: ${JSON.stringify(obj.val)}${lc ? ` (changed ${ago(now - lc)} ago)` : ''}`);
    }
    if (hits.length === 0) {
        const where = on ? ` on broker "${on}"` : '';
        return pattern
            ? `No MQTT topics found matching "${query}"${matchValue ? ` with value ${value}` : ''}${changed_within ? ` changed within ${changed_within}` : ''}${where}.`
            : `No MQTT topics tracked yet${where}.`;
    }
    const { page, note } = pageOf(hits, offset, limit, 500, 50);
    const lines = [`${page.length} of ${hits.length} matching topic(s)${note}:`, ...page];
    if (hits.length > page.length) lines.push('… raise the limit (up to 500), page with offset, or narrow the query for the rest.');
    return lines.join('\n');
}

/** read_script with "paths" (roadmap I39): every file with its header, in one result */
function toolReadScripts(args, scriptDir, introspect) {
    const { paths, ...rest } = args || {};
    const list = Array.isArray(paths) ? paths.map((x) => String(x)) : typeof paths === 'string' ? [paths] : null;
    if (!list || list.length === 0) return toolReadScript(rest, scriptDir, introspect);
    const cap = 10;
    const out = [...new Set(list)].slice(0, cap).map((p) => toolReadScript({ path: p }, scriptDir, introspect));
    if (list.length > cap) out.push(`… ${list.length - cap} more paths not read; call again with them.`);
    return out.join('\n\n');
}

function toolReadScript({ path: relPath }, scriptDir, introspect) {
    if (!scriptDir) return 'Scripts directory not configured.';
    if (!relPath || typeof relPath !== 'string') return 'path argument is required.';
    // Path traversal guard — `../` and symlinks that point out of the directory
    const abs = resolveInside(scriptDir, relPath);
    if (!abs) return 'Access denied: path escapes the scripts directory.';
    if (!fs.existsSync(abs)) return `File not found: ${relPath}`;
    const content = fs.readFileSync(abs, 'utf8');
    return `## ${relPath}\n${scriptSurroundings(relPath, introspect)}\`\`\`javascript\n${content}\n\`\`\``;
}

/**
 * What the daemon knows about a loaded script (roadmap I35), as a short header above its source: its
 * subscriptions and seen publishes, its schedules and pending timers, and the scripts wired to it — those that
 * subscribe to what it publishes or publish what it subscribes to. Empty when the daemon's state is not
 * available or the file is not loaded.
 */
function scriptSurroundings(relPath, introspect) {
    if (!introspect?.scripts) return '';
    const all = introspect.scripts();
    const norm = (x) => String(x).replace(/^\/+/, '');
    const sc = all.find((x) => norm(x.label) === norm(relPath) || (x.file && norm(x.file).endsWith('/' + norm(relPath))));
    if (!sc) return '';
    const varPrefix = introspect.config ? introspect.config().variablePrefix || 'var' : 'var';
    const some = (arr, n = 10) => (arr.length <= n ? arr.join(', ') : arr.slice(0, n).join(', ') + ` … (${arr.length} total)`);
    const lines = [];
    const subs = [...sc.subscriptions, ...sc.varSubscriptions.map((k) => `${varPrefix}/status/${k}`)];
    if (subs.length) lines.push(`subscribes: ${some(subs)}`);
    if (sc.publishes.length) lines.push(`publishes (seen since start): ${some(sc.publishes)}`);
    const sched = [...sc.jobs.map((j) => `job ${inTime(j.next)}`), ...sc.sunEvents.map((e) => `${e.pattern} ${inTime(e.next)}`)];
    if (sched.length) lines.push(`schedules: ${some(sched, 6)}`);
    if (sc.timers.length) lines.push(`pending timers: ${sc.timers.length}`);
    // a variable published as <prefix>/set/x is read by others as <prefix>/status/x
    const asStatus = (t) => String(t).replace(new RegExp(`^${varPrefix}/set/`), `${varPrefix}/status/`);
    const pubs = new Set(sc.publishes.map(asStatus));
    const subSet = new Set(subs);
    const readers = [];
    const writers = [];
    for (const o of all) {
        if (o === sc) continue;
        const oSubs = [...o.subscriptions, ...o.varSubscriptions.map((k) => `${varPrefix}/status/${k}`)];
        if (oSubs.some((t) => pubs.has(t))) readers.push(o.label);
        if (o.publishes.some((t) => subSet.has(asStatus(t)))) writers.push(o.label);
    }
    if (readers.length) lines.push(`read by: ${some(readers)} (they subscribe to what this script publishes)`);
    if (writers.length) lines.push(`fed by: ${some(writers)} (they publish what this script subscribes to)`);
    if (!lines.length) return '';
    return lines.map((l) => `- ${l}`).join('\n') + '\n';
}

const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };

/** the log files on disk, oldest first: she.jsonl.N … she.jsonl.1, she.jsonl */
function logFilesOldestFirst() {
    let names;
    try {
        names = fs.readdirSync(LOGS_DIR).filter((n) => /^she\.jsonl(\.\d+)?$/.test(n));
    } catch {
        return [];
    }
    const rank = (n) => (n === 'she.jsonl' ? 0 : Number(n.slice('she.jsonl.'.length)));
    return names.sort((a, b) => rank(b) - rank(a)).map((n) => path.join(LOGS_DIR, n));
}

/** every log entry matching the filter, oldest first: the files on disk, the in-memory ring only without them */
async function collectLogEntries({ needle = '', fromMs = null, toMs = Date.now(), minRank = 0 } = {}) {
    const keep = (e) => (fromMs === null || e.ts >= fromMs) && e.ts <= toMs && (LEVEL_RANK[e.level] ?? 0) >= minRank && (!needle || e.msg.toLowerCase().includes(needle));

    // the files on disk; the in-memory ring only when there are none (tests, a read-only data directory)
    const matches = [];
    const files = logFilesOldestFirst();
    for (const file of files) {
        if (fromMs !== null) {
            try {
                if (fs.statSync(file).mtimeMs < fromMs) continue; // nothing in this file is new enough
            } catch {
                continue;
            }
        }
        const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
        for await (const line of rl) {
            if (!line) continue;
            let e;
            try {
                e = JSON.parse(line);
            } catch {
                continue;
            }
            if (e && typeof e.msg === 'string' && keep(e)) matches.push(e);
        }
    }
    if (files.length === 0) {
        for (const e of getLogBuffer()) if (keep(e)) matches.push(e);
    }
    return matches;
}

async function toolGetScriptLogs({ script_name = '', from, to, level = 'debug', limit = 50, offset = 0 } = {}) {
    const cap = Math.min(Math.max(1, Number(limit) || 50), 200);
    const skip = Math.max(0, Number(offset) || 0);
    const needle = String(script_name).toLowerCase();
    const minRank = LEVEL_RANK[String(level).toLowerCase()] ?? 0;
    const now = Date.now();
    const fromMs = from ? parseTime(from, now) : null;
    const toMs = parseTime(to, now);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return `from/to must be ISO 8601 or relative ("-2h"); got from=${from}, to=${to}.`;
    const matches = await collectLogEntries({ needle, fromMs, toMs, minRank });
    const end = Math.max(0, matches.length - skip);
    const recent = matches.slice(Math.max(0, end - cap), end);
    if (recent.length === 0) {
        const window = fromMs !== null ? ` between ${isoShort(fromMs)} and ${isoShort(toMs)}` : '';
        return needle ? `No log entries mentioning "${script_name}"${window}.` : `No log entries${window}.`;
    }
    const older = end - recent.length;
    const head = `${recent.length} of ${matches.length} matching lines${older > 0 ? ` (${older} older; offset ${skip + recent.length} for them)` : ''}, oldest first:\n`;
    return head + recent.map((e) => `[${isoShort(e.ts)}] ${String(e.level).toUpperCase()} ${e.msg}`).join('\n');
}

// ---------------------------------------------------------------------------
// History (roadmap I15, decision D-3): InfluxDB first, Elasticsearch for the raw messages
// ---------------------------------------------------------------------------

/**
 * The measurements influx4mqtt may have written for a topic: `<name>//<path without the status segment>`
 * (what the maintainer's instance writes), `<name>//<rest>`, and the literal topic.
 */
function measurementCandidates(topic) {
    const t = String(topic).trim();
    const parts = t.split('/');
    const out = [];
    if (parts.length >= 3 && parts[1] === 'status') out.push(parts[0] + '//' + parts.slice(2).join('/'));
    if (parts.length >= 2) out.push(parts[0] + '//' + parts.slice(1).join('/'));
    out.push(t);
    return [...new Set(out)];
}

/** change points first; when still too many, every k-th point */
function thinSeries(rows, limit) {
    const changes = rows.filter((r, i) => i === 0 || i === rows.length - 1 || r.value !== rows[i - 1].value);
    if (changes.length <= limit) return { points: changes, note: changes.length < rows.length ? `${rows.length} points reduced to ${changes.length} change points` : '' };
    const k = Math.ceil(changes.length / limit);
    const thinned = changes.filter((_, i) => i % k === 0 || i === changes.length - 1);
    return { points: thinned, note: `${rows.length} points, ${changes.length} change points, every ${k}th shown` };
}

/**
 * The topics a tool call names (roadmap I32): `topics` (a list, or one MQTT filter resolved against the known
 * topics), else `topic`; a filter needs the store. Capped; the note says when the cap cut the list.
 */
function resolveTopics({ topic, topics, broker }, store, cap = 20) {
    const raw = [];
    if (Array.isArray(topics)) raw.push(...topics);
    else if (typeof topics === 'string' && topics.trim()) raw.push(topics);
    if (typeof topic === 'string' && topic.trim()) raw.push(topic);
    const out = [];
    let note = '';
    for (const t of raw.map((x) => String(x).trim()).filter(Boolean)) {
        if (/[+#]/.test(t)) {
            if (!store) return { topics: [], error: `"${t}" is a filter, but the MQTT state store is not available to resolve it; name the topics.` };
            const matches = [];
            for (const [name] of store.mqttEntries(brokerName(broker))) if (mqttWildcard(name, t)) matches.push(name);
            if (matches.length === 0) return { topics: [], error: `No known topic matches "${t}".` };
            matches.sort();
            if (matches.length > cap) note = `${matches.length} topics match "${t}", the first ${cap} are shown; narrow the filter for the rest.`;
            out.push(...matches.slice(0, cap));
        } else out.push(t);
    }
    const unique = [...new Set(out)];
    if (unique.length > cap) note = note || `${unique.length} topics named, the first ${cap} are shown.`;
    return { topics: unique.slice(0, cap), note };
}

/** one topic's rows from Influx 1.x: influx4mqtt's measurements first, then she's own schema */
async function fetchTopicSeries(influx, topic, fromMs, toMs) {
    const tried = [];
    const queries = measurementCandidates(topic).map((m) => [
        m,
        `SELECT "value" FROM "${m.replace(/"/g, '\\"')}" WHERE time >= ${fromMs}ms AND time <= ${toMs}ms ORDER BY time ASC LIMIT 5000`,
    ]);
    queries.push([
        `mqtt (topic = ${topic})`,
        `SELECT "value" FROM "mqtt" WHERE "topic" = '${String(topic).replace(/'/g, "\\'")}' AND time >= ${fromMs}ms AND time <= ${toMs}ms ORDER BY time ASC LIMIT 5000`,
    ]);
    for (const [m, q] of queries) {
        tried.push(m);
        const rows = await influx.v1Query(q);
        if (rows && rows.length > 0) return { measurement: m, rows: rows.map((r) => ({ time: r.time, value: r.value })), tried };
    }
    return { measurement: null, rows: [], tried };
}

function influxForHistory() {
    let influx;
    try {
        influx = require('../influx');
    } catch {
        return { error: 'InfluxDB is not available.' };
    }
    const mode = influx.getMode?.();
    if (!mode) return { error: 'No InfluxDB integration is configured in she (config "influx"), so there is no history. The current value: get_mqtt_topic.' };
    if (mode !== 'v1') return { error: 'Topic history is implemented for InfluxDB 1.x only so far.' };
    return { influx };
}

async function toolGetTopicHistory({ topic, topics, from = '-24h', to, limit = 200 } = {}, ctx = {}) {
    const resolved = resolveTopics({ topic, topics }, ctx.store);
    if (resolved.error) return resolved.error;
    if (resolved.topics.length === 0) return 'topic (or topics) is required.';
    const { influx, error } = influxForHistory();
    if (error) return error;
    const now = Date.now();
    const fromMs = parseTime(from, now);
    const toMs = parseTime(to, now);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return `from/to must be ISO 8601 or relative ("-2h"); got from=${from}, to=${to}.`;
    const cap = Math.min(Math.max(1, Number(limit) || 200), 500);
    const perTopic = Math.max(10, Math.floor(cap / resolved.topics.length));
    let results;
    try {
        results = await Promise.all(resolved.topics.map((t) => fetchTopicSeries(influx, t, fromMs, toMs)));
    } catch (e) {
        return `InfluxDB query failed: ${e.message}`;
    }
    const blocks = [];
    results.forEach((r, i) => {
        const t = resolved.topics[i];
        if (r.rows.length === 0) {
            blocks.push(`No history for ${t} between ${isoShort(fromMs)} and ${isoShort(toMs)} (tried measurements ${r.tried.map((m) => `"${m}"`).join(', ')}).`);
            return;
        }
        const { points, note } = thinSeries(r.rows, perTopic);
        const lines = [
            `History of ${t} (measurement "${r.measurement}") from ${isoShort(fromMs)} to ${isoShort(toMs)}${r.rows.length >= 5000 ? ', the first 5000 points of the window' : ''}${note ? `; ${note}` : ''}:`,
        ];
        for (const pt of points) lines.push(`${isoShort(pt.time)}  ${JSON.stringify(pt.value)}`);
        blocks.push(lines.join('\n'));
    });
    const head =
        resolved.topics.length > 1
            ? [`${resolved.topics.length} topics, up to ${perTopic} points each${resolved.note ? `; ${resolved.note}` : ''}.`]
            : resolved.note
              ? [resolved.note]
              : [];
    return [...head, ...blocks].join('\n\n');
}

/** a gap between two changes, short: "+12s", "+5m12s", "+2h05m", "+3d 4h" */
function gapStr(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `+${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `+${m}m${String(s % 60).padStart(2, '0')}s`;
    const h = Math.floor(m / 60);
    if (h < 48) return `+${h}h${String(m % 60).padStart(2, '0')}m`;
    return `+${Math.floor(h / 24)}d ${h % 24}h`;
}

/** the longest common prefix of the topics, cut at a slash */
function commonTopicPrefix(topics) {
    if (topics.length < 2) return '';
    let prefix = topics[0];
    for (const t of topics.slice(1)) {
        let i = 0;
        while (i < prefix.length && i < t.length && prefix[i] === t[i]) i++;
        prefix = prefix.slice(0, i);
    }
    const cut = prefix.lastIndexOf('/');
    return cut === -1 ? '' : prefix.slice(0, cut + 1);
}

/**
 * The timeline tool (roadmap I33): the change points of several topics merged and sorted. When there are more
 * than the cap, the changes closest to the previous change of the same topic go first (a flapping sensor loses
 * its flaps, a door its single opening never); the first change of every topic always stays.
 */
async function toolGetTimeline({ topics, topic, from = '-24h', to, limit = 200 } = {}, ctx = {}) {
    const resolved = resolveTopics({ topic, topics }, ctx.store);
    if (resolved.error) return resolved.error;
    if (resolved.topics.length === 0) return 'topics is required: a list of topics or an MQTT filter.';
    const { influx, error } = influxForHistory();
    if (error) return error;
    const now = Date.now();
    const fromMs = parseTime(from, now);
    const toMs = parseTime(to, now);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return `from/to must be ISO 8601 or relative ("-2h"); got from=${from}, to=${to}.`;
    const cap = Math.min(Math.max(1, Number(limit) || 200), 500);
    let results;
    try {
        results = await Promise.all(resolved.topics.map((t) => fetchTopicSeries(influx, t, fromMs, toMs)));
    } catch (e) {
        return `InfluxDB query failed: ${e.message}`;
    }
    const entries = [];
    const missing = [];
    results.forEach((r, i) => {
        const t = resolved.topics[i];
        if (r.rows.length === 0) {
            missing.push(t);
            return;
        }
        let prev;
        let prevTime = null;
        for (const row of r.rows) {
            if (prevTime !== null && row.value === prev) continue;
            entries.push({ time: row.time, topic: t, from: prevTime === null ? undefined : prev, to: row.value, gapSame: prevTime === null ? Infinity : row.time - prevTime });
            prev = row.value;
            prevTime = row.time;
        }
    });
    if (entries.length === 0) return `No history for ${resolved.topics.join(', ')} between ${isoShort(fromMs)} and ${isoShort(toMs)}.`;
    const total = entries.length;
    let kept = entries;
    if (entries.length > cap) {
        // the changes with the largest distance to their topic's previous change stay (the first of each is Infinity)
        kept = [...entries].sort((a, b) => b.gapSame - a.gapSame).slice(0, cap);
    }
    kept.sort((a, b) => a.time - b.time || a.topic.localeCompare(b.topic));
    const prefix = commonTopicPrefix(resolved.topics);
    const short = (t) => (prefix && t.startsWith(prefix) ? t.slice(prefix.length) : t);
    const head = [
        `Timeline of ${resolved.topics.length} topic(s)${prefix ? ` under ${prefix}` : ''} from ${isoShort(fromMs)} to ${isoShort(toMs)}: ${kept.length}${kept.length < total ? ` of ${total}` : ''} changes${kept.length < total ? ' (the ones closest to a previous change of the same topic dropped)' : ''}${resolved.note ? `; ${resolved.note}` : ''}.`,
    ];
    if (missing.length) head.push(`No history for: ${missing.map(short).join(', ')}.`);
    const lines = kept.map((e, i) => {
        const gap = i === 0 ? '' : gapStr(e.time - kept[i - 1].time);
        const change = e.from === undefined ? `${JSON.stringify(e.to)} (first value in the window)` : `${JSON.stringify(e.from)} → ${JSON.stringify(e.to)}`;
        return `${isoShort(e.time)}  ${gap.padStart(8)}  ${short(e.topic)}: ${change}`;
    });
    return [...head, ...lines].join('\n');
}

async function toolGetTopicMessages({ topic, topics, from = '-24h', to, limit = 100 } = {}, ctx = {}) {
    const resolved = resolveTopics({ topic, topics }, ctx.store, 10);
    if (resolved.error) return resolved.error;
    if (resolved.topics.length === 0) return 'topic (or topics) is required.';
    const many = resolved.topics.length > 1;
    let client = null;
    try {
        client = require('../elastic').getClient();
    } catch {
        /* module missing */
    }
    if (!client) return 'No Elasticsearch integration is configured in she (config "elastic"), so there is no message list. Try get_topic_history.';
    const now = Date.now();
    const fromMs = parseTime(from, now);
    const toMs = parseTime(to, now);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return `from/to must be ISO 8601 or relative ("-2h"); got from=${from}, to=${to}.`;
    const cap = Math.min(Math.max(1, Number(limit) || 100), 500);
    const index = ctx.elasticIndex || 'mqtt-*';
    let res;
    try {
        res = await client.search({
            index,
            size: cap,
            query: {
                bool: { filter: [many ? { terms: { topic: resolved.topics } } : { term: { topic: resolved.topics[0] } }, { range: { '@timestamp': { gte: fromMs, lte: toMs } } }] },
            },
            sort: [{ '@timestamp': { order: 'desc' } }],
            _source: many ? ['@timestamp', 'topic', 'payload'] : ['@timestamp', 'payload'],
        });
    } catch (e) {
        return `Elasticsearch query failed: ${e.message}`;
    }
    const hits = res?.hits?.hits ?? res?.body?.hits?.hits ?? [];
    const total = res?.hits?.total?.value ?? res?.body?.hits?.total?.value ?? hits.length;
    const label = many ? `${resolved.topics.length} topics (${resolved.topics.join(', ')})` : resolved.topics[0];
    if (hits.length === 0) return `No messages for ${label} between ${isoShort(fromMs)} and ${isoShort(toMs)} in ${index}.`;
    const lines = [`${hits.length} of ${total} messages for ${label} from ${isoShort(fromMs)} to ${isoShort(toMs)}, newest first${resolved.note ? `; ${resolved.note}` : ''}:`];
    for (const h of hits) {
        const src = h._source || {};
        const ts = typeof src['@timestamp'] === 'number' ? src['@timestamp'] : Date.parse(src['@timestamp']);
        lines.push(`${isoShort(ts)}  ${many ? String(src.topic ?? '') + '  ' : ''}${String(src.payload ?? '')}`);
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The daemon's own state (roadmap I19, I27, I28) through the introspection the daemon hands to init()
// ---------------------------------------------------------------------------

const NO_INTROSPECT = 'The daemon did not expose its state to the AI (older she, or a test).';

function inTime(ms) {
    if (!ms) return 'unknown';
    const diff = ms - Date.now();
    return diff >= 0 ? `in ${ago(diff)} (${isoShort(ms)})` : `${ago(-diff)} overdue`;
}

function toolListScripts({ filter = '', offset = 0, limit = 50 } = {}, ctx = {}) {
    if (!ctx.introspect?.scripts) return NO_INTROSPECT;
    const q = String(filter).toLowerCase();
    const all = ctx.introspect.scripts();
    const hit = (sc) => !q || sc.label.toLowerCase().includes(q) || [...sc.subscriptions, ...sc.varSubscriptions, ...sc.publishes].some((t) => String(t).toLowerCase().includes(q));
    const list = all.filter(hit).sort((a, b) => a.label.localeCompare(b.label));
    if (list.length === 0) return q ? `No script matches "${filter}".` : 'No scripts loaded.';
    const { page, note } = pageOf(list, offset, limit, 200, 50);
    const lines = [`${page.length} of ${list.length} script(s)${note}:`];
    const some = (arr, n = 12) => (arr.length <= n ? arr.join(', ') : arr.slice(0, n).join(', ') + ` … (${arr.length} total)`);
    for (const sc of page) {
        lines.push(`\n### ${sc.label}${sc.origin !== 'user' ? ` (${sc.origin})` : ''}`);
        if (sc.subscriptions.length) lines.push(`- subscribes: ${some(sc.subscriptions)}`);
        if (sc.varSubscriptions.length) lines.push(`- variable subscriptions: ${some(sc.varSubscriptions)}`);
        if (sc.publishes.length) lines.push(`- publishes (seen): ${some(sc.publishes)}`);
        const sched = [...sc.jobs.map((j) => `job ${inTime(j.next)}`), ...sc.sunEvents.map((e) => `${e.pattern} ${inTime(e.next)}`)];
        if (sched.length) lines.push(`- schedules: ${some(sched, 6)}`);
        if (sc.timers.length) lines.push(`- pending timers: ${sc.timers.length}`);
    }
    return lines.join('\n');
}

function toolWhoPublishes({ topic } = {}, ctx = {}) {
    if (!topic) return 'topic is required.';
    if (!ctx.introspect?.scripts) return NO_INTROSPECT;
    const t = String(topic);
    const lines = [];
    const scripts = ctx.introspect.scripts().filter((sc) => sc.publishes.includes(t));
    if (scripts.length) lines.push(`Scripts that published ${t} since the daemon started: ${scripts.map((sc) => sc.label).join(', ')}.`);
    else lines.push(`No loaded script has published ${t} since the daemon started (publishes are recorded as they happen).`);
    const instanceName = t.split('/')[0];
    const inst = ctx.introspect.instances ? ctx.introspect.instances().find((i) => i.instance === instanceName) : null;
    if (inst) {
        lines.push(
            `The topic's first segment "${instanceName}" is an adapter instance: ${inst.adapter || 'legacy adapter'}${inst.version ? ' ' + inst.version : ''}${inst.host ? ' on ' + inst.host : ''}, ${inst.connected === null ? 'state unknown' : inst.connected > 1 ? 'connected to its device' : inst.connected === 1 ? 'connected to the broker only' : 'offline'}${/\/status\//.test(t) ? ' — a status topic is written by the adapter from the device' : ''}.`,
        );
    } else if (ctx.introspect.instances) {
        lines.push(`"${instanceName}" is no adapter instance known on the broker.`);
    }
    return lines.join('\n');
}

function toolDescribeDevice({ name, limit = 40 } = {}, ctx = {}) {
    if (!name) return 'name is required.';
    const store = ctx.store;
    if (!store) return 'MQTT state store not available.';
    const q = String(name).trim().toLowerCase();
    const groups = { status: [], set: [], maintenance: [], other: [] };
    const now = Date.now();
    let total = 0;
    for (const [topic, obj] of store.mqttEntries()) {
        const segs = topic.split('/');
        if (!segs.some((sg) => sg.toLowerCase() === q) && !topic.toLowerCase().includes('/' + q + '/') && !topic.toLowerCase().startsWith(q + '/')) continue;
        total++;
        const kind = segs[1] === 'status' ? 'status' : segs[1] === 'set' ? 'set' : segs[1] === 'maintenance' ? 'maintenance' : 'other';
        const lc = obj.lc ?? obj.ts;
        groups[kind].push(`${topic}: ${JSON.stringify(obj.val)}${lc ? ` (changed ${ago(now - lc)} ago)` : ''}`);
    }
    const lines = [];
    if (total) {
        lines.push(`${total} topic(s) for "${name}":`);
        const cap = Math.min(Math.max(1, Number(limit) || 40), 200);
        for (const kind of ['status', 'set', 'maintenance', 'other']) {
            if (!groups[kind].length) continue;
            lines.push(`\n## ${kind} (${groups[kind].length})`);
            lines.push(...groups[kind].slice(0, cap));
            if (groups[kind].length > cap) lines.push(`… ${groups[kind].length - cap} more; search_mqtt_topics with a filter for the rest`);
        }
    }
    if (ctx.introspect?.devices) {
        const devs = ctx.introspect.devices().filter((d) =>
            String(d.name || d.id || '')
                .toLowerCase()
                .includes(q),
        );
        for (const d of devs) {
            lines.push(`\n## Home Assistant discovery: ${d.name || d.id}${d.orphaned ? ' (orphaned: no state topic alive)' : ''}`);
            for (const e of d.entities || [])
                lines.push(`- ${e.component || e.configTopic?.split('/')[1] || 'entity'}: ${e.name || e.configTopic}${e.stateTopic ? ` ← ${e.stateTopic}` : ''}`);
            if (d.refTopics?.length) lines.push(`- topics referenced: ${d.refTopics.slice(0, 20).join(', ')}${d.refTopics.length > 20 ? ' …' : ''}`);
        }
    }
    if (!lines.length) return `Nothing known under "${name}": no topic segment and no discovery device matches. Try search_mqtt_topics with a substring.`;
    return lines.join('\n');
}

/** describe_device with "names" (roadmap I34): one sheet per name, in one result */
function toolDescribeDevices({ name, names, limit } = {}, ctx = {}) {
    const list = [...(Array.isArray(names) ? names : typeof names === 'string' && names.trim() ? [names] : []), ...(name ? [name] : [])]
        .map((n) => String(n).trim())
        .filter(Boolean);
    const unique = [...new Set(list)];
    if (unique.length === 0) return 'name (or names) is required.';
    if (unique.length === 1) return toolDescribeDevice({ name: unique[0], limit }, ctx);
    const cap = 10;
    const out = unique.slice(0, cap).map((n) => `# ${n}\n${toolDescribeDevice({ name: n, limit }, ctx)}`);
    if (unique.length > cap) out.push(`… ${unique.length - cap} more names not shown; call again with them.`);
    return out.join('\n\n');
}

/**
 * The scenes and scene groups with their states; with an id, why one scene is on or off.
 */
function toolListScenes({ id } = {}) {
    const engine = require('./scenes').getEngine();
    if (!engine) return 'Scenes are not available: they need sheDB and the home model.';
    const base = engine.name;
    if (id) {
        const state = engine.state(String(id));
        const doc = engine.get(String(id));
        if (!state || !doc)
            return `No scene "${id}". Scenes: ${
                engine
                    .list()
                    .map((s) => s.id)
                    .join(', ') || 'none'
            }.`;
        const lines = [
            `Scene ${id} "${state.name}": ${state.val ? 'ACTIVE' : 'not active'} (${state.matched} of ${state.total} members match)${state.settling ? ', a recall is settling' : ''}`,
            `set topic: ${base}/set/scene/${id} (true = recall, false = deactivate, "toggle"); status topic: ${base}/status/scene/${id}`,
            `deactivate (what false does): ${doc.deactivate}${doc.area ? `; room: ${doc.area}` : ''}${state.recalled ? `; last recalled ${new Date(state.recalled).toISOString()}` : ''}`,
        ];
        if (state.mismatch.length) {
            lines.push('Mismatches:');
            for (const m of state.mismatch) lines.push(`  ${m.name} (${m.entity}): ${m.attribute} is ${JSON.stringify(m.is)}, the scene wants ${JSON.stringify(m.want)}`);
        }
        if (state.unknown.length) {
            lines.push('Unknown (counts as not matching):');
            for (const u of state.unknown) lines.push(`  ${u.name} (${u.entity})${u.attribute ? ' ' + u.attribute : ''}: ${u.reason}`);
        }
        lines.push('Members:');
        for (const m of doc.members) lines.push(`  ${m.entity} ${JSON.stringify(m.attributes)}${m.role !== 'recall+match' ? ` [${m.role}]` : ''}`);
        return lines.join('\n');
    }
    const list = engine.list();
    const groups = engine.groups();
    if (!list.length && !groups.length) return 'There are no scenes yet.';
    const lines = [`${list.length} scene${list.length === 1 ? '' : 's'} (set topic ${base}/set/scene/<id>: true, false or "toggle"):`];
    for (const s of list) {
        lines.push(
            `  ${s.id} "${s.name}": ${s.val ? 'ACTIVE' : 'not active'} (${s.matched}/${s.total})${s.area ? `, room ${s.area}` : ''}, deactivate: ${s.deactivate}${s.groups.length ? `, group ${s.groups.join(', ')}` : ''}${s.sensitive ? ', commands a lock or alarm panel' : ''}`,
        );
    }
    if (groups.length) {
        lines.push(`${groups.length} scene group${groups.length === 1 ? '' : 's'} (set topic ${base}/set/scenegroup/<id>: a scene id, or "none"):`);
        for (const g of groups)
            lines.push(`  ${g.id} "${g.name}": ${g.val ? `active scene ${g.val}` : 'no scene active'}; scenes ${g.scenes.join(', ')}${g.default ? `; default ${g.default}` : ''}`);
    }
    return lines.join('\n');
}

/**
 * The room sheet (roadmap I34): the topics whose segments carry the room word, grouped per device — the device
 * is the adapter instance plus the segment that carries the word (`zigbee2mqtt/radar_hobbyraum`,
 * `hm/Licht Hobbyraum`, or the first segment itself when it carries the word, `radar-hobbyraum`) — the
 * variables, the scripts touching any of it, the discovery devices.
 */
function toolDescribeRoom({ name, limit = 15 } = {}, ctx = {}) {
    if (!name) return 'name is required.';
    const store = ctx.store;
    if (!store) return 'MQTT state store not available.';
    const q = String(name).trim().toLowerCase();
    if (!q) return 'name is required.';
    const cap = Math.min(Math.max(1, Number(limit) || 15), 100);
    const now = Date.now();
    const varPrefix = ctx.introspect?.config ? ctx.introspect.config().variablePrefix || 'var' : 'var';
    const devices = new Map(); // key → { topics: [{topic, kind, line}] }
    const variables = [];
    const roomTopics = new Set();
    for (const [topic, obj] of store.mqttEntries()) {
        const segs = topic.split('/');
        const hitIdx = segs.findIndex((sg) => sg.toLowerCase().includes(q));
        if (hitIdx === -1) continue;
        roomTopics.add(topic);
        const lc = obj.lc ?? obj.ts;
        const line = `${topic}: ${JSON.stringify(obj.val)}${lc ? ` (changed ${ago(now - lc)} ago)` : ''}`;
        if (segs[0] === varPrefix) {
            variables.push(line);
            continue;
        }
        const kind = segs[1] === 'status' ? 'status' : segs[1] === 'set' ? 'set' : segs[1] === 'maintenance' ? 'maintenance' : 'other';
        const key = hitIdx === 0 ? segs[0] : `${segs[0]}/${segs[hitIdx]}`;
        if (!devices.has(key)) devices.set(key, []);
        devices.get(key).push({ kind, line });
    }
    if (devices.size === 0 && variables.length === 0) return `No topic segment contains "${name}". Try search_mqtt_topics with a substring, or another spelling of the room.`;
    const lines = [`Room "${name}": ${devices.size} device(s), ${variables.length} variable(s), ${roomTopics.size} topic(s).`];
    const order = { status: 0, set: 1, maintenance: 2, other: 3 };
    for (const [key, list] of [...devices.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        list.sort((a, b) => order[a.kind] - order[b.kind] || a.line.localeCompare(b.line));
        lines.push(`\n## ${key} (${list.length} topic${list.length === 1 ? '' : 's'})`);
        lines.push(...list.slice(0, cap).map((x) => x.line));
        if (list.length > cap) lines.push(`… ${list.length - cap} more; describe_device "${key.split('/').pop()}" for all of them`);
    }
    if (variables.length) {
        lines.push(`\n## variables (${variables.length})`);
        lines.push(...variables.sort().slice(0, cap));
        if (variables.length > cap) lines.push(`… ${variables.length - cap} more; search_mqtt_topics "${varPrefix}/status/#" with the room word`);
    }
    if (ctx.introspect?.scripts) {
        const touches = (t) => roomTopics.has(t) || String(t).toLowerCase().includes(q);
        const scripts = ctx.introspect
            .scripts()
            .map((sc) => {
                const subs = [...sc.subscriptions, ...sc.varSubscriptions.map((k) => `${varPrefix}/status/${k}`)].filter(touches);
                const pubs = sc.publishes.filter(touches);
                return { label: sc.label, subs, pubs };
            })
            .filter((x) => x.subs.length || x.pubs.length || x.label.toLowerCase().includes(q))
            .sort((a, b) => a.label.localeCompare(b.label));
        if (scripts.length) {
            lines.push(`\n## scripts (${scripts.length})`);
            const some = (arr, n = 8) => (arr.length <= n ? arr.join(', ') : arr.slice(0, n).join(', ') + ` … (${arr.length})`);
            for (const sc of scripts) {
                const parts = [];
                if (sc.subs.length) parts.push(`subscribes ${some(sc.subs)}`);
                if (sc.pubs.length) parts.push(`publishes ${some(sc.pubs)}`);
                lines.push(`- ${sc.label}${parts.length ? ': ' + parts.join('; ') : ''}`);
            }
        }
    }
    if (ctx.introspect?.devices) {
        const devs = ctx.introspect.devices().filter(
            (d) =>
                String(d.name || d.id || '')
                    .toLowerCase()
                    .includes(q) || (d.refTopics || []).some((t) => roomTopics.has(t)),
        );
        if (devs.length) {
            lines.push(`\n## Home Assistant discovery (${devs.length})`);
            for (const d of devs)
                lines.push(
                    `- ${d.name || d.id}${d.orphaned ? ' (orphaned)' : ''}: ${(d.entities || []).map((e) => `${e.component || 'entity'} ${e.name || ''}`.trim()).join(', ') || 'no entities'}`,
                );
        }
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// run_analysis (roadmap I42, decision D-9): the model's code in a worker sandbox over read-only loaders
// ---------------------------------------------------------------------------

/** the loaders the sandbox may call, built from the tool context; each throws a readable error */
function analysisLoaders(ctx) {
    const store = ctx.store;
    const needTime = (v, what) => {
        const ms = parseTime(v);
        if (Number.isNaN(ms)) throw new Error(`${what} must be ISO 8601 or relative ("-2h"); got ${v}`);
        return ms;
    };
    return {
        time: (str) => needTime(str, 'time'),
        topics: (filter = '') => {
            if (!store) throw new Error('the MQTT state store is not available');
            const pattern = String(filter ?? '').trim();
            const isFilter = /[+#]/.test(pattern);
            const q = pattern.toLowerCase();
            const out = [];
            for (const [topic, obj] of store.mqttEntries()) {
                if (isFilter ? !mqttWildcard(topic, pattern) : q && !topic.toLowerCase().includes(q)) continue;
                out.push({ topic, value: obj.val, ts: obj.ts ?? null, lc: obj.lc ?? obj.ts ?? null });
                if (out.length >= 5000) break;
            }
            return out;
        },
        history: async (topics, from = '-24h', to) => {
            const resolved = resolveTopics({ topics }, store);
            if (resolved.error) throw new Error(resolved.error);
            if (!resolved.topics.length) throw new Error('history needs topics: a list or an MQTT filter');
            const { influx, error } = influxForHistory();
            if (error) throw new Error(error);
            const fromMs = needTime(from, 'from');
            const toMs = needTime(to, 'to');
            const results = await Promise.all(resolved.topics.map((t) => fetchTopicSeries(influx, t, fromMs, toMs)));
            const out = {};
            results.forEach((r, i) => (out[resolved.topics[i]] = r.rows));
            return out;
        },
        messages: async (topics, from = '-24h', to, limit = 1000) => {
            const resolved = resolveTopics({ topics }, store, 20);
            if (resolved.error) throw new Error(resolved.error);
            if (!resolved.topics.length) throw new Error('messages needs topics: a list or an MQTT filter');
            let client = null;
            try {
                client = require('../elastic').getClient();
            } catch {
                /* module missing */
            }
            if (!client) throw new Error('no Elasticsearch integration is configured in she (config "elastic"); use data.history (InfluxDB) for values over time instead');
            const fromMs = needTime(from, 'from');
            const toMs = needTime(to, 'to');
            const cap = Math.min(Math.max(1, Number(limit) || 1000), 5000);
            const res = await client.search({
                index: ctx.elasticIndex || 'mqtt-*',
                size: cap,
                query: { bool: { filter: [{ terms: { topic: resolved.topics } }, { range: { '@timestamp': { gte: fromMs, lte: toMs } } }] } },
                sort: [{ '@timestamp': { order: 'desc' } }],
                _source: ['@timestamp', 'topic', 'payload'],
            });
            const hits = res?.hits?.hits ?? res?.body?.hits?.hits ?? [];
            return hits.map((h) => {
                const src = h._source || {};
                const ts = typeof src['@timestamp'] === 'number' ? src['@timestamp'] : Date.parse(src['@timestamp']);
                return { time: ts, topic: src.topic ?? '', payload: src.payload ?? '' };
            });
        },
        log: async (filter = '', from, to, level = 'debug', limit = 500) => {
            const fromMs = from ? needTime(from, 'from') : null;
            const toMs = needTime(to, 'to');
            const minRank = LEVEL_RANK[String(level).toLowerCase()] ?? 0;
            const cap = Math.min(Math.max(1, Number(limit) || 500), 5000);
            const matches = await collectLogEntries({ needle: String(filter ?? '').toLowerCase(), fromMs, toMs, minRank });
            return matches.slice(-cap).map((e) => ({ ts: e.ts, level: e.level, msg: e.msg }));
        },
        script: (relPath) => {
            const p = scriptPathOf(ctx.scriptDir, relPath);
            if (!p) throw new Error(`"${relPath}" is not a script path`);
            if (!fs.existsSync(p.abs)) throw new Error(`no script ${p.rel}`);
            return fs.readFileSync(p.abs, 'utf8');
        },
    };
}

async function toolRunAnalysis({ code, from, to, description } = {}, ctx = {}) {
    if (!code || typeof code !== 'string' || !code.trim()) return 'code is required: the body of an async function that returns the result.';
    const { runAnalysis } = require('./ai-sandbox');
    const cap = Math.max(500, Number(ctx.resultChars) || DEFAULT_RESULT_CHARS);
    const r = await runAnalysis({ code, from, to }, analysisLoaders(ctx), { timeoutMs: ctx.analysisTimeoutMs });
    const logText = r.logs.length ? `\nconsole (${r.logs.length} line${r.logs.length === 1 ? '' : 's'}):\n${r.logs.join('\n')}` : '';
    let text;
    let result = null;
    if (r.error) text = `The analysis failed: ${r.error}${logText}`;
    else {
        const json = r.json ?? 'null';
        result = json.length > cap ? json.slice(0, cap) + `\n… cut after ${cap} characters (${json.length} total); return less from the code.` : json;
        text = `Result after ${r.ms} ms and ${r.calls} data call${r.calls === 1 ? '' : 's'}:\n${result}${logText}`;
    }
    // the chat shows the model's description as one line; a missing one stays empty and the chat names the tool only
    const desc = typeof description === 'string' ? description.trim().slice(0, 300) : '';
    return { text, event: { type: 'analysis', description: desc, code, result, error: r.error || null, logs: r.logs, ms: r.ms } };
}

function toolListServices({ filter = '' } = {}, ctx = {}) {
    if (!ctx.introspect?.instances) return NO_INTROSPECT;
    const q = String(filter).toLowerCase();
    const list = ctx.introspect.instances().filter((i) => !q || [i.instance, i.adapter, i.host].some((x) => x && String(x).toLowerCase().includes(q)));
    if (!list.length) return q ? `No adapter instance matches "${filter}".` : 'No adapter instances seen on the broker.';
    const lines = [`${list.length} adapter instance(s):`];
    for (const i of list) {
        const state = i.connected === null ? 'unknown' : i.connected > 1 ? 'connected' : i.connected === 1 ? 'broker only' : 'offline';
        lines.push(
            `- ${i.instance}: ${i.adapter || 'legacy'}${i.version ? ' ' + i.version : ''}${i.host ? ' on ' + i.host : ''}, ${state}${i.uptime ? `, up ${ago(i.uptime)}` : ''}${i.maintenance ? ', maintenance topics' : ''}`,
        );
    }
    return lines.join('\n');
}

function toolGetHealth(ctx = {}) {
    if (!ctx.introspect?.health) return NO_INTROSPECT;
    const h = ctx.introspect.health() || {};
    const st = ctx.introspect.stats ? ctx.introspect.stats() || {} : {};
    const cfg = ctx.introspect.config ? ctx.introspect.config() || {} : {};
    const lines = [
        `she ${cfg.version || 'unknown version'} — started: ${h.started}, mqtt: ${h.mqttConfigured ? (h.mqttConnected ? 'connected' : 'DISCONNECTED') : 'not configured'}, scripts loaded: ${h.scripts}, safe mode: ${h.safeMode ? 'YES' : 'no'}`,
    ];
    if (st.topics !== undefined) lines.push(`topics: ${st.topics}, messages/s: ${st.mqttMsgPerSec}, handlers: ${st.handlers}`);
    if (st.memMb !== undefined)
        lines.push(`memory: ${st.memMb} MB, cpu: ${st.cpuPercent}%, event loop: ${st.eluPercent}% utilised, lag mean ${st.elMeanMs} ms max ${st.elMaxMs} ms`);
    if (st.matterEnabled) lines.push(`matter: ${st.matterNodes} node(s), ${st.matterEndpoints} endpoint(s)`);
    if (st.dbEnabled) lines.push(`sheDB: ${st.dbDocs} document(s), ${st.dbViews} view(s)`);
    if (st.pendingTimers !== undefined)
        lines.push(`pending timers: ${st.pendingTimers}, failed commands since start: ${st.commandsFailed ?? 0} (she.mqtt.command: timeout or offline)`);
    if (cfg.timezone) lines.push(`time: zone ${cfg.timezone}, locale ${cfg.locale}, holidays ${cfg.holidays || 'NOT CONFIGURED (she.time.isHoliday() is always false)'}`);
    return lines.join('\n');
}

function toolListTimers({ script = '' } = {}, ctx = {}) {
    if (!ctx.introspect?.scripts) return NO_INTROSPECT;
    const q = String(script).toLowerCase();
    const lines = [];
    for (const sc of ctx.introspect.scripts()) {
        if (q && !sc.label.toLowerCase().includes(q)) continue;
        const items = [
            ...sc.timers.map((t) => (t.every ? `interval every ${ago(t.every)}, next ${inTime(t.due)}` : `${t.kind || 'timer'}${t.name ? ` "${t.name}"` : ''} ${inTime(t.due)}`)),
            ...sc.jobs.map((j) => `schedule job ${inTime(j.next)}`),
            ...sc.sunEvents.map((e) => `${e.pattern} ${inTime(e.next)}`),
        ];
        if (!items.length) continue;
        lines.push(`\n### ${sc.label}`);
        items.sort();
        lines.push(...items.slice(0, 30).map((x) => '- ' + x));
        if (items.length > 30) lines.push(`… ${items.length - 30} more`);
    }
    if (!lines.length) return q ? `Nothing pending for scripts matching "${script}".` : 'Nothing pending in any script.';
    return `Pending per script:` + lines.join('\n');
}

/** the same rule the scripts API applies: inside the scripts directory, a .js file, no escape */
function scriptPathOf(scriptDir, relPath) {
    if (!scriptDir || !relPath || typeof relPath !== 'string') return null;
    const rel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel.endsWith('.js') || rel.includes('..')) return null;
    const abs = resolveInside(scriptDir, rel);
    if (!abs || abs === path.resolve(scriptDir)) return null;
    return { rel, abs };
}

function toolProposeScript({ path: relPath, content, note = '' } = {}, ctx = {}) {
    if (!ctx.drafts || !ctx.scriptDir) return 'Drafts are not available here.';
    const p = scriptPathOf(ctx.scriptDir, relPath);
    if (!p) return `"${relPath}" is not a script path inside the scripts directory (a .js file, no "..").`;
    if (typeof content !== 'string' || !content.trim()) return 'content must be the complete new file.';
    let base = null;
    try {
        base = fs.readFileSync(p.abs, 'utf8');
    } catch {
        /* a new file */
    }
    const text = content.endsWith('\n') ? content : content + '\n';
    if (base !== null && base === text) return `The draft equals the current ${p.rel}; nothing to change.`;
    const diff = unifiedDiff(base ?? '', text, { fromName: base === null ? '/dev/null' : p.rel, toName: p.rel });
    const draft = ctx.drafts.create({ path: p.rel, content: text, base, note: String(note || '') });
    const summary = base === null ? `new file, ${diff.added} lines` : `${diff.added} added, ${diff.removed} removed`;
    return {
        text: `Draft ${draft.id} for ${p.rel} (${summary}) is shown to the user with an Apply button; it is not written yet. Say in one sentence what it changes and wait.`,
        event: { type: 'draft', id: draft.id, path: p.rel, note: draft.note, isNew: base === null, diff: diff.text, added: diff.added, removed: diff.removed },
    };
}

const PUBLISH_ALLOW = ['+/set/#', 'zigbee2mqtt/+/set', 'zigbee2mqtt/+/set/#'];

/** null when the topic may be published to, otherwise the reason */
function publishRefusal(topic, allow) {
    const t = String(topic || '').trim();
    if (!t || t.includes('#') || t.includes('+')) return 'the topic must be a concrete topic without wildcards';
    if (/^[^/]+\/status\//.test(t)) return 'a status topic is written by its adapter, not by the chat';
    const patterns = [...PUBLISH_ALLOW, ...(Array.isArray(allow) ? allow : [])];
    if (!patterns.some((p) => mqttWildcard(t, p))) return `only command topics may be published (${patterns.join(', ')}); ai.publishAllow lists more`;
    return null;
}

async function toolPublishMqtt({ topic, payload, retain = false, broker } = {}, ctx = {}) {
    const pub = ctx.publish;
    if (!pub || pub.mode === 'off' || !pub.send) return 'Publishing is switched off in the chat.';
    const why = publishRefusal(topic, pub.allow);
    if (why) return `Refused: ${why}.`;
    const value = payload === undefined || payload === null ? '' : String(payload);
    const doRetain = retain === true;
    const on = typeof broker === 'string' && broker ? broker : null;
    if (pub.mode === 'confirm') {
        const decision = await pub.confirm({ topic: String(topic), payload: value, retain: doRetain, ...(on ? { broker: on } : {}) });
        if (decision === 'timeout') return 'The user did not answer the confirmation; nothing was published.';
        if (!decision) return 'The user declined; nothing was published.';
    }
    try {
        if (on) await pub.send(String(topic), value, { retain: doRetain }, on);
        else await pub.send(String(topic), value, { retain: doRetain });
    } catch (e) {
        return `Publish failed: ${e.message}`;
    }
    return `Published ${JSON.stringify(value)} to ${topic}${on ? ` on broker ${on}` : ''}${doRetain ? ' (retained)' : ''}.`;
}

function toolRemember({ text } = {}, ctx = {}) {
    if (!ctx.memory) return 'The memory is not available.';
    const r = ctx.memory.add(text, 'model');
    if (r.error) return `Not stored: ${r.error}.`;
    return r.duplicate ? `Already known as [${r.note.id}]: ${r.note.text}` : `Stored as [${r.note.id}]: ${r.note.text}`;
}

function toolForget({ id } = {}, ctx = {}) {
    if (!ctx.memory) return 'The memory is not available.';
    const r = ctx.memory.remove(String(id || '').replace(/^\[|\]$/g, ''));
    if (r.error) return `Not removed: ${r.error}.`;
    return `Forgotten: ${r.note.text}`;
}

const MAX_FETCH_CHARS = 8000;

/**
 * Private address ranges and local names the AI may not fetch (roadmap I23, decision D-4): a URL the model
 * picked up from a page or a document must not reach the LAN. Hosts on the allow-list are exempt.
 */
function isPrivateAddress(ip) {
    const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
    if (net.isIPv4(v4)) {
        const [a, b] = v4.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    }
    const lower = ip.toLowerCase();
    return lower === '::1' || lower === '::' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

function isLocalName(host) {
    const h = host.toLowerCase().replace(/\.$/, '');
    return h === 'localhost' || /\.(local|lan|home|internal|localdomain)$/.test(h) || !h.includes('.');
}

/** null when the host may be fetched, otherwise the reason */
async function fetchRefusal(host, allow) {
    const h = host.toLowerCase();
    if (allow.some((a) => String(a).toLowerCase() === h)) return null;
    if (!net.isIP(h) && isLocalName(h)) return `"${host}" is a local name`;
    let addresses;
    if (net.isIP(h)) addresses = [h];
    else {
        try {
            addresses = (await dns.promises.lookup(h, { all: true })).map((r) => r.address);
        } catch (e) {
            return `"${host}" does not resolve (${e.code || e.message})`;
        }
    }
    const priv = addresses.find(isPrivateAddress);
    return priv ? `"${host}" is a private address (${priv})` : null;
}

async function toolSheFetch({ url }, ctx = {}) {
    if (!url || typeof url !== 'string') return 'url argument is required.';
    if (!/^https?:\/\//i.test(url)) return 'Only http and https URLs are supported.';
    const allow = Array.isArray(ctx.fetchAllow) ? ctx.fetchAllow : [];
    let current = url;
    let res;
    for (let hop = 0; hop < 5; hop++) {
        let parsed;
        try {
            parsed = new URL(current);
        } catch {
            return `"${current}" is not a valid URL.`;
        }
        const why = await fetchRefusal(parsed.hostname, allow);
        if (why) return `Refused: ${why}; the AI may not fetch private or local addresses (ai.fetchAllow lists exceptions).`;
        res = await fetch(current, {
            headers: { 'User-Agent': 'she-ai-agent/1.0' },
            signal: AbortSignal.timeout(15000),
            redirect: 'manual',
        });
        const location = res.status >= 300 && res.status < 400 && res.headers.get('location');
        if (!location) break;
        current = new URL(location, current).toString(); // every hop is checked like the first
    }
    if (!res.ok) return `HTTP error ${res.status} ${res.statusText} fetching ${current}`;
    const ct = res.headers.get('content-type') || '';
    const text = await res.text();
    // Strip HTML tags for cleaner text
    const plain = ct.includes('html')
        ? text
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
        : text;
    const truncated = plain.length > MAX_FETCH_CHARS ? plain.slice(0, MAX_FETCH_CHARS) + `\n… (truncated, ${plain.length} chars total)` : plain;
    return `Content of ${url}:\n\n${truncated}`;
}

/** get_mqtt_topic with "topics" (roadmap I39): a list or one filter, one line per topic */
function toolGetMqttTopics(args, store) {
    const { topics, topic, broker } = args || {};
    const hasList = Array.isArray(topics) ? topics.length > 0 : typeof topics === 'string' && topics.trim() !== '';
    if (!hasList) return toolGetMqttTopic({ topic, broker }, store);
    if (!store) return 'MQTT state store not available.';
    const resolved = resolveTopics({ topics, broker }, store);
    if (resolved.error) return resolved.error;
    const out = resolved.topics.map((t) => toolGetMqttTopic({ topic: t, broker }, store));
    if (resolved.note) out.push(resolved.note);
    return out.join('\n');
}

/** the `broker` argument of a tool call: an additional broker's name, or null for the primary */
function brokerName(broker) {
    return typeof broker === 'string' && broker.trim() ? broker.trim() : null;
}

function toolGetMqttTopic({ topic, broker }, store) {
    if (!store) return 'MQTT state store not available.';
    if (!topic || typeof topic !== 'string') return 'topic argument is required.';
    const on = brokerName(broker);
    const obj = store.getObject(StateStore.mqttNamespace(on) + topic);
    if (!obj) return `Topic "${topic}" not found in state store${on ? ` of broker "${on}"` : ''}. Use search_mqtt_topics to discover topics.`;
    const ts = new Date(obj.ts).toISOString();
    const lc = new Date(obj.lc ?? obj.ts).toISOString();
    return `${topic}: ${JSON.stringify(obj.val)}\n  last updated: ${ts}\n  last changed: ${lc}`;
}

const HA_PREFIX = 'ha::';

function haUnavailable(ctx) {
    if (!ctx.ha) return 'Home Assistant is not connected (Settings → Home Assistant).';
    if (!ctx.store) return 'state store not available.';
    return null;
}

function toolSearchHaEntities(args, ctx) {
    const off = haUnavailable(ctx);
    if (off) return off;
    const words = String(args?.query || '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
    const domain = typeof args?.domain === 'string' ? args.domain.trim().toLowerCase().replace(/\.$/, '') : '';
    const state = typeof args?.state === 'string' ? args.state.trim().toLowerCase() : '';
    const offset = Math.max(0, Number(args?.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(args?.limit) || 50));
    const hits = [];
    for (const key of ctx.store.keys(HA_PREFIX).sort()) {
        const rec = ctx.store.get(key);
        if (!rec) continue;
        const id = key.slice(HA_PREFIX.length);
        if (domain && id.split('.')[0] !== domain) continue;
        if (state && String(rec.state).toLowerCase() !== state) continue;
        const name = String(rec.attributes?.friendly_name || '');
        const hay = (id + ' ' + name).toLowerCase();
        if (words.length && !words.every((w) => hay.includes(w))) continue;
        hits.push({ id, name, rec });
    }
    const status = ctx.ha.status ? ctx.ha.status() : 'ready';
    const head = `${hits.length} entit${hits.length === 1 ? 'y' : 'ies'} matched${status !== 'ready' ? ` (connection ${status}: the values may be stale)` : ''}`;
    if (!hits.length) return head + '. Try fewer words, or search_ha_entities with only a domain.';
    const page = hits.slice(offset, offset + limit);
    const lines = page.map(({ id, name, rec }) => {
        const unit = rec.attributes?.unit_of_measurement ? ' ' + rec.attributes.unit_of_measurement : '';
        return `${id}: ${JSON.stringify(rec.state)}${unit}${name ? ` — ${name}` : ''} (changed ${rec.last_changed})`;
    });
    const rest = hits.length - offset - page.length;
    return [head + ':', ...lines, ...(rest > 0 ? [`… ${rest} more: call again with offset ${offset + page.length}, or narrow the query.`] : [])].join('\n');
}

function toolGetHaEntity(args, ctx) {
    const off = haUnavailable(ctx);
    if (off) return off;
    const ids = (Array.isArray(args?.entity_ids) ? args.entity_ids : [])
        .concat(typeof args?.entity_id === 'string' ? [args.entity_id] : [])
        .map((x) => String(x).trim())
        .filter(Boolean)
        .slice(0, 20);
    if (!ids.length) return 'entity_id is required.';
    return ids
        .map((id) => {
            const rec = ctx.store.get(HA_PREFIX + id);
            if (!rec) return `${id}: not found. Use search_ha_entities to find the id.`;
            return `${id}: ${JSON.stringify({ state: rec.state, attributes: rec.attributes, last_changed: rec.last_changed, last_updated: rec.last_updated })}`;
        })
        .join('\n');
}

function toolListShedbDocs({ filter = '', offset = 0, limit = 200 }) {
    try {
        const core = require('./shedb').getCore();
        if (!core) return 'sheDB not initialised.';
        const ids = Object.keys(core.docs).sort();
        const q = String(filter).toLowerCase();
        const filtered = q ? ids.filter((id) => id.toLowerCase().includes(q)) : ids;
        if (filtered.length === 0) return q ? `No documents found matching "${filter}".` : 'No documents in sheDB.';
        const { page, note } = pageOf(filtered, offset, limit, 500, 200);
        return `${page.length} of ${filtered.length} document(s)${note}:\n${page.join('\n')}`;
    } catch (e) {
        return `sheDB not available: ${e.message}`;
    }
}

function toolGetShedbDoc({ id, path: dotted = '' }) {
    if (!id || typeof id !== 'string') return 'id argument is required.';
    try {
        const core = require('./shedb').getCore();
        if (!core) return 'sheDB not initialised.';
        let doc = core.docs[id];
        if (doc === undefined) return `Document "${id}" not found. Use list_shedb_docs to see available IDs.`;
        if (dotted) {
            for (const key of String(dotted).split('.')) {
                if (doc === null || typeof doc !== 'object' || !(key in doc)) return `Document "${id}" has no path "${dotted}".`;
                doc = doc[key];
            }
        }
        return `## ${id}${dotted ? ' › ' + dotted : ''}\n${JSON.stringify(doc, null, 2)}`;
    } catch (e) {
        return `sheDB not available: ${e.message}`;
    }
}

const STATE_ATTRIBUTES = {
    OnOff: ['onOff'],
    LevelControl: ['currentLevel'],
    ColorControl: ['currentHue', 'currentSaturation', 'colorTemperatureMireds'],
    TemperatureMeasurement: ['measuredValue'],
    RelativeHumidityMeasurement: ['measuredValue'],
    IlluminanceMeasurement: ['measuredValue'],
    OccupancySensing: ['occupancy'],
    BooleanState: ['stateValue'],
    DoorLock: ['lockState'],
    WindowCovering: ['currentPositionLiftPercent100ths'],
    Thermostat: ['localTemperature', 'occupiedHeatingSetpoint', 'systemMode'],
    Switch: ['currentPosition'],
    PowerSource: ['batPercentRemaining'],
};

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function matterController() {
    try {
        const controller = require('../matter/controller');
        return typeof controller.listPaired === 'function' ? controller : null;
    } catch {
        return null;
    }
}

async function toolListMatterDevices({ with_state = true, offset = 0, limit = 50 } = {}) {
    const controller = matterController();
    if (!controller) return 'Matter controller not available.';
    const nodes = controller.listPaired();
    if (nodes.length === 0) return 'No Matter devices paired.';
    const { page, note } = pageOf(nodes, offset, limit, 200, 50);
    const lines = [`${page.length} of ${nodes.length} paired Matter device(s)${note}:`];
    for (const n of page) {
        lines.push(`\n### ${n.name || 'Unnamed'} (nodeId: "${n.nodeId}", ${n.online ? 'online' : 'offline'})`);
        let endpoints = [];
        try {
            endpoints = controller.getEndpoints(n.nodeId);
        } catch {
            /* node may be offline */
        }
        for (const ep of endpoints) {
            if (ep.endpointId === 0) continue; // skip root endpoint
            const name = ep.name || String(ep.endpointId);
            let state = '';
            if (with_state && n.online && typeof controller.getAttribute === 'function') {
                const reads = [];
                for (const cluster of ep.clusters || []) {
                    for (const attr of STATE_ATTRIBUTES[cluster] || []) {
                        reads.push(
                            withTimeout(
                                Promise.resolve().then(() => controller.getAttribute(n.nodeId, ep.endpointId, cluster, attr)),
                                3000,
                            ).then(
                                (v) => `${cluster}.${attr}=${JSON.stringify(v)}`,
                                () => null,
                            ),
                        );
                    }
                }
                const got = (await Promise.all(reads)).filter(Boolean);
                if (got.length) state = ` — ${got.join(', ')}`;
            }
            lines.push(`- endpoint "${name}" (id: ${ep.endpointId}): ${(ep.clusters || []).join(', ')}${state}`);
        }
    }
    return lines.join('\n');
}

async function toolGetMatterAttribute({ node, endpoint, cluster, attribute } = {}) {
    if (!node || endpoint === undefined || endpoint === null || endpoint === '' || !cluster || !attribute) return 'node, endpoint, cluster and attribute are required.';
    const controller = matterController();
    if (!controller || typeof controller.getAttribute !== 'function') return 'Matter controller not available.';
    try {
        const ep = Number.isNaN(Number(endpoint)) ? String(endpoint) : Number(endpoint);
        const value = await withTimeout(
            Promise.resolve().then(() => controller.getAttribute(String(node), ep, String(cluster), String(attribute))),
            5000,
        );
        return `${node} / ${endpoint} / ${cluster}.${attribute} = ${JSON.stringify(value)}`;
    } catch (e) {
        return `Could not read ${cluster}.${attribute} of ${node}/${endpoint}: ${e.message}`;
    }
}

// ── Matter and Thread (I44) — read-only views over the controller's modules ──

function matterModule(name) {
    try {
        return require(`../matter/${name}`);
    } catch {
        return null;
    }
}

function resolveNodeId(controller, node) {
    const s = String(node);
    const paired = controller.listPaired();
    const hit = paired.find((n) => n.nodeId === s) ?? paired.find((n) => n.name === s) ?? paired.find((n) => (n.name ?? '').toLowerCase() === s.toLowerCase());
    return hit ? hit.nodeId : null;
}

const fmtJson = (v) => {
    const j = JSON.stringify(v);
    return j.length > 160 ? j.slice(0, 157) + '…' : j;
};

async function toolGetMatterDevice({ node, endpoint, cluster } = {}) {
    const controller = matterController();
    if (!controller) return 'Matter controller not available.';
    if (!node) return 'node is required.';
    const nodeId = resolveNodeId(controller, node);
    if (!nodeId) return `No Matter device "${node}".`;
    const dev = controller.listPaired().find((n) => n.nodeId === nodeId);
    let endpoints;
    try {
        endpoints = controller.getEndpoints(nodeId);
    } catch (e) {
        return `Cannot read ${node}: ${e.message}`;
    }
    const lines = [`### ${dev.name || 'Unnamed'} (nodeId "${nodeId}", ${dev.online ? 'online' : 'offline'})`];
    const dcl = matterModule('dcl');
    if (dcl && typeof controller.getDeviceInfo === 'function') {
        try {
            const info = await withTimeout(controller.getDeviceInfo(nodeId), 3000);
            if (info.vendorName || info.product)
                lines.push(
                    `ledger: ${info.vendorName ?? '?'}${info.product?.productName ? ' · ' + info.product.productName : ''}${info.reported?.softwareVersionString ? ' · firmware ' + info.reported.softwareVersionString : ''}`,
                );
        } catch {
            /* optional */
        }
    }
    const wantEp = endpoint === undefined || endpoint === null || endpoint === '' ? null : String(endpoint);
    const perCluster = cluster ? 1000 : 12;
    for (const ep of endpoints) {
        if (wantEp !== null && String(ep.endpointId) !== wantEp && (ep.name ?? '') !== wantEp) continue;
        const types = (ep.clusters.find((c) => c.name === 'descriptor')?.attrs?.deviceTypeList ?? []).map((t) => `0x${Number(t?.deviceType ?? t).toString(16)}`);
        lines.push(`\n- endpoint ${ep.endpointId}${ep.name ? ` "${ep.name}"` : ''}${types.length ? ` (device types ${types.join(', ')})` : ''}`);
        for (const c of ep.clusters) {
            if (cluster && c.name.toLowerCase() !== String(cluster).toLowerCase()) continue;
            const entries = Object.entries(c.attrs ?? {}).filter(
                ([k]) => !['generatedCommandList', 'acceptedCommandList', 'eventList', 'attributeList', 'clusterRevision', 'featureMap'].includes(k),
            );
            const shown = entries.slice(0, perCluster).map(([k, v]) => `${k}=${fmtJson(v)}`);
            lines.push(`  - ${c.name}: ${shown.join(', ')}${entries.length > perCluster ? ` … ${entries.length - perCluster} more (ask with cluster="${c.name}")` : ''}`);
        }
    }
    return lines.join('\n');
}

async function toolListMatterBindings({ node } = {}) {
    const controller = matterController();
    if (!controller || typeof controller.listBindings !== 'function') return 'Matter controller not available.';
    const want = node ? resolveNodeId(controller, node) : null;
    if (node && !want) return `No Matter device "${node}".`;
    let bindings;
    try {
        bindings = await withTimeout(controller.listBindings(), 8000);
    } catch (e) {
        return `Cannot read the bindings: ${e.message}`;
    }
    const rows = bindings.filter((b) => !want || b.sourceNodeId === want || b.node === want);
    const lines = [];
    if (rows.length === 0) lines.push(want ? `No bindings involve ${node}.` : 'No bindings on any paired device.');
    else {
        lines.push(`${rows.length} binding entr${rows.length === 1 ? 'y' : 'ies'}:`);
        for (const b of rows) {
            const src = `${b.sourceName ?? 'node ' + b.sourceNodeId}/${b.sourceEndpointName ?? 'ep ' + b.sourceEndpointId}`;
            const tgt =
                b.group !== null && b.group !== undefined
                    ? (b.targetName ?? `group ${b.group}`)
                    : b.own
                      ? `${b.targetName ?? 'node ' + b.node}/${b.targetEndpointName ?? 'ep ' + b.endpoint}`
                      : `node ${b.node} ep ${b.endpoint} (that fabric's numbering)`;
            lines.push(`- ${src} → ${tgt}: ${b.clusterName ?? 'cluster ' + b.cluster} [${b.own ? 'she' : 'another controller, fabric ' + b.fabricIndex}]`);
        }
    }
    if (typeof controller.bindingCandidates === 'function') {
        try {
            const c = controller.bindingCandidates();
            const name = (e) => `${e.nodeName ?? 'node ' + e.nodeId}/${e.name ?? 'ep ' + e.endpointId}`;
            lines.push(
                `\nCan be a source (Binding cluster + client cluster): ${c.sources.length ? c.sources.map((e) => `${name(e)} (${e.clusters.map((x) => x.label).join(', ')})`).join('; ') : 'none'}`,
            );
            lines.push(`Can be a target: ${c.targets.length ? c.targets.map((e) => `${name(e)} (${e.clusters.map((x) => x.label).join(', ')})`).join('; ') : 'none'}`);
            if (c.notBindable.length) lines.push(`Cannot bind (button events only — use she.matter.sub): ${c.notBindable.map(name).join('; ')}`);
        } catch {
            /* optional */
        }
    }
    return lines.join('\n');
}

function toolListMatterGroups() {
    const controller = matterController();
    if (!controller || typeof controller.listGroups !== 'function') return 'Matter controller not available.';
    const g = controller.listGroups();
    if (!g.available) return `Groups are not available${g.error ? ': ' + g.error : ''}.`;
    if (!g.groups.length) return 'No Matter groups defined.';
    const lines = [`${g.groups.length} group(s):`];
    for (const x of g.groups) {
        const st = x.state.on === null ? 'state unknown' : x.state.on === 'all' ? 'all on' : x.state.on === 'some' ? `${x.state.onCount} of ${x.state.memberCount} on` : 'all off';
        lines.push(
            `\n### ${x.name} (group id ${x.id}, key set ${x.keySet?.shared ? 'shared' : 'own'}; ${st}${x.state.level !== null ? `, level ${x.state.level}` : ''}) — she.matter.send('group:${x.name}', null, 'onOff', 'on')`,
        );
        for (const m of x.members)
            lines.push(
                `- ${m.name ?? 'node ' + m.nodeId}/${m.endpointName ?? 'ep ' + m.endpointId}: ${m.clusterNames.join(', ')}; ${m.online ? 'online' : 'offline'}; ${m.status}${m.error ? ' (' + m.error + ')' : ''}${m.state.onOff !== null ? '; ' + (m.state.onOff ? 'on' : 'off') : ''}${m.state.level !== null ? ', level ' + m.state.level : ''}`,
            );
    }
    return lines.join('\n');
}

async function toolGetMatterFabrics({ node } = {}) {
    const controller = matterController();
    if (!controller || typeof controller.listFabrics !== 'function') return 'Matter controller not available.';
    if (!node) return 'node is required.';
    const nodeId = resolveNodeId(controller, node);
    if (!nodeId) return `No Matter device "${node}".`;
    try {
        const f = await withTimeout(controller.listFabrics(nodeId), 8000);
        const lines = [
            `${node}: ${f.fabrics.length} fabric(s)${f.supportedFabrics ? ` of ${f.supportedFabrics} supported` : ''}${f.fresh ? '' : ' (from the cache — the device is offline)'}:`,
        ];
        for (const x of f.fabrics)
            lines.push(`- ${x.name}${x.vendorName ? ` (${x.vendorName})` : ''}${x.own ? ' — she' : ''}: fabric index ${x.fabricIndex}, node id there ${x.nodeId}`);
        const w = f.window;
        lines.push(
            w.status
                ? `A pairing window is open${w.codes ? ` (she opened it; manual code ${w.codes.manualCode}, closes ${isoShort(w.codes.expiresAt)})` : ''}.`
                : 'No pairing window open.',
        );
        return lines.join('\n');
    } catch (e) {
        return `Cannot read the fabrics of ${node}: ${e.message}`;
    }
}

function toolGetThreadNetworks() {
    const thread = matterModule('thread');
    if (!thread) return 'Thread discovery not available.';
    const n = thread.listNetworks();
    if (!n.running) return 'Thread discovery is not running (the Matter controller is off).';
    if (!n.networks.length && !n.unknown.length) return 'No Thread border router has announced itself on the LAN (discovery is passive — give it a minute after start).';
    const lines = [`${n.networks.length} Thread network(s):`];
    for (const net of n.networks) {
        lines.push(
            `\n### ${net.networkName ?? 'unnamed'} (ext PAN ID ${net.extPanId}; credentials ${net.datasetKnown ? 'known to she' : 'unknown'}${net.partitions.length > 1 ? `; WARNING ${net.partitions.length} partition IDs — split network` : ''})`,
        );
        for (const br of net.borderRouters) {
            const st = br.state ? `${br.state.role}${br.state.bbrPrimary ? ', primary BBR' : ''}, ${br.state.interfaceStatus}` : 'state unknown';
            lines.push(
                `- ${br.vendorName ?? '?'} ${br.modelName ?? ''}${br.hostname ? ` (${br.hostname.replace(/\.$/, '')})` : ''}: Thread ${br.threadVersion ?? '?'}; ${st}; ${br.addresses.slice(0, 2).join(', ')}; seen ${br.lastSeen ? ago(Date.now() - br.lastSeen) + ' ago' : '?'}${br.rest?.manageable ? `; REST API on :${br.rest.port}${br.rest.node ? ` (${br.rest.node.role}, ${br.rest.node.numOfRouter ?? '?'} routers)` : ''}` : ''}`,
            );
        }
    }
    if (n.unknown.length) lines.push(`\nBorder routers without a network: ${n.unknown.map((b) => `${b.vendorName ?? '?'} ${b.modelName ?? ''}`).join('; ')}`);
    return lines.join('\n');
}

async function toolGetThreadMesh({ node, refresh = false } = {}) {
    const mesh = matterModule('thread-mesh');
    const controller = matterController();
    if (!mesh || !controller) return 'Thread mesh not available.';
    let g;
    try {
        g = refresh ? await withTimeout(mesh.refresh(), 60000) : await withTimeout(mesh.getMesh(), 10000);
    } catch (e) {
        return `Cannot read the mesh: ${e.message}`;
    }
    const want = node ? resolveNodeId(controller, node) : null;
    if (node && !want) return `No Matter device "${node}".`;
    const nameOf = (id) => g.nodes.find((x) => x.id === id)?.name ?? id;
    const nodes = g.nodes
        .filter((n) => n.kind !== 'other')
        .filter((n) => !want || n.nodeId === want || g.links.some((l) => (l.source === `node:${want}` && l.target === n.id) || (l.target === `node:${want}` && l.source === n.id)));
    if (!nodes.length) return want ? `${node} has no Thread or Wi-Fi diagnostics.` : "No Thread device in she's fabric and no border router seen.";
    const lines = [
        `${g.nodes.filter((n) => n.kind === 'thread').length} Thread device(s) in she's fabric, ${g.nodes.filter((n) => n.kind === 'border-router').length} border router(s), ${g.links.filter((l) => l.kind === 'neighbour').length} link(s)${g.lastRefresh ? `; tables read ${ago(Date.now() - g.lastRefresh)} ago` : '; tables from the subscriptions (refresh=true re-reads them)'}${g.meshcop?.nodes ? `; ${g.meshcop.nodes} node(s) seen through a border router (MeshCoP)` : ''}:`,
    ];
    for (const n of nodes.slice(0, 40)) {
        const head =
            n.kind === 'thread'
                ? `${n.name}: ${n.role ?? 'role ?'}${n.rloc16 !== null && n.rloc16 !== undefined ? `, RLOC16 0x${n.rloc16.toString(16)}` : ''}${n.partitionId !== null && n.partitionId !== undefined ? `, partition ${n.partitionId}` : ''}${n.online ? '' : ', OFFLINE'}${n.borderRouter ? ' (border router)' : ''}`
                : n.kind === 'border-router'
                  ? `${n.name} [border router${n.role ? ', ' + n.role : ''}]`
                  : n.kind === 'wifi'
                    ? `${n.name} [Wi-Fi, RSSI ${n.rssi ?? '?'} dBm = ${n.quality}]`
                    : n.kind === 'meshcop'
                      ? `${n.name} [seen through the border router${n.role ? ', ' + n.role : ''}]`
                      : `${n.name} [not paired with she]`;
        const links = g.links
            .filter((l) => l.kind === 'neighbour' && (l.source === n.id || l.target === n.id))
            .slice(0, 8)
            .map(
                (l) =>
                    `${nameOf(l.source === n.id ? l.target : l.source)} LQI ${l.lqi}${l.rssi !== null && l.rssi !== undefined ? ` ${l.rssi} dBm` : ''}${l.isChild ? ' child' : ''}${l.bidirectional === false ? ' one-way' : ''}`,
            );
        lines.push(`- ${head}${links.length ? ` — links: ${links.join('; ')}` : ''}`);
    }
    if (nodes.length > 40) lines.push(`… ${nodes.length - 40} more node(s); ask for one device with node.`);
    const arrows = g.links.filter((l) => l.kind === 'binding');
    if (arrows.length) lines.push(`Bindings: ${arrows.map((l) => `${nameOf(l.source)} → ${nameOf(l.target)}`).join('; ')}`);
    return lines.join('\n');
}

async function toolGetMatterHealth({ node } = {}) {
    const controller = matterController();
    if (!controller) return 'Matter controller not available.';
    const want = node ? resolveNodeId(controller, node) : null;
    if (node && !want) return `No Matter device "${node}".`;
    const lines = [];
    const dh = matterModule('device-health');
    if (dh) {
        const h = dh.listHealth();
        const nodes = h.nodes.filter((n) => !want || n.nodeId === want);
        lines.push(`Devices (${h.val}${h.alerts.length ? `, ${h.alerts.length} alert(s)` : ''}):`);
        for (const n of nodes) {
            const bat = n.battery
                ? `battery ${n.battery.percent !== null ? n.battery.percent + ' %' : (n.battery.level ?? '?')}${n.battery.state && n.battery.state !== 'unknown' ? ' ' + n.battery.state : ''}`
                : 'no battery info';
            lines.push(
                `- ${n.name ?? 'node ' + n.nodeId}: ${n.online === false ? `OFFLINE since ${n.since ? isoShort(n.since) : '?'}` : n.online ? `online since ${n.since ? isoShort(n.since) : '?'}` : 'state unknown'}; last seen ${n.lastSeen ? ago(Date.now() - n.lastSeen) + ' ago' : 'never'}; ${bat}${n.offlineCount7d ? `; ${n.offlineCount7d} offline period(s) in 7 days` : ''}${n.alerts.length ? `; ALERT: ${n.alerts.map((a) => a.message).join('; ')}` : ''}`,
            );
        }
    }
    const th = matterModule('thread-health');
    if (th && !want) {
        const t = th.status();
        lines.push(
            `\nThread (${t.val}): ${t.active.length ? t.active.map((a) => `${a.kind}: ${a.message} (since ${isoShort(a.since)})`).join('; ') : 'no active alert'}${
                t.history.length
                    ? `; last events: ${t.history
                          .slice(0, 3)
                          .map((e) => `${isoShort(e.at)} ${e.event} ${e.kind}`)
                          .join(', ')}`
                    : ''
            }`,
        );
    }
    if (typeof controller.listUpdates === 'function') {
        try {
            const u = await withTimeout(controller.listUpdates(), 5000);
            const avail = u.nodes.filter((n) => n.available && (!want || n.nodeId === want));
            const running = u.nodes.filter((n) => n.pending && (!want || n.nodeId === want));
            if (avail.length || running.length)
                lines.push(
                    `\nFirmware: ${avail
                        .map((n) => `${n.name ?? n.nodeId} ${n.softwareVersionString ?? n.softwareVersion} → ${n.available.softwareVersionString} available`)
                        .concat(running.map((n) => `${n.name ?? n.nodeId} updating (${n.updateStateName ?? n.pending.status})`))
                        .join('; ')}`,
                );
            else if (u.available) lines.push('\nFirmware: no update offered by the ledger for any device.');
        } catch {
            /* optional */
        }
    }
    return lines.join('\n') || 'No health data.';
}

module.exports = {
    TOOL_DEFINITIONS,
    TOOL_DEFINITIONS_ANTHROPIC,
    HA_TOOLS,
    executeTool,
    _internal: {
        isPrivateAddress,
        isLocalName,
        parseDuration,
        valueMatcher,
        pageOf,
        parseTime,
        measurementCandidates,
        thinSeries,
        publishRefusal,
        scriptPathOf,
        resolveTopics,
        fetchTopicSeries,
        influxForHistory,
        gapStr,
        commonTopicPrefix,
    },
};
