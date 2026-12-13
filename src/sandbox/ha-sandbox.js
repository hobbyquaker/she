'use strict';

module.exports = function (she, ctx = {}) {
    const { ha, scriptDomain, onUnload } = ctx;
    let unloaded = false;
    // Keep this lifecycle guard even when no call is pending: an async continuation
    // from a stopped script must not send a new action.
    onUnload?.(() => {
        unloaded = true;
    });

    she.ha = {
        getState: (entityId) => ha?.getState(entityId),
        status: () => ha?.status() ?? 'disabled',

        callService(domain, service, options) {
            let removeUnloadHook;

            const promise = new Promise((resolve, reject) => {
                const controller = new AbortController();
                if (!unloaded) {
                    // This signal is internal, not part of the script options. Passing
                    // it separately preserves HaClient's validation of the original options.
                    removeUnloadHook = onUnload?.(() => controller.abort());
                }

                const call = unloaded ? undefined : ha?.callService(domain, service, options, controller.signal);
                if (!call) {
                    const error = new Error(
                        unloaded ? 'Home Assistant action: script unloaded; action was not sent' : 'Home Assistant action: client is not ready; action was not sent',
                    );

                    error.name = 'HaServiceError';
                    error.code = unloaded ? 'cancelled' : 'not_ready';
                    reject(error);

                    return;
                }

                call.then(resolve, reject);
            }).finally(() => {
                if (typeof removeUnloadHook === 'function') {
                    removeUnloadHook();
                }
            });

            // Handle the returned chain too, not just HaClient's original promise.
            // Scripts can still await it and catch the same rejection.
            promise.catch(() => {});

            return promise;
        },

        subEvent(eventType, callback) {
            if (eventType !== 'automation_triggered' || typeof callback !== 'function') {
                throw new TypeError('she.ha.subEvent: expected automation_triggered and a callback');
            }

            return follow('subEvent', eventType, callback);
        },

        sub(entityId, callback) {
            if (typeof callback !== 'function') {
                throw new TypeError('she.ha.sub: callback is not a function');
            }

            return follow('sub', entityId, callback);
        },
    };

    function follow(method, key, callback) {
        let cancelled = false;
        if (unloaded) {
            return { cancel() {} };
        }

        const deliver = (...args) => {
            if (unloaded || cancelled) {
                return;
            }

            try {
                callback(...args);
            } catch (error) {
                if (!scriptDomain) {
                    throw error;
                }
                // HaClient isolates subscribers with its own catch. Forward script errors
                // here, inside the bound call, so the script domain still handles them.
                scriptDomain.emit('error', error);
            }
        };

        const bound = scriptDomain ? scriptDomain.bind(deliver) : deliver;

        const subscription = ha?.[method](key, bound);
        if (!subscription) {
            return { cancel() {} };
        }

        let removeUnloadHook;

        const cancel = () => {
            if (cancelled) {
                return;
            }

            cancelled = true;
            subscription.cancel();

            if (typeof removeUnloadHook === 'function') {
                removeUnloadHook();
            }
        };

        if (typeof onUnload === 'function') {
            removeUnloadHook = onUnload(cancel);
        }

        return { cancel };
    }
};
