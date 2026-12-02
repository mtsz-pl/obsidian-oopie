import {
	AbstractInputSuggest,
	App,
	Modal,
	PluginSettingTab,
	SecretComponent,
	SettingGroup,
} from "obsidian";
import type { SettingDefinitionItem, TextComponent } from "obsidian";
import { getTranslations } from "./i18n";
import { defaultPort, ImapClient, type Security } from "./imap";
import type OopiePlugin from "./main";

export interface AccountSettings {
	name: string;
	host: string;
	port: number;
	security: Security;
	user: string;
	output: string;
	secretId: string;
}

export interface OopieSettings {
	accounts: AccountSettings[];
}

export const DEFAULT_ACCOUNT: AccountSettings = {
	name: "",
	host: "",
	port: 0,
	security: "tls",
	user: "",
	output: "Poczta",
	secretId: "oopie-imap-password",
};

export const DEFAULT_SETTINGS: OopieSettings = {
	accounts: [{ ...DEFAULT_ACCOUNT }],
};

function accountLabel(account: AccountSettings, index: number): string {
	return account.name || account.user || getTranslations().accountName(index + 1);
}

class ValueSuggest extends AbstractInputSuggest<string> {
	constructor(
		app: App,
		inputEl: HTMLInputElement,
		private readonly values: string[],
		private readonly onPick: (value: string) => void,
	) {
		super(app, inputEl);
	}

	protected getSuggestions(query: string): string[] {
		const needle = query.toLowerCase();
		return this.values.filter(value => value.toLowerCase().includes(needle));
	}

	renderSuggestion(value: string, el: HTMLElement): void {
		el.setText(value);
	}

	selectSuggestion(value: string): void {
		this.setValue(value);
		this.onPick(value);
		this.close();
	}
}

class ConfirmModal extends Modal {
	private confirmed = false;

