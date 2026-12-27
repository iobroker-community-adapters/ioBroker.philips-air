'use strict';

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require('@iobroker/adapter-core');
const {
    createMapping,
    channelOf,
    stateCommon,
    modelsOwningRawKey,
    resolveModel,
    bestMatchingModels,
    isValidFilterTotal,
} = require('./lib/mapping');
const adapterName = require('./package.json').name.split('.').pop();

/**
 * The adapter instance
 *
 */
let adapter;
let airPurifier;
// The selected purifier class (CoAP or HTTP) is loaded lazily in main() depending on the
// configured protocol, so a missing optional `philips-air` dependency cannot crash CoAP users.
let PurifierClass;
// The active (STANDARD + model) mapping, built once in main() from adapter.config.model. Set before
// any 'status' event can fire, so updateStatus() always sees a valid mapping.
let activeMapping;
// All friendly state names the active mapping can produce, built alongside activeMapping. Used by
// updateStatus() to tell genuinely unknown raw device attributes (-> unknownStates.*) apart from
// attributes renameReported() already renamed to a friendly name (-> known, handled above).
let knownNames;
// The selected model's own controls the device has actually reported so far. Its SIZE is what the
// "wrong model?" hint weighs against the number of controls a foreign model would claim: a single
// shared/overlapping raw register (e.g. AC3221's D03105 seen on a CX3550) must not raise the hint,
// but a device that answers eight controls of another model and only one of the selected one must.
const activeModelControlsSeen = new Set();
// With model 'Generic' the hint names the model the device looks like. It takes at least this many
// matching controls: a single register can be shared with a model the device does not belong to.
const MIN_CONTROLS_FOR_MODEL_HINT = 2;
// Raised once the "wrong model?" hint has been logged, so it stays a one-off per adapter run.
let wrongModelWarned = false;
// Raw attribute keys we already logged once as "unknown" this adapter run, so a device that keeps
// reporting the same unmapped D-code does not spam the log on every status frame.
const loggedUnknownKeys = new Set();
// A device answers every control POST with {"status":"success"}, also when it ignores the value
// (GitHub #414) - "success" only means "request parsed". The real confirmation is a status frame that
// reports the written value. Written control states wait here (keyed by state id, e.g.
// "control.childLock") for that frame.
// A written control runs through two phases, both shaped by what real devices do:
//  - 'waiting': not a single frame has arrived yet. The first one can take a long time - an AC2889/10
//    kept its CoAP observe stream quiet for 55 s after subscribing and, when idle, reports in bursts
//    every ~180 s; on HTTP the state is only learned from the next poll. Silence says nothing about
//    the command, so this phase NEVER warns; after confirmMaxWait() the entry is dropped quietly.
//  - 'grace': a frame arrived but still reported the old value. That is no proof either, because a
//    heartbeat can be sent just before the device applies the value. The device gets CONFIRM_GRACE
//    more to report the new value; only then a warning is logged.
/** @typedef {{ name: string, expected: unknown, lastReported: unknown, timer: unknown, phase: 'waiting' | 'grace' }} PendingControl */
/** @type {Map<string, PendingControl>} */
const pendingControls = new Map();
// Last filter totals reported by the device, keyed by the name of the reset button that needs them.
/** @type {Map<string, { total: number, id: string }>} */
const filterResets = new Map();
// Extra time granted after a frame still reported the old value.
const CONFIRM_GRACE = 30000;
// Lower bound for the quiet wait on the very first frame; see confirmMaxWait().
const CONFIRM_MIN_WAIT = 120000;

/**
 * Starts the adapter instance
 *
 * @param [options] adapter options passed through to the ioBroker adapter
 */
