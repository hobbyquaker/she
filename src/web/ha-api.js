'use strict';

const express = require('express');
const { onClientMessage, onClientClose, sendWs } = require('./log-ws');

const router = express.Router();
let _client = null;
let _configured = false;
let _observer;
const _subscribers = new Set();

function metadata() {
    return {
        configured: _configured,
        ...(_client?.metadata() ?? { status: _configured ? 'stale' : 'disabled', eventStatus: _configured ? 'stale' : 'disabled', eventError: null }),
    };
}

function snapshot() {
    return { ...(_client?.snapshot() ?? { revision: 0, entities: [] }), ...metadata() };
}

function init(client, configured) {
    _observer?.cancel();
    _client = client;
    _configured = configured;
    _observer = client?.observe((message) => {
        for (const ws of _subscribers) {
            sendWs(ws, { ...message, configured: _configured });
        }
    });
}

onClientMessage('ha:subscribe', (ws) => {
    if (_subscribers.has(ws)) {
        return;
    }

    _subscribers.add(ws);
    sendWs(ws, { type: 'ha:snapshot', ...snapshot() });
});
onClientMessage('ha:unsubscribe', (ws) => _subscribers.delete(ws));
onClientClose((ws) => _subscribers.delete(ws));
router.get('/status', (_req, res) => res.json(metadata()));
router.get('/state', (_req, res) => res.json(snapshot()));

module.exports = { router, init, metadata };
