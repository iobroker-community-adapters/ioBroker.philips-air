const { expect } = require('chai');
const {
    createMapping,
    channelOf,
    STANDARD_MAPPING,
    MODEL_MAPPING,
    modelsOwningRawKey,
    bestMatchingModels,
    resolveModel,
    DEFAULT_MODEL,
    stateCommon,
    decodeBitfield,
    NEWGEN_ERROR,
} = require('../lib/mapping');

describe('mapping - renameReported (AC2889)', () => {
    const { renameReported } = createMapping('AC2889');

    it('renames attributes, maps options and keeps native types', () => {
        const reported = { pm25: 7, pwr: '1', cl: 0, mode: 'M', om: 'a', name: 'Schlafzimmer' };
        renameReported(reported);
        expect(reported).to.deep.equal({
            pm25: 7,
            power: true,
            childLock: false,
            mode: 'manual',
            fanSpeed: 'auto',
            name: 'Schlafzimmer',
        });
    });

    it('maps known error codes and keeps unknown ones numeric', () => {
        const r = { err: 193 };
        renameReported(r);
        expect(r.error).to.equal('pre-filter must be cleaned');
        const u = { err: 12345 };
        renameReported(u);
        expect(u.error).to.equal(12345);
    });

    it('ignores unknown attributes and tolerates a missing object', () => {
        const r = { somethingUnknown: 5 };
        renameReported(r);
        expect(r).to.deep.equal({ somethingUnknown: 5 });
        expect(() => renameReported(undefined)).to.not.throw();
    });
});

describe('mapping - buildControlPayload (AC2889)', () => {
    const { buildControlPayload } = createMapping('AC2889');

    it('resolves option values back to their raw device codes', () => {
        expect(buildControlPayload({ power: true })).to.deep.equal({ pwr: '1' });
        expect(buildControlPayload({ fanSpeed: 'auto', mode: 'manual' })).to.deep.equal({ om: 'a', mode: 'M' });
        expect(buildControlPayload({ childLock: false })).to.deep.equal({ cl: false });
    });

    it('passes through non-option control values', () => {
        expect(buildControlPayload({ lightBrightness: 50, timerHours: 2 })).to.deep.equal({ aqil: 50, dt: 2 });
    });

    it('only includes control-capable settings', () => {
        // pm25 is read-only (no control flag) and must not end up in the payload
        expect(buildControlPayload({ pm25: 5, power: true })).to.deep.equal({ pwr: '1' });
    });

    it('throws for an invalid option value', () => {
        expect(() => buildControlPayload({ fanSpeed: 'hurricane' })).to.throw(/Invalid option for fanSpeed/);
    });
});

describe('mapping - CX3550', () => {
    const { renameReported, buildControlPayload, mapping } = createMapping('CX3550');

    it('maps CX3550 reported values with generic names and keeps timer read-only', () => {
        const reported = {
            D01S03: 'Ventilator',
            D01S05: 'CX3550/01',
            D03102: 1,
            D0310C: -126,
            D0310D: 3,
            D0320F: 23040,
            D03110: '2h',
            D03211: 120,
            D03130: 100,
        };
        renameReported(reported);
        expect(reported).to.deep.equal({
            name: 'Ventilator',
            modelId: 'CX3550/01',
            power: true,
            mode: 'naturalBreeze',
            fanSpeedReported: 'speed3',
            oscillation: true,
            timerCode: '2h',
            timerMinutes: 120,
            beep: true,
        });
    });

    it('maps CX3550 control/status values as soon as they are reported', () => {
        const reported = {
            D03102: 1,
            D0310C: 17,
            D0310D: 2,
            D0320F: 23040,
            D03130: 100,
        };
        renameReported(reported);
        expect(reported).to.deep.equal({
            power: true,
            mode: 'sleep',
            fanSpeedReported: 'speed2',
            oscillation: true,
            beep: true,
        });
    });

    it('builds numeric CX3550 control payloads without timer controls, oscillation write uses raw 90', () => {
        expect(
            buildControlPayload({
                power: true,
                mode: 'sleep',
                oscillation: true,
                beep: false,
                timerCode: '2h',
                timerMinutes: 120,
            }),
        ).to.deep.equal({
            D03102: 1,
            D0310C: 17,
            D0320F: 90,
            D03130: 0,
        });
    });

    it('places CX3550 writable states under control and reported speed/timers under status', () => {
        const expectedPaths = {
            D03102: 'control.power',
            D0310C: 'control.mode',
            D0320F: 'control.oscillation',
            D03130: 'control.beep',
            D0310D: 'status.fanSpeedReported',
            D03110: 'status.timerCode',
            D03211: 'status.timerMinutes',
        };

        Object.entries(expectedPaths).forEach(([attr, path]) => {
            const item = mapping[attr];
            expect(`${channelOf(item)}.${item.name}`).to.equal(path);
        });
    });

    it('carries verbatim metadata required for correct raw en/decoding (Datentreue-Checkliste)', () => {
        expect(mapping.D03102).to.include({ control: true, rawType: 'number' });
        expect(mapping.D03102.options).to.deep.equal({ 1: true, 0: false });

        expect(mapping.D0310C).to.include({ control: true, rawType: 'number', role: 'level.mode' });
        expect(mapping.D0310C.options).to.deep.equal({
            1: 'speed1',
            2: 'speed2',
            3: 'speed3',
            17: 'sleep',
            '-126': 'naturalBreeze',
        });

        expect(mapping.D0320F).to.include({ control: true, rawType: 'number' });
        expect(mapping.D0320F.options).to.deep.equal({ 23040: true, 0: false });
        expect(mapping.D0320F.writeOptions).to.deep.equal({ 90: true, 0: false });

        expect(mapping.D03130).to.include({ control: true, rawType: 'number' });
        expect(mapping.D03130.options).to.deep.equal({ 100: true, 0: false });

        expect(mapping.D03110.type).to.equal('string');
        expect(mapping.D03110.control).to.be.undefined;
    });

    it('exposes the fan-only registers D0310A/D03105 read-only under device.* (no invented heater/light semantics)', () => {
        // The CX3550 fan reports D0310A (=1) and D03105 (=100) but has neither a heater nor a display,
        // so they are exposed read-only under their raw code - never mislabelled as circulation/backlight.
        ['D0310A', 'D03105'].forEach(attr => {
            expect(mapping[attr]).to.include({ device: true, type: 'number' });
            expect(mapping[attr].control).to.be.undefined;
            expect(channelOf(mapping[attr])).to.equal('device');
        });
        const reported = { D0310A: 1, D03105: 100 };
        renameReported(reported);
        // Renamed to themselves (raw code = friendly name), native number kept - so they land in a
        // known device.* state instead of unknownStates.
        expect(reported).to.deep.equal({ D0310A: 1, D03105: 100 });
    });
});

