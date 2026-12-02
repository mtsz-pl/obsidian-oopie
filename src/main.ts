import { Notice, Plugin, ProgressBarComponent, normalizePath } from "obsidian";
import { getTranslations } from "./i18n";
import { ImapClient } from "./imap";
import { fetchAccount, scanAccount, type AccountPlan, type Progress } from "./sync";
import {
	DEFAULT_ACCOUNT,
	DEFAULT_SETTINGS,
	OopieSettingTab,
	type AccountSettings,
	type OopieSettings,
} from "./settings";

interface PlannedAccount {
	account: AccountSettings;
	plan: AccountPlan;
	index: number;
}

function scale([start, end]: [number, number], value: number): number {
	return start + (end - start) * value;
}

function labelOf(account: AccountSettings): string {
	return account.name || account.user || "account";
}

export default class OopiePlugin extends Plugin {
	settings: OopieSettings = { accounts: [{ ...DEFAULT_ACCOUNT }] };
	private readonly t = getTranslations();
	private readonly clients = new Set<ImapClient>();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new OopieSettingTab(this.app, this));
		this.addRibbonIcon("mail", this.t.ribbonSync, () => void this.run());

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
		const accounts = Array.isArray(data?.accounts)
			? data.accounts
			: [{ ...DEFAULT_ACCOUNT }];
		this.settings = { ...DEFAULT_SETTINGS, ...data, accounts };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private async run(): Promise<void> {
		const accounts = this.settings.accounts.filter(account => account.output.trim());
		if (accounts.length === 0) {
			new Notice(this.t.configureAccount);
			return;
		}

		const notice = new Notice(this.t.starting, 0);
		notice.containerEl.style.width = "360px";
		notice.containerEl.style.maxWidth = "360px";
		notice.messageEl.style.whiteSpace = "nowrap";
		notice.messageEl.style.overflow = "hidden";
		notice.messageEl.style.textOverflow = "ellipsis";

		const row = notice.containerEl.createDiv();
		row.style.display = "flex";
		row.style.alignItems = "center";
		row.style.gap = "8px";

		const bar = new ProgressBarComponent(row);
		const barEl = row.lastElementChild as HTMLElement | null;
		if (barEl) {
			barEl.style.flex = "1";
			barEl.style.width = "0";
		}

		const controller = new AbortController();
		const signal = controller.signal;
		const cancel = row.createEl("button", { text: this.t.cancel });
		cancel.style.flex = "0 0 auto";
		cancel.addEventListener("click", () => {
			controller.abort();
			for (const client of this.clients) client.disconnect();
			cancel.disabled = true;
			notice.setMessage(this.t.cancelling);
		});

		const progress: Progress = (message, fraction) => {
			if (signal.aborted) return;
			notice.setMessage(message);
			if (fraction !== undefined) {
				bar.setValue(Math.max(0, Math.min(100, Math.round(fraction * 100))));
			}
		};

		const failures: string[] = [];
		const fail = (account: AccountSettings, error: unknown): void => {
			failures.push(`${labelOf(account)}: ${(error as Error).message}`);
			console.error("oopie", account.name, error);
		};

		try {
			await this.syncAll(accounts, progress, fail, signal);
		} finally {
			cancel.remove();
			if (signal.aborted) {
				notice.setMessage(this.t.cancelled);
				window.setTimeout(() => notice.hide(), 3000);
			} else if (failures.length > 0) {
				notice.hide();
				new Notice(this.t.errors(failures.join("\n")), 15000);
			} else {
				bar.setValue(100);
				notice.setMessage(this.t.done);
				window.setTimeout(() => notice.hide(), 3000);
			}
		}
	}

	private async syncAll(
		accounts: AccountSettings[],
		progress: Progress,
		fail: (account: AccountSettings, error: unknown) => void,
		signal: AbortSignal,
	): Promise<void> {
		const scanEnd = 0.4;
		const scanStates = new Map<number, number>();
		const reportScan = (index: number, message: string, fraction?: number): void => {
			scanStates.set(index, fraction ?? 0);
			const total = [...scanStates.values()].reduce((a, b) => a + b, 0);
			const average = total / accounts.length;
			progress(`${labelOf(accounts[index])}: ${message}`,
				scale([0, scanEnd], average));
		};

		const scanned = await Promise.all(accounts.map(async (account, index) => {
			if (signal.aborted) return null;
			try {
				const plan = await this.withClient(account, client =>
					scanAccount(this.app, client, normalizePath(account.output.trim()),
						(message, fraction) => reportScan(index, message, fraction), signal));
				return { account, plan, index } as PlannedAccount;
			} catch (error) {
				if (!signal.aborted) fail(account, error);
				return null;
			}
		}));

		const plans = scanned.filter((entry): entry is PlannedAccount => entry !== null);
		const total = plans.reduce((sum, entry) => sum + entry.plan.missing, 0);
		const fetchStates = new Map<number, number>();

		await Promise.all(plans.map(async ({ account, plan, index }) => {
			if (signal.aborted || plan.missing === 0) return;
			try {
				await this.withClient(account, client =>
					fetchAccount(this.app, client, plan, labelOf(account), (message, fraction) => {
						fetchStates.set(index, (fraction ?? 0) * plan.missing);
						const done = [...fetchStates.values()].reduce((a, b) => a + b, 0);
						progress(`${labelOf(account)}: ${message}`,
							scale([scanEnd, 1], total === 0 ? 1 : done / total));
					}, signal));
			} catch (error) {
				if (!signal.aborted) fail(account, error);
			}
		}));
	}

	private async withClient<T>(
		account: AccountSettings,
		task: (client: ImapClient) => Promise<T>,
	): Promise<T> {
		const client = await this.connect(account);
		this.clients.add(client);
		try {
			return await task(client);
		} finally {
			this.clients.delete(client);
			await client.logout();
		}
	}

	private async connect(account: AccountSettings): Promise<ImapClient> {
		if (!account.host || !account.user) throw new Error(this.t.missingHostUser);

		const password = this.app.secretStorage.getSecret(account.secretId);
		if (!password) throw new Error(this.t.missingSecret);

		const client = new ImapClient();
		try {
			await client.connect(account.host, account.port);
			await client.login(account.user, password);
			return client;
		} catch (error) {
			client.disconnect();
			throw error;
		}
	}
}