	constructor(
		app: App,
		private readonly message: string,
		private readonly resolve: (confirmed: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const t = getTranslations();
		this.contentEl.createEl("p", { text: this.message });

		const row = this.contentEl.createDiv({ cls: "modal-button-container" });
		row.createEl("button", { text: t.cancel })
			.addEventListener("click", () => this.close());
		row.createEl("button", { text: t.delete, cls: "mod-warning" }).addEventListener(
			"click",
			() => {
				this.confirmed = true;
				this.close();
			},
		);
	}

	onClose(): void {
		this.contentEl.empty();
		this.resolve(this.confirmed);
	}
}

function confirmDelete(app: App, message: string): Promise<boolean> {
	return new Promise(resolve => new ConfirmModal(app, message, resolve).open());
}

class AccountModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: OopiePlugin,
		private readonly tab: OopieSettingTab,
		private readonly index: number,
	) {
		super(app);
	}

	onOpen(): void {
		const t = getTranslations();
		const accounts = this.plugin.settings.accounts;
		const existing = this.index >= 0 ? accounts[this.index] : undefined;
		const count = accounts.length + 1;
		const draft: AccountSettings = existing
			? { ...existing }
			: {
				...DEFAULT_ACCOUNT,
				name: t.accountName(count),
				secretId: `oopie-imap-password-${count}`,
			};

		this.titleEl.setText(existing ? t.editAccount : t.addAccount);

		const group = new SettingGroup(this.contentEl);
		const textRow = (name: string, value: string, onChange: (value: string) => void) =>
			group.addSetting(setting => {
				setting.setName(name).addText(input => {
					input.setValue(value).onChange(onChange);
				});
			});

		textRow(t.label, draft.name, value => {
			draft.name = value.trim();
		});

		const hosts = [
			...new Set(accounts.map(account => account.host).filter(Boolean)),
		];

		group.addSetting(setting => {
			setting.setName(t.host).addText(input => {
				input.setValue(draft.host).onChange(value => {
					draft.host = value.trim();
				});
				new ValueSuggest(this.app, input.inputEl, hosts, host => {
					draft.host = host;
				});
			});
		});

		let portField: TextComponent | undefined;

		group.addSetting(setting => {
			setting
				.setName(t.security)
				.addDropdown(dropdown => dropdown
					.addOption("tls", "SSL/TLS")
					.addOption("starttls", "STARTTLS")
					.setValue(draft.security)
					.onChange(value => {
						draft.security = value as Security;
						portField?.setPlaceholder(String(defaultPort(draft.security)));
					}));
		});

		group.addSetting(setting => {
			setting.setName(t.port).addText(input => {
				input
					.setPlaceholder(String(defaultPort(draft.security)))
					.setValue(draft.port > 0 ? String(draft.port) : "")
					.onChange(value => {
						const port = Number(value);
						draft.port = Number.isFinite(port) && port > 0 ? port : 0;
					});
				portField = input;
			});
		});

		textRow(t.user, draft.user, value => {
			draft.user = value.trim();
		});

		const folders = this.app.vault.getAllFolders().map(folder => folder.path);

		group.addSetting(setting => {
			setting
				.setName(t.output)
				.setDesc(t.outputDesc)
				.addText(input => {
					input.setValue(draft.output).onChange(value => {
						draft.output = value.trim();
					});
					new ValueSuggest(this.app, input.inputEl, folders, path => {
						draft.output = path;
					});
				});
		});

		group.addSetting(setting => {
			setting
				.setName(t.password)
				.setDesc(t.passwordDesc)
				.addComponent(element =>
					new SecretComponent(this.app, element)
						.setValue(draft.secretId)
						.onChange(value => {
							draft.secretId = value ?? "";
						}),
				);
		});

		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const button = (
			text: string,
			cls: string | undefined,
			action: () => Promise<void> | void,
		) => buttons.createEl("button", { text, cls })
			.addEventListener("click", () => void action());

		const testResult = buttons.createSpan({ cls: "oopie-test-result" });
		const test = buttons.createEl("button", { text: t.testConnection });
		test.addEventListener("click", () => void this.testConnection(draft, test, testResult));

		button(t.save, "mod-cta", async () => {
			if (this.index >= 0) accounts[this.index] = { ...draft };
			else accounts.push({ ...draft });
			await this.plugin.saveSettings();
			this.close();
			this.tab.update();
		});

		button(t.cancel, undefined, () => this.close());

		if (existing) {
			button(t.delete, "mod-warning", async () => {
				const label = accountLabel(existing, this.index);
				if (!(await confirmDelete(this.app, t.deleteAccount(label)))) return;
				accounts.splice(this.index, 1);
				await this.plugin.saveSettings();
				this.close();
				this.tab.update();
			});
		}
	}

	private async testConnection(
		draft: AccountSettings,
		button: HTMLButtonElement,
		result: HTMLElement,
	): Promise<void> {
		const t = getTranslations();
		button.disabled = true;
		result.removeClass("oopie-test-success", "oopie-test-error");
		result.setText(t.testing);

		const client = new ImapClient();
		try {
			if (!draft.host || !draft.user) throw new Error(t.missingHostUser);
			const password = this.app.secretStorage.getSecret(draft.secretId);
			if (!password) throw new Error(t.missingSecret);

			const port = draft.port || defaultPort(draft.security);
			await client.connect(draft.host, port, draft.security);
			await client.login(draft.user, password);
			result.setText(t.testSuccess);
			result.addClass("oopie-test-success");
		} catch (error) {
			result.setText((error as Error).message);
			result.addClass("oopie-test-error");
		} finally {
			await client.logout();
			button.disabled = false;
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class OopieSettingTab extends PluginSettingTab {
	private readonly plugin: OopiePlugin;

	constructor(app: App, plugin: OopiePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const t = getTranslations();
		const accounts = this.plugin.settings.accounts;

		return [
			{
				type: "list",
				emptyState: t.emptyAccounts,
				items: accounts.map((account, index) => ({
					name: accountLabel(account, index),
					desc: [account.user, account.host, account.output]
						.filter(Boolean)
						.join(" · "),
					action: () => new AccountModal(this.app, this.plugin, this, index).open(),
				})),
				onReorder: (oldIndex: number, newIndex: number) => {
					const [moved] = accounts.splice(oldIndex, 1);
					accounts.splice(newIndex, 0, moved);
					void this.plugin.saveSettings().then(() => this.update());
				},
				addItem: {
					name: t.addAccount,
					action: () => new AccountModal(this.app, this.plugin, this, -1).open(),
				},
			},
		];
	}
}
