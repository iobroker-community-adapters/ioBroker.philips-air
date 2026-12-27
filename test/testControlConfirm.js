const { expect } = require('chai');
const EventEmitter = require('node:events');
const path = require('node:path');

// main.js is loaded with a fake adapter-core and a fake CoAP transport, so stateChange() and the
// 'status' event can be driven directly and the confirmation timer can be fired by hand.
let lastPurifier;
class FakePurifier extends EventEmitter {
    constructor() {
        super();
        lastPurifier = this;
        /** @type {(settings?: any) => Promise<any>} */
        this.controlResult = () => Promise.resolve({ status: 'success' });
    }
    control(settings) {
        this.lastSettings = settings;
        return this.controlResult(settings);
    }
    destroy() {}
}

let adapterOptions;
function createFakeAdapter() {
    const adapter = {
        namespace: 'philips-air.0',
        config: { host: '127.0.0.1', model: 'AC2889', protocol: 'coap' },
        warnings: /** @type {string[]} */ ([]),
        timers: new Map(),
        nextTimer: 1,
        log: {
            debug: () => {},
            info: () => {},
            error: () => {},
            warn: msg => adapter.warnings.push(msg),
        },
        setTimeout: (fn, ms) => {
            const handle = adapter.nextTimer++;
            adapter.timers.set(handle, { fn, ms });
            return handle;
        },
        clearTimeout: handle => adapter.timers.delete(handle),
        setState: () => Promise.resolve(),
        setStateAsync: () => Promise.resolve(),
        setObjectNotExistsAsync: () => Promise.resolve(),
        subscribeStates: () => {},
    };
    return adapter;
}

