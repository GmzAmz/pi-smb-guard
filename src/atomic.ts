/**
 * pi-smb-guard core: replace Obsidian's in-place, truncating vault writes with
 * temp-file + fsync + atomic rename, so a crash, a hung write or a dropped
 * network share can never leave a 0-byte / half-written note.
 *
 * No Obsidian imports here: this file is also bundled for node tests.
 */

export interface GuardSettings {
	/** When false every patched method forwards to the original implementation. */
	enabled: boolean;
	/** fsync the temp file before renaming it over the target. */
	fsync: boolean;
	/** Log each patched write to the console. */
	verbose: boolean;
}

export type Strategy = "atomic" | "direct";

export const TMP_SUFFIX = ".smbguard.tmp";

/** Rename errors that mean "this filesystem will not replace an existing file by rename". */
const UNSUPPORTED_RENAME = new Set([
	"EPERM",
	"EACCES",
	"EXDEV",
	"EISDIR",
	"ENOTSUP",
	"EOPNOTSUPP",
	"EINVAL",
	"EBUSY",
	"ENOTEMPTY",
]);

declare const require: ((name: string) => any) | undefined;

function nodeRequire(name: string): any {
	const g: any = globalThis as any;
	const req =
		(typeof require === "function" ? require : undefined) ??
		g.window?.require ??
		g.require ??
		g.module?.require;
	if (typeof req !== "function") throw new Error("pi-smb-guard: node require() is unavailable");
	return req(name);
}

let nodePath: any = null;
function getPath(): any {
	if (!nodePath) nodePath = nodeRequire("path");
	return nodePath;
}

export function tempPathFor(fullPath: string): string {
	const p = getPath();
	return p.join(p.dirname(fullPath), "." + p.basename(fullPath) + TMP_SUFFIX);
}

export function isTempName(name: string): boolean {
	return name.startsWith(".") && name.endsWith(TMP_SUFFIX);
}

function toBytes(data: unknown): Uint8Array {
	if (typeof data === "string") return Buffer.from(data, "utf8");
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	throw new TypeError("pi-smb-guard: unsupported binary data");
}

function isUnsupportedRename(err: unknown): boolean {
	const code = (err as any)?.code;
	return typeof code === "string" && UNSUPPORTED_RENAME.has(code);
}

type Content = { data: string | Uint8Array; encoding: "utf8" | null };
type Producer = () => Promise<Content>;

const UNCHANGED = Symbol("unchanged");

export class AtomicGuard {
	private originals = new Map<string, any>();
	private ownProps = new Set<string>();
	private strategy: Strategy = "atomic";

	constructor(
		private adapter: any,
		private settings: GuardSettings,
		private log: (msg: string, ...args: unknown[]) => void = () => {},
		private onStrategyChange?: (s: Strategy, err: unknown) => void
	) {}

	get installed(): boolean {
		return this.originals.size > 0;
	}

	get mode(): Strategy {
		return this.strategy;
	}

	/** True for a desktop vault: a FileSystemAdapter with a base path and a serial queue. */
	static canGuard(adapter: any): boolean {
		return (
			!!adapter &&
			typeof adapter.getBasePath === "function" &&
			typeof adapter.getFullPath === "function" &&
			typeof adapter.queue === "function" &&
			!!(adapter.fsPromises ?? adapter.fs)
		);
	}

	install(): boolean {
		if (this.installed) return true;
		const a = this.adapter;
		if (!AtomicGuard.canGuard(a)) return false;

		this.patch("write", (path: string, data: unknown, opts: unknown) =>
			this.commit(path, async () => ({ data: this.textOf(data), encoding: "utf8" }), opts)
		);

		this.patch("writeBinary", (path: string, data: unknown, opts: unknown) =>
			this.commit(path, async () => ({ data: toBytes(data), encoding: null }), opts)
		);

		this.patch("append", (path: string, data: unknown, opts: unknown) =>
			this.commit(
				path,
				async () => ({ data: (await this.readText(path)) + this.textOf(data), encoding: "utf8" }),
				opts
			)
		);

		this.patch("appendBinary", (path: string, data: unknown, opts: unknown) =>
			this.commit(
				path,
				async () => {
					const cur = await this.readBytes(path).catch(() => new Uint8Array(0));
					const add = toBytes(data);
					const out = new Uint8Array(cur.length + add.length);
					out.set(cur, 0);
					out.set(add, cur.length);
					return { data: out, encoding: null };
				},
				opts
			)
		);

		this.patch("process", (path: string, fn: (current: string) => string, opts: unknown) =>
			this.commit(
				path,
				async () => {
					const cur = await this.readText(path);
					const next = fn(cur);
					if (next === cur) return UNCHANGED as any;
					return { data: next, encoding: "utf8" };
				},
				opts
			)
		);

		this.log("installed on " + (typeof a.getBasePath === "function" ? a.getBasePath() : "adapter"));
		return true;
	}

