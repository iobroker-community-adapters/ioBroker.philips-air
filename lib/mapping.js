// Shared attribute mapping and helpers used by both the CoAP and HTTP protocol implementations.
// Keeping this in one place avoids the two protocol files drifting apart.
//
// The mapping is layered by model because a handful of raw D-code attributes (notably D03102 /
// D0310C / D03130) are reused by different device families with completely different semantics
// (e.g. AC3221 air purifier vs. CX3550 fan). D-codes alone cannot disambiguate the device class, so
// the adapter config picks the model and only ONE control table is active at a time:
//
//   STANDARD_MAPPING          - read-only across all models (sensors, filters, device-info, error, ...)
//   MODEL_MAPPING[model]      - ONLY the read/write controls that differ per model
//   createMapping(model)      - activeMapping = { ...STANDARD_MAPPING, ...MODEL_MAPPING[model] }
//
// Authoritative reference for the new-gen D-code scheme (NEW2_* constants for CX3550/AC3221 etc.):
//   https://github.com/kongo09/philips-airpurifier-coap
//   https://github.com/kongo09/philips-airpurifier-coap/blob/master/custom_components/philips_airpurifier_coap/const.py

/**
 * The new-gen error register D03240 is a BIT FIELD, not an enumeration. Measured on two devices and
 * cross-checked against the classic `err` table below, which has carried these very codes all along:
 *
 *   bit 15 (0x8000)  a warning is present; ALONE it means the water tank is open/removed
 *   bit 14 (0x4000)  set together with 15 for consumable/water conditions, NOT for the open tank
 *   bit  8 (0x0100)  no water
 *   bits 0-1         pre-filter must be cleaned (the classic table lists 0xC003, an AC3421 reported 0xC001)
 *
 * Every known 16-bit code resolves through these bits: 0x8000 "water tank open" and 0xC100 "no water"
 * come from the classic table, 0xC100 was measured on an AC3737 (GitHub #407) and 0x8000 / 0xC001 /
 * 0xC101 on an AC3421/13 (GitHub #423, tank pulled, run dry, combined with a filter warning). The
 * same decoding therefore fits every new-gen model - a device simply never sets the bits it does not
 * use. An AC3737 leaves the register at 0 when the tank is pulled and reports that through D0310A
 * instead; that is a difference in trigger, not in encoding.
 *
 * The classic 8-bit `err` of the AC2889 (193 = 0xC1, live-confirmed) does NOT fit this pattern and
 * stays an enumeration.
 */
const NEWGEN_ERROR = {
    // Values that only mean something as a whole, checked before the bits.
    exact: { 0: 'none', 0x8000: 'water tank open' },
    // Without this bit the device reports no warning at all; see decodeBitfield().
    present: 0x8000,
    // Mask -> text, in output order. Several may apply at once (e.g. 0xC101 = no water + pre-filter).
    bits: [
        [0x0100, 'no water'],
        [0x0003, 'pre-filter must be cleaned'],
    ],
};

/**
 * Decode a bit-field register into readable text. An unknown value is returned AS A NUMBER on
 * purpose: main.js then renders it as "unknown (<n>)" and leaves device.maintenance false, which is
 * the documented safe path for a code we cannot interpret.
 *
 * @param def a bit-field definition like NEWGEN_ERROR
 * @param value the raw value as reported by the device
 * @returns the decoded text, or the raw number if nothing matches
 */
function decodeBitfield(def, value) {
    const raw = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(raw)) {
        return (value ?? '').toString();
    }
    // Devices report this register as a signed 16-bit value (-32768 = 0x8000).
    const bits = raw < 0 ? raw + 0x10000 : raw;
    if (Object.prototype.hasOwnProperty.call(def.exact, bits)) {
        return def.exact[bits];
    }
    // No warning bit, no warning: a non-zero value without it is a code we do not know, and must not
    // be read as an error just because some low bit happens to be set (e.g. 12345 = 0x3039).
    if (def.present && !(bits & def.present)) {
        return raw;
    }
    const parts = def.bits.filter(([mask]) => bits & mask).map(([, text]) => text);
    return parts.length ? parts.join(' + ') : raw;
}

/**
 * Read-only entries shared by all models: sensors, filters, device-info and error.
 */
