// Production builds alias the developer test extension (checks/scenarios/test panel
// wiring) to this empty module, so no test server code ships in dist/. Autorun
// builds (WXT_AUTORUN_URL set) use the real src/background/index.ts.
export {};