describe('mapping - CX7550', () => {
    const { renameReported, buildControlPayload, mapping } = createMapping('CX7550');

    it('maps the full live status frame of a CX7550/01 (GitHub #372)', () => {
        const reported = {
            D01S03: 'Turmventilator',
            D01S04: 'Babel',
            D01S05: 'CX7550/01',
            D01S12: '0.2.9',
            D03102: 1,
            D03104: 100,
            D03105: 123,
            D0310C: 82,
            D0310D: 82,
            D0320F: 0,
            D03110: 0,
            D03211: 0,
            D03224: 240,
            D0312A: 7,
            D0312B: 7,
            D03130: 100,
        };
        renameReported(reported);
        expect(reported).to.deep.equal({
            name: 'Turmventilator',
            platform: 'Babel',
            modelId: 'CX7550/01',
            softwareVersion: '0.2.9',
            power: true,
            temperatureColorDisplay: true,
            displayBrightness: 'high',
            mode: 'speed12',
            fanSpeedReported: 'speed12',
            oscillation: false,
            timerCode: 'off',
            timerMinutes: 0,
            temperature: 24,
            persistentDisplay: 'fanSpeed',
            persistentDisplayReported: 'fanSpeed',
            beep: true,
        });
    });

    it('covers all twelve speeds plus AutoAdapt, sleep and natural breeze', () => {
        const rawToFriendly = {
            0: 'auto',
            1: 'speed1',
            2: 'speed2',
            3: 'speed3',
            4: 'speed4',
            5: 'speed5',
            6: 'speed6',
            7: 'speed7',
            8: 'speed8',
            9: 'speed9',
            10: 'speed10',
            17: 'sleep',
            81: 'speed11',
            82: 'speed12',
            '-126': 'naturalBreeze',
        };
        Object.entries(rawToFriendly).forEach(([raw, friendly]) => {
            const reported = { D0310C: Number(raw) };
            renameReported(reported);
            expect(reported.mode).to.equal(friendly);
            // Round trip: the friendly value must resolve back to the very same raw code.
            expect(buildControlPayload({ mode: friendly })).to.deep.equal({ D0310C: Number(raw) });
        });
    });

    it('overrides the shared reported-speed entry so speeds 5-12 do not stay raw numbers', () => {
        [5, 6, 7, 8, 9, 10].forEach(raw => {
            const reported = { D0310D: raw };
            renameReported(reported);
            expect(reported.fanSpeedReported).to.equal(`speed${raw}`);
        });
        const high = { D0310D: 81 };
        renameReported(high);
        expect(high.fanSpeedReported).to.equal('speed11');
        expect(mapping.D0310D.control).to.be.undefined;
    });

    it('uses raw 80 for oscillation on both read and write (not the CX3550 23040/90 pair)', () => {
        const reported = { D0320F: 80 };
        renameReported(reported);
        expect(reported.oscillation).to.be.true;
        expect(mapping.D0320F.writeOptions).to.be.undefined;
        expect(buildControlPayload({ oscillation: true })).to.deep.equal({ D0320F: 80 });
        expect(buildControlPayload({ oscillation: false })).to.deep.equal({ D0320F: 0 });
    });

    it('exposes the timer as a writable control with friendly durations', () => {
        expect(channelOf(mapping.D03110)).to.equal('control');
        const rawToFriendly = {
            0: 'off',
            2: '1h',
            3: '2h',
            4: '3h',
            5: '4h',
            6: '5h',
            7: '6h',
            8: '7h',
            9: '8h',
            10: '9h',
            11: '10h',
            12: '11h',
            13: '12h',
        };
        Object.entries(rawToFriendly).forEach(([raw, friendly]) => {
            const reported = { D03110: Number(raw) };
            renameReported(reported);
            expect(reported.timerCode).to.equal(friendly);
            expect(buildControlPayload({ timerCode: friendly })).to.deep.equal({ D03110: Number(raw) });
        });
    });

    it('scales the room temperature register from tenths of a degree', () => {
        [
            [240, 24],
            [255, 25.5],
            [0, 0],
        ].forEach(([raw, expected]) => {
            const reported = { D03224: raw };
            renameReported(reported);
            expect(reported.temperature).to.equal(expected);
        });
        // Reuses the friendly name of the classic `temp` key - a device sends only one of the two.
        expect(mapping.D03224.name).to.equal(STANDARD_MAPPING.temp.name);
        expect(mapping.D03224.control).to.be.undefined;
    });

    it('maps the display group this model adds on top of the CX3550 controls', () => {
        expect(buildControlPayload({ displayBrightness: 'low' })).to.deep.equal({ D03105: 115 });
        expect(buildControlPayload({ temperatureColorDisplay: false })).to.deep.equal({ D03104: 0 });
        expect(buildControlPayload({ persistentDisplay: 'temperature' })).to.deep.equal({ D0312A: 5 });
        // The echoed setting is status only, never writable.
        expect(channelOf(mapping.D0312B)).to.equal('status');
        expect(buildControlPayload({ persistentDisplayReported: 'temperature' })).to.deep.equal({});
    });

    it('leaves the still-undecoded registers unmapped so they surface as unknownStates', () => {
        ['D0310A', 'D03133', 'D03240', 'D0313B'].forEach(attr => {
            expect(mapping).to.not.have.property(attr);
        });
        const reported = { D03133: 1, D0313B: 20 };
        renameReported(reported);
        expect(reported).to.deep.equal({ D03133: 1, D0313B: 20 });
    });

    it('places the writable states under control and the reported ones under status', () => {
        const expectedPaths = {
            D03102: 'control.power',
            D0310C: 'control.mode',
            D0320F: 'control.oscillation',
            D03110: 'control.timerCode',
            D03130: 'control.beep',
            D03105: 'control.displayBrightness',
            D03104: 'control.temperatureColorDisplay',
            D0312A: 'control.persistentDisplay',
            D0310D: 'status.fanSpeedReported',
            D0312B: 'status.persistentDisplayReported',
            D03211: 'status.timerMinutes',
            D03224: 'status.temperature',
        };

        Object.entries(expectedPaths).forEach(([attr, path]) => {
            const item = mapping[attr];
            expect(`${channelOf(item)}.${item.name}`).to.equal(path);
        });
    });

    it('does not leak its raw values into the CX3550 table', () => {
        // Both fans share the D-code namespace with different values - the whole point of the
        // per-model table. Guard the pairs that actually differ.
        const cx3550 = createMapping('CX3550');
        expect(cx3550.buildControlPayload({ oscillation: true })).to.deep.equal({ D0320F: 90 });
        expect(cx3550.mapping.D0310C.options[82]).to.be.undefined;
        expect(cx3550.mapping.D03110.control).to.be.undefined;
        expect(cx3550.mapping.D03105.control).to.be.undefined;
    });
});

describe('mapping - child lock of the classic family (GitHub #411)', () => {
    // The AC4236/14 reports `"cl":false` as a JSON boolean next to digit-string switches such as
    // `"pwr":"1"`, and it ignored the child lock command as long as the adapter wrote `"cl":"1"`.
    const { renameReported, buildControlPayload, mapping } = createMapping('AC2889');

    it('reads the boolean the device reports and still accepts a digit', () => {
        const asBoolean = { cl: false };
        renameReported(asBoolean);
        expect(asBoolean).to.deep.equal({ childLock: false });
        const asDigit = { cl: '1' };
        renameReported(asDigit);
        expect(asDigit).to.deep.equal({ childLock: true });
    });

    it('writes a real boolean, not a digit string', () => {
        expect(mapping.cl).to.include({ control: true, rawType: 'boolean' });
        expect(buildControlPayload({ childLock: true })).to.deep.equal({ cl: true });
        expect(buildControlPayload({ childLock: false })).to.deep.equal({ cl: false });
    });

    it('leaves the digit-string switches of the same family alone', () => {
        expect(buildControlPayload({ power: true, buttonLight: false })).to.deep.equal({ pwr: '1', uil: '0' });
    });
});