const STANDARD_MAPPING = {
    rh: { name: 'humidity', role: 'value.humidity', unit: '%' },
    iaql: { name: 'allergenIndex', role: 'value' },
    temp: { name: 'temperature', role: 'value.temperature', unit: '°C' },
    wl: { name: 'waterLevel', role: 'value.fill', unit: '%' },
    swversion: { name: 'softwareVersion', device: true },
    name: { name: 'name', device: true },
    type: { name: 'type', device: true },
    modelid: { name: 'modelId', device: true },
    WifiVersion: { name: 'wifiVersion', device: true },
    ProductId: { name: 'productId', device: true },
    DeviceId: { name: 'deviceId', device: true },
    StatusType: { name: 'statusType', device: true },
    ConnectType: { name: 'connectType', device: true },
    ota: { name: 'overTheAirUpdates', device: true },
    Runtime: { name: 'uptime', device: true, type: 'number', role: 'value.interval', unit: 'ms' },
    // Classic AC2889-family diagnostics: present in every status frame but not controllable. Mapped
    // read-only so they land in device.* instead of being reported as genuinely unknown attributes.
    range: { name: 'range', device: true, type: 'string', role: 'text' },
    aqit_ext: { name: 'airQualityThresholdExt', device: true, type: 'number', role: 'value' },
    // Device-info strings sent by classic devices (AC4236/14 log, GitHub #150). `language` is the
    // display language of the appliance itself, `DeviceVersion` its hardware/firmware revision -
    // neither is controllable, both are plain info that belongs in device.* rather than
    // unknownStates.*.
    language: { name: 'language', device: true, type: 'string', role: 'text' },
    DeviceVersion: { name: 'deviceVersion', device: true, type: 'string', role: 'text' },
    pm25: { name: 'pm25', role: 'value' },
    tvoc: { name: 'totalVolatileOrganicCompounds', role: 'value' },
    rddp: { name: 'rddp' },
    dtrs: { name: 'timerMinutes', unit: 'min' },
    fltt1: { name: 'hepaFilterType', options: { A3: 'NanoProtect Filter Series 3 (FY2422)' }, filter: true },
    fltt2: { name: 'activeCarbonFilterType', options: { C7: 'NanoProtect Filter AC (FY2420)' }, filter: true },
    fltsts0: { name: 'preFilterCleanInHours', filter: true, unit: 'hours' },
    fltsts1: { name: 'hepaFilterReplaceInHours', filter: true, unit: 'hours' },
    fltsts2: { name: 'activeCarbonFilterReplaceInHours', filter: true, unit: 'hours' },
    wicksts: { name: 'wickFilterReplaceInHours', filter: true, unit: 'hours' },
    // Total filter life belonging to the fltsts* remaining hours above; the classic counterpart of
    // the AC3221's D05207/D05408. Confirmed twice over on the AC4236/14 log (GitHub #150): the pairs
    // read 403/720, 1248/4800 and 65535/65535, and kongo09's const.py names the same three keys
    // FILTER_PRE_TOTAL / FILTER_HEPA_TOTAL / FILTER_ACTIVE_CARBON_TOTAL. The friendly names are
    // deliberately shared with the AC3221 entries - a device only ever sends one of the two
    // spellings, and updateStatus() guards against writing a name twice per frame.
    flttotal0: { name: 'preFilterTotalHours', filter: true, unit: 'hours' },
    flttotal1: { name: 'hepaFilterTotalHours', filter: true, unit: 'hours' },
    flttotal2: { name: 'activeCarbonFilterTotalHours', filter: true, unit: 'hours' },

    // Philips/Versuni CX3550/01 fan and AC3221 new-gen purifier, local CoAP / HomeID generation.
    // Device-info D01S* keys use the same schema on both new-gen device families.
    D01S03: { name: 'name', device: true },
    D01S04: { name: 'platform', device: true },
    D01S05: { name: 'modelId', device: true },
    D01S0D: { name: 'serialNumber', device: true },
    D01S12: { name: 'softwareVersion', device: true },

    // The same device-info block also carries eight numeric keys that stay constant no matter what is
    // switched on the device (CX7550/01 test report, GitHub #372): D01102=2, D01107=0, D01108=3,
    // D01109=3, D0110A=0, D0110C=1, D0110F=3, D01213=0. Without an observable change their meaning
    // cannot be derived, so they are left unmapped and surface as unknownStates.* - an invented name
    // would be worse than the raw code.

    // Read-only housekeeping/telemetry sent by new-gen CoAP devices (confirmed present in
    // state.reported on AC3221, .claude/philips-2026.07.02.log). Legitimate diagnostics, so they get
    // a device.* state instead of falling through to unknownStates.
    rssi: { name: 'rssi', device: true, type: 'number', role: 'value', unit: 'dBm' },
    free_memory: { name: 'freeMemory', device: true, type: 'number', role: 'value' },
    // Observed only as false/-1 in the log (no string "log" content seen). otacheck/wifilog are typed
    // boolean (coerceToType safely forces any value to boolean). blelog is kept string on purpose: its
    // "log" name suggests it may carry text on other firmware, and coerceToType cannot coerce TO number
    // - a number type would risk a rejected-state crash if a string ever arrives, so string is safe.
    otacheck: { name: 'otaCheck', device: true, type: 'boolean' },
    wifilog: { name: 'wifiLog', device: true, type: 'boolean' },
    blelog: { name: 'bleLog', device: true, type: 'string', role: 'text' },

    // Lowercase device-info aliases the new-gen CoAP frames send (classic HTTP-gen devices send the
    // capitalized spellings above: Runtime/ProductId/DeviceId/WifiVersion/StatusType/ConnectType).
    // Mapped to the SAME friendly names so real device info lands in device.* regardless of
    // generation. `uptime` must keep this exact friendly name - it re-triggers the uptime -> started
    // special case in main.js. `key` is intentionally NOT mapped here (potentially sensitive).
    uptime: { name: 'uptime', device: true, type: 'number', role: 'value.interval', unit: 'ms' },
    productId: { name: 'productId', device: true },
    deviceId: { name: 'deviceId', device: true },
    wifiVersion: { name: 'wifiVersion', device: true },
    statusType: { name: 'statusType', device: true },
    connectType: { name: 'connectType', device: true },

    // Read-only, shared across new-gen models (no per-model semantic difference).
    // CX3550 fan reports 0-3; AC3221 additionally reports 4 (speed4) and 18 (the shared max level,
    // reported for both speed5 and turbo). Cover the union so no reported speed shows as a raw number.
    D0310D: {
        name: 'fanSpeedReported',
        options: { 0: 'off', 1: 'speed1', 2: 'speed2', 3: 'speed3', 4: 'speed4', 18: 'max' },
        rawType: 'number',
        role: 'value.speed',
    },
    // Read-only by default: on the CX3550 a timer write triggers a firmware bug that switches the
    // device off. Models that accept timer writes (CX7550) override this entry with a control.
    // Fan reports a code string (e.g. '2h'), so force the type explicitly instead of letting
    // inferType() default numeric D-codes to 'number'.
    D03110: { name: 'timerCode', type: 'string', role: 'text' },
    D03211: { name: 'timerMinutes', role: 'value.interval', unit: 'min' },

    err: {
        name: 'error',
        options: {
            0: 'none',
            // 193 (0xC1) is reported by the AC2889 for this condition. Confirmed live: on a pre-filter
            // reset err goes 193 -> 0, so the error code (not the filter hours) drives this message.
            193: 'pre-filter must be cleaned',
            0x8000: 'water tank open',
            0xc003: 'pre-filter must be cleaned',
            0xc100: 'no water',
        },
        device: true,
    },
};

/**
 * Per-model read/write controls. Only one model's table is merged into the active mapping at a
 * time, which is what makes the D03102 / D0310C / D03130 raw-key overlap between AC3221 and
 * CX3550 safe - they never coexist in the same active mapping.
 */
/**
 * The AC3221 control table, kept as a constant so the AC3421 profile can build on it. The AC3421/13
 * is the same new-gen purifier plus a humidifier: a reporter confirmed all eight controls below on
 * his device, including five fan speeds and the medium step, which is exactly what rules out the
 * AC3737 profile (two speeds, no medium) - see GitHub #423.
 */
const AC3221_CONTROLS = {
    D03102: { name: 'power', options: { 1: true, 0: false }, control: true, rawType: 'number' },
    // One attribute covers both fan speed levels and named modes; the device self-shifts speed
    // while in auto mode. Corrected against live logs/App labels (GitHub #347): 0=auto (not
    // sleep), 5=speed5 (not turbo), 17=sleep (not auto), 18=turbo, 19=medium (not autoMedium).
    D0310C: {
        name: 'mode',
        options: {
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
        },
        control: true,
        rawType: 'number',
    },
    // Display backlight. +100 offset, not linear: 101=auto (not low), 115=low (not mid).
    D03105: {
        name: 'displayBrightness',
        options: { 0: 'off', 101: 'auto', 115: 'low', 123: 'high' },
        control: true,
        rawType: 'number',
    },
    D03135: {
        name: 'lampMode',
        options: { 0: 'off', 1: 'airQuality', 2: 'ambient' },
        control: true,
        rawType: 'number',
    },
    D03103: { name: 'childLock', options: { 1: true, 0: false }, control: true, rawType: 'number' },
    D03130: { name: 'beep', options: { 100: true, 0: false }, control: true, rawType: 'number' },
    D0312A: { name: 'preferredIndex', options: { 1: 'pm2.5' }, control: true, rawType: 'number' },
    D03180: { name: 'autoPlusAi', options: { 1: true, 0: false }, control: true, rawType: 'number' },

    // Sensors. This device reports its readings under new-gen D-codes instead of the classic
    // pm25/iaql/rh/temp keys, so without these entries it exposes no measurements at all - every
    // reading falls through to unknownStates.*. Friendly names are deliberately shared with the
    // classic keys: a device only ever sends one of the two spellings, so they never collide.
    // Confirmed twice over on the 2026-08-21 AC3221/13 log (GitHub #347): the values are
    // plausible on their own (1-7 ug/m3, 42 %, 29.3-29.5 C) AND match kongo09's
    // philips-airpurifier-coap "NEW2" table, which was derived independently.
    D03221: { name: 'pm25', role: 'value', unit: 'µg/m³' },
    D03120: { name: 'allergenIndex', role: 'value' },
    D03125: { name: 'humidity', role: 'value.humidity', unit: '%' },
    D03224: { name: 'temperature', scale: 10, type: 'number', role: 'value.temperature', unit: '°C' },

    // Filter life, reported as two (remaining, total) pairs in hours. The strongest single piece
    // of evidence for this reading: both pairs show the SAME elapsed runtime of 304 h
    // (720 - 416 and 9600 - 9296), which two unrelated registers would not do by chance.
    D0520D: { name: 'preFilterCleanInHours', filter: true, unit: 'hours' },
    D05207: { name: 'preFilterTotalHours', filter: true, unit: 'hours' },
    D0540E: { name: 'hepaFilterReplaceInHours', filter: true, unit: 'hours' },
    D05408: { name: 'hepaFilterTotalHours', filter: true, unit: 'hours' },

    // Confirmed by the AC3421/13 report (GitHub #423): the reporter pulled the tank, ran it dry
    // and combined it with a filter warning, which produced 0x8000 / 0xC100 / 0xC001 / 0xC101 -
    // exactly the codes the classic err table carries. That is the device-side confirmation this
    // register was waiting for, so it is decoded here with the shared bit field.
    D03240: { name: 'error', bitfield: NEWGEN_ERROR, device: true },

    // Still deliberately unmapped pending device-side confirmation: D03137 (ambient light mode,
    // 4) and D03134 (standby sensors, 1). kongo09's table names both, but they were constant
    // throughout the log, so nothing in the data confirms the reading. One reference alone is not
    // enough to invent semantics - they stay in unknownStates.* until a tester varies them.
};

