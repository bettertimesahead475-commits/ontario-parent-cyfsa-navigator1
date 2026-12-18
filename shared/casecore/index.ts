/**
 * casecore: portable, dependency-free evidence logic shared by the case assessment, the Case Assistant and the
 * Citation Firewall. Ported from FairFile (bettertimesahead475-commits/fairfile-ca, backend/casecore at c0aef9c).
 * Nothing here talks to a database, a model or the network; every function is deterministic.
 */
export * as text from './text';
export * as quotes from './quotes';
export * as dates from './dates';
export * as contradiction from './contradiction';
export * as questions from './questions';
export * as attachments from './attachments';