describe('mapping - boolean controls written as text', () => {
    // ioBroker states can be written as the string "true"/"false" (script, VIS widget, REST call).
    // Loose equality does not save us here - `false == 'false'` is false - so without normalization
    // the write was rejected with "Invalid option" and the command never reached the device.
    it('accepts "true"/"false" for boolean controls of every model', () => {
        expect(createMapping('CX7550').buildControlPayload({ power: 'false' })).to.deep.equal({ D03102: 0 });
        expect(createMapping('CX7550').buildControlPayload({ power: 'true' })).to.deep.equal({ D03102: 1 });
        expect(createMapping('CX3550').buildControlPayload({ oscillation: 'false' })).to.deep.equal({ D0320F: 0 });
        expect(createMapping('AC2889').buildControlPayload({ childLock: 'true' })).to.deep.equal({ cl: true });
    });

    it('still rejects a value that is not a valid option', () => {
        expect(() => createMapping('CX7550').buildControlPayload({ power: 'yes' })).to.throw(
            /Invalid option for power/,
        );
    });

    it('does not touch non-boolean option values that happen to be strings', () => {
        expect(createMapping('CX7550').buildControlPayload({ mode: 'sleep' })).to.deep.equal({ D0310C: 17 });
    });
});

describe('mapping - AC3221', () => {
    const { renameReported, mapping } = createMapping('AC3221');

    it('D0310C covers all 10 emitted values with the corrected labels (no fall-through)', () => {
        const rawToFriendly = {
            '-16': 'off',
            0: 'auto',
            1: 'speed1',
            2: 'speed2',
            3: 'speed3',
            4: 'speed4',
            5: 'speed5',
            17: 'sleep',
            18: 'turbo',
            19: 'medium',
        };
        Object.entries(rawToFriendly).forEach(([raw, friendly]) => {
            const reported = { D0310C: Number(raw) };
            renameReported(reported);
            expect(reported.mode).to.equal(friendly);
        });
    });

    it('maps the corrected D03105 display brightness options', () => {
        const reported = { D03105: 101 };
        renameReported(reported);
        expect(reported.displayBrightness).to.equal('auto');
    });

    it('keeps D03110 (timer) read-only with an explicit string type', () => {
        expect(mapping.D03110.type).to.equal('string');
        expect(mapping.D03110.control).to.be.undefined;
    });
});

describe('mapping - AC3737', () => {
    const { renameReported, mapping } = createMapping('AC3737');

    // The complete status frame from GitHub #407, captured on an AC3737/10 that was powered on in
    // auto mode, humidifying with the tank in place, target humidity 70 %, room 53 % / 23.2 °C.
    // The readings of the follow-up measurement series on the same device (#407, 2026-11-03) are
    // quoted in the assertions below, because several of them only make sense as a pair of values.
    const frame = () => ({
        D01102: 4,
        D01S03: 'Obergeschoss ',
        D01S04: 'Carnation',
        D01S05: 'AC3737/10',
        D01107: 0,
        D01108: 3,
        D01109: 1,
        D0110A: 0,
        D0110B: 0,
        D0110C: 3,
        D0110F: 3,
        D01S12: '1.0.4',
        D01213: 0,
        MCUBoot: true,
        D03102: 1,
        D03103: 0,
        D03105: 0,
        D03106: 2,
        D0310A: 4,
        D0310B: 1,
        D0310C: 0,
        D03120: 1,
        D03221: 1,
        D03224: 233,
        D03125: 53,
        D03128: 70,
        D0312A: 6,
        D0312B: 6,
        D0312C: 0,
        D03240: 0,
        D05102: 3,
        D05207: 720,
        D05408: 4800,
        D0520D: 720,
        D0540E: 4800,
        D05212: 2400,
        D05213: 1994,
    });

    it('names the confirmed readings and controls of the #407 frame', () => {
        const reported = frame();
        renameReported(reported);
        expect(reported.power, 'power').to.equal(true);
        expect(reported.mode, 'mode').to.equal('auto');
        expect(reported.childLock, 'childLock').to.equal(false);
        expect(reported.displayBrightness, 'displayBrightness').to.equal('off');
        expect(reported.targetHumidity, 'targetHumidity').to.equal(70);
        expect(reported.pm25, 'pm25').to.equal(1);
        expect(reported.allergenIndex, 'allergenIndex').to.equal(1);
        expect(reported.humidity, 'humidity').to.equal(53);
        // scale 10: the register carries tenths of a degree.
        expect(reported.temperature, 'temperature').to.equal(23.3);
        expect(reported.preFilterCleanInHours, 'preFilterCleanInHours').to.equal(720);
        expect(reported.preFilterTotalHours, 'preFilterTotalHours').to.equal(720);
        // The 4800 pair is the humidifier wick (app: "humidifier filter 97 %" against 4656/4800,
        // and the reporter's last filter change was the wick), so this model must NOT inherit the
        // AC3221 'hepaFilter' name for it. With the pre-filter pinned at 720 h and the device
        // reporting exactly three pairs, the 2400 pair is the remaining air filter by elimination
        // (#407: 1994/2400 in the first frame, while the other two read 100 %).
        expect(reported.wickFilterReplaceInHours, 'wickFilterReplaceInHours').to.equal(4800);
        expect(reported.wickFilterTotalHours, 'wickFilterTotalHours').to.equal(4800);
        expect(reported.hepaFilterReplaceInHours, 'hepaFilterReplaceInHours').to.equal(1994);
        expect(reported.hepaFilterTotalHours, 'hepaFilterTotalHours').to.equal(2400);
        // Measured by pulling the water tank: 4 = tank seated, 2 = tank removed. With the tank in
        // but empty it stays 4, which is why it is not called 'humidifierReady' (#407, 2026-11-05).
        expect(reported.waterTankPresent, 'waterTankPresent').to.equal(true);
        // Measured by switching the preferred index in the app: allergen 0, PM2.5 1, humidity 6.
        expect(reported.preferredIndex, 'preferredIndex').to.equal('humidity');
    });

    // Guard against a future "helpful" completion of the profile: what is left here is what the
    // measurement series could NOT settle, so it must keep falling through to unknownStates.* until
    // somebody measures it (same rule as the AC3221 block).
    it('leaves the unconfirmed registers unmapped so they stay raw', () => {
        ['D0312B', 'D03106', 'D0310B', 'D0312C', 'D05102'].forEach(key => {
            expect(mapping[key], `${key} must stay unmapped`).to.be.undefined;
        });

        const reported = frame();
        renameReported(reported);
        // Follows the tank (6 in, 1 out, still 6 with the tank in but empty), so it only duplicates
        // D0310A in a worse encoding; kongo09's 'humidifying' is ruled out by the CX7550 reporting
        // 7 here without having a humidifier at all.
        expect(reported.D0312B, 'humidifying candidate stays raw').to.equal(6);
    });

    // The dry-run series (#407, 2026-11-05) is what lifted this register out of unknownStates.*:
    // 0 with water, -16128 once the tank ran dry, 0 again after refilling - and -16128 is 0xC100,
    // which the shared `err` table has called 'no water' all along.
    it('reads the error register with the classic code numbers, signed', () => {
        const dry = frame();
        dry.D03240 = -16128;
        renameReported(dry);
        expect(dry.error, 'no water while the tank is dry').to.equal('no water');
        expect(dry.D03240, 'the raw key is consumed').to.be.undefined;

        const wet = frame();
        renameReported(wet);
        expect(wet.error, 'none while the tank has water').to.equal('none');

        // Since GitHub #423 the register is decoded as a bit field, so the classic table's codes
        // resolve too: -16381 = 0xC003 has bits 0/1 set. That is no longer guessing - an AC3421/13
        // measured 0x8000 / 0xC001 / 0xC101, which shows the encoding (see NEWGEN_ERROR).
        const filter = frame();
        filter.D03240 = -16381;
        renameReported(filter);
        expect(filter.error, 'the classic pre-filter code resolves').to.equal('pre-filter must be cleaned');

        // A code without the warning bit is still unknown and stays a number, so updateStatus()
        // reports it as 'unknown (<n>)' without raising the maintenance flag.
        const other = frame();
        other.D03240 = 12345;
        renameReported(other);
        expect(other.error, 'a code without the warning bit stays numeric').to.equal(12345);
    });

    it('exposes the humidity target as a control and the sensors read-only', () => {
        expect(mapping.D03128.control, 'targetHumidity is writable').to.be.true;
        expect(mapping.D03128.unit).to.equal('%');
        ['D03221', 'D03120', 'D03125', 'D03224'].forEach(key => {
            expect(mapping[key].control, `${key} stays read-only`).to.be.undefined;
        });
    });

    it('offers only the modes this device actually exposes', () => {
        // Measured in the app (#407, 2026-11-03): auto 0, speed1 1, speed2 2, sleep 17, turbo 18.
        // The AC3221 levels 3/4/5 and 19 are unreachable here and must not sit in the dropdown, and
        // neither must the AC3221's '-16' (off): never reported by this device, and as a control
        // entry it would write -16 to it (#407, 2026-11-05).
        expect(Object.keys(mapping.D0310C.options).sort()).to.deep.equal(['0', '1', '17', '18', '2']);
        // Writing the mode is confirmed on hardware, and D0310C alone is enough for it.
        expect(mapping.D0310C.control, 'mode is writable').to.be.true;
    });

    it('keeps the two measured humidifier registers read-only', () => {
        // D0310A has nothing to write, and the device overrides a written preferred index within
        // seconds while humidifying - a control that visibly does not stick is worse than none.
        expect(mapping.D0310A.control, 'waterTankPresent stays read-only').to.be.undefined;
        expect(mapping.D0312A.control, 'preferredIndex stays read-only').to.be.undefined;
    });
});

