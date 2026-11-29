const EventEmitter = require('node:events');
const HttpClient = require('./httpClient');
const { createMapping } = require('./mapping');

// events:
// - 'status', data
// - 'connected', true
// - 'connected', false

// After a control command the device needs a moment to apply the value, and main.js waits for a
// status frame to confirm it (GitHub #414). The HTTP path has no push channel - the confirmation can
// only come from the next poll. Polling is normally aliveTimeout (30 s by default), which is longer
// than the confirmation window, so every control write would warn "no status update" even though the
// device applied the value. Fetch the status shortly after a control instead: it confirms in time and
// it is what a user expects to see after operating the device.
const CONTROL_FOLLOWUP_DELAY = 2000;

/**
 * HTTP client for Philips air purifiers, emitting status/connected/info/debug/error events.
 */
class AirPurifier extends EventEmitter {
    /**
     * @param deviceIp device IP or hostname
     * @param options adapter config (aliveTimeout, reconnectInterval)
     * @param adapter the ioBroker adapter instance (state access and logging)
     */
    constructor(deviceIp, options, adapter) {
        super();
        this.adapter = adapter;
        options = Object.assign({ aliveTimeout: 30000, reconnectInterval: 30000 }, options);

        this.deviceIp = deviceIp;

        // Holds the raw key buffer while connecting and its base64 form once stored in info.key.
        /** @type {Buffer|string} */
        this.clientKey = '';

        /** @type {HttpClient|null} */
        this.client = null;

        this.connected = false;

        // Set once the device has answered over HTTP at least once. It is never reset: a device that
        // spoke HTTP before does not stop supporting it, so a later error must not advise CoAP.
        this.httpProven = false;
        // The protocol hint is emitted at most once per adapter run, not on every retry.
        this._hintShown = false;

        this.aliveTimeout = parseInt(options.aliveTimeout, 10) || 30000;
        this.reconnectInterval = parseInt(options.reconnectInterval, 10) || 30000;

        const m = createMapping(this.adapter.config.model);
        this.renameReported = m.renameReported;
        this.buildControlPayload = m.buildControlPayload;

        this.adapter.getState('info.key', async (err, state) => {
            if (this.destroyed) {
                return;
            }
            if (err) {
                this.emit('error', `Cannot read stored key: ${err.message ? err.message : err}`);
            }
            // On a fresh install there is no stored key yet - start with an empty buffer and let the
            // HTTP client negotiate a new one. Previously Buffer.from(null) threw and crashed startup.
            const storedKey = state && state.val;
            this.clientKey = storedKey ? Buffer.from(storedKey, 'base64') : Buffer.alloc(0);
            this.client = new HttpClient(deviceIp, this.aliveTimeout, this.clientKey);
            // Attempt the first connection immediately; sync() schedules its own retry on failure.
            this.sync();
        });
    }

    /**
     * @returns whether the device is currently connected
     */
    getConnected() {
        return this.connected;
    }

    /**
     * Stop all timers and release the HTTP client.
     */
    destroy() {
        this.destroyed = true;
        this.pingTimeout && this.adapter.clearTimeout(this.pingTimeout);
        this.pingTimeout = null;
        this.reconnectTimeout && this.adapter.clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = null;
        this.client = null;
    }

