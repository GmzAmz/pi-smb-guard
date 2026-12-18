import assert from "node:assert/strict";
import esbuild from "esbuild";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// Bundle the guard (no obsidian imports) so this test runs without Obsidian.
const outFile = path.join(os.tmpdir(), "pi-smb-guard-atomic.test.cjs");
const built = await esbuild.build({
	entryPoints: [new URL("../src/atomic.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")],
	bundle: true,
	format: "cjs",
	platform: "node",
	write: false,
	target: "node20",
});
fs.writeFileSync(outFile, built.outputFiles[0].text);
const mod = await import("file://" + outFile);
const { AtomicGuard, tempPathFor, isTempName } = mod;

let root;
let adapter;
let settings;

function makeAdapter(base) {
	const a = {
		calls: [],
		fs: fs,
		fsPromises: fsp,
		applyWriteOptions: async (full, opts) => {
			a.calls.push(["applyWriteOptions", full, opts ?? null]);
		},
		reconcileInternalFile: async (p) => {
			a.calls.push(["reconcile", p]);
		},
		getBasePath: () => base,
		getFullPath: (p) => path.join(base, p),
		queue(fn) {
			const next = this._promise.then(fn, fn);
			this._promise = next;
			return next;
		},
		_promise: Promise.resolve(),
		// the same in-place, truncating behaviour as Obsidian's FileSystemAdapter
		write(p, data, opts) {
			return this.queue(async () => {
				await this.fsPromises.writeFile(this.getFullPath(p), data, "utf8");
				await this.applyWriteOptions(this.getFullPath(p), opts);
				await this.reconcileInternalFile(p);
			});
		},
		writeBinary(p, data, opts) {
			return this.queue(async () => {
				await this.fsPromises.writeFile(this.getFullPath(p), data);
				await this.applyWriteOptions(this.getFullPath(p), opts);
				await this.reconcileInternalFile(p);
			});
		},
		append(p, data, opts) {
			return this.queue(async () => {
				await this.fsPromises.appendFile(this.getFullPath(p), data, "utf8");
				await this.applyWriteOptions(this.getFullPath(p), opts);
				await this.reconcileInternalFile(p);
			});
		},
		appendBinary(p, data, opts) {
			return this.queue(async () => {
				await this.fsPromises.appendFile(this.getFullPath(p), data);
				await this.applyWriteOptions(this.getFullPath(p), opts);
				await this.reconcileInternalFile(p);
			});
		},
		process(p, fn, opts) {
			return this.queue(async () => {
				const full = this.getFullPath(p);
				const cur = await this.fsPromises.readFile(full, "utf8");
				const next = fn(cur);
				if (next === cur) return cur;
				await this.fsPromises.writeFile(full, next, "utf8");
				await this.applyWriteOptions(full, opts);
				await this.reconcileInternalFile(p);
				return next;
			});
		},
	};
	return a;
}

before(async () => {
	root = await fsp.mkdtemp(path.join(os.tmpdir(), "smbguard-"));
	adapter = makeAdapter(root);
	settings = { enabled: true, fsync: true, verbose: false };
});

after(async () => {
	await fsp.rm(root, { recursive: true, force: true });
});

test("write is atomic: content lands, temp is gone, reconcile + options run", async () => {
	const guard = new AtomicGuard(adapter, settings);
	assert.equal(guard.install(), true);

	await adapter.write("note.md", "hello", { immediate: () => {} });

	assert.equal(await fsp.readFile(path.join(root, "note.md"), "utf8"), "hello");
	assert.equal(fs.existsSync(tempPathFor(path.join(root, "note.md"))), false);
	assert.deepEqual(
		adapter.calls.map((c) => c[0]),
		["applyWriteOptions", "reconcile"]
	);
	assert.equal(guard.mode, "atomic");
	guard.uninstall();
});