describe('mapping - Generic', () => {
    it('has no controls, so unmapped attributes stay untouched (handled upstream as unknownStates)', () => {
        const { mapping, renameReported } = createMapping('Generic');
        expect(MODEL_MAPPING.Generic).to.deep.equal({});
        expect(Object.values(mapping).some(item => item.control)).to.be.false;

        const reported = { someUnmappedDCode: 42 };
        renameReported(reported);
        expect(reported).to.deep.equal({ someUnmappedDCode: 42 });
    });
});

describe('mapping - createMapping fallback', () => {
    const expectReadOnly = model => {
        const { mapping } = createMapping(model);
        expect(mapping).to.deep.equal(createMapping('Generic').mapping);
        expect(Object.values(mapping).some(item => item.control)).to.be.false;
        expect(mapping.pwr, 'no classic control').to.be.undefined;
        expect(mapping.D03102, 'no next-generation control').to.be.undefined;
    };

    it('falls back to Generic (no controls) for a missing or empty model', () => {
        expectReadOnly(undefined);
        expectReadOnly(null);
        expectReadOnly('');
    });

    it('falls back to Generic (no controls) for an unknown/mistyped model string', () => {
        expectReadOnly('AC2889-typo');
        // Names inherited from Object.prototype must not pass as a model either.
        expectReadOnly('constructor');
    });

    it('resolveModel keeps every known model and maps everything else to the default', () => {
        for (const model of Object.keys(MODEL_MAPPING)) {
            expect(resolveModel(model)).to.equal(model);
        }
        expect(DEFAULT_MODEL).to.equal('Generic');
        expect(resolveModel(undefined)).to.equal(DEFAULT_MODEL);
        expect(resolveModel('')).to.equal(DEFAULT_MODEL);
        expect(resolveModel('AC2889-typo')).to.equal(DEFAULT_MODEL);
    });

    it('ships Generic as the default model in io-package.json and in the admin settings', () => {
        expect(require('../io-package.json').native.model).to.equal(DEFAULT_MODEL);
        expect(require('../admin/jsonConfig.json').items.model.default).to.equal(DEFAULT_MODEL);
    });
});

describe('mapping - STANDARD_MAPPING', () => {
    it('is a non-empty shared object used by all models', () => {
        expect(STANDARD_MAPPING).to.be.an('object');
        expect(Object.keys(STANDARD_MAPPING).length).to.be.greaterThan(15);
        expect(STANDARD_MAPPING.err.name).to.equal('error');
    });

    it('does not contain the model-specific control D-codes (only one model is ever active)', () => {
        ['D03102', 'D0310C', 'D03130'].forEach(attr => {
            expect(STANDARD_MAPPING).to.not.have.property(attr);
        });
    });

    it('does not expose D03105 as a control state for AC2889/CX3550', () => {
        // AC2889 has no D03105 at all; CX3550 exposes it read-only (device.*), never as a control.
        expect(createMapping('AC2889').mapping).to.not.have.property('D03105');
        const cx = createMapping('CX3550').mapping;
        expect(cx).to.have.property('D03105');
        expect(cx.D03105.control).to.be.undefined;
        expect(cx.D03105.device).to.be.true;
    });

    it('maps diagnostic/telemetry keys as read-only device.* states (Umbau-Schritt 4, Part A)', () => {
        const diagnosticKeys = ['rssi', 'free_memory', 'otacheck', 'wifilog', 'blelog'];
        diagnosticKeys.forEach(attr => {
            expect(STANDARD_MAPPING).to.have.property(attr);
            const item = STANDARD_MAPPING[attr];
            expect(item.device).to.be.true;
            expect(item.control).to.be.undefined;
            expect(channelOf(item)).to.equal('device');
        });
        expect(STANDARD_MAPPING.rssi.type).to.equal('number');
        expect(STANDARD_MAPPING.free_memory.type).to.equal('number');
        expect(STANDARD_MAPPING.otacheck.type).to.equal('boolean');
        expect(STANDARD_MAPPING.wifilog.type).to.equal('boolean');
        // blelog is typed string, not number: coerceToType cannot coerce TO number, so a numeric type
        // would risk a rejected-state crash if firmware ever sends log text; string is always safe.
        expect(STANDARD_MAPPING.blelog.type).to.equal('string');
    });

    it('maps the lowercase new-gen device-info aliases to the same friendly names as the classic keys', () => {
        expect(STANDARD_MAPPING.uptime.name).to.equal('uptime');
        expect(STANDARD_MAPPING.uptime.name).to.equal(STANDARD_MAPPING.Runtime.name);
        expect(STANDARD_MAPPING.productId.name).to.equal(STANDARD_MAPPING.ProductId.name);
        expect(STANDARD_MAPPING.deviceId.name).to.equal(STANDARD_MAPPING.DeviceId.name);
        expect(STANDARD_MAPPING.wifiVersion.name).to.equal(STANDARD_MAPPING.WifiVersion.name);
        expect(STANDARD_MAPPING.statusType.name).to.equal(STANDARD_MAPPING.StatusType.name);
        expect(STANDARD_MAPPING.connectType.name).to.equal(STANDARD_MAPPING.ConnectType.name);
        // 'key' is intentionally not mapped (potentially sensitive).
        expect(STANDARD_MAPPING).to.not.have.property('key');
    });

    it('renames a lowercase uptime frame the same way as the classic Runtime key', () => {
        const { renameReported } = createMapping('AC3221');
        const reported = { uptime: 12345 };
        renameReported(reported);
        expect(reported).to.deep.equal({ uptime: 12345 });
    });
});