function startAdapter(options) {
    // Create the adapter and define its methods
    return (adapter = utils.Adapter(
        Object.assign({}, options, {
            name: adapterName,

            // The ready callback is called when databases are connected and adapter received configuration.
            // start here!
            ready: main, // Main method defined below for readability

            // is called when adapter shuts down - callback has to be called under any circumstances!
            unload: callback => {
                try {
                    for (const pending of pendingControls.values()) {
                        adapter.clearTimeout(pending.timer);
                    }
                    pendingControls.clear();
                    // Tear the transport down FIRST: a status packet arriving after this point would
                    // re-arm timers ("setTimeout called, but adapter is shutting down") and write states
                    // into a database the controller is already closing.
                    airPurifier && airPurifier.destroy();
                    airPurifier = null;
                    // Await the final write before signalling "done". Reporting completion while the
                    // write is still in flight makes the controller close the database underneath it,
                    // which surfaced as "unhandled promise rejection: DB closed" on every stop.
                    Promise.resolve(adapter.setState('info.connection', false, true))
                        .catch(() => {})
                        .then(() => callback());
                } catch {
                    callback();
                }
            },

            // If you need to react to object changes, uncomment the following method.
            // You also need to subscribe to the objects with `adapter.subscribeObjects`, similar to `adapter.subscribeStates`.
            // objectChange: (id, obj) => {
            //     if (obj) {
            //         // The object was changed
            //         adapter.log.info(`object ${id} changed: ${JSON.stringify(obj)}`);
            //     } else {
            //         // The object was deleted
            //         adapter.log.info(`object ${id} deleted`);
            //     }
            // },

            // is called if a subscribed state changes
            stateChange: (id, state) => {
                adapter.log.debug(`State change: ${JSON.stringify(state)}`);
                if (state && !state.ack && id.startsWith(`${adapter.namespace}.control.`)) {
                    const name = id.substring(`${adapter.namespace}.control.`.length);
                    const settings =
                        name === 'function'
                            ? { function: state.val ? 'humidification' : 'purification' }
                            : { [name]: state.val };
                    if (Object.values(activeMapping || {}).some(item => item.reset && item.reset.name === name)) {
                        resetFilter(name, state.val);
                        return;
                    }
                    const stateId = `control.${name}`;
                    try {
                        // Armed before the command is sent: the confirming status frame can arrive
                        // before the POST reply resolves the promise.
                        const pending = airPurifier && expectControl(stateId, name, state.val);
                        const result = airPurifier && airPurifier.control(settings);
                        // control() returns a promise - catch async failures too, otherwise a failed
                        // command produces an unhandled rejection that crashes the adapter.
                        if (result && typeof result.then === 'function') {
                            result
                                .then(reply => {
                                    if (reply && reply.status === 'failed') {
                                        throw new Error(`device replied ${JSON.stringify(reply)}`);
                                    }
                                })
                                .catch(err => {
                                    cancelPendingControl(stateId, pending);
                                    adapter.log.warn(
                                        `Could not control ${name}: ${err && err.message ? err.message : err}`,
                                    );
                                });
                        }
                    } catch (err) {
                        cancelPendingControl(stateId);
                        adapter.log.warn(`Could not control ${name}: ${err.message}`);
                    }
                }
            },
        }),
    ));
}

// Device states are created on demand from the mapping (io-package.json only defines the adapter's
// own infrastructure). Ids already ensured this run are cached so we touch the object DB only once.
const ensuredObjects = new Set();

/**
 * Create the state object once (from a mapping-derived common block) if it does not exist yet, then
 * write the value.
 *
 * @param id the state id (e.g. "status.pm25")
 * @param common the ioBroker object `common` block
 * @param value the value to write (always acknowledged)
 */
async function setDeviceState(id, common, value) {
    if (!ensuredObjects.has(id)) {
        await adapter.setObjectNotExistsAsync(id, { type: 'state', common, native: {} });
        ensuredObjects.add(id);
    }
    await adapter.setStateAsync(id, value, true);
    confirmPendingControl(id, value);
}

/**
 * How long to wait quietly for the first status frame after a control: max(120 s, 10 x aliveTimeout),
 * the same silence the CoAP transport tolerates before it probes the device (staleTimeout in
 * lib/coap.js). Measured on a switched-off AC2889/10: it reports in bursts every ~180 s with 155-160 s
 * of silence in between, and a command is only reflected in the next burst - there is no dedicated
 * reaction frame. A bound of 120 s fell inside every gap and dropped a correct contradiction 267 ms
 * before the frame arrived. On HTTP the frame cannot arrive later than the next poll, so
 * 10 x aliveTimeout is ample there as well.
 *
 * @returns the wait in milliseconds
 */
function confirmMaxWait() {
    const alive = parseInt(adapter.config.aliveTimeout, 10) || 30000;
    return Math.max(CONFIRM_MIN_WAIT, alive * 10);
}

/**
 * Does a reported value represent the written one? Compares the already mapped and coerced value, so
 * a boolean state written as "1" or "true" still counts as a match.
 *
 * @param value the value reported by the device
 * @param expected the written value
 * @returns true if the device reports what was written
 */