    /**
     * Persist a refreshed key, mark the connection alive and emit the renamed status.
     *
     * @param status a parsed or raw response from the device
     */
    async processResponse(status) {
        if (!this.client) {
            return;
        }
        // The key only exists once the client negotiated it; without one there is nothing to persist.
        const key = this.client.key && this.client.key.toString('base64');
        if (key && this.clientKey !== key) {
            this.emit('debug', `Update client key: ${this.clientKey}`);
            this.clientKey = key;
            // store new key
            await this.adapter.setStateAsync('info.key', this.clientKey, true);
        }
        if (!this.connected) {
            this.connected = true;
            this.httpProven = true;
            this.emit('connected', true);
            this.emit('info', `Connected to ${this.deviceIp} using HTTP`);
        }
        if (typeof status !== 'object') {
            try {
                status = JSON.parse(status);
            } catch {
                this.emit('error', `Cannot parse: ${status}`);
                return;
            }
        }
        // Hand the assigned friendly names to the listener alongside the status: a raw key can be
        // spelled like a friendly name, so presence in the object does not prove a mapping ran.
        const renamed = this.renameAttributes(status);
        this.emit('status', status, renamed);
    }
    /**
     * Poll the device for status, firmware, filters and wifi, scheduling the next poll or a retry.
     */
    async sync() {
        // The client is created asynchronously once the stored key was read, so a sync scheduled by a
        // timer can still arrive before it exists.
        if (!this.client) {
            return;
        }
        this.emit('debug', `Syncing with ${this.deviceIp} (HTTP)...`);
        try {
            const status = await this.client.getStatus();
            await this.processResponse(status);
            const firmware = await this.client.getFirmware();
            await this.processResponse(firmware);
            const filters = await this.client.getFilters();
            await this.processResponse(filters);
            const wifi = await this.client.getWifi();
            await this.processResponse(wifi);
        } catch (error) {
            // Always surface the failure - previously the first connection error was swallowed because
            // `this.connected` was still false, which left the user without any log output at all.
            // The system error code is what actually tells the user whether the device is down or
            // not speaking HTTP. node:http puts it directly on the error, older fetch-style errors
            // hide it in error.cause - read both so the hint below works either way.
            const message = error && error.message ? error.message : error;
            const code = (error && error.code) || (error && error.cause && error.cause.code);
            const cause = error && error.cause ? ` (${code || error.cause.message || error.cause})` : '';
            this.emit(
                'error',
                `Connection to ${this.deviceIp} (HTTP) failed, retry in ${Math.round(this.reconnectInterval / 1000)}s: ${message}${cause}`,
            );
            // Help the user interpret the failure: a refused/unreachable connection on the HTTP port
            // almost always means the device only supports CoAP. Emit the hint once, not every retry.
            // Only while HTTP never worked: a device that already answered (issue #383, AC3829/10)
            // hit a network problem, not the wrong protocol - advising CoAP there sends the user
            // down the wrong path, and ECONNRESET is exactly the code such a drop produces.
            if (
                !this._hintShown &&
                !this.httpProven &&
                ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(code)
            ) {
                this._hintShown = true;
                this.emit(
                    'info',
                    `The device at ${this.deviceIp} refused or did not answer the HTTP connection (${code}). ` +
                        `Most Philips air devices only support CoAP - try switching "Communication protocol" to "CoAP" in the instance settings.`,
                );
            }
            if (this.connected) {
                this.connected = false;
                this.emit('connected', false);
            }

            this._reconnect();
            return;
        }
        // A sync already in flight when destroy() ran must not schedule the next poll - destroy()
        // has cleared the timers, and re-arming one here would outlive the unload.
        if (this.destroyed) {
            return;
        }
        this.reconnectTimeout && this.adapter.clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = null;

        this.pingTimeout && this.adapter.clearTimeout(this.pingTimeout);
        this.pingTimeout = this.adapter.setTimeout(() => {
            this.pingTimeout = null;
            this.sync();
        }, this.aliveTimeout);
    }

    /**
     * Schedule a single delayed reconnect attempt. It must NOT call sync() directly: sync()'s catch
     * calls _reconnect(), so an immediate sync() here would create a tight retry loop with no delay.
     */
    _reconnect() {
        if (this.destroyed) {
            return;
        }
        this.reconnectTimeout && this.adapter.clearTimeout(this.reconnectTimeout);
        this.pingTimeout && this.adapter.clearTimeout(this.pingTimeout);
        this.pingTimeout = null;

        this.reconnectTimeout = this.adapter.setTimeout(() => {
            this.reconnectTimeout = null;
            this.sync();
        }, this.reconnectInterval);
    }

    /**
     * Send a control command to the device.
     *
     * @param settings mapping of state names to desired values
     * @returns the parsed device response
     */
    control(settings) {
        const client = this.client;
        if (!client) {
            return Promise.reject(new Error(`Cannot control ${this.deviceIp}: not connected yet`));
        }
        const payload = this.buildControlPayload(settings);

        return client.setValues(payload).then(async data => {
            const key = client.key && client.key.toString('base64');
            if (key && this.clientKey !== key) {
                this.emit('debug', `Update client key: ${this.clientKey}`);
                this.clientKey = key;
                // store new key
                await this.adapter.setStateAsync('info.key', this.clientKey, true);
            }

            // Keep parsing the answer, but never re-arm the poll timer once destroy() ran.
            // The follow-up delay (not aliveTimeout) is what lets the confirmation in main.js see the
            // applied value; sync() itself restores the normal interval afterwards.
            if (!this.destroyed) {
                this.pingTimeout && this.adapter.clearTimeout(this.pingTimeout);
                this.pingTimeout = this.adapter.setTimeout(
                    () => this.sync(),
                    Math.min(CONTROL_FOLLOWUP_DELAY, this.aliveTimeout),
                );
            }

            // An empty answer is normal for some firmwares - only a non-empty body that fails to parse
            // is worth an error. Parsing undefined used to log "Cannot parse: undefined" on every command.
            let parsed = data;
            if (data) {
                try {
                    parsed = JSON.parse(data);
                } catch {
                    this.emit('error', `Cannot parse: ${data}`);
                }
            }
            this.emit('debug', `Data: ${JSON.stringify(parsed)}`);
            return parsed;
        });
    }

    /**
     * Rename raw device attributes to friendly state names and map option/typed values in place.
     *
     * @param status the parsed device status object
     * @returns the friendly names that were assigned (see mapping.renameReported)
     */
    renameAttributes(status) {
        return this.renameReported(status);
    }
}

module.exports = AirPurifier;
