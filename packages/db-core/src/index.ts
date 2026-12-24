// packages/db-core/src/index.ts
export type { Db } from "./db";
export { openDb, openDbReadOnly, withRetry, assertTestConfigPath, assertTestDbPath, backupBeforeMigration, snapshotCoreDb } from "./db";
export { openSqliteRaw, preflightNativeReload, type NativeReloadCheck } from "./sqlite-native";
export { paths, projectRoot, repoRoot, worktreeRoot } from "./paths";
export { appendPrivateWorktreeLog, assertOwnedDirectoryChain, ensurePrivateWorktreeDirectory } from "./private-worktree-files";
export type { Scope } from "./paths";
export { ensureQueryIndexes, migrate, prepareLegacyDeploy, SCHEMA_VERSION } from "./migrate";
export { assertLedgerConversionComplete, installLedgerSchema, ledgerProject, LedgerConversionUnfinished } from "./ledger-schema";
export { installLedgerReviewSchema } from "./ledger-review-schema";
export { installLedgerSnapshotSchema } from "./ledger-snapshot-schema";
export { installLedgerPublicationSchema } from "./ledger-publication-schema";
export { validateRoamLayout } from "./roam/layout";
export { readRoamMachineRole, writeRoamMachineRole, type RoamMachineRoleRecord } from "./roam/machine-role";
export { privateStateAnchor, readStoreLink, verifyStoreLink, linkVerifiedStore, associateFolder, readFolderAssociation } from "./roam/store-links";
export type { StoreLink, FolderAssociation } from "./roam/store-links";
export { sanitizeQuery, sanitizeTrigramQuery, STOPWORDS } from "./fts-query";
export { CONVERSATIONS_SCHEMA, DECISIONS_SCHEMA, GLOBAL_SCHEMA, REPO_SCHEMA, WORKTREE_SCHEMA } from "./schema";
export { isPullRequestNumber, parsePullRequest, type PullRequestRef } from "./pull-request-ref";
export {
  openForWrite, openExistingStore, openExistingRepo, openEmptyStore,
  resolveProject, resolveProjectReadOnlyIn, resolveRegisteredProject, openProjectReadOnly, registerProject, openGlobal, openGlobalReadOnly, openRoamingCatalogReadOnly, openProject, openRepo, openRepoReadOnly, openDbAt, openDbReadOnlyAt, openProjectByPath, setGlobalDbPathForTests, readLocalRoamMachineRole, repoRoot as repoRootFromRegistry,
} from "./registry";
export type { ProjectInfo, ResolveProjectOptions } from "./registry";
export { bindSession, unbindSession, getBinding } from "./bindings";
export { appendRunEvent, bus, appendEvent, listEvents } from "./events";
export type { RunEvent, EventRow } from "./events";

export { commandEnv } from "./command-env";

export * from "./thinking";

export { scrubSecrets, scrubToolText, SECRET_PATTERNS, MAX_SCRUB_BYTES, SCRUB_OMITTED, isCredentialName, redactToolCredential, redactToolString } from "./credentials";
