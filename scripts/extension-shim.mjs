export const SQLITE_SHIM_GUARD_MARKER = "// spider sqlite-addon-guard:v2";

const sqliteGuard = String.raw`
const sqliteAddonName = "better_sqlite3.node";
const MAX_PROOF_FILE_BYTES = 64 * 1024 * 1024;
const unknownSqliteReason = "could not verify SQLite identity";
const legacyMappingReason = "this Pi started before Spider's SQLite guard";
const releaseChangedReason = "the Spider release changed while Pi was starting";

// Only failures created by this guard can supply user-facing reasons.
class ShimRefusal extends Error {}
class NativeBytesChanged extends ShimRefusal {}
function refusalReason(error: unknown): string {
  return error instanceof ShimRefusal ? error.message : unknownSqliteReason;
}

function logSqliteRefusal(reason: string, error: unknown): void {
  try {
    // Match paths.logs("global") without importing Spider or opening a store.
    const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
    if (!isAbsolute(root)) return;
    const dir = join(root, "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const directory = lstatSync(dir);
    if (!directory.isDirectory() || (directory.mode & 0o022) || directory.uid !== process.getuid?.()) return;
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
    const fd = openSync(join(dir, "sqlite-guard.log"), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.uid !== directory.uid) return;
      const detail = (value: unknown) => {
        const text = isNativeError(value) ? value.message : value;
        return typeof text === "string" ? text.slice(0, 1024) : undefined;
      };
      const record = Buffer.from(new Date().toISOString() + " Spider SQLite guard: " + JSON.stringify({
        reason, error: detail(error), cause: isNativeError(error) ? detail(error.cause) : undefined,
      }) + "\n");
      if (stat.size + record.length <= 64 * 1024) writeSync(fd, record);
    } finally { closeSync(fd); }
  } catch {
    // An unavailable log must not affect activation or spill into the UI.
  }
}

type LinuxImage = { major: bigint; minor: bigint; ino: bigint };

function inspectLinuxSqlite(mapsPath: string): LinuxImage | "none" | "unknown" {
  try {
    const maps = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(mapsPath));
    if (!maps.endsWith("\n")) return "unknown";
    let image: LinuxImage | undefined;
    for (const line of maps.slice(0, -1).split("\n")) {
      const row = /^[0-9a-f]+-[0-9a-f]+ [r-][w-][x-][ps] [0-9a-f]+ ([0-9a-f]+):([0-9a-f]+) +([0-9]+) *(.*)$/i.exec(line);
      if (!row) return "unknown";
      if (basename(row[4].replace(/ \(deleted\)$/, "")) !== sqliteAddonName) continue;
      const next = { major: BigInt("0x" + row[1]), minor: BigInt("0x" + row[2]), ino: BigInt(row[3]) };
      if (next.ino === 0n || (image && (image.major !== next.major || image.minor !== next.minor || image.ino !== next.ino))) {
        return "unknown";
      }
      image = next;
    }
    return image ?? "none";
  } catch {
    return "unknown";
  }
}

function resolveSqliteAddon(bundle: string, platform: string, install?: string) {
  try {
    const requireFromBundle = createRequire(realpathSync(bundle));
    const manifest = realpathSync(requireFromBundle.resolve("better-sqlite3/package.json"));
    if (install && !containsPath(install, manifest)) return;
    const root = dirname(manifest);
    const pkg = JSON.parse(snapshotFile(manifest, install ? "owned" : undefined).bytes.toString("utf8"));
    const wrapper = requireFromBundle.resolve("better-sqlite3");
    if (pkg.name !== "better-sqlite3" || typeof pkg.version !== "string" || !pkg.version
      || wrapper !== join(root, "lib/index.js")) return;

    // bindings 1.5.0 finds the first package.json or node_modules above database.js.
    const database = join(root, "lib/database.js");
    if (realpathSync(database) !== database) return;
    for (const boundary of ["lib/package.json", "lib/node_modules"]) {
      try {
        lstatSync(join(root, boundary));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }
    const requireFromDatabase = createRequire(database);
    const bindingsManifest = realpathSync(requireFromDatabase.resolve("bindings/package.json"));
    if (install && !containsPath(install, bindingsManifest)) return;
    const bindings = JSON.parse(snapshotFile(bindingsManifest, install ? "owned" : undefined).bytes.toString("utf8"));
    if (bindings.name !== "bindings" || bindings.version !== "1.5.0"
      || requireFromDatabase.resolve("bindings") !== join(dirname(bindingsManifest), "bindings.js")) return;

    // Mirror the audited bindings search without executing either dependency. Reject
    // multiple slots: a load error can send bindings on to a different file.
    const slots = ["build", "build/Debug", "build/Release", "out/Debug", "Debug", "out/Release", "Release", "build/default",
      join(process.env.NODE_BINDINGS_COMPILED_DIR || "compiled", process.versions.node, platform, process.arch),
      "addon-build/release/install-root", "addon-build/debug/install-root", "addon-build/default/install-root",
      join("lib/binding", "node-v" + process.versions.modules + "-" + platform + "-" + process.arch)];
    let addon: string | undefined;
    for (const slot of slots) {
      const filename = join(root, slot, sqliteAddonName);
      let found: string;
      try {
        found = requireFromDatabase.resolve(filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") return;
        try {
          statSync(filename);
          return; // The file exists but Node did not resolve it.
        } catch (error) {
          if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
        }
        continue;
      }
      const path = realpathSync(found);
      const within = relative(root, path);
      if (addon || path !== found || within === ".." || within.startsWith(".." + sep) || isAbsolute(within)
        || basename(path) !== sqliteAddonName || !statSync(path).isFile()) return;
      accessSync(path, fsConstants.R_OK);
      addon = path;
    }
    if (addon) return { path: addon, version: pkg.version as string, manifest, wrapper };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    throw new ShimRefusal("could not resolve a unique SQLite addon and wrapper", { cause: error });
  }
}

function inspectMacSqlite(): string[] | undefined {
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  const excludeNetwork = report.excludeNetwork;
  try {
    report.excludeNetwork = true;
    const { sharedObjects } = report.getReport() as { sharedObjects?: unknown };
    if (!Array.isArray(sharedObjects) || sharedObjects.some(path => typeof path !== "string")) return;
    return sharedObjects.filter(path => basename(path) === sqliteAddonName);
  } catch {
    // A failed diagnostic report is not evidence of an empty inventory.
  } finally {
    report.excludeNetwork = excludeNetwork;
  }
}

// The shim and db-core share this wire key and the cloneable proof shape.
const nativePinKey = "spider.sqlite-native-pin.v1";
const nativePin = Symbol.for(nativePinKey);
type FileProof = Readonly<{ path: string; dev: bigint; ino: bigint; sha256: string }>;
type NativeProofV1 = Readonly<{
  version: 1; nodeVersion: string; abi: string; platform: string; arch: string;
  wrapperEntry: string; wrapperVersion: string; wrapperManifest: FileProof; wrapperFiles: readonly FileProof[]; addon: FileProof;
  filePolicy?: "native-only";
}>;
type BoxLaunchPinV1 = Readonly<{ release: string; digest: string; bundle: FileProof; ready: string; url: string; piVersion: string }>;
type NativeExports = { Database: Function; setErrorConstructor: Function };
type NativeReloadCheck = { kind: "ok" } | { kind: "restart-required"; reason: string; unchanged?: () => boolean };
type Selected = Readonly<{ kind: "selected"; proof: NativeProofV1; wrapper: Function; binding: NativeExports; box?: BoxLaunchPinV1;
  preflightNativeReload?: (expectedBundle?: string) => NativeReloadCheck }>;
type Refused = Readonly<{ kind: "refused"; reason: string; box?: BoxLaunchPinV1 }>;
const pinHost = process as typeof process & { [nativePin]?: Selected | Refused };

type BoxLayout = { release: string; install: string; digest: string };
type ShimKind = "STABLE" | "DEV" | "PACKAGE";
const shimSuffix = " shim, generated from scripts/extension-shim.mjs.";
const bundleDeclaration = "  const bundle = ";
const relativeBundle = 'fileURLToPath(new URL("../dist/extension.js", import.meta.url))';

function containsPath(root: string, file: string): boolean {
  const part = relative(root, file);
  return !!part && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}

function boxLayout(file: string): BoxLayout | undefined {
  const release = dirname(dirname(file));
  const match = /^(\/.+\/spider-releases\/([a-f0-9]{64}))\/node_modules\/@guru-irl\/spider$/.exec(release);
  if (match && file === join(release, "dist", "extension.js")) return { release, install: match[1], digest: match[2] };
}

function verifyBoxDirectory(path: string): void {
  const uid = process.getuid?.();
  if (uid === undefined || realpathSync(path) !== path) throw new ShimRefusal("unsafe box release directory");
  const chain = [path];
  for (let parent = dirname(path); parent !== chain.at(-1); parent = dirname(parent)) chain.push(parent);
  let privateAncestor = false;
  for (const component of chain.reverse()) {
    const stat = lstatSync(component);
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (!privateAncestor && (stat.mode & 0o022))) {
      throw new ShimRefusal("unsafe box release directory");
    }
    if (stat.uid === uid && (stat.mode & 0o077) === 0) privateAncestor = true;
  }
}

function snapshotFile(path: string, boxMode?: "owned" | "private", limit = MAX_PROOF_FILE_BYTES) {
  if (realpathSync(path) !== path) throw new ShimRefusal("file path is not canonical");
  if (boxMode) verifyBoxDirectory(dirname(path));
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(limit) ||
      (boxMode && (before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n ||
        (boxMode === "private" ? (before.mode & 0o7777n) !== 0o600n : (before.mode & 0o7022n) !== 0n)))) {
      throw new ShimRefusal("unsafe SQLite or release file");
    }
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, used);
      if (!count) break;
      used += count;
    }
    const bytes = buffer.subarray(0, used);
    const after = lstatSync(path, { bigint: true });
    if (BigInt(bytes.length) !== before.size || !after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new ShimRefusal("file changed while verifying it");
    }
    return { proof: Object.freeze({ path, dev: before.dev, ino: before.ino, sha256: createHash("sha256").update(bytes).digest("hex") }),
      bytes, key: before.mtimeNs.toString() + "-" + before.size.toString() };
  } finally { closeSync(fd); }
}

function sameFile(first: FileProof, next: FileProof, strict = true): boolean {
  return first.path === next.path && first.sha256 === next.sha256 && (!strict || (first.dev === next.dev && first.ino === next.ino));
}

function readShimTarget(entry: string, boxMode?: "owned" | "private") {
  const { bytes, proof } = snapshotFile(entry, boxMode, 64 * 1024);
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n");
  const kind = (["STABLE", "DEV", "PACKAGE"] as const).find(kind => lines[0] === "// spider " + kind + shimSuffix);
  const declarations = lines.filter(line => line.startsWith(bundleDeclaration));
  if (!kind || !/^\/\/ spider sqlite-addon-guard:v(?:[2-9]|[1-9][0-9]+)$/.test(lines[1]) ||
      declarations.length !== 1 || !declarations[0].endsWith(";")) throw new ShimRefusal("could not verify the installed Spider shim");
  const declaration = declarations[0].slice(bundleDeclaration.length, -1);
  if (kind === "PACKAGE") {
    if (declaration !== relativeBundle) throw new ShimRefusal("unexpected packaged Spider bundle declaration");
    return { kind, file: join(dirname(dirname(entry)), "dist", "extension.js"), proof };
  }
  const file: unknown = JSON.parse(declaration);
  if (typeof file !== "string" || !isAbsolute(file) || resolve(file) !== file || JSON.stringify(file) !== declaration) {
    throw new ShimRefusal("unexpected linked Spider bundle declaration");
  }
  return { kind, file, proof };
}

function buildMarker(bytes: Buffer): string {
  const end = bytes.subarray(0, 4096).indexOf(10);
  if (end < 0) throw new ShimRefusal("incomplete Spider build marker");
  const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
  const match = /^(?:\/\/ )?(SPIDER_BUILD_ID=(?:unknown|[a-f0-9]{7,40})(?:-dirty)?@(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(line);
  if (!match || new Date(match[2]).toISOString() !== match[2]) throw new ShimRefusal("invalid Spider build marker");
  return match[1];
}

function readBoxBundle(file: string, mismatch = "Spider bundle and ready stamp disagree") {
  const loaded = snapshotFile(file, "owned");
  const ready = buildMarker(snapshotFile(file + ".ready", "owned", 4096).bytes);
  if (ready !== buildMarker(loaded.bytes)) throw new ShimRefusal(mismatch);
  return { bundle: loaded.proof, ready, url: buildUrl(file, loaded.key) };
}

function buildUrl(file: string, key: string): string {
  const url = pathToFileURL(file);
  url.searchParams.set("build", key);
  return url.href;
}

function readBoxPublication(file: string, entry: string, kind: ShimKind, layout: BoxLayout, piVersion: string | undefined) {
  if (!piVersion) throw new ShimRefusal("could not verify the running Pi version");
  const expectedEntry = kind === "PACKAGE" ? join(layout.release, "scripts", "package-extension.ts") :
    join(piHost.getAgentDir(), "extensions", "spider.ts");
  let canonicalEntry: string;
  try { canonicalEntry = realpathSync(expectedEntry); }
  catch (cause) { throw new ShimRefusal("could not verify the box entry path", { cause }); }
  if (kind === "DEV" || entry !== canonicalEntry) throw new ShimRefusal("unexpected box entry path");
  const shim = readShimTarget(entry, kind === "PACKAGE" ? "owned" : "private");
  if (shim.kind !== kind || shim.file !== file) throw new ShimRefusal(releaseChangedReason);
  // The staged PACKAGE entry is exercised before the installation is active.
  const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
  const pointer = kind === "PACKAGE" ? undefined : snapshotFile(join(root, "roam", "active-release.json"), "private", 4096);
  if (pointer && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pointer.bytes)) !== layout.release) {
    throw new ShimRefusal(releaseChangedReason);
  }
  return { shim: shim.proof, pointer: pointer?.proof, pin: Object.freeze({ release: layout.release, digest: layout.digest,
    ...readBoxBundle(file, releaseChangedReason), piVersion }) };
}

function sqliteProof(file: string, layout?: BoxLayout): NativeProofV1 {
  const candidate = resolveSqliteAddon(file, process.platform, layout?.install);
  if (!candidate) throw new ShimRefusal("could not resolve a unique SQLite addon and wrapper");
  const mode = layout ? "owned" : undefined;
  const manifest = snapshotFile(candidate.manifest, mode);
  const pkg = JSON.parse(manifest.bytes.toString("utf8"));
  if (pkg.name !== "better-sqlite3" || pkg.version !== candidate.version) throw new ShimRefusal("SQLite wrapper changed during resolution");
  const lib = join(dirname(candidate.manifest), "lib");
  const entries = readdirSync(lib, { recursive: true, withFileTypes: true });
  if (entries.some(entry => entry.isSymbolicLink())) throw new ShimRefusal("unexpected link in the SQLite wrapper");
  const paths = entries.filter(entry => entry.isFile() && entry.name.endsWith(".js")).map(entry => join(entry.parentPath, entry.name)).sort();
  if (!paths.includes(candidate.wrapper) || !paths.includes(join(lib, "database.js"))) throw new ShimRefusal("incomplete SQLite wrapper");
  return Object.freeze({ version: 1, nodeVersion: process.versions.node, abi: process.versions.modules,
    platform: process.platform, arch: process.arch, wrapperEntry: candidate.wrapper, wrapperVersion: candidate.version,
    wrapperManifest: manifest.proof, wrapperFiles: Object.freeze(paths.map(path => snapshotFile(path, mode).proof)),
    addon: snapshotFile(candidate.path, mode).proof });
}

function sameNative(first: NativeProofV1, next: NativeProofV1, strict = true): boolean {
  return first.version === next.version && first.nodeVersion === next.nodeVersion && first.abi === next.abi && first.platform === next.platform && first.arch === next.arch &&
    first.wrapperEntry === next.wrapperEntry && first.wrapperVersion === next.wrapperVersion &&
    sameFile(first.wrapperManifest, next.wrapperManifest, strict) && sameFile(first.addon, next.addon, strict) &&
    first.wrapperFiles.length === next.wrapperFiles.length && first.wrapperFiles.every((file, i) => sameFile(file, next.wrapperFiles[i], strict));
}

function matchesLinuxImage(image: ReturnType<typeof inspectLinuxSqlite>, { dev, ino }: FileProof): boolean {
  if (typeof image === "string") return false;
  // Linux dev_t in struct stat uses split major and minor fields.
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return image.major === major && image.minor === minor && image.ino === ino;
}

function verifyExports(selected: Selected): void {
  const cache = createRequire(selected.proof.wrapperEntry).cache;
  const addon = cache[selected.proof.addon.path], wrapper = cache[selected.proof.wrapperEntry];
  if (addon?.loaded !== true || addon.filename !== selected.proof.addon.path || addon.exports !== selected.binding ||
    wrapper?.loaded !== true || wrapper.filename !== selected.proof.wrapperEntry || wrapper.exports !== selected.wrapper) {
    throw new ShimRefusal("could not verify cached SQLite exports");
  }
}

function loadNativeSelection(proof: NativeProofV1, box?: BoxLaunchPinV1): Selected {
  const load = createRequire(proof.wrapperEntry);
  if ([proof.addon, ...proof.wrapperFiles].some(file => load.cache[file.path])) {
    throw new ShimRefusal("SQLite dependencies were loaded without a native pin");
  }
  let binding: NativeExports;
  try { binding = load(proof.addon.path) as NativeExports; }
  catch (error) {
    const match = isNativeError(error) && (error as NodeJS.ErrnoException).code === "ERR_DLOPEN_FAILED"
      ? /compiled against a different Node\.js version using\s+NODE_MODULE_VERSION (\d{1,6})\.\s+This version of Node\.js requires\s+NODE_MODULE_VERSION (\d{1,6})\./.exec(error.message) : null;
    if (match && match[2] === process.versions.modules && match[1] !== match[2]) {
      throw new ShimRefusal("SQLite addon was built for Node ABI " + match[1], { cause: error });
    }
    throw error;
  }
  const wrapper = load(proof.wrapperEntry) as unknown;
  if (typeof binding?.Database !== "function" || typeof binding.setErrorConstructor !== "function" || typeof wrapper !== "function") {
    throw new ShimRefusal("unexpected SQLite exports");
  }
  return Object.freeze({ kind: "selected", proof, wrapper, binding, ...(box && { box }) });
}

function verifyBoxPin(selected: Selected, mapsPath: string, piVersion: string | undefined): BoxLaunchPinV1 {
  const box = selected.box!;
  const file = box.bundle.path;
  const layout = boxLayout(file);
  if (!layout || layout.release !== box.release || layout.digest !== box.digest || piVersion !== box.piVersion ||
      !sameNative(selected.proof, sqliteProof(file, layout)) || !matchesLinuxImage(inspectLinuxSqlite(mapsPath), selected.proof.addon)) {
    throw new ShimRefusal("could not verify the pinned Spider release or its SQLite image");
  }
  const current = readBoxBundle(file);
  if (!sameFile(box.bundle, current.bundle) || box.ready !== current.ready || box.url !== current.url) {
    throw new ShimRefusal("pinned Spider bundle changed");
  }
  verifyExports(selected);
  return box;
}

function selectFirstBox(file: string, entry: string, kind: ShimKind, layout: BoxLayout, mapsPath: string, piVersion: string | undefined): Selected {
  const image = inspectLinuxSqlite(mapsPath);
  if (image !== "none") throw new ShimRefusal(image === "unknown" ? "could not verify mapped SQLite images" : legacyMappingReason);
  const first = readBoxPublication(file, entry, kind, layout, piVersion);
  const selected = loadNativeSelection(sqliteProof(file, layout), first.pin);
  verifyBoxPin(selected, mapsPath, piVersion);
  const current = readBoxPublication(file, entry, kind, layout, piVersion);
  if (!sameFile(first.shim, current.shim) || (first.pointer && (!current.pointer || !sameFile(first.pointer, current.pointer))) ||
      !sameFile(first.pin.bundle, current.pin.bundle) || first.pin.ready !== current.pin.ready || first.pin.url !== current.pin.url) {
    throw new ShimRefusal(releaseChangedReason);
  }
  return Object.freeze({ ...selected, preflightNativeReload(expectedBundle?: string) {
    return checkNativeReload(() => {
      const box = verifyBoxPin(selected, mapsPath, piVersion);
      if (expectedBundle !== undefined && box.bundle.path !== expectedBundle) throw new ShimRefusal("the confirmed Spider bundle is no longer selected");
    });
  } });
}

function nativeOnlyTarget(file: string): string {
  const canonical = realpathSync(file);
  if (!statSync(canonical).isFile() || (process.platform === "linux" && (boxLayout(file) || boxLayout(canonical)))) {
    throw new ShimRefusal("could not verify a native-only Spider bundle");
  }
  return canonical;
}

function proofFiles(proof: NativeProofV1): readonly FileProof[] {
  return [proof.wrapperManifest, ...proof.wrapperFiles, proof.addon];
}

function verifyNativeOnly(selected: Selected, file: string, mapsPath: string, firstLoad = false): void {
  const changed = "SQLite files or runtime changed";
  if (selected.proof.filePolicy !== "native-only") throw new ShimRefusal(changed);
  const candidate = sqliteProof(file);
  if (!sameNative(selected.proof, candidate, firstLoad)) {
    const current = new Map(proofFiles(candidate).map(({ path, sha256 }) => [path, sha256]));
    if (proofFiles(selected.proof).some(({ path, sha256 }) => current.has(path) && current.get(path) !== sha256)) {
      throw new NativeBytesChanged(changed);
    }
    throw new ShimRefusal(changed);
  }
  const addon = selected.proof.addon;
  if (process.platform === "linux") {
    // The running image retains the original inode even after an identical file is renamed into place.
    if (!matchesLinuxImage(inspectLinuxSqlite(mapsPath), addon)) throw new ShimRefusal("could not verify the mapped SQLite image");
  } else {
    const images = inspectMacSqlite();
    if (images?.length !== 1 || images[0] !== addon.path) throw new ShimRefusal("could not verify the mapped SQLite image");
  }
  verifyExports(selected);
}

function checkNativeReload(verify: () => void, unchanged?: () => boolean): NativeReloadCheck {
  try {
    verify();
    return { kind: "ok" };
  } catch (error) {
    const reason = refusalReason(error);
    logSqliteRefusal(reason, error);
    return { kind: "restart-required", reason, ...(error instanceof NativeBytesChanged && unchanged && { unchanged }) };
  }
}

function fileKeys(paths: readonly string[]): string | undefined {
  try {
    return paths.map(file => {
      try {
        const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(file, { bigint: true });
        return [dev, ino, size, mtimeNs, ctimeNs].join(":");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
        throw error;
      }
    }).join(";");
  } catch { return undefined; }
}

function selectNativeOnly(file: string, entry: string, kind: ShimKind, mapsPath: string, prior?: Selected) {
  const shim = readShimTarget(entry);
  if (shim.kind !== kind || shim.file !== file) throw new ShimRefusal("Spider shim changed during activation");
  const canonical = nativeOnlyTarget(file);
  let selected = prior;
  if (!selected) {
    const images = process.platform === "linux" ? inspectLinuxSqlite(mapsPath) : inspectMacSqlite();
    if (images === undefined || images === "unknown") throw new ShimRefusal("could not verify mapped SQLite images");
    if (images !== "none" && (!Array.isArray(images) || images.length > 0)) throw new ShimRefusal(legacyMappingReason);
    const proof = Object.freeze({ ...sqliteProof(canonical), filePolicy: "native-only" as const });
    selected = loadNativeSelection(proof);
  }
  verifyNativeOnly(selected, canonical, mapsPath, !prior);
  if (!sameFile(shim.proof, readShimTarget(entry).proof)) throw new ShimRefusal("Spider shim changed during activation");
  const established = selected;
  const watchPaths = [entry, ...proofFiles(established.proof).map(file => file.path)];
  function preflightNativeReload(expectedBundle?: string): NativeReloadCheck {
    const paths = expectedBundle === undefined ? undefined : [...watchPaths, expectedBundle];
    const before = paths && fileKeys(paths);
    // A known byte mismatch persists until a proof input changes. An unreadable
    // inventory or an unresolved layout can recover without one changing.
    const unchanged = paths && before !== undefined ? () => fileKeys(paths) === before : undefined;
    return checkNativeReload(() => {
      const next = readShimTarget(entry);
      const candidate = nativeOnlyTarget(next.file);
      if (expectedBundle !== undefined && candidate !== expectedBundle) throw new ShimRefusal("the confirmed Spider bundle is no longer selected");
      verifyNativeOnly(established, candidate, mapsPath);
      if (!sameFile(next.proof, readShimTarget(entry).proof)) throw new ShimRefusal("Spider shim changed during preflight");
    }, unchanged);
  }
  return { file: canonical, selected: Object.freeze({ ...established, preflightNativeReload }) };
}

function publishSelection(record: Selected | Refused): void {
  pinHost[nativePin] = record;
  setEnvironmentData(nativePinKey, record.kind === "selected" ? record.proof : { kind: record.kind, reason: record.reason });
}

function refuseActivation(pi: ExtensionAPI, error: unknown, prior: Selected | Refused | undefined): void {
  const reason = refusalReason(error);
  publishSelection(Object.freeze({ kind: "refused", reason, ...(prior?.box && { box: prior.box }) }));
  logSqliteRefusal(reason, error);
  process.stderr.write("Spider: SQLite guard refused activation; " + reason + ".\n");
  let notified = false;
  pi.on("session_start", (event, ctx) => {
    if (notified) return;
    notified = true;
    const message = reason === releaseChangedReason ? "The Spider release changed while Pi was starting." :
      event.reason === "startup" && !prior?.box && reason !== legacyMappingReason ? "Spider could not verify its database library; see the log." :
      "Spider update not loaded: " + reason + ".";
    const abi = /^SQLite addon was built for Node ABI (\d{1,6})$/.exec(reason);
    const notice = abi ? "Spider's SQLite library was built for Node ABI " + abi[1] + ", but Pi runs Node " + process.versions.node +
      " (ABI " + process.versions.modules + "). Start Pi with the Node version used to install Spider." :
      message + " Restart Pi to load this Spider release.";
    if (ctx.hasUI) ctx.ui.notify(notice, "warning");
    else process.stderr.write(notice + "\n");
  });
}

`;

