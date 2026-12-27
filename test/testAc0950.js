'use strict';
const { expect } = require('chai');
const { createMapping } = require('../lib/mapping');
describe('mapping - AC0950', () => {
    const m = createMapping('AC0950');
    it('writes the documented raw values', () => {
        const raw = { auto: 0, sleep: 17, turbo: 18, medium: 19 };
        for (const [mode, code] of Object.entries(raw)) {
            expect(m.buildControlPayload({ mode })).to.deep.equal({ D0310C: code });
        }
        expect(m.buildControlPayload({ power: false })).to.deep.equal({ D03102: 0 });
        expect(m.buildControlPayload({ timerCode: '3h' })).to.deep.equal({ D03110: 4 });
    });
    it('resets exactly one filter with the reported total', () => {
        expect(m.buildControlPayload({ resetFilterCleaning: 360 })).to.deep.equal({ D0520D: 360 });
        expect(m.buildControlPayload({ resetFilterLife: 4800 })).to.deep.equal({ D0540E: 4800 });
    });
    it('refuses unusable totals', () => {
        for (const bad of [0, 65535, true, undefined, '360']) {
            expect(() => m.buildControlPayload({ resetFilterCleaning: bad })).to.throw('Invalid filter total');
        }
    });
    it('keeps other models without a reset', () => {
        expect(createMapping('AC3221').buildControlPayload({ resetFilterCleaning: 360 })).to.deep.equal({});
    });
});
