import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { AtomicGuard, GuardSettings } from "./atomic";

const DEFAULT_SETTINGS: GuardSettings = {
	enabled: true,
	fsync: true,
	verbose: false,
};

export default class SmbGuardPlugin extends Plugin {
	settings: GuardSettings = { ...DEFAULT_SETTINGS };
	private guard: AtomicGuard | null = null;
	private fallbackNotified = false;

	async onload() {
		await this.loadSettings();

		const adapter: any = this.app.vault.adapter;
		if (!AtomicGuard.canGuard(adapter)) {
			console.warn("pi-smb-guard: this vault does not use a local file system adapter; nothing to guard.");
			return;
		}

		this.guard = new AtomicGuard(
			adapter,
			this.settings,
			(msg, ...args) => console.log("[pi-smb-guard] " + msg, ...args),
			(strategy) => {
				if (strategy === "direct" && !this.fallbackNotified) {
					this.fallbackNotified = true;
					new Notice(
						"pi-smb-guard: this location does not support atomic replace; writes fall back to direct writes.",
						8000
					);
				}
				this.refreshDisplay();
			}
		);
		this.guard.install();

		this.addCommand({
			id: "clean-temp-files",
			name: "Clean up leftover temp files",
			callback: async () => {
				const n = this.guard ? await this.guard.cleanTempFiles() : 0;
				new Notice("pi-smb-guard: removed " + n + " leftover temp file" + (n === 1 ? "" : "s") + ".");
			},
		});

		this.addSettingTab(new SmbGuardSettingTab(this.app, this));
		this.refreshDisplay();
	}

	onunload() {
		this.guard?.uninstall();
		this.guard = null;
	}

	private refreshDisplay() {
		const el = (this as any)._settingsTabEl as HTMLElement | undefined;
		if (el) el.setText(this.describe());
	}

	private displayEl: HTMLElement | null = null;

	setDisplayEl(el: HTMLElement | null) {
		this.displayEl = el;
		this.refreshDisplay();
	}

	describe(): string {
		if (!this.guard) return "Not guarding: this vault is not on a local file system.";
		if (!this.settings.enabled) return "Installed, but bypassed (writes are passed through unchanged).";
		const base = (this.app.vault.adapter as any).getBasePath?.() ?? "";
		return (
			"Active on " +
			base +
			": " +
			(this.guard.mode === "atomic"
				? "temp file + " + (this.settings.fsync ? "fsync + " : "") + "rename"
				: "direct writes (rename fallback)")
		);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.refreshDisplay();
	}
}

class SmbGuardSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: SmbGuardPlugin) {
		super(app, plugin);
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		const status = containerEl.createEl("p", { cls: "setting-item-description" });
		this.plugin.setDisplayEl(status);

		new Setting(containerEl)
			.setName("Guard writes")
			.setDesc("Write to a temp file, fsync it, then rename it over the note. Turn off to compare with Obsidian's own writes.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.enabled).onChange(async (v) => {
					this.plugin.settings.enabled = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("fsync before rename")
			.setDesc("Flush the temp file to the share before replacing the note. Slower, but the safest.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.fsync).onChange(async (v) => {
					this.plugin.settings.fsync = v;
					await this.plugin.saveSettings();
				})
			);

		new Setting(containerEl)
			.setName("Verbose logging")
			.setDesc("Log every guarded write to the developer console.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.verbose).onChange(async (v) => {
					this.plugin.settings.verbose = v;
					await this.plugin.saveSettings();
				})
			);
	}

	hide() {
		this.plugin.setDisplayEl(null);
	}
}