describe('mapping - unknownStates classification (Umbau-Schritt 4, Part B)', () => {
    // main.js builds `knownNames = new Set(Object.values(activeMapping).map(m => m.name))` once and
    // routes any status key NOT in that set (and not 'key') to unknownStates. Exercise the same
    // classification here at the mapping level, since a full adapter run is out of scope for this
    // unit test file.
    it('excludes an invented/unmapped raw attribute from the known friendly names', () => {
        const { mapping } = createMapping('AC3221');
        const knownNames = new Set(Object.values(mapping).map(item => item.name));
        expect(knownNames.has('someTotallyInventedRawDCode')).to.be.false;
    });

    it('includes the new diagnostic/device-info friendly names in the known set (so they do NOT route to unknownStates)', () => {
        const { mapping } = createMapping('AC3221');
        const knownNames = new Set(Object.values(mapping).map(item => item.name));
        ['rssi', 'freeMemory', 'otaCheck', 'wifiLog', 'bleLog', 'uptime', 'productId', 'deviceId'].forEach(name => {
            expect(knownNames.has(name)).to.be.true;
        });
    });
});

describe('mapping - bestMatchingModels (model hint for Generic)', () => {
    // Same counting as updateUnknownStates() in main.js: with 'Generic' no control is mapped, so
    // every raw key of the frame is counted for each model that owns it as a control.
    const count = frame => {
        const counts = new Map();
        for (const rawKey of Object.keys(frame)) {
            for (const owner of modelsOwningRawKey(rawKey)) {
                counts.set(owner, (counts.get(owner) || 0) + 1);
            }
        }
        return counts;
    };

    it('names AC2889 for a classic status frame', () => {
        const result = bestMatchingModels(count({ pwr: '1', om: 'a', mode: 'M', cl: false, pm25: 7 }));
        expect(result.models).to.deep.equal(['AC2889']);
        expect(result.count).to.be.at.least(4);
    });

    it('names every model that ties, in a stable order', () => {
        // AC3421 inherits the AC3221 control table (GitHub #423), so it joins every tie the AC3221 is
        // part of. For a Generic user that is correct: both profiles fit, and only the humidity target
        // tells them apart - which is why the hint names both instead of guessing.
        const result = bestMatchingModels(count({ D03102: 1 }));
        expect(result).to.deep.equal({
            models: ['AC0950', 'AC3221', 'AC3421', 'AC3737', 'AMF970', 'CX3550', 'CX7550'],
            count: 1,
        });
    });

    it('prefers the model that claims more controls', () => {
        const result = bestMatchingModels(
            new Map([
                ['AC3221', 3],
                ['CX7550', 5],
                ['AC2889', 1],
            ]),
        );
        expect(result).to.deep.equal({ models: ['CX7550'], count: 5 });
    });

    it('names nothing when no model claims a control', () => {
        expect(bestMatchingModels(new Map())).to.deep.equal({ models: [], count: 0 });
        expect(bestMatchingModels(count({ pm25: 7, D09999: 1 }))).to.deep.equal({ models: [], count: 0 });
    });
});

describe('mapping - modelsOwningRawKey (wrong-model hint)', () => {
    it('names the model that owns a classic control key', () => {
        expect(modelsOwningRawKey('pwr')).to.deep.equal(['AC2889']);
    });

    it('names every model that owns a shared new-gen control key', () => {
        // D03102 (power) is a control of every new-gen table - a Generic/AC2889 user seeing it should
        // be pointed at all candidates.
        expect(modelsOwningRawKey('D03102')).to.have.members([
            'CX3550',
            'CX7550',
            'AC0950',
            'AC3221',
            'AC3421',
            'AC3737',
            'AMF970',
        ]);
    });

    it('returns no owner for a genuinely unknown raw attribute', () => {
        expect(modelsOwningRawKey('D09999')).to.deep.equal([]);
    });

    it('does not treat read-only STANDARD keys as owned by a model', () => {
        // Shared read-only attributes (e.g. the D0310D reported speed) live in STANDARD, not in any
        // model table, so they must never trigger a wrong-model hint.
        expect(modelsOwningRawKey('D0310D')).to.deep.equal([]);
    });

    it('does not treat a model read-only register as owned (control-only)', () => {
        // D0310A/D03105 are exposed read-only in the CX3550 table, not as controls, so a correctly
        // configured fan reporting them must never be nagged with a wrong-model hint. D03105 is still
        // owned by AC3221 and CX7550 (there it IS a control), but no longer by CX3550. D0310A is
        // owned by the AMF970 alone since GitHub #428 - the first model where it is a real control
        // (the operating mode) - and still not by CX3550 or AC3737, which read it only.
        expect(modelsOwningRawKey('D0310A')).to.deep.equal(['AMF970']);
        expect(modelsOwningRawKey('D03105')).to.have.members(['CX7550', 'AC0950', 'AC3221', 'AC3421', 'AC3737']);
    });
});

