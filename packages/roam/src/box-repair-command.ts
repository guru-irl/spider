// Older boxes and saved outcomes can still supply the retired command name.
export function publicBoxRepairCommand(command: string): string {
  return /^spider roam provision(?: [A-Za-z0-9._-]+(?: --replace-core-pin| --operation-id [A-Za-z0-9._-]+)?)?$/.test(command)
    ? command.replace("spider roam provision", "spider roam upgrade") : command;
}