function matchesExpected(value, expected) {
    return typeof value === 'boolean'
        ? value === (expected === true || expected === 'true' || Number(expected) === 1)
        : String(value) === String(expected);
}

/**
 * Start waiting for the status frame that confirms a written control (see pendingControls). A
 * previous wait for the same state is replaced. Nothing is ever reset and no command is retried: a
 * wrong reset is worse than a state that stays `ack:false`.
 *
 * @param id the state id (e.g. "control.childLock")
 * @param name the control name used in the log
 * @param expected the written value
 * @returns the new pending entry
 */
function expectControl(id, name, expected) {
    cancelPendingControl(id);
    /** @type {PendingControl} */
    const pending = { name, expected, lastReported: undefined, timer: null, phase: 'waiting' };
    pending.timer = adapter.setTimeout(() => {
        if (pendingControls.get(id) !== pending) {
            return;
        }
        pendingControls.delete(id);
        // Deliberately no warning: that no frame arrived at all describes the connection, not the
        // command. A late frame could even carry a value the user changed on the device meanwhile.
        adapter.log.debug(
            `No status frame reported ${name} within ${confirmMaxWait() / 1000}s after writing it; stopped waiting for the confirmation`,
        );
    }, confirmMaxWait());
    pendingControls.set(id, pending);
    return pending;
}

/**
 * Stop waiting for a control confirmation.
 *
 * @param id the state id
 * @param [pending] only cancel if this entry is still the current one (a newer write may replace it)
 */
function cancelPendingControl(id, pending) {
    const current = pendingControls.get(id);
    if (!current || (pending && current !== pending)) {
        return;
    }
    adapter.clearTimeout(current.timer);
    pendingControls.delete(id);
}

/**
 * Compare a reported (already mapped and coerced) value with a pending control write. A match ends
 * the wait - the normal acknowledged state update already confirms it. The first mismatching frame
 * switches to the grace phase instead of warning; only if the value still differs when that elapses
 * is a warning logged.
 *
 * @param id the state id
 * @param value the value just reported by the device
 */
function confirmPendingControl(id, value) {
    const pending = pendingControls.get(id);
    if (!pending) {
        return;
    }
    if (matchesExpected(value, pending.expected)) {
        cancelPendingControl(id, pending);
        return;
    }
    pending.lastReported = value;
    if (pending.phase !== 'waiting') {
        // Already in the grace phase - keep the newest reported value and let the timer run out.
        return;
    }
    pending.phase = 'grace';
    adapter.clearTimeout(pending.timer);
    pending.timer = adapter.setTimeout(() => {
        if (pendingControls.get(id) !== pending) {
            return;
        }
        pendingControls.delete(id);
        adapter.log.warn(
            `Device accepted ${pending.name}=${pending.expected} but did not apply it (reports ${pending.lastReported})`,
        );
    }, CONFIRM_GRACE);
}

/**
 * Coerce a value to the state's declared type so js-controller never rejects a typed state when a
 * device reports a value outside our known option set (e.g. an unmapped numeric fan/purifier mode
 * for a string-typed control). Only string and boolean are forced; numbers pass through unchanged.
 *
 * @param value the value about to be written
 * @param type the ioBroker `common.type` of the target state
 * @returns the value coerced to match `type`
 */
function coerceToType(value, type) {
    if (value === null || value === undefined) {
        return value;
    }
    if (type === 'string' && typeof value !== 'string') {
        return String(value);
    }
    if (type === 'boolean' && typeof value !== 'boolean') {
        return Boolean(value);
    }
    return value;
}

/**
 * Reset a filter counter: write the total runtime the device reported back as remaining hours. The
 * next status frame has to report that value, otherwise the usual "did not apply it" warning appears.
 *
 * @param name the button name (e.g. "resetFilterCleaning")
 * @param value the written state value; only true triggers the reset
 */
