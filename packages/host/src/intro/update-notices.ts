import { createHash } from "node:crypto";
import { terminalOutput, type StartupHeader, type StartupUpdateNotice } from "@spider/ui";

type NoticeKind = StartupUpdateNotice["kind"];
type NoticeHost = { readonly prototype: object };
type Mode = { customHeader?: unknown };
const PATCH = Symbol.for("spider.intro.update-notices");
type Binding = { handle: (mode: Mode, input: unknown, native: () => unknown) => unknown };
type Patch = { descriptor: PropertyDescriptor; wrapped: (this: Mode, input: unknown) => unknown; current?: Binding };

// SHA-256 of Function.prototype.toString.call(method), without normalization.
// Both pi 1.5.2 and 1.6.0 match within each distribution.
const KNOWN = {
  release: { name: "showNewVersionNotification", sources: [
    "55e8021ad5de577afa6b2dd0f1e75e4d58f7cf2d27204d75871e9868f5db8d18", // module
    "c28f3c0aad7c69c5a676d4880275ded8d5bd9d7cee57171644d5426d9ed5bf42", // CLI bundle
  ] },
  packages: { name: "showPackageUpdateNotification", sources: [
    "f41c34f9770035408db404fccfaea47587ebc58f3146e5537d0bec15bd151619", // module
    "c5b81192f215e5239968da8585afa7bee9b308a265f885156f9c98ace8426fc1", // CLI bundle
  ] },
} as const;
// The audited release methods both supply this URL, not a URL in the payload.
const CHANGELOG = "https://pi.dev/changelog";
const oneLine = (text: string) => terminalOutput(text, false).replace(/\s+/gu, " ").trim();

function readNotice(kind: NoticeKind, input: unknown): StartupUpdateNotice | undefined {
  if (kind === "release") {
    if (!input || typeof input !== "object" || !("version" in input) || typeof input.version !== "string") return;
    const version = oneLine(input.version);
    if (version) return { kind, version, changelog: CHANGELOG };
  } else if (Array.isArray(input) && input.length && input.every((name): name is string => typeof name === "string")) {
    const names = input.map(oneLine);
    if (names.every(Boolean)) return { kind, names };
  }
}

export function installUpdateNotices(host: NoticeHost, activeHeader: () => StartupHeader | undefined, off: boolean): () => void {
  const prototype = host.prototype as { [PATCH]?: Map<NoticeKind, Patch> };
  let patches = Object.hasOwn(prototype, PATCH) ? prototype[PATCH] : undefined;
  if (!patches) {
    if (!Object.isExtensible(prototype)) return () => {};
    patches = new Map();
    Object.defineProperty(prototype, PATCH, { value: patches, configurable: true });
  }
  const installed = patches;
  const restore: (() => void)[] = [];
  for (const kind of ["release", "packages"] as const) {
    const { name, sources } = KNOWN[kind];
    let patch = installed.get(kind);
    if (!patch) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
      const original = descriptor?.value;
      if (!descriptor?.writable || typeof original !== "function") continue;
      const digest = createHash("sha256").update(Function.prototype.toString.call(original)).digest("hex");
      if (!sources.some(hash => hash === digest)) continue;
      const next: Patch = { descriptor, wrapped: function (this: Mode, input: unknown) {
        const current = next.current;
        return current ? current.handle(this, input, () => original.call(this, input)) : original.call(this, input);
      } };
      Object.defineProperty(prototype, name, { ...descriptor, value: next.wrapped });
      installed.set(kind, next);
      patch = next;
    }
    const current: Binding = { handle: (mode, input, native) => {
      const header = activeHeader();
      if (header && mode.customHeader === header) {
        if (off) return;
        const notice = readNotice(kind, input);
        if (notice) {
          header.showUpdateNotice(notice);
          return;
        }
      }
      return native();
    } };
    patch.current = current;
    const selected = patch;
    restore.push(() => {
      if (selected.current !== current) return;
      selected.current = undefined;
      if (Object.getOwnPropertyDescriptor(prototype, name)?.value === selected.wrapped) {
        Object.defineProperty(prototype, name, selected.descriptor);
        installed.delete(kind);
      }
    });
  }
  if (installed.size === 0) delete prototype[PATCH];
  return () => {
    restore.forEach(release => release());
    if (installed.size === 0 && prototype[PATCH] === installed) delete prototype[PATCH];
  };
}
