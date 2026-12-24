export const USAGE_UPGRADE_COMMAND = "node ~/.local/share/spider/scripts/usage-upgrade.mjs --backed-up";
export const USAGE_UPGRADE_MESSAGE: string = `Usage data needs an upgrade. Stop Spider, back up usage.db and its -wal and -shm files, then run ${USAGE_UPGRADE_COMMAND}`;