// jiti rewrites ordinary dynamic import() and can discard its query string.
// Execute the import in Node's main context with its native ESM loader instead.
// A plain Function constructor inside jiti's VM has no dynamic-import callback.
export function extensionShim(bundle, dev = false, { testSqliteMaps = false } = {}) {
  const kind = bundle === undefined ? "PACKAGE" : dev ? "DEV" : "STABLE";
  return `// spider ${kind} shim, generated from scripts/extension-shim.mjs.
${SQLITE_SHIM_GUARD_MARKER}
// Rebuilt files load fresh on /reload; unchanged files reuse their module instance.
import * as piHost from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants, runInThisContext } from "node:vm";
import { isNativeError } from "node:util/types";
import { setEnvironmentData } from "node:worker_threads";
const process: NodeJS.Process = createRequire(import.meta.url)("node:process");${sqliteGuard}
function withLoaderWarningSuppressed<T>(fn: () => T): T {
  const original = process.emitWarning;
  process.emitWarning = function(this: unknown, ...args: unknown[]) {
    const [warning, options] = args;
    const type = isNativeError(warning) ? warning.name
      : typeof options === "string" ? options
      : options && typeof options === "object" ? (options as { type?: string }).type : undefined;
    const message = isNativeError(warning) ? warning.message : warning;
    if (type === "ExperimentalWarning" && typeof message === "string"
      && /USE_MAIN_CONTEXT_DEFAULT_LOADER|vm.*dynamic.*import.*loader/i.test(message)) return;
    return Reflect.apply(original, this, args);
  } as typeof process.emitWarning;
  try {
    return fn();
  } finally {
    process.emitWarning = original;
  }
}
let nativeImport: ((u: string) => Promise<{ default: (pi: unknown, ports?: unknown) => unknown }>) | undefined;
let nativeSetupError: unknown;
const loaderErrorCodes = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING",
  "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG", "ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "ERR_UNKNOWN_FILE_EXTENSION", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_UNSUPPORTED_DIR_IMPORT",
]);
async function fallbackImport(bundle: string, original?: unknown) {
  try {
    return await import(bundle);
  } catch (fallbackError) {
    if (original !== undefined) {
      const message = (error: unknown) => error !== null && typeof error === "object" && "message" in error
        ? String(error.message) : String(error);
      throw new AggregateError([original, fallbackError],
        message(original) + " (fallback import also failed: " + message(fallbackError) + ")");
    }
    throw fallbackError;
  }
}
if (constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER !== undefined) {
  try {
    nativeImport = withLoaderWarningSuppressed(() => runInThisContext("(u) => import(u)", {
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }));
  } catch (error) {
    // Unsupported VM loader: plain import still loads spider, but needs restart after rebuilds.
    nativeSetupError = error;
  }
}
function declaredBundle(): string {
  const bundle = ${bundle === undefined ? 'fileURLToPath(new URL("../dist/extension.js", import.meta.url))' : JSON.stringify(bundle)};
  return bundle;
}

export default async function spider(pi: ExtensionAPI): Promise<unknown> {
  const piVersion = typeof piHost.VERSION === "string" ? piHost.VERSION : undefined;
${testSqliteMaps ? '  const testMaps = process.env.VITEST ? process.env.SPIDER_TEST_SQLITE_MAPS : undefined;\n' : ''}  const mapsPath = ${testSqliteMaps ? 'testMaps || ' : ''}"/proc/self/maps";
  const prior = pinHost[nativePin];
  let bundle: string;
  let pinnedUrl: string | undefined;
  try {
    if (nativePin in pinHost && prior?.kind !== "selected") throw new ShimRefusal(
      prior?.kind === "refused" && /^SQLite addon was built for Node ABI \\d{1,6}$/.test(prior.reason) ? prior.reason : unknownSqliteReason,
    );
    if (prior?.box) {
      const box = verifyBoxPin(prior, mapsPath, piVersion);
      bundle = box.bundle.path;
      pinnedUrl = box.url;
    } else {
      bundle = declaredBundle();
      const linux = ${testSqliteMaps ? '!!testMaps || ' : ''}process.platform === "linux";
      if (linux || process.platform === "darwin") {
        // Do not let a symlink into an archive bypass the box policy.
        const layout = linux ? boxLayout(resolve(bundle)) ?? boxLayout(realpathSync(bundle)) : undefined;
        const entry = fileURLToPath(import.meta.url);
        if (layout) {
          const selected = selectFirstBox(bundle, entry, "${kind}", layout, mapsPath, piVersion);
          publishSelection(selected);
          pinnedUrl = selected.box!.url;
        } else {
          const native = selectNativeOnly(bundle, entry, "${kind}", mapsPath, prior);
          bundle = native.file;
          publishSelection(native.selected);
        }
      }
    }
  } catch (error) {
    refuseActivation(pi, error, prior);
    return;
  }
  let mod;
  if (nativeImport) {
    const url = pinnedUrl ?? (() => {
      const stat = statSync(bundle, { bigint: true });
      return buildUrl(bundle, stat.mtimeNs.toString() + "-" + stat.size.toString());
    })();
    try {
      // Node emits the experimental warning synchronously on the first import call.
      // Restore before awaiting so unrelated asynchronous work is never filtered.
      mod = await withLoaderWarningSuppressed(() => nativeImport!(url));
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code !== "string" || !loaderErrorCodes.has(code)) throw error;
      // A failed native import may have yielded while the install changed.
      const current = pinHost[nativePin];
      try {
        if (current?.kind === "refused") throw new ShimRefusal(unknownSqliteReason);
        if (current?.box) verifyBoxPin(current, mapsPath, piVersion);
        else if (current) verifyNativeOnly(current, bundle, mapsPath);
      } catch (refusal) {
        refuseActivation(pi, refusal, current);
        return;
      }
      mod = await fallbackImport(bundle, error);
    }
  } else {
    mod = await fallbackImport(bundle, nativeSetupError);
  }
  const AssistantMessageComponent = piHost.AssistantMessageComponent;
  const ToolExecutionComponent = piHost.ToolExecutionComponent;
  const Markdown = piTui.Markdown;
  const Spacer = piTui.Spacer;
  const copy = piHost.copyToClipboard;
  const copyButtons = typeof AssistantMessageComponent === "function" && typeof ToolExecutionComponent === "function"
    && typeof Markdown === "function" && typeof Spacer === "function" && typeof copy === "function"
    ? { host: { AssistantMessageComponent, ToolExecutionComponent, Markdown, Spacer }, copy } : undefined;
  const inputBand = typeof piHost.CustomEditor === "function" ? {
    CustomEditor: piHost.CustomEditor, InteractiveMode: piHost.InteractiveMode, UserMessageComponent: piHost.UserMessageComponent,
    AssistantMessageComponent, CustomMessageComponent: piHost.CustomMessageComponent, ToolExecutionComponent,
    CompactionSummaryMessageComponent: piHost.CompactionSummaryMessageComponent,
    BranchSummaryMessageComponent: piHost.BranchSummaryMessageComponent,
    SkillInvocationMessageComponent: piHost.SkillInvocationMessageComponent,
    Markdown, Box: piTui.Box, Text: piTui.Text, Spacer, TruncatedText: piTui.TruncatedText,
  } : undefined;
  const built = inputBand && {
    AssistantMessageComponent, ToolExecutionComponent, CustomEditor: piHost.CustomEditor,
    BashExecutionComponent: piHost.BashExecutionComponent, CustomMessageComponent: piHost.CustomMessageComponent,
    BranchSummaryMessageComponent: piHost.BranchSummaryMessageComponent, CompactionSummaryMessageComponent: piHost.CompactionSummaryMessageComponent,
    SkillInvocationMessageComponent: piHost.SkillInvocationMessageComponent, UserMessageComponent: piHost.UserMessageComponent,
    Box: piTui.Box, Container: piTui.Container, Editor: piTui.Editor, Spacer, Text: piTui.Text, TruncatedText: piTui.TruncatedText,
  };
  const runView = built && Object.values(built).every(component => typeof component === "function") ? {
    components: built,
    readSettings(cwd: string) {
      const settings = piHost.SettingsManager.create(cwd);
      return { hideThinking: settings.getHideThinkingBlock(), outputPad: settings.getOutputPad() };
    },
  } : undefined;
  // The guard:v2 family keeps these activation ports compatible with a pinned bundle.
  return mod.default(pi, { ...(copyButtons ? { copyButtons } : {}), ...(inputBand ? { inputBand } : {}),
    ...(runView ? { runView } : {}), ...(piVersion === undefined ? {} : { piVersion }) });
}
`;
}
