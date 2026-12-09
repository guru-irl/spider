export const isSlashCommand = (text: string): boolean => /^\/[A-Za-z][\w:.-]*(?:\s|$)/.test(text.trimStart());

// Pi dispatches extension commands and expands templates only at the start of input.
// A leading space makes an allowed path literal even if an extension registered it as a command.
export const literalSteer = (text: string): string => text.startsWith("/") ? ` ${text}` : text;
