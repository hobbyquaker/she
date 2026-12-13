'use strict';

// eslint-disable-next-line n/no-deprecated-api -- script callbacks use the daemon's domains
const domain = require('domain');
const haSandbox = require('../../src/sandbox/ha-sandbox');

describe('she.ha sandbox delegation and unload hooks', () => {
    it('validates event subscriptions even while disabled and refuses registration after unload', () => {
        const she = {};
        const hooks = new Set();
        const callback = jest.fn();
        const upstreamCancel = jest.fn();
        const ha = { subEvent: jest.fn(() => ({ cancel: upstreamCancel })) };
        haSandbox(she, {
            ha,
            onUnload: (fn) => {
                hooks.add(fn);

                return () => hooks.delete(fn);
            },
        });
        expect(() => she.ha.subEvent('state_changed', callback)).toThrow(TypeError);
        expect(() => she.ha.subEvent('automation_triggered', null)).toThrow(TypeError);
        const handle = she.ha.subEvent('automation_triggered', callback);
        const deliver = ha.subEvent.mock.calls[0][1];
        deliver({ data: { entity_id: 'automation.evening' } });
        expect(callback).toHaveBeenCalledTimes(1);
        handle.cancel();
        handle.cancel();
        deliver({});
        expect(callback).toHaveBeenCalledTimes(1);
        expect(upstreamCancel).toHaveBeenCalledTimes(1);
        expect(hooks.size).toBe(1);
        she.ha.subEvent('automation_triggered', callback);
        for (const unload of hooks) {
            unload();
        }
        ha.subEvent.mock.calls[1][1]({});
        she.ha.subEvent('automation_triggered', callback).cancel();
        expect(ha.subEvent).toHaveBeenCalledTimes(2);
        expect(callback).toHaveBeenCalledTimes(1);
        expect(upstreamCancel).toHaveBeenCalledTimes(2);
        const disabled = {};
        haSandbox(disabled);
        expect(() => disabled.ha.subEvent('automation_triggered', callback).cancel()).not.toThrow();
        expect(() => disabled.ha.subEvent('*', callback)).toThrow(TypeError);
    });

    it('exposes only HA operations and is inactive without a configured integration', () => {
        const she = {};
        const onUnload = jest.fn();
        haSandbox(she, { onUnload });
        expect(Object.keys(she.ha).sort()).toEqual(['callService', 'getState', 'status', 'sub', 'subEvent']);
        expect(she.ha.status()).toBe('disabled');
        expect(she.ha.getState('light.desk')).toBeUndefined();
        const callback = jest.fn();
        const handle = she.ha.sub('light.desk', callback);
        expect(Object.keys(handle)).toEqual(['cancel']);
        handle.cancel();
        handle.cancel();
        expect(callback).not.toHaveBeenCalled();
        expect(onUnload).toHaveBeenCalledTimes(1); // lifecycle guard, no subscription
        expect(() => she.ha.sub('light.desk', null)).toThrow('she.ha.sub: callback is not a function');
    });

    it.each(['disabled', 'loading', 'ready', 'stale'])('delegates %s status and reads without another cache or copy layer', (status) => {
        const she = {};
        const record = { entity_id: 'light.desk' };
        const ha = { status: () => status, getState: jest.fn(() => record), sub: () => undefined };
        haSandbox(she, { ha });
        expect(she.ha.status()).toBe(status);
        expect(she.ha.getState('light.desk')).toBe(record);
        expect(ha.getState).toHaveBeenCalledWith('light.desk');
        expect(() => she.ha.sub('light.desk', () => {}).cancel()).not.toThrow();
    });

    it('registers cleanup and removes that hook on idempotent manual cancellation', () => {
        const she = {};
        const hooks = new Set();
        const upstreamCancel = jest.fn();
        const ha = { sub: jest.fn(() => ({ cancel: upstreamCancel })) };
        haSandbox(she, {
            ha,
            onUnload: (fn) => {
                hooks.add(fn);

                return () => hooks.delete(fn);
            },
        });
        const callback = jest.fn();
        const handle = she.ha.sub('light.desk', callback);
        expect(hooks.size).toBe(2); // lifecycle guard and subscription
        const deliver = ha.sub.mock.calls[0][1];
        const previous = { state: 'on' };
        deliver(undefined, previous);
        expect(callback).toHaveBeenCalledWith(undefined, previous);
        handle.cancel();
        handle.cancel();
        expect(upstreamCancel).toHaveBeenCalledTimes(1);
        expect(hooks.size).toBe(1);

        const next = she.ha.sub('light.desk', callback);
        for (const unload of hooks) {
            unload();
        }
        next.cancel();
        expect(hooks.size).toBe(1);
        expect(upstreamCancel).toHaveBeenCalledTimes(2);
    });

    it.each(['sub', 'subEvent'])('keeps script hooks and cancellation handles independent (%s)', (method) => {
        const she = {};
        const hooks = [];
        const cancels = [];
        haSandbox(she, {
            ha: {
                [method]: () => {
                    const cancel = jest.fn();
                    cancels.push(cancel);

                    return { cancel };
                },
            },
            onUnload: (fn) => hooks.push(fn), // existing modules also run with hooks that return no remover
        });
        const key = method === 'sub' ? 'light.desk' : 'automation_triggered';
        const a = she.ha[method](key, () => {});
        she.ha[method](key, () => {});
        a.cancel();
        expect(cancels[0]).toHaveBeenCalledTimes(1);
        expect(cancels[1]).not.toHaveBeenCalled();
        for (const unload of hooks) {
            unload();
        }
        expect(cancels[0]).toHaveBeenCalledTimes(1);
        expect(cancels[1]).toHaveBeenCalledTimes(1);
    });

    it.each(['sub', 'subEvent'])('binds callbacks to the script domain and forwards synchronous errors before HaClient can swallow them (%s)', (method) => {
        const scriptDomain = domain.create();
        const errors = [];
        scriptDomain.on('error', (error) => errors.push(error));
        const ha = { [method]: jest.fn(() => ({ cancel() {} })) };
        const she = {};
        haSandbox(she, { ha, scriptDomain });
        const error = new Error('HA script callback failed');
        const callback = jest.fn(() => {
            expect(process.domain).toBe(scriptDomain);
            throw error;
        });
        she.ha[method](method === 'sub' ? 'light.desk' : 'automation_triggered', callback);
        const deliver = ha[method].mock.calls[0][1];
        const priorDomain = process.domain;
        expect(() => deliver({ state: 'off' }, { state: 'on' })).not.toThrow();
        expect(callback).toHaveBeenCalledWith({ state: 'off' }, { state: 'on' });
        expect(errors).toEqual([error]);
        expect(process.domain ?? null).toBe(priorDomain ?? null);
    });

    it('returns a catchable safe rejection when no integration exists, including ignored calls', async () => {
        const she = {};
        const hooks = new Set();
        haSandbox(she, {
            onUnload: (fn) => {
                hooks.add(fn);

                return () => hooks.delete(fn);
            },
        });
        she.ha.callService('light', 'turn_on');
        const promise = she.ha.callService('light', 'turn_on');
        expect(promise).toBeInstanceOf(Promise);
        await expect(promise).rejects.toMatchObject({ name: 'HaServiceError', code: 'not_ready' });
        expect(hooks.size).toBe(1);
    });

    it.each(['resolve', 'reject'])('passes original arguments for client validation and removes settled hooks (%s)', async (outcome) => {
        const she = {};
        const hooks = new Set();
        const result = { context: { id: 'action' } };
        const error = Object.assign(new Error('safe rejection'), { code: 'invalid_arguments' });
        const ha = {
            callService: jest.fn(() => (outcome === 'resolve' ? Promise.resolve(result) : Promise.reject(error))),
        };
        haSandbox(she, {
            ha,
            onUnload: (fn) => {
                hooks.add(fn);

                return () => hooks.delete(fn);
            },
        });
        // Even malformed options are passed unchanged: no second validation layer.
        for (const options of [undefined, null, [], { target: { entity_id: 'light.desk' }, data: { brightness: 128 }, signal: 'not-public' }]) {
            const promise = she.ha.callService('light', 'turn_on', options);
            expect(hooks.size).toBe(2);
            const args = ha.callService.mock.calls.at(-1);
            expect(args.slice(0, 3)).toEqual(['light', 'turn_on', options]);
            expect(args[2]).toBe(options);
            expect(args[3]).toBeInstanceOf(AbortSignal);
            if (outcome === 'resolve') {
                await expect(promise).resolves.toBe(result);
            } else {
                await expect(promise).rejects.toBe(error);
            }
            expect(hooks.size).toBe(1);
            expect(args[3].aborted).toBe(false);
        }
    });

    it('unload cancels only its pending calls and refuses later calls from async continuations', async () => {
        const hooks = [new Set(), new Set()];
        const scripts = [{}, {}];
        const pending = [];
        const ha = {
            callService: jest.fn(
                (_domain, _service, _options, signal) =>
                    new Promise((resolve, reject) => {
                        pending.push({ resolve, signal });
                        signal.addEventListener('abort', () => reject(Object.assign(new Error('waiting cancelled; action may already have executed'), { code: 'cancelled' })), {
                            once: true,
                        });
                    }),
            ),
        };
        for (const [index, she] of scripts.entries()) {
            haSandbox(she, {
                ha,
                onUnload: (fn) => {
                    hooks[index].add(fn);

                    return () => hooks[index].delete(fn);
                },
            });
        }
        const first = scripts[0].ha.callService('light', 'turn_on');
        scripts[0].ha.callService('light', 'turn_off'); // ignored cancellation stays handled
        const other = scripts[1].ha.callService('climate', 'set_temperature');
        for (const unload of hooks[0]) {
            unload();
        }
        await expect(first).rejects.toMatchObject({ code: 'cancelled' });
        expect(pending.map((call) => call.signal.aborted)).toEqual([true, true, false]);
        expect(hooks[0].size).toBe(1);
        await expect(scripts[0].ha.callService('light', 'turn_on')).rejects.toMatchObject({ code: 'cancelled' });
        expect(ha.callService).toHaveBeenCalledTimes(3);
        pending[2].resolve(null);
        await expect(other).resolves.toBeNull();
        expect(hooks[1].size).toBe(1);
    });

    it('keeps caught failures in the calling script domain without emitting an extra domain error', async () => {
        const scriptDomain = domain.create();
        const errors = [];
        scriptDomain.on('error', (error) => errors.push(error));
        const she = {};
        const failure = Object.assign(new Error('safe HA failure'), { code: 'not_ready' });
        haSandbox(she, { ha: { callService: () => Promise.reject(failure) }, scriptDomain });
        await scriptDomain.run(async () => {
            try {
                await she.ha.callService('light', 'turn_on');
                throw new Error('Expected rejection');
            } catch (error) {
                expect(error).toBe(failure);
                expect(process.domain).toBe(scriptDomain);
            }
        });
        expect(errors).toEqual([]);
    });
});