function resetFilter(name, value) {
    if (value !== true && value !== 'true') {
        return;
    }
    const known = filterResets.get(name);
    if (!airPurifier || !known) {
        adapter.log.warn(`Could not run ${name}: the device has not reported its filter runtime yet`);
        return;
    }
    const pending = expectControl(known.id, name, known.total);
    Promise.resolve()
        .then(() => airPurifier.control({ [name]: known.total }))
        .then(reply => {
            if (reply && reply.status === 'failed') {
                throw new Error(`device replied ${JSON.stringify(reply)}`);
            }
            adapter.log.info(`${name}: sent ${known.total} h to the device`);
            return adapter.setStateAsync(`control.${name}`, false, true);
        })
        .catch(err => {
            cancelPendingControl(known.id, pending);
            adapter.log.warn(`Could not control ${name}: ${err && err.message ? err.message : err}`);
        });
}

/**
 * Create the reset button of a filter once the device has reported a usable total runtime.
 *
 * @param item the mapping entry of the remaining hours
 * @param status the renamed status frame
 */
async function updateFilterReset(item, status) {
    const total = status[item.reset.total];
    if (!isValidFilterTotal(total)) {
        return;
    }
    const isNew = !filterResets.has(item.reset.name);
    filterResets.set(item.reset.name, { total, id: `filter.${item.name}` });
    if (isNew) {
        await adapter.setObjectNotExistsAsync(`control.${item.reset.name}`, {
            type: 'state',
            common: { name: item.reset.name, type: 'boolean', role: 'button', read: false, write: true, def: false },
            native: {},
        });
    }
}

async function updateStatus(status, renamedNames) {
    // Which keys of `status` are genuinely mapped attributes. Presence under a friendly name is not
    // enough: a raw key can be spelled exactly like some model's friendly name (the classic `mode`
    // key vs. the AC3221 control D0310C -> `mode`), and treating such a collision as mapped wrote the
    // raw device code into control.mode and hid it from unknownStates (GitHub #150). The protocol
    // layer reports what it actually renamed; the knownNames fallback only guards a caller that does
    // not (no such caller ships with the adapter).
    const mapped = renamedNames instanceof Set ? renamedNames : knownNames;
    // Several raw keys legitimately share one friendly name (e.g. the classic `Runtime` and the
    // new-gen lowercase `uptime` alias both map to `uptime`, `dtrs`/`D03211` both to `timerMinutes`).
    // A device only ever sends one of each pair, but both entries match `status[item.name]`, so guard
    // against writing the same derived state twice per frame.
    const writtenNames = new Set();
    // Outside the loop below: the classic fltsts* entries share the friendly names and come first there.
    for (const item of Object.values(activeMapping)) {
        if (item.reset && mapped.has(item.name)) {
            await updateFilterReset(item, status);
        }
    }
    for (const attr of Object.keys(activeMapping)) {
        const item = activeMapping[attr];
        if (
            !mapped.has(item.name) ||
            !Object.prototype.hasOwnProperty.call(status, item.name) ||
            writtenNames.has(item.name)
        ) {
            continue;
        }
        writtenNames.add(item.name);
        if (item.control) {
            // Resolved per-model controls are the evidence that the selected model matches the
            // device: see activeModelControlsSeen (weighs the "wrong model?" hint in
            // updateUnknownStates below).
            activeModelControlsSeen.add(item.name);
        }
        const channel = channelOf(item);

        // The 'function' state is presented as a humidification on/off switch, not the raw text.
        if (item.name === 'function') {
            await setDeviceState(
                'control.function',
                { name: 'function', type: 'boolean', role: 'switch', read: true, write: true },
                status.function === 'humidification',
            );
            continue;
        }

        // Uptime additionally drives a derived "started" timestamp.
        if (item.name === 'uptime') {
            await setDeviceState('device.uptime', stateCommon(item), status.uptime);
            const date = new Date();
            date.setMilliseconds(date.getMilliseconds() - status.uptime);
            await setDeviceState(
                'device.started',
                { name: 'started', type: 'string', role: 'value.time', read: true, write: false },
                date.toISOString(),
            );
            continue;
        }

        // The error code drives a derived maintenance indicator. Known codes are mapped to a text by
        // renameAttributes; unknown codes stay numeric. Only a known, non-'none' error means real
        // maintenance is required - some models (e.g. AC2889) constantly report an undocumented code
        // (193) while perfectly healthy, which must not raise a false maintenance flag.
        if (item.name === 'error') {
            const isKnownError = typeof status.error === 'string';
            await setDeviceState(
                'device.error',
                stateCommon(item),
                isKnownError ? status.error : `unknown (${status.error})`,
            );
            await setDeviceState(
                'device.maintenance',
                { name: 'maintenance', type: 'boolean', role: 'indicator.maintenance', read: true, write: false },
                isKnownError && status.error !== 'none',
            );
            continue;
        }

        const common = stateCommon(item);
        await setDeviceState(`${channel}.${item.name}`, common, coerceToType(status[item.name], common.type));
    }

    await updateUnknownStates(status, mapped);
}

