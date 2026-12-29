// LumaTrail local reader core: extraction + local answering.
// No network anywhere in this folder; see reader/README.md for the
// standalone extension that mirrors this logic in plain JS.
export type {
  ReaderAnswer,
  ReaderBlock,
  ReaderBlockKind,
  ReaderSnapshot,
  ReaderTable,
  ReaderTableRow,
} from './snapshot';
export { extractPageSnapshot } from './extract';
export { answerQuestion } from './answer';
export { isSummaryRequest, keySentences, LOCAL_SUMMARY_LABEL, summarizeSnapshot } from './summary';
