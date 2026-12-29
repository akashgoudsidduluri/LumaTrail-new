/**
 * Unique visible build ID for this revision (Next-Phase §5, .30.4
 * P1-08). Shown in the extension UI (side-panel header title +
 * Settings → About), stamped into exported reports, generated
 * documents and every run record, so a test result can be tied to the
 * exact build that produced it. Derived once from the version and the
 * base commit this build was made on; verify-release fails when the
 * version, build ID, manifests or packaged output disagree.
 */
export const BUILD_VERSION = '0.31.1';
export const BUILD_BASE_COMMIT = '717c3a9';
export const BUILD_ID = 'lumatrail-20261228-717c3a9.31.1';