/**
 * Infer an ioBroker state type from a raw JS value for a genuinely unmapped device attribute.
 *
 * @param value the raw value reported by the device
 * @returns `{ type, value }` - the inferred type and the value coerced to match it
 */
function inferUnknownType(value) {
    if (typeof value === 'number') {
        return { type: 'number', value };
    }
    if (typeof value === 'boolean') {
        return { type: 'boolean', value };
    }
    if (value !== null && typeof value === 'object') {
        // Arrays/objects have no native ioBroker state type - stringify so the value is not lost.
        return { type: 'string', value: JSON.stringify(value) };
    }
    return { type: 'string', value: value === null || value === undefined ? '' : String(value) };
}

/**
 * Catch raw device attributes that renameReported() left untouched because no mapping entry claims
 * them (renameReported only renames/deletes keys it recognizes, so unmapped raw keys survive into
 * updateStatus unchanged). These are genuinely unknown attributes - write them read-only under
 * `unknownStates.<rawKey>` and log each new raw key once so a user can report it for onboarding.
 *
 * @param status the (partially renamed) status object as received by updateStatus
 * @param mapped the friendly names renameReported() actually assigned for this frame
 */
async function updateUnknownStates(status, mapped) {
    // How many controls each OTHER model would claim from this very status frame. Counted over the
    // whole frame (not per key) because only the comparison against the selected model's own
    // resolved controls carries information - see maybeWarnWrongModel() below.
    const foreignControlCount = new Map();
    for (const rawKey of Object.keys(status)) {
        // 'key' is a potential HTTP client secret, never renamed on purpose - never surface it either.
        if (rawKey === 'key' || mapped.has(rawKey)) {
            continue;
        }
        const owners = modelsOwningRawKey(rawKey);
        for (const owner of owners) {
            foreignControlCount.set(owner, (foreignControlCount.get(owner) || 0) + 1);
        }
        if (!loggedUnknownKeys.has(rawKey)) {
            loggedUnknownKeys.add(rawKey);
            if (owners.length) {
                adapter.log.debug(
                    `Raw attribute "${rawKey}" (a control of ${owners.join('/')}) is not mapped for the ` +
                        `selected model "${resolveModel(adapter.config.model)}"; exposed read-only as ` +
                        `unknownStates.${rawKey}.`,
                );
            } else {
                // Reported at info level by default so users notice values worth adding to the adapter.
                // Anyone who does not want that in their info log can move it to debug in the settings.
                adapter.log[adapter.config.logUnknownStatesAsDebug ? 'debug' : 'info'](
                    `Unknown raw device attribute "${rawKey}" (value: ${JSON.stringify(status[rawKey])}) - ` +
                        `exposed read-only as unknownStates.${rawKey}. Please report this to the adapter developer.`,
                );
            }
        }
        const { type, value } = inferUnknownType(status[rawKey]);
        await setDeviceState(
            `unknownStates.${rawKey}`,
            {
                name: rawKey,
                type,
                role: type === 'boolean' ? 'indicator' : type === 'number' ? 'value' : 'text',
                read: true,
                write: false,
            },
            value,
        );
    }
    maybeWarnWrongModel(foreignControlCount);
}

/**
 * Warn once when the status frame looks like it belongs to a different model than the configured
 * one. The signal is a COMPARISON, not a single hit: new-gen models share the D-code namespace, so
 * one overlapping register on an otherwise-working model is just an attribute this model does not
 * map. Only a foreign model that would claim strictly more controls than the selected model has
 * actually resolved is worth telling the user about - that is the AC4236/14 case from GitHub #150,
 * where eight classic AC2889 controls fell through while the single register D03180 (an AC3221
 * control) was enough to make the previous "any control seen" check stay silent.
 *
 * @param foreignControlCount controls each other model would claim from the current status frame
 */