describe('mapping - AC4236/14 classic attributes (GitHub #150)', () => {
    const { renameReported } = createMapping('AC2889');

    it('resolves the combined allergen+sleep preset in both mode and fan speed', () => {
        // The device reports the pair mode 'AS' / om 'as' for what the German UI calls
        // "Allergie-/Ruhemodus". Before this both fell through and left the raw codes in the state.
        const reported = { mode: 'AS', om: 'as' };
        renameReported(reported);
        expect(reported).to.deep.equal({ mode: 'allergenSleep', fanSpeed: 'allergenSleep' });
    });

    it('maps the total filter hours next to the remaining ones', () => {
        const reported = { fltsts0: 403, flttotal0: 720, fltsts1: 1248, flttotal1: 4800, flttotal2: 65535 };
        renameReported(reported);
        expect(reported).to.deep.equal({
            preFilterCleanInHours: 403,
            preFilterTotalHours: 720,
            hepaFilterReplaceInHours: 1248,
            hepaFilterTotalHours: 4800,
            activeCarbonFilterTotalHours: 65535,
        });
    });

    it('files the classic device-info strings under device.* instead of unknownStates', () => {
        const reported = { language: 'EN', DeviceVersion: '4.1.8' };
        renameReported(reported);
        expect(reported).to.deep.equal({ language: 'EN', deviceVersion: '4.1.8' });
        expect(channelOf(STANDARD_MAPPING.language)).to.equal('device');
        expect(channelOf(STANDARD_MAPPING.DeviceVersion)).to.equal('device');
    });

    it('shares the total-filter names with the AC3221 D-code spellings', () => {
        // Same friendly names on both generations: a device only ever sends one of the two
        // spellings, and updateStatus() guards against writing a name twice per frame.
        expect(STANDARD_MAPPING.flttotal0.name).to.equal(MODEL_MAPPING.AC3221.D05207.name);
        expect(STANDARD_MAPPING.flttotal1.name).to.equal(MODEL_MAPPING.AC3221.D05408.name);
    });

    it('still exposes the eight classic controls that a wrong model selection hides', () => {
        // The AC4236/14 log from #150: with AC3221 selected these all fell through to
        // unknownStates.*, which is what "operation mode is missing" was about.
        ['om', 'pwr', 'cl', 'aqil', 'uil', 'aqit', 'ddp', 'mode'].forEach(rawKey => {
            expect(modelsOwningRawKey(rawKey)).to.deep.equal(['AC2889']);
        });
    });
});

describe('mapping - renameReported reports what it actually renamed', () => {
    it('returns the assigned friendly names, not merely the keys present afterwards', () => {
        const { renameReported } = createMapping('AC2889');
        const reported = { pwr: '1', pm25: 7, D09999: 1 };
        const renamed = renameReported(reported);
        expect(renamed).to.be.instanceOf(Set);
        expect([...renamed].sort()).to.deep.equal(['pm25', 'power']);
        // The unmapped D-code survives untouched and is NOT reported as renamed.
        expect(reported.D09999).to.equal(1);
    });

    it('does not claim a raw key that only collides with a friendly name (GitHub #150)', () => {
        // With AC3221 selected, `mode` is the friendly name of the D0310C control - but the raw key
        // `mode` sent by a classic device is not mapped at all. Reporting it as renamed made the
        // adapter write the raw code "AG" into control.mode and hid it from unknownStates.
        const { renameReported } = createMapping('AC3221');
        const reported = { mode: 'AG', D03102: 1 };
        const renamed = renameReported(reported);
        expect(renamed.has('power')).to.be.true;
        expect(renamed.has('mode')).to.be.false;
        expect(reported.mode).to.equal('AG');
    });

    it('claims a key whose raw spelling equals its own friendly name', () => {
        // `pm25` and `name` are mapped to themselves - those must count as renamed, or a correctly
        // mapped sensor would end up in unknownStates.
        const { renameReported } = createMapping('AC2889');
        const renamed = renameReported({ pm25: 7, name: 'Galerie' });
        expect(renamed.has('pm25')).to.be.true;
        expect(renamed.has('name')).to.be.true;
    });

    it('returns an empty set for a missing status', () => {
        const { renameReported } = createMapping('AC2889');
        expect([...renameReported(undefined)]).to.deep.equal([]);
    });
});

describe('mapping - D03240 error bit field (GitHub #423)', () => {
    // Measured on an AC3421/13: tank pulled, run dry, and both combined with a filter warning. The
    // classic err table has carried 0x8000 "water tank open" and 0xC100 "no water" all along, so the
    // register is bit-coded, not enumerated.
    const cases = [
        [0, 'none'],
        [-32768, 'water tank open'],
        [-16128, 'no water'],
        [-16383, 'pre-filter must be cleaned'],
        [-16381, 'pre-filter must be cleaned'],
        [-16127, 'no water + pre-filter must be cleaned'],
    ];

    it('decodes every code measured on a device or listed in the classic table', () => {
        for (const [raw, expected] of cases) {
            expect(decodeBitfield(NEWGEN_ERROR, raw), `raw ${raw}`).to.equal(expected);
        }
    });

    it('reports combined warnings instead of hiding them as unknown', () => {
        // The whole point of the bit field: with an enumeration -16127 was "unknown (-16127)".
        expect(decodeBitfield(NEWGEN_ERROR, -16127)).to.contain('no water');
        expect(decodeBitfield(NEWGEN_ERROR, -16127)).to.contain('pre-filter');
    });

    it('returns an unknown code AS A NUMBER so main.js keeps the safe path', () => {
        // main.js turns a non-string into "unknown (<n>)" and leaves device.maintenance false.
        expect(decodeBitfield(NEWGEN_ERROR, 12345)).to.equal(12345);
        expect(decodeBitfield(NEWGEN_ERROR, 193)).to.equal(193);
    });

    it('does not read a low bit as a warning when the warning bit is missing', () => {
        // 1 = bit 0 set but no bit 15: not a warning, must not become "pre-filter must be cleaned".
        expect(decodeBitfield(NEWGEN_ERROR, 1)).to.equal(1);
        expect(decodeBitfield(NEWGEN_ERROR, 0x0100)).to.equal(0x0100);
    });

    it('maps D03240 through the shared bit field in every new-gen profile', () => {
        for (const model of ['AC3221', 'AC3737']) {
            const entry = MODEL_MAPPING[model].D03240;
            expect(entry, model).to.be.an('object');
            expect(entry.name, model).to.equal('error');
            expect(entry.bitfield, model).to.equal(NEWGEN_ERROR);
            expect(entry.device, model).to.equal(true);
        }
    });

    it('types the error state as free text, not as a dropdown', () => {
        // Combinations are open-ended, so a fixed states list would be wrong.
        const common = stateCommon(MODEL_MAPPING.AC3221.D03240);
        expect(common.type).to.equal('string');
        expect(common.states).to.equal(undefined);
    });

    it('decodes a reported frame end to end for both profiles', () => {
        for (const model of ['AC3221', 'AC3737']) {
            const { renameReported } = createMapping(model);
            const status = { D03240: -16127 };
            renameReported(status);
            expect(status.error, model).to.equal('no water + pre-filter must be cleaned');
        }
    });

    it('leaves the classic 8-bit err of the AC2889 an enumeration', () => {
        // 193 = 0xC1 is live-confirmed on an AC2889 and does not fit the 16-bit pattern.
        expect(STANDARD_MAPPING.err.options[193]).to.equal('pre-filter must be cleaned');
        expect(STANDARD_MAPPING.err.bitfield).to.equal(undefined);
    });
});

