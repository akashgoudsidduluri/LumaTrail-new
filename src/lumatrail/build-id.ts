/**
 * Unique visible build ID for this revision (Next-Phase §5). Shown in the
 * extension UI (side-panel header title + Settings → About), stamped into
 * exported reports, generated documents and every run record, so a test
 * result can be tied to the exact build that produced it. The frozen base
 * is 46d7cf1; bump the suffix for any rebuild that changes shipped code.
 */
export const BUILD_ID = 'lumatrail-merged-20261226-46d7cf1.30.2';
export const BUILD_BASE_COMMIT = '46d7cf1';
