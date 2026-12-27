# Copilot instructions

Read `AGENTS.md` in the repository root first - its rules are binding for every change. The ones that
matter most:

- `lib/mapping.js` is the single source of truth for device states; never add device states to `io-package.json`.
- A register is mapped only with a measurement on the device or two independent sources; otherwise it stays in `unknownStates.*`.
- Put the specific `role` on the mapping entry; buttons are `role: 'button'`, `read: false`, `write: true`.
- Timers only through `adapter.setTimeout` / `adapter.clearTimeout`.
- A new model needs the mapping table, the admin option, tests, a row and a section in `docs/devices.md` **and** `docs/devices_de.md`, and a changelog line under WORK IN PROGRESS.
- `npm run check`, `npm run lint`, `npm test` and `npx prettier --check` on touched files must pass.