const MODEL_MAPPING = {
    AC2889: {
        rhset: { name: 'targetHumidity', control: true, role: 'level.humidity', unit: '%' },
        func: { name: 'function', options: { P: 'purification', PH: 'humidification' }, control: true },
        pwr: { name: 'power', options: { 1: true, 0: false }, control: true },
        om: {
            name: 'fanSpeed',
            // 'as' is the fan speed that goes with the 'allergenSleep' mode below - both are
            // reported and written as a pair. Same source as the mode entry (GitHub #150).
            options: { s: 'silent', as: 'allergenSleep', t: 'turbo', a: 'auto', 1: '1', 2: '2', 3: '3' },
            control: true,
            role: 'level.speed',
        },
        aqil: { name: 'lightBrightness', control: true, role: 'level.brightness', unit: '%' },
        aqit: { name: 'airQualityNotificationThreshold', control: true },
        uil: { name: 'buttonLight', options: { 1: true, 0: false }, control: true },
        // The classic family reports the child lock as a real JSON boolean (`"cl":false`) while its
        // other switches are digit strings (`"pwr":"1"`), and the write has to match: an AC4236/14
        // took mode commands but never the child lock while the adapter sent `"cl":"1"` (GitHub
        // #411), and an AC2889/10 behaves the same - it answers `{"status":"success"}` to the digit
        // string, applies nothing and keeps reporting `"cl":false`, while `"pwr":"1"` is applied at
        // once. py-air-control, the reference implementation, writes `cl` as a boolean too. The
        // digit options stay for reading in case a firmware reports them that way.
        cl: {
            name: 'childLock',
            options: { 1: true, 0: false },
            writeOptions: { true: true, false: false },
            control: true,
            rawType: 'boolean',
        },
        mode: {
            name: 'mode',
            options: {
                P: 'auto',
                A: 'allergen',
                S: 'sleep',
                M: 'manual',
                B: 'bacteria',
                N: 'night',
                T: 'turbo',
                AG: 'automode',
                GT: 'gentle',
                // The combined allergen + sleep preset ("Allergie-/Ruhemodus" on the German UI).
                // Reported by the AC4236/14 and missing here since the first report (GitHub #150);
                // kongo09's PhilipsAC4236 class lists the same pair (mode 'AS' with speed 'as').
                AS: 'allergenSleep',
            },
            control: true,
        },
        ddp: { name: 'usedIndex', options: { 3: 'humidity', 1: 'pm2.5', 0: 'iai' }, control: true },
        dt: { name: 'timerHours', control: true, role: 'level.timer', unit: 'hours' },
    },

    // Philips/Versuni CX3550/01 fan. Friendly names are generic (no "cx" prefix) since only one
    // model's controls are ever active at a time.
    CX3550: {
        D03102: { name: 'power', options: { 1: true, 0: false }, control: true, rawType: 'number' },
        D0310C: {
            name: 'mode',
            options: { 1: 'speed1', 2: 'speed2', 3: 'speed3', 17: 'sleep', '-126': 'naturalBreeze' },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        D0320F: {
            name: 'oscillation',
            options: { 23040: true, 0: false },
            // Read reports raw 23040, but writing needs raw 90 - the device silently ignores 23040 on
            // write. buildControlPayload() prefers writeOptions over options for exactly this reason.
            writeOptions: { 90: true, 0: false },
            control: true,
            rawType: 'number',
        },
        D03130: { name: 'beep', options: { 100: true, 0: false }, control: true, rawType: 'number' },
        // The fan also reports D0310A (=1) and D03105 (=100) in every frame. kongo09's const.py maps
        // these to circulation/heating and display-backlight on OTHER new-gen hardware, but the
        // CX3550 is a plain fan with neither a heater nor any display/light, so their meaning here is
        // unknown. Expose them read-only under their raw code (no invented semantics) so they stay
        // out of unknownStates and, crucially, D03105 no longer trips the cross-model "wrong model?"
        // hint (it is an AC3221 control). Not `control: true`, so buildControlPayload ignores them.
        D0310A: { name: 'D0310A', device: true, type: 'number', role: 'value' },
        D03105: { name: 'D03105', device: true, type: 'number', role: 'value' },
    },

    // Philips/Versuni CX7550/01 "Smart Tower Fan 7000 series" (platform "Babel", the CX3550 reports
    // "Trident"). Decoded by DrBakterius against the Philips app, GitHub #372. It shares the D-code
    // namespace with the CX3550 but uses different raw values for the same functions - the very
    // reason the control table is model-bound.
    CX7550: {
        D03102: { name: 'power', options: { 1: true, 0: false }, control: true, rawType: 'number' },
        // Twelve speeds plus AutoAdapt. Speeds 1-10 are the plain level, but 11 and 12 jump to
        // 81/82 - not a linear encoding, so every value is listed verbatim.
        D0310C: {
            name: 'mode',
            options: {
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
            },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        // Read-only override of the shared STANDARD entry, which only covers the levels the CX3550
        // and AC3221 emit (0-4, 18) and would leave this fan's 5-12 as raw numbers.
        D0310D: {
            name: 'fanSpeedReported',
            options: {
                0: 'off',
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
                81: 'speed11',
                82: 'speed12',
            },
            rawType: 'number',
            role: 'value.speed',
        },
        // This model reports AND writes raw 80 for "on" - unlike the CX3550, which reads 23040 and
        // needs 90 on write. No writeOptions needed, read and write agree here.
        D0320F: { name: 'oscillation', options: { 80: true, 0: false }, control: true, rawType: 'number' },
        // Unlike the CX3550, this model accepts timer writes (confirmed on the device). Code 1 is
        // never emitted; code 5 (4h) is interpolated from the surrounding sequence, not confirmed.
        D03110: {
            name: 'timerCode',
            options: {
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
            },
            control: true,
            rawType: 'number',
            // Dropdown of plain-text durations ('3h'), not a numeric level - so level.mode, not
            // level.timer (which is what the numeric AC2889 `dt` timer uses).
            role: 'level.mode',
        },
        D03130: { name: 'beep', options: { 100: true, 0: false }, control: true, rawType: 'number' },
        // Display group. The AC3221 uses D03105 for its own brightness scale (and D0312A for the
        // preferred index), which is why these can only ever be resolved per model. The device drops
        // the brightness to 115 by itself when it is switched off; no 'auto' step observed here.
        D03105: {
            name: 'displayBrightness',
            options: { 0: 'off', 115: 'low', 123: 'high' },
            control: true,
            rawType: 'number',
            role: 'level.dimmer',
        },
        D03104: { name: 'temperatureColorDisplay', options: { 100: true, 0: false }, control: true, rawType: 'number' },
        // What the display shows permanently. The device echoes the setting in D0312B.
        D0312A: {
            name: 'persistentDisplay',
            options: { 5: 'temperature', 7: 'fanSpeed' },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        D0312B: {
            name: 'persistentDisplayReported',
            options: { 5: 'temperature', 7: 'fanSpeed' },
            rawType: 'number',
            role: 'value',
        },
        // Room temperature in tenths of a degree (240 = 24.0 °C). Deliberately reuses the friendly
        // name of the classic `temp` key - a device only ever sends one of the two.
        D03224: { name: 'temperature', scale: 10, type: 'number', role: 'value.temperature', unit: '°C' },
        // Also reported every frame, meaning unknown: D0310A=1, D03133=1, D03240=0, D0313B=20.
        // Left unmapped on purpose so they surface under unknownStates.* instead of getting invented
        // semantics. None of them is another model's control, so they cannot trip the wrong-model hint.
        // Confirmed by the CX7550/01 test report (GitHub #372): together with the eight D011xx/D01213
        // device-info keys these are all twelve unknownStates.* the fan produces, and none of them
        // changed during a full run through every function of the remote and the adapter.
    },

    // Philips AC0950 / AC0951 - purifier of the 900 series (platform "Unicorn"), local CoAP. Registers taken
    // from the AC0950/AC0951 profiles of the Home Assistant integrations (kongo09/philips-airpurifier-coap,
    // ruaan-deysel/ha-philips-airpurifier); mode and timer writes confirmed on an AC0950/10.
    AC0950: {
        D03102: AC3221_CONTROLS.D03102,
        D0310C: {
            name: 'mode',
            options: { 0: 'auto', 17: 'sleep', 18: 'turbo', 19: 'medium' },
            control: true,
            rawType: 'number',
        },
        D03105: AC3221_CONTROLS.D03105,
        D03103: AC3221_CONTROLS.D03103,
        D03130: AC3221_CONTROLS.D03130,
        D0312A: {
            name: 'preferredIndex',
            options: { 0: 'allergen', 1: 'pm2.5' },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        // Same code table as the CX7550 timer.
        D03110: {
            name: 'timerCode',
            options: {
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
            },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        D03221: AC3221_CONTROLS.D03221,
        D03120: AC3221_CONTROLS.D03120,
        // A reset writes the total runtime back into the remaining-hours register. `reset` creates a button.
        D0520D: { ...AC3221_CONTROLS.D0520D, reset: { name: 'resetFilterCleaning', total: 'preFilterTotalHours' } },
        D05207: AC3221_CONTROLS.D05207,
        D0540E: { ...AC3221_CONTROLS.D0540E, reset: { name: 'resetFilterLife', total: 'hepaFilterTotalHours' } },
        D05408: AC3221_CONTROLS.D05408,
        D03240: AC3221_CONTROLS.D03240,
    },

    // Philips AMF970/10 "Air Performer 9000" - a 4-in-1 tower (purifier, fan, heater and humidifier),
    // local CoAP, same NEW2 / D-code register family as the fans and the new-gen purifiers. Onboarded
    // from GitHub #428, where the reporter ran the device on the CX7550 profile, sent the start-up
    // frame (43 unmapped registers) and three observations from the app. Each control below rests on
    // at least two sources - his observation, the CX7550 table (same register generation) and
    // kongo09's philips-airpurifier-coap AMF765/AMF870 classes, the closest relatives that project
    // knows (it has no AMF970 of its own). Registers the CX7550 profile already mapped do not show
    // up in his log (mapped keys are not logged), so for those the CX7550 reading is assumed.
    // NOTHING in this table is confirmed on the device yet - the reporter has offered to test.
    AMF970: {
        D03102: { name: 'power', options: { 1: true, 0: false }, control: true, rawType: 'number' },
        // What the device is doing: fan / circulation / heating / humidification. 1-3 are kongo09's
        // HEATING_MAP for the AMF870 and match the reporter's reading; 4 is his observation alone -
        // the AMF870 has no humidifier, so there is no second source for it. His frame showed 2.
        // Not reused from the AC2889's `function` (purification/humidification), which is a switch -
        // this is a four-way choice, hence its own name and the plain-text choice role.
        D0310A: {
            name: 'operatingMode',
            options: { 1: 'fan', 2: 'circulation', 3: 'heating', 4: 'humidification' },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        // Fan level. Ten speeds plus auto and sleep, all confirmed on the device (GitHub #428,
        // 2026-12-29). NO turbo: kongo09's AMF class lists 18, but the reporter selected it and the
        // device did nothing at all - so the step is left out rather than offered, the same decision
        // as for the AC3737's '-16'. The CX7550's 81/82 (speeds 11/12) and -126 (natural breeze) stay
        // out too; nobody has seen them on this model. Note "auto" is the Auto+ mode on this device.
        D0310C: {
            name: 'mode',
            options: {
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
            },
            control: true,
            rawType: 'number',
        },
        // Read-only override of the shared entry, which stops at speed4 (same reason as the CX7550).
        D0310D: {
            name: 'fanSpeedReported',
            options: {
                0: 'off',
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
                18: 'max',
            },
            rawType: 'number',
            role: 'value.speed',
        },
        // Heater target in degrees Celsius, 1-37 in steps of 1: kongo09's NEW2_TARGET_TEMP, the Philips
        // product page ("auto target temperature 1-37 °C") and the reporter's reading agree. His frame
        // showed 23.
        D0310E: {
            name: 'targetTemperature',
            control: true,
            rawType: 'number',
            role: 'level.temperature',
            unit: '°C',
            min: 1,
            max: 37,
            step: 1,
        },
        // Oscillation as an ANGLE, not a switch: on the AMF family this register carries degrees
        // (kongo09: 30-350 in steps of 5, 0 = off), which is also what the reporter observed. The CX7550
        // profile he ran reads the same register as an 80/0 switch, so every other angle appeared as a
        // raw number there. 0 is kept as the lower bound for "off"; the device's own 30° floor is not
        // enforced because nobody has measured what it does with 5-25, and a rejected value is reported
        // by the confirmation check anyway.
        D0320F: {
            name: 'oscillationAngle',
            control: true,
            rawType: 'number',
            role: 'level',
            unit: '°',
            min: 0,
            max: 350,
            step: 5,
        },
        // Timer: kongo09's TIMER_MAP for the AMF family, which is the CX7550 list plus code 1 (30 min).
        D03110: {
            name: 'timerCode',
            options: {
                0: 'off',
                1: '30min',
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
            },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        D03103: { name: 'childLock', options: { 1: true, 0: false }, control: true, rawType: 'number' },
        D03130: { name: 'beep', options: { 100: true, 0: false }, control: true, rawType: 'number' },
        // Display brightness lives under this register on the CX7550 and the purifiers, but kongo09's
        // AMF class uses D0312D for it - a register the reporter's frame does not contain. Exposed
        // read-only under the raw code (like the CX3550 does) so it stays out of unknownStates and
        // cannot trip the wrong-model hint, which it would as a CX7550/AC3221 control.
        D03105: { name: 'D03105', device: true, type: 'number', role: 'value' },

        // Purifier readings, the same registers as on the AC3221; pm25, allergen index and humidity
        // were in his frame (1 / 1 / 50 %), the temperature register is mapped on the CX7550 and
        // therefore not visible in the log.
        D03221: { name: 'pm25', role: 'value', unit: 'µg/m³' },
        D03120: { name: 'allergenIndex' },
        D03125: { name: 'humidity', role: 'value.humidity', unit: '%' },
        D03224: { name: 'temperature', scale: 10, type: 'number', role: 'value.temperature', unit: '°C' },

        // Filters. This device carries ONE cylindrical air filter (NanoProtect HEPA + active carbon +
        // pre-filter in one) and a separate humidification element, and the app shows each of them with
        // TWO counters - "Filterreinigung" (cleaning) and "Filterlebensdauer" (service life). The
        // reporter sent those four percentages next to the raw pairs (GitHub #428, 2026-12-29), which
        // assigns every pair by arithmetic:
        //   720 h   83 %  -> air filter, cleaning        (this pair was already mapped, so it was the
        //                                                 one missing from his unknownStates list)
        //   14400 h 100 % -> air filter, service life    (14400/14400)
        //   360 h   65 %  -> humidifier element, cleaning (232/360 = 64 %)
        //   1800 h  93 %  -> humidifier element, life     (1672/1800 = 93 %)
        // The cleaning counter of the humidification element has no counterpart on the other models,
        // hence the new wickFilterClean* name rather than reusing one that means something else.
        // Cross-check done: the 720 h pair was the only one derived rather than seen, so the reporter was
        // asked to read it back. It stood at 590 h of 720 = 82 % against the app's 83 % at screenshot
        // time, with 626 h in the start-up frame four days earlier - the counter is running down at the
        // device's runtime, which confirms the assignment (GitHub #428, 2026-12-30).
        D0520D: { name: 'preFilterCleanInHours', filter: true, unit: 'hours' },
        D05207: { name: 'preFilterTotalHours', filter: true, unit: 'hours' },
        D0540E: { name: 'hepaFilterReplaceInHours', filter: true, unit: 'hours' },
        D05408: { name: 'hepaFilterTotalHours', filter: true, unit: 'hours' },
        D0540F: { name: 'wickFilterCleanInHours', filter: true, unit: 'hours' },
        D05409: { name: 'wickFilterCleanTotalHours', filter: true, unit: 'hours' },
        D05410: { name: 'wickFilterReplaceInHours', filter: true, unit: 'hours' },
        D0540A: { name: 'wickFilterTotalHours', filter: true, unit: 'hours' },

        // What the display shows. The reporter read all three settings off his device (GitHub #428,
        // 2026-12-29) and kongo09's AMF870 uses the same register with the same three values
        // (NEW2_GAS_PREFERRED_INDEX), which is the second source this needs. The device echoes the
        // setting in D0312B, exactly like the CX7550 does with its own display register.
        // Writing is confirmed too: the reporter switched the display from ioBroker and the device kept
        // the value (GitHub #428, 2026-12-30). That is the difference to the AC3737, where the same
        // register is read-only because the device forces it back to 6 while humidifying.
        D0312A: {
            name: 'preferredIndex',
            options: { 0: 'allergen', 1: 'pm2.5', 2: 'gas' },
            control: true,
            rawType: 'number',
            role: 'level.mode',
        },
        D0312B: {
            name: 'preferredIndexReported',
            options: { 0: 'allergen', 1: 'pm2.5', 2: 'gas' },
            rawType: 'number',
            role: 'value',
        },
        // Show the temperature on the display. Constant 0 in the start-up frame; the reporter watched
        // it follow the setting (GitHub #428, 2026-12-29), which is what lifts it out of unknownStates.
        D03133: { name: 'displayTemperature', options: { 1: true, 0: false }, control: true, rawType: 'number' },

        // Gas concentration as the device grades it. kongo09 reads D03122 as the gas index, and the
        // reporter supplied the scale his app shows (1 = good ... 4 = very bad). Read-only: it is a
        // reading, not a setting. The classic 'tvoc' key stays unlabelled as before - that one is a
        // raw number without a documented scale, this one is a graded value.
        D03122: {
            name: 'gasConcentration',
            options: { 1: 'good', 2: 'moderate', 3: 'poor', 4: 'very poor' },
            rawType: 'number',
            role: 'value',
        },

        // Humidity target. The reporter cleared this up in the second round (GitHub #428, 2026-12-30):
        // the register is D03128 - he had written a five-digit code before - and he set the target
        // successfully while the instance ran the AC3421 profile, NOT the CX7550 one as first reported.
        // That profile maps D03128 to targetHumidity, so this is a write to this very register that the
        // device followed: a measurement on the hardware, and the same register the AC3421 and AC3737
        // use for the same purpose. Range 30-70 % from his app, with writing confirmed in both
        // directions on this device (GitHub #428, 2026-12-30) - which is why the bounds are wider here
        // than the AC3421's 40-70 %: that range came from the other reporter's app, and this one really
        // offers 30. Per-model bounds are exactly why they live in the model table.
        D03128: {
            name: 'targetHumidity',
            control: true,
            rawType: 'number',
            role: 'level.humidity',
            unit: '%',
            min: 30,
            max: 70,
        },

        // Water in the tank, as a yes/no state rather than a percentage: 100 with water, 0 without, and
        // only those two values. Asked about a half-full tank the reporter explained the device has no
        // gauge at all, just a magnetic contact, and proposed a yes/no state himself (GitHub #428,
        // 2026-12-30); a percentage would invent a precision the hardware cannot deliver.
        // The register is D03129. He first reported it as "D03189", the same kind of slip as the
        // five-digit humidity code, and that version was mapped for one build - the state never showed
        // up on his device, because D03189 appears in no frame at all while D03129 sits in the start-up
        // frame at 100 with a full tank (it was listed as a constant below until he named it).
        // Not called waterLevel - that name is the HTTP models' percentage fill level - and not
        // waterTankPresent either: on the AC3737 that register tracks the tank, which stays "seated"
        // even when it runs dry, so this one says "water available", not "tank in place".
        // Should the device ever report something other than 100/0, the raw number surfaces and shows up
        // as a type mismatch rather than a silently wrong yes/no.
        D03129: { name: 'waterPresent', options: { 100: true, 0: false }, rawType: 'number' },

        // Error register, shared bit-field decoding (frame: 0). Confirmed on the device: pulling the
        // tank / running it dry switches it to "no water" (GitHub #428, 2026-12-29).
        D03240: { name: 'error', bitfield: NEWGEN_ERROR, device: true },

        // Deliberately still unmapped after the reporter's measurements (GitHub #428, 2026-12-29/30):
        //   D05412/D0540C (0/4800 h) - the one filter pair with NO counterpart in the app, and the only
        //     one reading 0 of its total. 4800 h would be 200 days; the four assigned intervals are
        //     360/720/1800/14400 h. Asked again, the reporter said his device holds two identical air
        //     filters plus one water filter, and wondered whether the two air filters are counted
        //     separately - but both have been in the device since he bought it, so a counter for the
        //     second one would read like the first (near full), not 0. A counter at zero that nothing
        //     displays would read as "filter worn out", so it stays raw until somebody finds what it
        //     belongs to.
        //   D0313F (kongo09: heating action) never appeared, not even while switching modes.
        //   D03134 = 1, D03182 = 1, D03106 = 0, D0311F = 0, D03123 = 1, D0312C = 4, D0313B = 20:
        //     constant across every frame so far. (D03129 used to be in this list at 100 - constant
        //     only because the tank was never empty during those captures; it is the water contact.)
        //   D01R22 = "0.2.1", D01R32 = "0.4.2", D0110B = 2, D01223 = 0, D01233 = 0: device-info keys
        //     not seen on any other model; the rest of the D011xx block matches the CX7550.
        //   D03R81: the schedule blob, as on the other new-gen models.
    },

    // AC3221 new-gen air purifier.
    AC3221: AC3221_CONTROLS,

    // Philips AC3421/13 - the AC3221 purifier plus a humidifier (platform "Unicorn"), local CoAP.
    // Onboarded from GitHub #423, where the reporter measured his device: all AC3221 controls apply
    // (five fan speeds, medium step, own power button rather than an "off" fan step), so that table is
    // the base. On top of it the humidity target, which the device reports and which only the AC3737
    // profile knew so far: 50 -> 60 -> 50 % followed in both directions while none of the other 25
    // unmapped registers moved, so the assignment is single-sourced to this register.
    //
    // Deliberately NOT mapped yet, pending his answers:
    //   D0310A - he measured 16 while the tank is in, out or partly empty, and 2 only when the water
    //     has run out. That duplicates bit 8 of D03240 in a worse encoding and says nothing about the
    //     tank being present, so it adds nothing. (The AC3737 uses 4/2 here with a different meaning.)
    AC3421: {
        ...AC3221_CONTROLS,
        // Range from the reporter's app (40/50/60/70). Deliberately NO step of 10: he wrote 55 and the
        // device kept it, so the tens are only the app's UI - a step would take away values the device
        // accepts, and the confirmation logic from #414 stays quiet either way because the device
        // applies what it is given.
        D03128: {
            name: 'targetHumidity',
            control: true,
            rawType: 'number',
            role: 'level.humidity',
            unit: '%',
            min: 40,
            max: 70,
        },

        // The third filter pair, assigned by matching the app's percentages against the raw values
        // (GitHub #423): the app shows 41 % for the humidification element and this pair reads
        // 973/2400 h = 40.5 %. The other two pairs check out the same way - 5268/9600 h = 54.9 %
        // against 55 % for the HEPA, and 628/720 h for the pre-filter cleaning - so all three are
        // accounted for on this device. Note the runtimes are model-specific: on the AC3737 the wick
        // is the 4800 h pair and 2400 h is its air filter, which is exactly why these names live in
        // the per-model table and not in STANDARD_MAPPING.
        D05212: { name: 'wickFilterTotalHours', filter: true, unit: 'hours' },
        D05213: { name: 'wickFilterReplaceInHours', filter: true, unit: 'hours' },
    },

    // Philips AC3737/10 - 2-in-1 purifier + humidifier (Series 3000i, device platform "Carnation"),
    // local CoAP, same NEW2 / D-code register family as the AC3221. Onboarded from GitHub #407, which
    // carried a full status frame plus the device state at capture time, so every entry below is
    // backed by an observed value AND a second source (this adapter's AC3221 table and kongo09's
    // philips-airpurifier-coap NEW2 / PhilipsAC3737 class).
    AC3737: {
        D03102: { name: 'power', options: { 1: true, 0: false }, control: true, rawType: 'number' },
        // Mode. The reporter walked the app through every setting it offers and read the register
        // back (GitHub #407, 2026-11-03): this device offers exactly auto / sleep / turbo / speed1 /
        // speed2, which are 0 / 17 / 18 / 1 / 2, so the list is cut down to those instead of
        // carrying AC3221 levels this device cannot reach. Writing is confirmed on hardware: sleep
        // and auto written from ioBroker were both followed by the device.
        // D0310A stayed 4 in every single mode, so the humidifier-family pairing (kongo09: auto 2/0,
        // sleep 2/17, turbo 3/18) does NOT apply here - writing D0310C alone is enough.
        // No '-16' here, unlike the AC3221 table: the reporter has never seen it on this device,
        // the app has no "off" mode (power is a separate switch), and because this is a control the
        // entry would be selectable - and would write -16 to a device nobody has measured it on
        // (GitHub #407, 2026-11-05). Should the device ever report -16, it shows as the raw number.
        D0310C: {
            name: 'mode',
            options: {
                0: 'auto',
                1: 'speed1',
                2: 'speed2',
                17: 'sleep',
                18: 'turbo',
            },
            control: true,
            rawType: 'number',
        },
        // Display backlight, same +100 offset scheme as the AC3221; frame showed 0 (off).
        D03105: {
            name: 'displayBrightness',
            options: { 0: 'off', 101: 'auto', 115: 'low', 123: 'high' },
            control: true,
            rawType: 'number',
        },
        D03103: { name: 'childLock', options: { 1: true, 0: false }, control: true, rawType: 'number' },

        // Humidifier target, plain percent. Confirmed twice over on hardware (GitHub #407,
        // 2026-11-03): stepping the app through 40 / 50 / 60 / Max gives 40 / 50 / 60 / 70, and
        // writing 50 and 70 from ioBroker was followed by the device (checked in the Philips app).
        // "Max" is 70, which is why the app offers no higher step.
        D03128: { name: 'targetHumidity', control: true, rawType: 'number', role: 'level.humidity', unit: '%' },

        // Water tank seated. Measured by pulling the tank and putting it back (GitHub #407,
        // 2026-11-03): 4 with the tank in, 2 with it removed, 4 again afterwards. The missing case
        // was then measured too (GitHub #407, 2026-11-05): with the tank in but EMPTY it stays 4,
        // so the register tracks the tank, not the water. That is why it is now named
        // waterTankPresent and no longer "humidifierReady" - "ready" would have claimed exactly the
        // thing the follow-up measurement disproves. Water shortage is D03240 below.
        // kongo09's "humidifier mode" is ruled out for this model - the register did not budge
        // across auto / sleep / turbo / speed1 / speed2. It does not mean "humidifying right now"
        // either: with target 40 in a 60 % room it stayed 4. Read-only, like the same register in
        // the CX3550 table (see modelsOwningRawKey).
        D0310A: { name: 'waterTankPresent', options: { 4: true, 2: false }, rawType: 'number' },

        // Preferred index, i.e. which reading the device shows on its own display. The reporter
        // switched it in the app and watched the register at 1 s resolution (GitHub #407,
        // 2026-11-03): allergen 0, PM2.5 1, humidity 6. Read-only on purpose - while the device is
        // humidifying it forces the value back to 6 about ten seconds after any change, so a control
        // here would visibly fail to stick. (The AC3221 table above knows only 1; 0 and 6 are
        // plausible there too, but nobody has measured that device, so it is left alone.)
        D0312A: {
            name: 'preferredIndex',
            options: { 0: 'allergen', 1: 'pm2.5', 6: 'humidity' },
            rawType: 'number',
        },

        // Sensors. Like the AC3221 this device reports readings under D-codes instead of the classic
        // pm25/iaql/rh/temp keys; without these entries it exposes no measurements at all. Values in
        // the #407 frame match the app (humidity 53 %, temperature 23.3 C) and kongo09's NEW2 table.
        D03221: { name: 'pm25', role: 'value', unit: 'µg/m³' },
        D03120: { name: 'allergenIndex', role: 'value' },
        D03125: { name: 'humidity', role: 'value.humidity', unit: '%' },
        D03224: { name: 'temperature', scale: 10, type: 'number', role: 'value.temperature', unit: '°C' },

        // Filter life, (remaining, total) pairs in hours. This 2-in-1 keeps three pairs, and the
        // register numbers are the AC3221 ones while the MEANING of the 4800 pair is not. With the
        // app showing "air filter 77 %" and "humidifier filter 97 %", the reporter's raw values were
        // 553/720 (76.8 %), 1827/2400 (76.1 %) and 4656/4800 (97.0 %): 97 % fits the 4800 pair and
        // nothing else, and the app calls that filter the humidifier one (GitHub #407, 2026-11-03).
        // Inheriting the AC3221 name "hepaFilter" for it would therefore be plain wrong on this
        // 2-in-1, so the pair carries this adapter's established wick name instead.
        // The third pair is assigned by elimination over the filters the DEVICE reports, not over
        // what the app displays. The device reports exactly three (remaining, total) pairs, and
        // D05102 = 3 next to them is constant on every frame of every humidifier-family log we
        // have - almost certainly the filter count. Two of the three are pinned down:
        //   720 h = pre-filter. Same registers on the AC3221 and AC3421, and the classic
        //     fltsts0/flttotal0 pair carries the same 720 h cleaning interval.
        //   4800 h = the humidifier wick, measured twice: the app showed "humidifier filter 97 %"
        //     against 4656/4800 (GitHub #407, 2026-11-03), and the reporter's last filter change
        //     was the wick, which fits 4608/4800 (2026-11-05).
        // That leaves the 2400 h pair as the one remaining filter, i.e. the air filter - and the
        // very first frame says the same thing from the other side: on 2026-10-27 the pre-filter
        // and the 4800 pair both read 100 % (720/720, 4800/4800) while this pair read 1994/2400
        // (83 %), so it is the one he did NOT reset when he serviced the device.
        // The NAME is the part that is still soft. kongo09's table and our own older AC3421/AC3737
        // notes call this pair "active carbon", which fits models carrying a separate carbon filter;
        // hepaFilter is used here because it is this adapter's established name for the air filter
        // and that is what the pair tracks. The app is no evidence either way, and now we know why:
        // it shows exactly two filters, "air filter" and "humidifier filter", and its "air filter"
        // percentage follows the 720 h PRE-FILTER pair (71 % against 505/720 = 70.1 %, measured
        // 2026-11-05; the 77 % of 2026-11-03 against 553/720 = 76.8 % says the same). This 2400 h
        // pair is not displayed by the app at all, and there is no FY number printed on the
        // cartridge - so the HEPA-vs-carbon question cannot be settled from the hardware side either.
        // The register assignment by elimination is unaffected by what the app chooses to show.
        D0520D: { name: 'preFilterCleanInHours', filter: true, unit: 'hours' },
        D05207: { name: 'preFilterTotalHours', filter: true, unit: 'hours' },
        D05213: { name: 'hepaFilterReplaceInHours', filter: true, unit: 'hours' },
        D05212: { name: 'hepaFilterTotalHours', filter: true, unit: 'hours' },
        D0540E: { name: 'wickFilterReplaceInHours', filter: true, unit: 'hours' },
        D05408: { name: 'wickFilterTotalHours', filter: true, unit: 'hours' },

        // Error code - this family's counterpart of the classic `err` register, and it carries the
        // SAME code numbers, only signed. Measured over a full dry-run cycle (GitHub #407,
        // 2026-11-05): 0 while the tank had water, -16128 from the moment the tank ran dry (held
        // there for hours), back to 0 after refilling. -16128 is 0xC100 read as a 16-bit signed
        // integer - and 0xC100 is exactly what the STANDARD `err` table above already calls
        // "no water". So three independent sources now agree (the classic table, kongo09's "bit 8 =
        // water tank empty" - bit 8 is set in 0xC100 - and this measurement), which is what lifts
        // the register out of unknownStates.*. Mapped to the shared `error` name on purpose: that
        // feeds the existing device.error / device.maintenance pair instead of inventing a second
        // error state.
        // What was wrong earlier was our test, not kongo09's table: pulling the tank leaves this
        // register at 0 - it reacts to the water running out, not to the tank going missing (that
        // is D0310A above).
        // Decoded as a bit field since GitHub #423: an AC3421/13 measured 0x8000 (tank removed),
        // 0xC001 (filter) and 0xC101 (both at once), which together with the classic table shows the
        // register to be bit-coded rather than enumerated. The decoding is shared by all new-gen
        // models (NEWGEN_ERROR) - this device never sets 0x8000, which costs nothing. An unlisted
        // code still surfaces as "unknown (<n>)" with no maintenance flag, the documented safe path.
        D03240: { name: 'error', bitfield: NEWGEN_ERROR, device: true },

        // Still deliberately unmapped. Five of the original six candidates were settled by the
        // reporter's two rounds of measurements (GitHub #407, 2026-11-03 and 2026-11-05) and are
        // named above; what is left is what measuring did NOT settle:
        //   D0312B (6 with the tank in, 1 with it out, and - measured on 2026-11-05 - still 6 with
        //     the tank in but empty) - it mirrors D0310A without adding anything, 6/1 are not a
        //     plausible pair of flag values, and the register did not move while the device was
        //     humidifying. A second state saying "tank seated" in a worse encoding is not worth a
        //     name. (kongo09 and our own older notes read this register as "humidifying", which the
        //     CX7550 alone rules out: a tower fan with no humidifier at all reports 7 here.)
        //   D03106 (2), D0310B (1), D0312C (0), D05102 (3), the whole D011xx device-info block and
        //     MCUBoot (true) - constant across the whole capture, so nothing in the data confirms
        //     any reading. One later data point for D03106: 2 in sleep, 0 in auto (GitHub #407,
        //     2026-11-05, a single frame each) - not enough to name it, but worth knowing. And the
        //     shared fanSpeedReported (D0310D) reads 5 in sleep as well as in auto on this device.
        // One more open end, not in this table: the shared read-only D0310D (fanSpeedReported) is
        // reported as 5 by this device in auto mode, which the shared STANDARD entry (0-4, 18) does
        // not cover. It cannot be settled from the app at all - the reporter checked, and the app
        // shows no fan speed whatsoever while in auto (GitHub #407, 2026-11-05) - so there is
        // nothing to compare the 5 against and it shows as a raw number instead of being guessed at.
    },

    // No device-specific controls; useful as an explicit "read-only" choice.
    Generic: {},
};

/**
 * The object-tree channel a mapped state belongs to.
 *
 * @param item a mapping entry
 * @returns one of 'control' | 'filter' | 'device' | 'status'
 */
function channelOf(item) {
    if (item.control) {
        return 'control';
    }
    if (item.filter) {
        return 'filter';
    }
    if (item.device) {
        return 'device';
    }
    return 'status';
}

/**
 * Infer the ioBroker state type for a mapping entry when it is not given explicitly.
 *
 * @param item a mapping entry
 * @returns 'boolean' | 'string' | 'number'
 */
function inferType(item) {
    if (item.type) {
        return item.type;
    }
    if (item.bitfield) {
        // Combinations are open-ended ("no water + pre-filter must be cleaned"), so this is free text.
        return 'string';
    }
    if (item.options) {
        return Object.values(item.options).every(v => typeof v === 'boolean') ? 'boolean' : 'string';
    }
    // device info is textual (ids, names, versions); everything else (sensors, filters, numeric
    // controls) is numeric. Numeric exceptions like uptime carry an explicit type.
    return item.device ? 'string' : 'number';
}

/**
 * Build the ioBroker object `common` block for a mapped device state. This makes the mapping the
 * single source of truth, so device states can be created dynamically instead of being duplicated in
 * io-package.json (which only holds the adapter's own infrastructure states).
 *
 * @param item a mapping entry
 * @returns an ioBroker state `common` object
 */
function stateCommon(item) {
    const type = inferType(item);
    const common = {
        name: item.name,
        type,
        role:
            item.role ||
            (type === 'boolean' ? (item.control ? 'switch' : 'indicator') : type === 'string' ? 'text' : 'value'),
        read: true,
        write: !!item.control,
    };
    if (item.unit) {
        common.unit = item.unit;
    }
    // Numeric bounds, where a device-side range is actually known - without this the mapping could
    // declare min/max but nothing would reach the object (GitHub #423: the AC3421 humidity target).
    if (typeof item.min === 'number') {
        common.min = item.min;
    }
    if (typeof item.max === 'number') {
        common.max = item.max;
    }
    if (typeof item.step === 'number') {
        common.step = item.step;
    }
    // Offer a dropdown for option-based controls (the renamed friendly value is both key and label).
    if (item.options) {
        const values = Object.values(item.options);
        if (!values.every(v => typeof v === 'boolean')) {
            common.states = {};
            values.forEach(v => (common.states[v] = String(v)));
        }
    }
    return common;
}

/**
 * Turn the strings "true"/"false" into real booleans, leaving every other value untouched.
 *
 * @param value a desired control value as it arrives from ioBroker
 * @returns the value, with a stringified boolean converted to a real boolean
 */
function normalizeBooleanish(value) {
    if (value === 'true') {
        return true;
    }
    if (value === 'false') {
        return false;
    }
    return value;
}

/**
 * Is this a filter runtime a reset may write back? 65535 marks a filter the device does not have.
 *
 * @param total the total runtime in hours reported by the device
 * @returns true if the value is usable
 */
function isValidFilterTotal(total) {
    return Number.isInteger(total) && total > 0 && total < 65535;
}

// The model used whenever the configuration does not name a known one.
const DEFAULT_MODEL = 'Generic';

/**
 * Resolve the configured device model to one the adapter knows.
 *
 * @param model the configured device model, possibly missing, empty or mistyped
 * @returns `model` if it is a known model, otherwise DEFAULT_MODEL
 */
function resolveModel(model) {
    return typeof model === 'string' && Object.prototype.hasOwnProperty.call(MODEL_MAPPING, model)
        ? model
        : DEFAULT_MODEL;
}

/**
 * Build the model-bound mapping and helpers for a given device model.
 *
 * Falls back to `Generic` (read-only, no controls) both when `model` is missing or empty AND when
 * it is an unknown/mistyped model string - see resolveModel(). Controls are only created for a model
 * somebody actually selected; guessing one would expose the controls of a foreign device.
 *
 * @param model the configured device model (e.g. 'AC2889', 'AC3221', 'CX3550', 'CX7550', 'Generic')
 * @returns `{ mapping, channelOf, stateCommon, renameReported, buildControlPayload }` bound to the
 *   active (STANDARD + model) mapping
 */
function createMapping(model) {
    const controls = MODEL_MAPPING[resolveModel(model)];
    const activeMapping = { ...STANDARD_MAPPING, ...controls };

    /**
     * Rename the raw device attributes of a flat reported object to the friendly state names, mapping
     * option values and keeping native numbers/booleans. Operates in place.
     *
     * @param reported a flat object of raw device attributes (the "reported" status)
     * @returns the friendly names this call assigned - the only reliable way to tell a mapped
     *          attribute from a raw key that merely collides with a friendly name
     */
    function renameReported(reported) {
        // The friendly names this call actually produced. A name alone does not prove a mapping ran:
        // a raw key can be spelled exactly like some model's friendly name (the classic `mode` key vs.
        // the AC3221 control D0310C -> `mode`), so callers must be able to tell a renamed attribute
        // from an untouched raw one that happens to collide. Returned instead of derived afterwards
        // because only this loop knows which keys it claimed.
        const renamed = new Set();
        if (!reported) {
            return renamed;
        }
        Object.keys(reported).forEach(attr => {
            const map = activeMapping[attr];
            if (!map) {
                return;
            }
            renamed.add(map.name);
            const val = reported[attr];
            delete reported[attr];
            if (map.bitfield) {
                reported[map.name] = decodeBitfield(map.bitfield, val);
            } else if (map.options && Object.prototype.hasOwnProperty.call(map.options, val)) {
                reported[map.name] = map.options[val];
            } else if (map.scale && typeof val === 'number') {
                // Fixed-point registers, e.g. the CX7550 reports room temperature in tenths of a
                // degree (raw 240 = 24.0 °C).
                reported[map.name] = val / map.scale;
            } else {
                // Keep native numbers/booleans so typed states are not rejected; coerce only the rest.
                reported[map.name] = typeof val === 'number' || typeof val === 'boolean' ? val : (val ?? '').toString();
            }
        });
        return renamed;
    }

    /**
     * Build the raw control payload (device attribute -> raw value) from friendly state settings.
     *
     * @param settings mapping of friendly state names to desired values
     * @returns the raw payload keyed by device attribute
     */
    function buildControlPayload(settings) {
        const payload = {};
        Object.keys(activeMapping)
            .filter(attr => activeMapping[attr].control)
            .forEach(attr => {
                const map = activeMapping[attr];
                if (!Object.prototype.hasOwnProperty.call(settings, map.name)) {
                    return;
                }
                const writeOptions = map.writeOptions || map.options;
                if (writeOptions) {
                    // A boolean control can reach us as the string "true"/"false" (e.g. from a script
                    // or a VIS widget writing the state as text). Loose equality does NOT help here -
                    // `false == 'false'` is false, because the string is coerced to NaN - so the write
                    // would find no matching option and be rejected as an invalid value. Normalize
                    // first; option values themselves are never the strings "true"/"false".
                    const target = normalizeBooleanish(settings[map.name]);
                    const key = Object.keys(writeOptions).find(k => writeOptions[k] == target);
                    if (key === undefined) {
                        throw new Error(
                            `Invalid option for ${map.name}: ${settings[map.name]}. Supported only: ${JSON.stringify(writeOptions)}`,
                        );
                    }
                    if (map.rawType === 'number') {
                        payload[attr] = Number(key);
                    } else if (map.rawType === 'boolean') {
                        // Object keys are always strings - give a boolean register its real boolean back.
                        payload[attr] = key === 'true';
                    } else {
                        payload[attr] = key;
                    }
                } else {
                    payload[attr] = map.rawType === 'number' ? Number(settings[map.name]) : settings[map.name];
                }
            });
        // Filter reset: the caller passes the total runtime the device itself reported.
        Object.keys(activeMapping).forEach(attr => {
            const { reset } = activeMapping[attr];
            if (!reset || !Object.prototype.hasOwnProperty.call(settings, reset.name)) {
                return;
            }
            const total = settings[reset.name];
            if (!isValidFilterTotal(total)) {
                throw new Error(`Invalid filter total for ${reset.name}: ${total}`);
            }
            payload[attr] = total;
        });
        return payload;
    }

    return { mapping: activeMapping, channelOf, stateCommon, renameReported, buildControlPayload };
}

/**
 * The model(s) whose control table claims a given raw device attribute. Turns an unknown-attribute
 * log line into a targeted "wrong model?" hint: if a raw key the active mapping cannot resolve is a
 * known control of another model, the user very likely picked the wrong device model. The active
 * model's own controls never reach this path (they resolve to a friendly name), so the result only
 * ever names OTHER models.
 *
 * @param rawKey a raw device attribute key (e.g. 'pwr', 'D03102')
 * @returns the model names that expose this key as a control, or [] if none do
 */
function modelsOwningRawKey(rawKey) {
    // Only genuine controls count: some models also expose a raw register read-only (e.g. CX3550's
    // diagnostic D0310A/D03105), which is not a wrong-model signal and must not be reported here.
    return Object.keys(MODEL_MAPPING).filter(model => {
        const entry = MODEL_MAPPING[model][rawKey];
        return entry && entry.control;
    });
}

/**
 * The model(s) that would claim the most controls, given how many controls each model would claim
 * from a status frame (see modelsOwningRawKey). New-gen models share the D-code namespace, so
 * several models can tie - they are all returned rather than picking one at random.
 *
 * @param controlCount Map of model name to the number of controls it would claim
 * @returns `{ models, count }`: the best matching model names (sorted) and their control count;
 *   `{ models: [], count: 0 }` if no model claims anything
 */
function bestMatchingModels(controlCount) {
    const count = Math.max(0, ...controlCount.values());
    const models = count
        ? [...controlCount.entries()]
              .filter(([, value]) => value === count)
              .map(([model]) => model)
              .sort()
        : [];
    return { models, count };
}

module.exports = {
    isValidFilterTotal,
    createMapping,
    decodeBitfield,
    NEWGEN_ERROR,
    bestMatchingModels,
    resolveModel,
    DEFAULT_MODEL,
    STANDARD_MAPPING,
    MODEL_MAPPING,
    channelOf,
    inferType,
    stateCommon,
    modelsOwningRawKey,
};
