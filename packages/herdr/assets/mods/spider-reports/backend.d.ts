// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
/** JSON array element returned by dist/herdr/cli.mjs reports list. */
export interface Report {
  readonly id: string;
  readonly title: string;
  readonly agent: string;
  readonly sessionId?: string;
  readonly accent?: string;
  readonly spaceId: string | null;
  /** Unix epoch milliseconds. */
  readonly createdAt: number;
  readonly unread: boolean;
  readonly app: 'Zed' | 'Firefox';
}
export interface ReportClient {
  list(): Promise<readonly Report[]>;
  /** reports open <id> exits successfully after opening and recording the read. */
  open(id: Report['id']): Promise<void>;
}
export function createReportClient(options: {
  nodePath: string;
  cliPath: string;
  exec(node: string, argv: string[], options: { timeout: number }): Promise<{ code: number; stdout: string }>;
}): ReportClient;