	uninstall(): void {
		for (const [name, original] of this.originals) {
			// Put back what was there: own property on the instance, or the prototype method.
			if (this.ownProps.has(name)) this.adapter[name] = original;
			else delete this.adapter[name];
		}
		this.originals.clear();
		this.ownProps.clear();
	}

	/** Delete leftover temp files under basePath (recursively). Returns how many were removed. */
	async cleanTempFiles(): Promise<number> {
		const fsp = this.fsp();
		const p = getPath();
		const base: string = this.adapter.getBasePath();
		let removed = 0;
		const walk = async (dir: string): Promise<void> => {
			let entries: any[] = [];
			try {
				entries = await fsp.readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const full = p.join(dir, entry.name);
				if (entry.isDirectory()) {
					if (entry.name === ".git" || entry.name === "node_modules") continue;
					await walk(full);
				} else if (isTempName(entry.name)) {
					try {
						await fsp.unlink(full);
						removed++;
					} catch {
						/* ignore */
					}
				}
			}
		};
		await walk(base);
		return removed;
	}

	// --- patching -----------------------------------------------------------

	private patch(name: string, impl: (this: any, ...args: any[]) => Promise<any>): void {
		const a = this.adapter;
		const original = a[name];
		if (typeof original !== "function") return;
		this.originals.set(name, original);
		if (Object.prototype.hasOwnProperty.call(a, name)) this.ownProps.add(name);
		const settings = this.settings;
		a[name] = function (this: any, ...args: any[]) {
			if (!settings.enabled) return original.apply(this, args);
			return impl.apply(this, args);
		};
	}

	/** Mirrors FileSystemAdapter.write*: serialise on adapter.queue, then applyWriteOptions + reconcile. */
	private async commit(pathInVault: string, produce: Producer, opts: any): Promise<any> {
		const a = this.adapter;
		return a.queue(async () => {
			const full: string = a.getFullPath(pathInVault);
			try {
				const out = await produce();
				if ((out as any) === UNCHANGED) return undefined;
				await this.writeFile(full, out.data, out.encoding);
				if (typeof a.applyWriteOptions === "function") await a.applyWriteOptions(full, opts);
			} finally {
				if (typeof a.reconcileInternalFile === "function") await a.reconcileInternalFile(pathInVault);
			}
		});
	}

	// --- writing ------------------------------------------------------------

	private async writeFile(full: string, data: string | Uint8Array, encoding: "utf8" | null): Promise<void> {
		if (this.strategy === "direct") return this.directWrite(full, data, encoding);

		const fsp = this.fsp();
		const tmp = tempPathFor(full);
		let fh: any = null;
		try {
			fh = await fsp.open(tmp, "w");
			await fh.writeFile(data, encoding ?? undefined);
			if (this.settings.fsync) await fh.sync();
		} catch (err) {
			// Failed before the target was touched: the old content is still intact.
			if (fh) await fh.close().catch(() => {});
			await fsp.unlink(tmp).catch(() => {});
			throw err;
		}
		await fh.close();

		try {
			const st = await fsp.stat(full).catch(() => null);
			if (st && typeof st.mode === "number") await fsp.chmod(tmp, st.mode & 0o7777).catch(() => {});
			await fsp.rename(tmp, full);
			if (this.settings.verbose) this.log("atomic write " + full);
		} catch (err) {
			await fsp.unlink(tmp).catch(() => {});
			if (isUnsupportedRename(err)) {
				this.setStrategy("direct", err);
				return this.directWrite(full, data, encoding);
			}
			throw err;
		}
	}

	private async directWrite(full: string, data: string | Uint8Array, encoding: "utf8" | null): Promise<void> {
		if (this.settings.verbose) this.log("direct write " + full);
		await this.fsp().writeFile(full, data, encoding ?? undefined);
	}

	private setStrategy(next: Strategy, err: unknown): void {
		if (this.strategy === next) return;
		this.strategy = next;
		this.log("rename-over-existing unsupported here, switching to direct writes", err);
		this.onStrategyChange?.(next, err);
	}

	// --- reading helpers ----------------------------------------------------

	private async readText(pathInVault: string): Promise<string> {
		const full: string = this.adapter.getFullPath(pathInVault);
		try {
			return await this.fsp().readFile(full, "utf8");
		} catch (err) {
			if ((err as any)?.code === "ENOENT") return "";
			throw err;
		}
	}

	private async readBytes(pathInVault: string): Promise<Uint8Array> {
		const full: string = this.adapter.getFullPath(pathInVault);
		const buf = await this.fsp().readFile(full);
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	private textOf(data: unknown): string {
		return typeof data === "string" ? data : Buffer.from(toBytes(data)).toString("utf8");
	}

	private fsp(): any {
		return this.adapter.fsPromises ?? nodeRequire("original-fs").promises ?? nodeRequire("fs").promises;
	}
}
