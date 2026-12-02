import type { App } from "obsidian";
import { getTranslations } from "./i18n";
import { defaultPort, ImapClient } from "./imap";
import type { AccountSettings } from "./settings";

export function accountLabel(account: AccountSettings, fallback = "account"): string {
	return account.name || account.user || fallback;
}

export async function connectAccount(app: App, account: AccountSettings): Promise<ImapClient> {
	const t = getTranslations();
	if (!account.host || !account.user) throw new Error(t.missingHostUser);

	const password = app.secretStorage.getSecret(account.secretId);
	if (!password) throw new Error(t.missingSecret);

	const client = new ImapClient();
	try {
		await client.connect(account.host, account.port || defaultPort(account.security), account.security);
		await client.login(account.user, password);
		return client;
	} catch (error) {
		client.disconnect();
		throw error;
	}
}
