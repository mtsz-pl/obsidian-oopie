import { Menu, Notice, Plugin, ProgressBarComponent } from "obsidian";
import { accountLabel, connectAccount } from "./account";
import { getTranslations } from "./i18n";
import { defaultPort, type ImapClient } from "./imap";
import { fetchAccount, scanAccount } from "./sync";
import {
	DEFAULT_ACCOUNT,
	DEFAULT_SETTINGS,
	OopieSettingTab,
	type AccountSettings,
	type OopieSettings,
} from "./settings";

export default class OopiePlugin extends Plugin {
	settings: OopieSettings = { accounts: [{ ...DEFAULT_ACCOUNT }] };
	private readonly t = getTranslations();
	private readonly clients = new Set<ImapClient>();
	private ribbon: HTMLElement | null = null;
	private running = false;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new OopieSettingTab(this.app, this));
		this.ribbon = this.addRibbonIcon("mail", this.t.ribbonSync, () => void this.run());

		this.registerDomEvent(this.ribbon, "contextmenu", (event: MouseEvent) => {
			event.preventDefault();
			event.stopPropagation();

			const menu = new Menu();
			menu.addItem(item => item
				.setTitle(this.t.syncAll)
				.setIcon("refresh-cw")
				.onClick(() => void this.run()));

			if (this.settings.accounts.length > 0) {
				menu.addSeparator();
				for (const account of this.settings.accounts) {
					menu.addItem(item => item
						.setTitle(accountLabel(account))
						.setIcon("mail")
						.onClick(() => void this.run([account])));
				}
			}

			menu.showAtMouseEvent(event);
		});

		this.addCommand({
			id: "sync-all",
			name: this.t.syncAll,
			callback: () => void this.run(),
		});
	}

	onunload(): void {
		for (const client of this.clients) void client.logout();
		this.clients.clear();
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<OopieSettings> | null;
		const stored = Array.isArray(data?.accounts) ? data.accounts : [{ ...DEFAULT_ACCOUNT }];
		const accounts = stored.map(account => {
			const merged = { ...DEFAULT_ACCOUNT, ...account };
			const port = merged.port === defaultPort(merged.security) ? 0 : merged.port;
			return { ...merged, port };
		});
		this.settings = { ...DEFAULT_SETTINGS, ...data, accounts };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private setRunning(running: boolean): void {
		this.running = running;
		if (!this.ribbon) return;
		this.ribbon.toggleClass("oopie-ribbon-disabled", running);
		this.ribbon.setAttr("aria-disabled", String(running));
	}

	private async run(selected?: AccountSettings[]): Promise<void> {
		if (this.running) return;

		const accounts = (selected ?? this.settings.accounts).filter(account => account.output.trim());
		if (accounts.length === 0) {
			new Notice(this.t.configureAccount);
			return;
		}

		this.setRunning(true);
		try {
			await Promise.all(accounts.map(account => this.syncAccount(account)));
		} finally {
			this.setRunning(false);
		}
	}

	private async syncAccount(account: AccountSettings): Promise<void> {
		const label = accountLabel(account);
		const notice = new Notice(label, 0);
		notice.containerEl.addClass("oopie-notice");

		const line = notice.messageEl;
		line.empty();
		line.addClass("oopie-account-line");
		line.createSpan({ cls: "oopie-account-name", text: label });
		const status = line.createSpan({ cls: "oopie-account-step", text: this.t.starting });

		const bar = new ProgressBarComponent(notice.containerEl);
		const barEl = notice.containerEl.lastElementChild as HTMLElement | null;
		if (barEl) barEl.addClass("oopie-account-bar");

		const controller = new AbortController();
		const clients = new Set<ImapClient>();
		const cancel = line.createEl("button", { text: this.t.cancel, cls: "oopie-cancel" });
		cancel.addEventListener("click", () => {
			controller.abort();
			for (const client of clients) client.disconnect();
			cancel.disabled = true;
			status.setText(this.t.cancelling);
		});

		const failures: string[] = [];
		const fail = (error: unknown, context?: string): void => {
			const where = context ? `${label}: ${context}` : label;
			failures.push(`${where}: ${(error as Error).message}`);
			console.error("oopie", account.name, context ?? "", error);
		};

		const report = (start: number) => (message: string, fraction = 0): void => {
			status.setText(message);
			bar.setValue(start + fraction * (100 - start));
		};

		try {
			const plan = await this.withClient(account, clients, client =>
				scanAccount(this.app, client, account.output.trim(), report(0), controller.signal,
					(context, error) => fail(error, context)));
			if (controller.signal.aborted) return;
			bar.setValue(40);

			if (plan.missing > 0 || plan.stale > 0) {
				await this.withClient(account, clients, client =>
					fetchAccount(this.app, client, plan, label, report(40),
						(context, error) => fail(error, context), controller.signal));
			}
			if (controller.signal.aborted) return;

			bar.setValue(100);
			if (failures.length > 0) {
				notice.hide();
				new Notice(this.t.errors(failures.join("\n")), 15000);
				return;
			}

			status.setText(this.t.done);
			window.setTimeout(() => notice.hide(), 2000);
		} catch (error) {
			if (!controller.signal.aborted) {
				fail(error);
				notice.hide();
				new Notice(this.t.errors(failures.join("\n")), 15000);
			}
		} finally {
			cancel.disabled = true;
			cancel.addClass("oopie-cancel-hidden");
			if (controller.signal.aborted) {
				status.setText(this.t.cancelled);
				window.setTimeout(() => notice.hide(), 2000);
			}
		}
	}

	private async withClient<T>(
		account: AccountSettings,
		clients: Set<ImapClient>,
		task: (client: ImapClient) => Promise<T>,
	): Promise<T> {
		const client = await connectAccount(this.app, account);
		clients.add(client);
		this.clients.add(client);
		try {
			return await task(client);
		} finally {
			clients.delete(client);
			this.clients.delete(client);
			await client.logout();
		}
	}
}
