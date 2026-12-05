/// <reference types="vite/types/import-meta.d.ts" />
import { readFileSync } from "node:fs";

function readerSource(): string {
  if (import.meta.env) return import.meta.glob<string>("./diagnostic-snapshot-files.ts", {
    eager: true, query: "?raw", import: "default",
  })["./diagnostic-snapshot-files.ts"];
  // A plain Node import of the source tree has no bundler. This pathname is
  // fixed and only ever points to the adjacent TypeScript module.
  const file = "./diagnostic-snapshot-files.ts";
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

export const snapshotFileSource: string = readerSource();