test("a failed temp write leaves the old note intact (never truncated)", async () => {
	const guard = new AtomicGuard(adapter, settings);
	guard.install();

	const target = path.join(root, "precious.md");
	await fsp.writeFile(target, "OLD CONTENT", "utf8");

	// Make the temp write fail the way a dropped share / full disk would.
	const realOpen = adapter.fsPromises.open;
	const fsPromises = { ...adapter.fsPromises };
	adapter.fsPromises = new Proxy(fsPromises, {
		get(t, k) {
			if (k !== "open") return t[k];
			return async (file, flags) => {
				const fh = await realOpen(file, flags);
				return {
					writeFile: async () => {
						throw Object.assign(new Error("network name is no longer available"), { code: "ENETUNREACH" });
					},
					sync: () => fh.sync(),
					close: () => fh.close(),
				};
			};
		},
	});

	await assert.rejects(() => adapter.write("precious.md", "NEW CONTENT", {}), /network name/);
	assert.equal(await fsp.readFile(target, "utf8"), "OLD CONTENT", "target must keep its old content");
	assert.equal(fs.existsSync(tempPathFor(target)), false, "temp file must be cleaned up");

	adapter.fsPromises = fsPromises;
	guard.uninstall();
});

test("unsupported rename falls back to a direct write and reports it", async () => {
	const modes = [];
	const guard = new AtomicGuard(adapter, settings, undefined, (s) => modes.push(s));
	guard.install();

	const target = path.join(root, "fallback.md");
	await fsp.writeFile(target, "OLD", "utf8");

	const realRename = adapter.fsPromises.rename;
	const fsPromises = { ...adapter.fsPromises };
	adapter.fsPromises = new Proxy(fsPromises, {
		get(t, k) {
			if (k !== "rename") return t[k];
			return async () => {
				throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
			};
		},
	});

	await adapter.write("fallback.md", "NEW", {});
	assert.equal(await fsp.readFile(target, "utf8"), "NEW");
	assert.equal(guard.mode, "direct");
	assert.deepEqual(modes, ["direct"]);

	adapter.fsPromises = { ...fsPromises, rename: realRename };
	guard.uninstall();
});

test("process skips the write when nothing changed, and is atomic when it does", async () => {
	const guard = new AtomicGuard(adapter, settings);
	guard.install();
	const target = path.join(root, "proc.md");
	await adapter.write("proc.md", "abc", {});
	const before = (await fsp.stat(target)).mtimeMs;

	const same = await adapter.process("proc.md", (s) => s, {});
	assert.equal(same, undefined);
	assert.equal((await fsp.stat(target)).mtimeMs, before);

	const changed = await adapter.process("proc.md", (s) => s + "def", {});
	assert.equal(await fsp.readFile(target, "utf8"), "abcdef");
	assert.equal(changed, undefined);
	guard.uninstall();
});

test("append, binary writes and cleanTempFiles", async () => {
	const guard = new AtomicGuard(adapter, settings);
	guard.install();

	await adapter.append("app.md", "one", {});
	await adapter.append("app.md", "-two", {});
	assert.equal(await fsp.readFile(path.join(root, "app.md"), "utf8"), "one-two");

	await adapter.writeBinary("bin.dat", new Uint8Array([1, 2, 3]), {});
	assert.deepEqual([...(await fsp.readFile(path.join(root, "bin.dat")))], [1, 2, 3]);

	// leftover from a crashed session
	const stale = path.join(root, ".stale.md.smbguard.tmp");
	await fsp.writeFile(stale, "junk");
	assert.equal(isTempName(path.basename(stale)), true);
	assert.equal(await guard.cleanTempFiles(), 1);
	assert.equal(fs.existsSync(stale), false);
	assert.equal(isTempName("note.md"), false);
	guard.uninstall();
});

test("uninstall restores the original methods; disabled passes through", async () => {
	const guard = new AtomicGuard(adapter, settings);
	const original = adapter.write;
	guard.install();
	assert.notEqual(adapter.write, original);
	guard.uninstall();
	assert.equal(adapter.write, original, "the original method must be restored");

	// disabled: the original (truncating) implementation runs instead of the guard
	settings.enabled = false;
	const guard2 = new AtomicGuard(adapter, settings);
	guard2.install();
	await adapter.write("passthrough.md", "x", {});
	assert.equal(await fsp.readFile(path.join(root, "passthrough.md"), "utf8"), "x");
	assert.equal(adapter.calls.filter((c) => c[0] === "reconcile").length >= 1, true);
	guard2.uninstall();
	settings.enabled = true;
});