describe('mapping - AC3421 (GitHub #423)', () => {
    const { mapping, channelOf } = createMapping('AC3421');

    it('inherits the AC3221 control table unchanged', () => {
        // The reporter confirmed all eight AC3221 controls on his AC3421/13, including five fan speeds
        // and the medium step - that is what rules out the AC3737 profile (two speeds, no medium).
        for (const [raw, entry] of Object.entries(MODEL_MAPPING.AC3221)) {
            expect(MODEL_MAPPING.AC3421[raw], raw).to.deep.equal(entry);
        }
    });

    it('adds the humidity target as a writable control', () => {
        expect(mapping.D03128.name).to.equal('targetHumidity');
        expect(mapping.D03128.control).to.be.true;
        expect(mapping.D03128.unit).to.equal('%');
        expect(channelOf(mapping.D03128)).to.equal('control');
    });

    it('bounds the humidity target to the range the app offers, without a step', () => {
        // The app offers 40/50/60/70, but the reporter wrote 55 and the device kept it (GitHub #423).
        // So the tens are a UI detail, not a device limit - a step would remove usable values.
        const common = stateCommon(mapping.D03128);
        expect(common.min).to.equal(40);
        expect(common.max).to.equal(70);
        expect(common.step).to.equal(undefined);
    });

    it('keeps the five fan speeds and the medium step the device offers', () => {
        const modes = Object.values(mapping.D0310C.options);
        expect(modes).to.include.members(['speed1', 'speed2', 'speed3', 'speed4', 'speed5', 'medium']);
    });

    it('decodes the error register through the shared bit field', () => {
        expect(mapping.D03240.bitfield).to.equal(NEWGEN_ERROR);
    });

    it('leaves D0310A in unknownStates', () => {
        // 16 with the tank in, out or partly empty, 2 only once the water has run out: that only
        // duplicates bit 8 of D03240 and says nothing about the tank being present.
        expect(mapping.D0310A).to.equal(undefined);
    });

    it('maps all three filter pairs the device reports', () => {
        // Assigned by matching the app's percentages (GitHub #423): 628/720 h pre-filter cleaning,
        // 5268/9600 h = 55 % HEPA, 973/2400 h = 41 % humidification element. The runtimes are
        // model-specific - on the AC3737 the wick is the 4800 h pair - which is why they sit here.
        expect(mapping.D0520D.name).to.equal('preFilterCleanInHours');
        expect(mapping.D05207.name).to.equal('preFilterTotalHours');
        expect(mapping.D0540E.name).to.equal('hepaFilterReplaceInHours');
        expect(mapping.D05408.name).to.equal('hepaFilterTotalHours');
        expect(mapping.D05213.name).to.equal('wickFilterReplaceInHours');
        expect(mapping.D05212.name).to.equal('wickFilterTotalHours');
        for (const raw of ['D0520D', 'D05207', 'D0540E', 'D05408', 'D05213', 'D05212']) {
            expect(channelOf(mapping[raw]), raw).to.equal('filter');
        }
    });

    it('assigns the wick pair to different registers than the AC3737 does', () => {
        // Same friendly names, different raw keys: the AC3737 wick is 4800 h (D05408/D0540E) and its
        // HEPA is 2400 h (D05212/D05213) - exactly swapped against this device. A shared table could
        // not express that.
        expect(MODEL_MAPPING.AC3737.D05408.name).to.equal('wickFilterTotalHours');
        expect(MODEL_MAPPING.AC3421.D05408.name).to.equal('hepaFilterTotalHours');
        expect(MODEL_MAPPING.AC3737.D05212.name).to.equal('hepaFilterTotalHours');
        expect(MODEL_MAPPING.AC3421.D05212.name).to.equal('wickFilterTotalHours');
    });

    it('shares the wick name with the classic wicksts key without clashing', () => {
        // A device sends either the classic key or the D-code, never both, so sharing the friendly
        // name is safe - updateStatus() guards against writing a derived state twice per frame.
        expect(STANDARD_MAPPING.wicksts.name).to.equal('wickFilterReplaceInHours');
        expect(mapping.D05213.name).to.equal('wickFilterReplaceInHours');
    });

    it('is offered in the admin model list', () => {
        const admin = require('../admin/jsonConfig.json');
        const values = admin.items.model.options.map(o => o.value);
        expect(values).to.include('AC3421');
        expect(values).to.have.members(Object.keys(MODEL_MAPPING));
    });
});

describe('mapping - stateCommon numeric bounds (GitHub #423)', () => {
    it('passes min, max and step through to the object', () => {
        const common = stateCommon({ name: 'x', type: 'number', min: 5, max: 50, step: 5 });
        expect(common.min).to.equal(5);
        expect(common.max).to.equal(50);
        expect(common.step).to.equal(5);
    });

    it('omits them when the mapping does not declare them', () => {
        const common = stateCommon({ name: 'x', type: 'number' });
        expect(common).to.not.have.any.keys('min', 'max', 'step');
    });

    it('ignores non-numeric declarations', () => {
        // Guards against a typo like min: '40' quietly producing a string bound.
        const common = stateCommon({ name: 'x', type: 'number', min: '40', max: null });
        expect(common).to.not.have.any.keys('min', 'max');
    });
});