function stub(modulePath, exports) {
    const resolved = require.resolve(modulePath);
    const previous = require.cache[resolved];
    require.cache[resolved] = /** @type {any} */ ({ id: resolved, filename: resolved, loaded: true, exports });
    return () => {
        if (previous) {
            require.cache[resolved] = previous;
        } else {
            delete require.cache[resolved];
        }
    };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

describe('control confirmation (GitHub #414)', () => {
    let restore;
    let startAdapter;
    let adapter;

    before(() => {
        const restoreCore = stub('@iobroker/adapter-core', {
            Adapter: options => {
                adapterOptions = options;
                return Object.assign(createFakeAdapter(), options);
            },
        });
        const restoreCoap = stub(path.join(__dirname, '../lib/coap.js'), FakePurifier);
        const mainPath = require.resolve('../main.js');
        delete require.cache[mainPath];
        startAdapter = require('../main.js');
        restore = () => {
            delete require.cache[mainPath];
            restoreCoap();
            restoreCore();
        };
    });

    after(() => restore());

    beforeEach(async () => {
        adapter = startAdapter();
        await adapterOptions.ready();
    });

    afterEach(done => {
        adapterOptions.unload(() => done());
    });

    function write(name, val) {
        adapterOptions.stateChange(`philips-air.0.control.${name}`, { val, ack: false });
    }

    function report(status) {
        lastPurifier.emit('status', status, new Set(Object.keys(status)));
        return flush();
    }

    function fireTimers() {
        const timers = [...adapter.timers.values()];
        adapter.timers.clear();
        timers.forEach(timer => timer.fn());
    }

    it('creates the AC0950 filter reset button and writes back the reported total', async () => {
        await new Promise(resolve => adapterOptions.unload(() => resolve(undefined)));
        adapter = startAdapter();
        adapter.config.model = 'AC0950';
        const created = [];
        adapter.setObjectNotExistsAsync = id => {
            created.push(id);
            return Promise.resolve();
        };
        await adapterOptions.ready();
        await report({ preFilterCleanInHours: 0, preFilterTotalHours: 360 });
        expect(created).to.include('control.resetFilterCleaning');
        expect(created).to.not.include('control.resetFilterLife');
        write('resetFilterCleaning', false);
        await flush();
        expect(lastPurifier.lastSettings).to.equal(undefined);
        write('resetFilterCleaning', true);
        await flush();
        expect(lastPurifier.lastSettings).to.deep.equal({ resetFilterCleaning: 360 });
        await report({ preFilterCleanInHours: 360, preFilterTotalHours: 360 });
        expect(adapter.timers.size).to.equal(0);
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('cancels the timer without a warning when the frame matches', async () => {
        write('childLock', true);
        await flush();
        expect(adapter.timers.size).to.equal(1);
        // Quiet wait on the first frame: max(CONFIRM_MIN_WAIT, 10 x aliveTimeout) = 300 s here - the
        // same silence the CoAP transport tolerates before probing (staleTimeout).
        expect([...adapter.timers.values()][0].ms).to.equal(300000);
        await report({ childLock: true });
        expect(adapter.timers.size).to.equal(0);
        fireTimers();
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('confirms control.function from the reported text', async () => {
        write('function', true);
        await flush();
        expect(lastPurifier.lastSettings).to.deep.equal({ function: 'humidification' });
        await report({ function: 'humidification' });
        expect(adapter.timers.size).to.equal(0);
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('does not warn on a mismatch followed by a match', async () => {
        write('childLock', true);
        await flush();
        await report({ childLock: false });
        expect(adapter.timers.size).to.equal(1);
        await report({ childLock: true });
        expect(adapter.timers.size).to.equal(0);
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('warns with the reported value when the value still differs after the grace period', async () => {
        write('childLock', true);
        await flush();
        await report({ childLock: false });
        fireTimers(); // the grace timer, not the quiet wait
        expect(adapter.warnings).to.deep.equal([
            'Device accepted childLock=true but did not apply it (reports false)',
        ]);
    });

    it('does not warn when no status frame arrives at all (GitHub #415)', async () => {
        // Measured on an AC2889/10: the CoAP observe stream stayed quiet for 55 s after subscribing,
        // and on HTTP the confirmation cannot arrive before the next poll. Silence describes the
        // connection, not the command - so the wait is given up quietly.
        write('childLock', true);
        await flush();
        fireTimers();
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('grants a grace period after a frame still reported the old value', async () => {
        write('childLock', true);
        await flush();
        expect([...adapter.timers.values()][0].ms).to.equal(300000);
        await report({ childLock: false });
        // The mismatching frame replaces the quiet wait with the shorter grace timer.
        expect(adapter.timers.size).to.equal(1);
        expect([...adapter.timers.values()][0].ms).to.equal(30000);
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('keeps the grace timer running when further frames still report the old value', async () => {
        write('childLock', true);
        await flush();
        await report({ childLock: false });
        const graceHandle = [...adapter.timers.keys()][0];
        await report({ childLock: false });
        expect([...adapter.timers.keys()]).to.deep.equal([graceHandle]);
        fireTimers();
        expect(adapter.warnings).to.deep.equal([
            'Device accepted childLock=true but did not apply it (reports false)',
        ]);
    });

    it('derives the quiet wait from aliveTimeout when that is long', async () => {
        adapter.config.aliveTimeout = 90000;
        write('childLock', true);
        await flush();
        expect([...adapter.timers.values()][0].ms).to.equal(900000);
    });

    it('replaces the pending entry on a new write to the same state', async () => {
        write('childLock', true);
        await flush();
        write('childLock', false);
        await flush();
        expect(adapter.timers.size).to.equal(1);
        await report({ childLock: false });
        expect(adapter.timers.size).to.equal(0);
        expect(adapter.warnings).to.deep.equal([]);
    });

    it('does not wait for a confirmation when the command fails', async () => {
        lastPurifier.controlResult = () => Promise.resolve({ status: 'failed' });
        write('childLock', true);
        await flush();
        expect(adapter.timers.size).to.equal(0);
        expect(adapter.warnings).to.have.length(1);
        expect(adapter.warnings[0]).to.match(/^Could not control childLock/);
    });

    it('clears pending timers on unload', async () => {
        write('childLock', true);
        await flush();
        await new Promise(resolve => adapterOptions.unload(resolve));
        expect(adapter.timers.size).to.equal(0);
    });
});
