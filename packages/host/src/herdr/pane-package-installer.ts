// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { PANE_PACKAGE_FILES } from '../../../herdr/src/panes/package-layout.js';
import { PANE_PACKAGE_HEADER_LIMIT, PANE_PACKAGE_LIMIT, PANE_PACKAGE_MARKER } from './pane-package.js';

export type PanePackageReceipt = { ok: true; packageKey: string; endpointDigest: string; reused: boolean; pruned: number };
export const PANE_PACKAGE_INSTALLER: string = String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path').posix;
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const CAP = ${PANE_PACKAGE_LIMIT}, HEADER = ${PANE_PACKAGE_HEADER_LIMIT};
const MARKER = ${JSON.stringify(PANE_PACKAGE_MARKER)}, PATHS = ${JSON.stringify(PANE_PACKAGE_FILES)};
const ENDPOINT = 'dist/herdr/pane-endpoint.mjs';
const HEX = /^[a-f0-9]{64}$/;
const ENTRY = /^(?:package\.json|dist\/herdr\/[a-z][a-z0-9-]*\.mjs)$/;
const MODULES = /^\/.+\/spider-releases\/[a-f0-9]{64}\/node_modules$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const C = fs.constants;
const uid = process.getuid?.();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = kind => { throw Object.assign(new Error(kind), { installerKind: kind }); };
const exists = p => { try { return fs.lstatSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
const absolute = p => typeof p === 'string' && !CONTROL.test(p) && path.isAbsolute(p) && path.resolve(p) === p;
const safeStat = (s, mode) => s && s.uid === uid && (mode === undefined ? !(s.mode & 0o022) : (s.mode & 0o7777) === mode);
function safeDir(p, mode) {
	const s = exists(p);
	if (!s?.isDirectory() || !safeStat(s, mode) || fs.realpathSync(p) !== p) fail('pane-package-unsafe');
	return s;
}
function syncDir(p) {
	const fd = fs.openSync(p, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function mkdirPrivate(p, exclusive = false) {
	try { fs.mkdirSync(p, 0o700); }
	catch (e) { if (e.code !== 'EEXIST' || exclusive) fail('pane-package-unsafe'); }
	safeDir(p, exclusive ? 0o700 : undefined);
}
function readOwned(p, max, size) {
	const fd = fs.openSync(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
	try {
		const s = fs.fstatSync(fd);
		if (!s.isFile() || !safeStat(s, 0o600) || s.nlink !== 1 || s.size > max ||
			(size !== undefined && s.size !== size)) fail('pane-package-unsafe');
		const bytes = Buffer.alloc(s.size + 1);
		let n = 0;
		while (n < bytes.length) {
			const count = fs.readSync(fd, bytes, n, bytes.length - n, null);
			if (!count) break;
			n += count;
		}
		if (n !== s.size) fail('pane-package-unsafe');
		return bytes.subarray(0, n);
	} finally { fs.closeSync(fd); }
}
function writePrivate(p, bytes) {
	const fd = fs.openSync(p, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
	try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
	finally { fs.closeSync(fd); }
}
const hasKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
	Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
async function readFrame(key) {
	const chunks = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > CAP) fail('pane-package-too-large');
		chunks.push(chunk);
	}
	const wire = Buffer.concat(chunks, size);
	if (wire.length < 4) fail('pane-package-invalid');
	const n = wire.readUInt32BE(0);
	if (!n || n > HEADER || n > wire.length - 4) fail('pane-package-invalid');
	const marker = wire.subarray(4, n + 4);
	let h;
	try { h = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(marker)); }
	catch { fail('pane-package-invalid'); }
	if (!hasKeys(h, ['version', 'packageKey', 'files']) || h.version !== 1 || !Array.isArray(h.files) ||
		h.files.length !== PATHS.length) fail('pane-package-invalid');
	if (h.packageKey !== key) fail('pane-package-key-mismatch');
	let offset = 4 + n;
	const files = h.files.map((f, index) => {
		if (!hasKeys(f, ['path', 'size', 'sha256']) || typeof f.path !== 'string' || !ENTRY.test(f.path) ||
			f.path !== PATHS[index] || !Number.isSafeInteger(f.size) || f.size < 0 || f.size > wire.length - offset ||
			typeof f.sha256 !== 'string' || !HEX.test(f.sha256)) fail('pane-package-invalid');
		const end = offset + f.size;
		const bytes = wire.subarray(offset, end);
		offset = end;
		if (hash(bytes) !== f.sha256) fail('pane-package-hash-mismatch');
		return { ...f, bytes };
	});
	if (offset !== wire.length) fail('pane-package-invalid');
	if (hash(JSON.stringify(files.map(f => [f.path, f.size, f.sha256]))) !== key) fail('pane-package-key-mismatch');
	return { files, marker, endpointDigest: files.find(f => f.path === ENDPOINT).sha256 };
}
function assertModules(modules) {
	try {
		if (!absolute(modules) || !MODULES.test(modules)) fail('pane-package-modules-invalid');
		safeDir(modules);
		safeDir(path.join(modules, 'better-sqlite3'));
		safeDir(path.join(modules, 'sqlite-vec'));
		const req = createRequire(path.join(path.dirname(modules), 'package.json'));
		const resolve = name => {
			const file = fs.realpathSync(req.resolve(name));
			if (!file.startsWith(modules + '/')) fail('pane-package-modules-invalid');
			return file;
		};
		const Database = req(resolve('better-sqlite3'));
		const db = new Database(':memory:');
		try { db.loadExtension(req(resolve('sqlite-vec')).getLoadablePath()); }
		finally { db.close(); }
	} catch { fail('pane-package-modules-invalid'); }
}
function verify(dir, { files, marker }) {
	try {
		for (const part of ['', 'dist', 'dist/herdr']) safeDir(path.join(dir, part), 0o700);
		if (!readOwned(path.join(dir, MARKER), HEADER, marker.length).equals(marker)) return false;
		const link = exists(path.join(dir, 'node_modules'));
		if (link && !link.isSymbolicLink()) return false;
		return files.every(f => hash(readOwned(path.join(dir, f.path), f.size, f.size)) === f.sha256);
	} catch { return false; }
}
function repairLink(dir, modules) {
	const link = path.join(dir, 'node_modules'), old = exists(link);
	if (old && !old.isSymbolicLink()) fail('pane-package-unsafe');
	if (old && fs.readlinkSync(link) === modules) return;
	const pending = path.join(dir, '.modules-' + randomUUID());
	fs.symlinkSync(modules, pending, 'dir');
	try { fs.renameSync(pending, link); }
	finally { if (exists(pending)) fs.unlinkSync(pending); }
	syncDir(dir);
}
function removeTree(dir, dev) {
	const info = safeDir(dir);
	if (info.dev !== dev) fail('pane-package-unsafe');
	for (const entry of fs.readdirSync(dir)) {
		const child = path.join(dir, entry), stat = fs.lstatSync(child);
		if (stat.isDirectory()) removeTree(child, dev);
		else fs.unlinkSync(child); // This unlinks a link itself, never its target.
	}
	fs.rmdirSync(dir);
}
function isDead(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return false; }
	catch (e) { return e.code === 'ESRCH'; }
}
function prune(packages, key, prior, temp, quarantine, changed) {
	let count = 0;
	const keep = new Set([path.join(packages, key), prior, temp, quarantine]);
	const cutoff = Date.now() - 10 * 60 * 1000;
	const dev = safeDir(packages).dev;
	for (const name of fs.readdirSync(packages)) {
		const tmp = /^\.tmp-[a-f0-9]{64}-(\d+)-[a-f0-9-]{36}$/.exec(name);
		const dir = path.join(packages, name);
		if (keep.has(dir)) continue;
		if (/^\.quarantine-[a-f0-9]{64}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name)) {
			try {
				const s = exists(dir);
				if (!s) continue;
				if (s.isDirectory()) removeTree(dir, dev);
				else fs.unlinkSync(dir);
				count++;
			} catch { /* Leave unsafe or unremovable quarantines for inspection. */ }
			continue;
		}
		if (!tmp && (!changed || !HEX.test(name))) continue;
		const s = exists(dir);
		if (!s?.isDirectory() || !safeStat(s) || s.dev !== dev) continue;
		if (tmp && (s.mtimeMs >= cutoff || !isDead(Number(tmp[1])))) continue;
		removeTree(dir, dev);
		count++;
	}
	if (count) syncDir(packages);
	return count;
}
async function main() {
	const [root, key, ...extra] = process.argv.slice(1);
	if (uid === undefined || !C.O_NOFOLLOW || extra.length || !absolute(root) || typeof key !== 'string' || !HEX.test(key)) fail('pane-package-invalid');
	const frame = await readFrame(key);
	const modules = process.env.SPIDER_PANE_MODULES;
	safeDir(root);
	const herdr = path.join(root, 'herdr'), packages = path.join(herdr, 'packages');
	if (exists(herdr)) safeDir(herdr);
	if (exists(packages)) safeDir(packages);
	assertModules(modules);
	process.umask(0o077);
	mkdirPrivate(herdr); syncDir(root);
	mkdirPrivate(packages); syncDir(herdr);
	const dir = path.join(packages, key);
	const temp = path.join(packages, '.tmp-' + key + '-' + process.pid + '-' + randomUUID());
	mkdirPrivate(temp, true); // Do not clean up if exclusive creation failed.
	let published = false, failed = false;
	try {
		mkdirPrivate(path.join(temp, 'dist'), true);
		mkdirPrivate(path.join(temp, 'dist/herdr'), true);
		for (const f of frame.files) writePrivate(path.join(temp, f.path), f.bytes);
		for (const f of frame.files) if (hash(readOwned(path.join(temp, f.path), f.size, f.size)) !== f.sha256) fail('pane-package-hash-mismatch');
		fs.symlinkSync(modules, path.join(temp, 'node_modules'), 'dir');
		writePrivate(path.join(temp, MARKER), frame.marker);
		for (const part of ['dist/herdr', 'dist', '']) syncDir(path.join(temp, part));
		if (!verify(temp, frame)) fail('pane-package-unsafe');
		const verified = await import(pathToFileURL(path.join(temp, ENDPOINT)).href);
		if (typeof verified.withPanePackageLock !== 'function') fail('pane-package-stage-failed');
		return await verified.withPanePackageLock(root, 'publish', async () => {
			const existing = exists(dir);
			const reused = verify(dir, frame);
			let quarantine = null;
			if (reused) repairLink(dir, modules);
			else {
				if (existing) quarantine = path.join(packages, '.quarantine-' + key + '-' + randomUUID());
				if (quarantine) fs.renameSync(dir, quarantine); // Rename the entry itself, including an invalid symlink.
				try { fs.renameSync(temp, dir); published = true; }
				catch (error) {
					if (quarantine && !exists(dir)) fs.renameSync(quarantine, dir);
					syncDir(packages);
					throw error;
				}
				syncDir(packages);
			}
			if (!verify(dir, frame) || fs.readlinkSync(path.join(dir, 'node_modules')) !== modules) fail('pane-package-unsafe');
			const prior = await verified.withPanePackageLock(root, 'registry', async current => current);
			const endpoint = await import(pathToFileURL(path.join(dir, ENDPOINT)).href);
			try { await endpoint.stagePaneEndpointInstallation(root, dir); }
			catch (error) {
				if (error?.code === 'lock-occupied') throw error;
				fail('pane-package-stage-failed');
			}
			const pruned = await verified.withPanePackageLock(root, 'registry', async current => {
				if (current !== dir) fail('pane-package-stage-failed');
				const changed = (!reused && !existing) || prior !== dir;
				return prune(packages, key, prior, temp, quarantine, changed);
			});
			return { ok: true, packageKey: key, endpointDigest: frame.endpointDigest, reused, pruned };
		});
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		if (!published) {
			try { removeTree(temp, safeDir(packages).dev); syncDir(packages); }
			catch (error) { if (!failed) throw error; }
		}
	}
}
main().then(receipt => process.stdout.write(JSON.stringify(receipt) + '\n'), error => {
	process.stderr.write(JSON.stringify({ error: { kind: error?.installerKind || (error?.code === 'lock-occupied' ? 'pane-package-busy' : 'pane-package-install-failed') } }) + '\n');
	process.exitCode = 1;
});`;