function maybeWarnWrongModel(foreignControlCount) {
    if (wrongModelWarned) {
        return;
    }
    const selectedModel = resolveModel(adapter.config.model);
    // 'Generic' has no controls at all, and it is what a new instance starts with. Name the model
    // the device looks like, so the user knows what to select - at info level, because 'Generic' can
    // also be a deliberate read-only choice. A single register is no evidence (see above).
    if (selectedModel === 'Generic') {
        const { models, count } = bestMatchingModels(foreignControlCount);
        if (count < MIN_CONTROLS_FOR_MODEL_HINT) {
            return;
        }
        wrongModelWarned = true;
        const names = models.map(model => `"${model}"`).join(' or ');
        adapter.log.info(
            `This device reports ${count} control attributes of model ${names}. With the selected model ` +
                `"Generic" they are only exposed read-only under unknownStates.*. To get the controls, ` +
                `select model ${names} in the adapter settings.`,
        );
        return;
    }
    const [bestModel, bestCount] = [...foreignControlCount.entries()]
        .filter(([model]) => model !== selectedModel)
        .sort((a, b) => b[1] - a[1])[0] || [null, 0];
    if (!bestModel || bestCount <= activeModelControlsSeen.size) {
        return;
    }
    wrongModelWarned = true;
    adapter.log.warn(
        `This device reports ${bestCount} control attribute(s) of model ${bestModel}, but only ` +
            `${activeModelControlsSeen.size} of the selected model "${selectedModel}". The controls are ` +
            `exposed read-only under unknownStates.* instead of control.*. If controls are missing, ` +
            `select model "${bestModel}" in the adapter settings.`,
    );
}

async function main() {
    // Reset the connection indicator during startup
    await adapter.setStateAsync('info.connection', false, true);

    if (!adapter.config.host) {
        return adapter.log.warn('No IP defined');
    }

    // Without a usable model setting the adapter runs read-only instead of guessing a model.
    const model = resolveModel(adapter.config.model);
    if (model !== adapter.config.model) {
        adapter.log.warn(
            adapter.config.model
                ? `Unknown device model "${adapter.config.model}" - using "${model}": all values are read, but no controls are created. Please select your device model in the instance settings.`
                : `No device model selected - using "${model}": all values are read, but no controls are created. Please select your device model in the instance settings.`,
        );
    }

    // Build the active (STANDARD + model) mapping before anything can trigger a 'status' event.
    activeMapping = createMapping(adapter.config.model).mapping;
    knownNames = new Set(Object.values(activeMapping).map(item => item.name));

    // In order to get state updates, you need to subscribe to them. The following line adds a subscription for our variable we have created above.
    adapter.subscribeStates('control.*');
    adapter.log.debug(`start with ${adapter.config.host} ${JSON.stringify(adapter.config)}`);

    // Load only the protocol implementation that is actually used.
    try {
        PurifierClass = adapter.config.protocol === 'http' ? require('./lib/http') : require('./lib/coap');
    } catch (err) {
        return adapter.log.error(`Cannot load protocol "${adapter.config.protocol}": ${err.message}`);
    }

    adapter.log.info(
        `Connecting to ${adapter.config.host} using ${adapter.config.protocol === 'http' ? 'HTTP' : 'CoAP'} protocol`,
    );
    airPurifier = new PurifierClass(adapter.config.host, adapter.config, adapter);
    adapter.log.debug('started');

    // unload() clears airPurifier, so a late event from an already torn-down transport is
    // recognisable here and must not reach the database any more.
    airPurifier.on('connected', connected => {
        if (!airPurifier) {
            return;
        }
        adapter.log.debug(connected ? 'connected' : 'disconnected');
        adapter.setState('info.connection', connected, true);
    });

    airPurifier.on('status', async (status, renamedNames) => {
        if (!airPurifier) {
            return;
        }
        adapter.log.debug(`STATUS: ${JSON.stringify(status)}`);
        await updateStatus(status, renamedNames);
    });

    airPurifier.on('info', async status => {
        adapter.log.info(status);
    });

    airPurifier.on('debug', async status => {
        adapter.log.debug(status);
    });

    airPurifier.on('warn', async status => {
        adapter.log.warn(status);
    });

    airPurifier.on('error', async status => {
        adapter.log.error(status);
    });
}

// `module.parent` is deprecated (and untyped) - `require.main` is the current template's way of
// telling "loaded by the js-controller in compact mode" from "started as its own process".
if (require.main !== module) {
    // Export startAdapter in compact mode
    module.exports = startAdapter;
} else {
    // otherwise start the instance directly
    startAdapter();
}
