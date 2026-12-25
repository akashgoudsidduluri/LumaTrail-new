# Version plan

- Current: manifest/package `0.1.0`, build `.19` (2026-12-26),
  visible build ID in
  `src/lumatrail/build-id.ts` (suffix bumps every shipped-code rebuild;
  stamped into UI, exports and run records). Keep both: store version for
  Chrome/update mechanics, build ID for exact-build evidence.
- Beta: `0.2.0` once live-model proof + owner GOAT ladder pass on one
  frozen build; build ID suffix continues, never reused.
- Public 1.0: only after store review passes, privacy URL live, vault
  either audited or still labelled experimental, and a clean-machine
  rebuild reproduces the submitted ZIP contents.
- Reader (extension + PWA) versions move with the agent until a separate
  listing exists; PWA shell cache name bumps with any shell change.
- Any permission addition = minor bump + permission-warnings check +
  listing/justification update in the same change.