describe('mapping - AMF970 (GitHub #428)', () => {
    const { renameReported, buildControlPayload, mapping, channelOf } = createMapping('AMF970');

    it('maps the registers of the start-up frame from GitHub #428', () => {
        // The values the reporter's frame carried for the mapped registers (he ran the CX7550 profile,
        // so registers that profile maps are not in his log and carry plausible values here). D0520D is
        // the value he read back on request in the second round, which is what confirmed the pair.
        // D03129 really was in his log at 100, with a full tank - it was filed as a constant until he
        // named it as the water contact. D03128 is not in this frame and was measured separately.
        const reported = {
            D01S05: 'AMF970/10',
            D03102: 1,
            D0310A: 2,
            D0310C: 0,
            D0310D: 5,
            D0310E: 23,
            D0320F: 0,
            D03110: 0,
            D03211: 0,
            D03103: 0,
            D03130: 100,
            D03105: 123,
            D03221: 1,
            D03120: 1,
            D03125: 50,
            D03224: 233,
            D0520D: 590,
            D05207: 720,
            D0540E: 14400,
            D05408: 14400,
            D0540F: 232,
            D05409: 360,
            D05410: 1672,
            D0540A: 1800,
            D0312A: 1,
            D0312B: 1,
            D03129: 100,
            D03133: 0,
            D03122: 1,
            D03240: 0,
        };
        renameReported(reported);
        expect(reported).to.deep.equal({
            modelId: 'AMF970/10',
            power: true,
            operatingMode: 'circulation',
            mode: 'auto',
            fanSpeedReported: 'speed5',
            targetTemperature: 23,
            oscillationAngle: 0,
            timerCode: 'off',
            timerMinutes: 0,
            childLock: false,
            beep: true,
            D03105: 123,
            pm25: 1,
            allergenIndex: 1,
            humidity: 50,
            temperature: 23.3,
            preFilterCleanInHours: 590,
            preFilterTotalHours: 720,
            hepaFilterReplaceInHours: 14400,
            hepaFilterTotalHours: 14400,
            wickFilterCleanInHours: 232,
            wickFilterCleanTotalHours: 360,
            wickFilterReplaceInHours: 1672,
            wickFilterTotalHours: 1800,
            preferredIndex: 'pm2.5',
            preferredIndexReported: 'pm2.5',
            waterPresent: true,
            displayTemperature: false,
            gasConcentration: 'good',
            error: 'none',
        });
    });

    it('offers the four operating modes as a writable choice and writes them back as raw codes', () => {
        expect(channelOf(mapping.D0310A)).to.equal('control');
        const rawToFriendly = { 1: 'fan', 2: 'circulation', 3: 'heating', 4: 'humidification' };
        Object.entries(rawToFriendly).forEach(([raw, friendly]) => {
            const reported = { D0310A: Number(raw) };
            renameReported(reported);
            expect(reported.operatingMode).to.equal(friendly);
            expect(buildControlPayload({ operatingMode: friendly })).to.deep.equal({ D0310A: Number(raw) });
        });
        // A plain-text choice list, and not the AC2889's two-way `function` switch.
        expect(stateCommon(mapping.D0310A).role).to.equal('level.mode');
        expect(stateCommon(mapping.D0310A).states).to.have.all.keys('fan', 'circulation', 'heating', 'humidification');
    });

    it('bounds the heater target to 1-37 °C in steps of 1', () => {
        const common = stateCommon(mapping.D0310E);
        expect(common).to.include({
            type: 'number',
            role: 'level.temperature',
            unit: '°C',
            min: 1,
            max: 37,
            step: 1,
            write: true,
        });
        expect(buildControlPayload({ targetTemperature: 21 })).to.deep.equal({ D0310E: 21 });
    });

    it('carries the oscillation as an angle in degrees, not as the CX7550 on/off switch', () => {
        const common = stateCommon(mapping.D0320F);
        expect(common).to.include({ type: 'number', unit: '°', min: 0, max: 350, step: 5, write: true });
        expect(common).to.not.have.property('states');
        expect(buildControlPayload({ oscillationAngle: 90 })).to.deep.equal({ D0320F: 90 });
        expect(buildControlPayload({ oscillationAngle: 0 })).to.deep.equal({ D0320F: 0 });
        const reported = { D0320F: 180 };
        renameReported(reported);
        expect(reported.oscillationAngle).to.equal(180);
    });

    it('knows the 30 min timer step the fans never emit', () => {
        const reported = { D03110: 1 };
        renameReported(reported);
        expect(reported.timerCode).to.equal('30min');
        expect(buildControlPayload({ timerCode: '30min' })).to.deep.equal({ D03110: 1 });
    });

    it('exposes D03105 read-only under its raw code so it cannot trip the wrong-model hint', () => {
        expect(mapping.D03105.control).to.be.undefined;
        expect(channelOf(mapping.D03105)).to.equal('device');
        expect(modelsOwningRawKey('D03105')).to.not.include('AMF970');
    });

    it('assigns the four filter pairs the way the app percentages do (GitHub #428)', () => {
        // Two app sections with two counters each; the percentages pin every pair down.
        const pairs = [
            ['D0520D', 'D05207', 'preFilterCleanInHours', 'preFilterTotalHours'],
            ['D0540E', 'D05408', 'hepaFilterReplaceInHours', 'hepaFilterTotalHours'],
            ['D0540F', 'D05409', 'wickFilterCleanInHours', 'wickFilterCleanTotalHours'],
            ['D05410', 'D0540A', 'wickFilterReplaceInHours', 'wickFilterTotalHours'],
        ];
        for (const [rest, total, restName, totalName] of pairs) {
            expect(mapping[rest].name, rest).to.equal(restName);
            expect(mapping[total].name, total).to.equal(totalName);
            expect(channelOf(mapping[rest]), rest).to.equal('filter');
            expect(channelOf(mapping[total]), total).to.equal('filter');
        }
    });

    it('leaves the pair without an app counterpart and the unmeasured registers unmapped', () => {
        // D05412/D0540C reads 0 of 4800 h and nothing in the app shows it - and the reporter's two
        // identical air filters cannot explain it either, both are as old as the device. D0313F has
        // never appeared in a frame.
        ['D05412', 'D0540C', 'D0313F'].forEach(raw => {
            expect(mapping[raw], raw).to.be.undefined;
        });
    });

    it('bounds the humidity target to the 30-70 % his app offers', () => {
        // Same register as the AC3421/AC3737 use for the same purpose; he confirmed the write on his
        // AMF970 in both directions and read the range off the app (GitHub #428, 2026-12-30). Wider at
        // the bottom than the AC3421's 40-70, which came from a different device's app.
        expect(mapping.D03128.name).to.equal('targetHumidity');
        expect(channelOf(mapping.D03128)).to.equal('control');
        expect(stateCommon(mapping.D03128)).to.include({
            type: 'number',
            role: 'level.humidity',
            unit: '%',
            min: 30,
            max: 70,
            write: true,
        });
        expect(buildControlPayload({ targetHumidity: 55 })).to.deep.equal({ D03128: 55 });
    });

    it('reads the water contact from D03129 - the register that is actually in the frame', () => {
        // The reporter first called it "D03189", and that build produced no state at all because the
        // device never sends D03189. D03129 is in the start-up frame at 100 with a full tank.
        expect(mapping.D03129.name).to.equal('waterPresent');
        expect(mapping.D03189, 'D03189 appears in no frame of this device').to.be.undefined;
    });

    it('reports the water as a yes/no state, not as a fill level', () => {
        const common = stateCommon(mapping.D03129);
        expect(common).to.include({ type: 'boolean', write: false });
        expect(common).to.not.have.property('unit');
        expect(channelOf(mapping.D03129)).to.equal('status');
        const withWater = { D03129: 100 };
        renameReported(withWater);
        expect(withWater).to.deep.equal({ waterPresent: true });
        const withoutWater = { D03129: 0 };
        renameReported(withoutWater);
        expect(withoutWater).to.deep.equal({ waterPresent: false });
        // Not the HTTP models' percentage name, and not the AC3737's "tank seated" either.
        expect(mapping.D03129.name).to.not.equal('waterLevel');
        expect(mapping.D03129.name).to.not.equal('waterTankPresent');
    });

    it('does not offer turbo - the device ignores it (GitHub #428)', () => {
        expect(mapping.D0310C.options[18]).to.be.undefined;
        expect(Object.values(mapping.D0310C.options)).to.have.members([
            'auto',
            'speed1',
            'speed2',
            'speed3',
            'speed4',
            'speed5',
            'speed6',
            'speed7',
            'speed8',
            'speed9',
            'speed10',
            'sleep',
        ]);
    });

    it('maps the display choice as a control and its echo read-only', () => {
        expect(channelOf(mapping.D0312A)).to.equal('control');
        expect(channelOf(mapping.D0312B)).to.equal('status');
        expect(mapping.D0312B.control).to.be.undefined;
        expect(buildControlPayload({ preferredIndex: 'gas' })).to.deep.equal({ D0312A: 2 });
        expect(stateCommon(mapping.D0312A).states).to.have.all.keys('allergen', 'pm2.5', 'gas');
    });

    it('grades the gas concentration read-only', () => {
        const reported = { D03122: 3 };
        renameReported(reported);
        expect(reported.gasConcentration).to.equal('poor');
        expect(mapping.D03122.control).to.be.undefined;
    });
});
