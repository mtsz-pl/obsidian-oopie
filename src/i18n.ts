import { getLanguage } from "obsidian";

export interface Translations {
	ribbonSync: string;
	syncAll: string;

	configureAccount: string;
	starting: string;
	cancelling: string;
	cancelled: string;
	done: string;
	errors: (details: string) => string;

	scanning: (folder: string, done: number, total: number) => string;
	fetching: (folder: string, done: number, total: number) => string;

	emptyAccounts: string;
	addAccount: string;
	accountName: (index: number) => string;
	editAccount: string;
	label: string;
	host: string;
	port: string;
	security: string;
	user: string;
	output: string;
	outputDesc: string;
	password: string;
	passwordDesc: string;
	testConnection: string;
	testing: string;
	testSuccess: string;
	save: string;
	cancel: string;
	delete: string;
	deleteAccount: (label: string) => string;

	missingHostUser: string;
	missingSecret: string;
}

const en: Translations = {
	ribbonSync: "Sync mail",
	syncAll: "Sync all accounts",

	configureAccount: "Oopie: configure at least one account",
	starting: "Starting…",
	cancelling: "Cancelling…",
	cancelled: "Cancelled",
	done: "Done",
	errors: details => `Oopie errors:\n${details}`,

	scanning: (folder, done, total) => `${folder}: scanning (${done}/${total})`,
	fetching: (folder, done, total) => `${folder}: fetching ${done}/${total}`,

	emptyAccounts: "No accounts configured",
	addAccount: "Add account",
	accountName: index => `Account ${index}`,
	editAccount: "Edit account",
	label: "Label",
	host: "IMAP host",
	port: "IMAP port",
	security: "Encryption",
	user: "IMAP user",
	output: "Output folder",
	outputDesc: "Vault folder that receives this account's mail tree",
	password: "IMAP password",
	passwordDesc: "Stored in Obsidian SecretStorage, not in data.json",
	testConnection: "Test connection",
	testing: "Testing…",
	testSuccess: "Connection works",
	save: "Save",
	cancel: "Cancel",
	delete: "Delete",
	deleteAccount: label => `Delete account "${label}"?`,

	missingHostUser: "set IMAP host and user",
	missingSecret: "set the IMAP password secret",
};

const pl: Translations = {
	ribbonSync: "Synchronizuj pocztę",
	syncAll: "Synchronizuj wszystkie konta",

	configureAccount: "Oopie: skonfiguruj co najmniej jedno konto",
	starting: "Uruchamianie…",
	cancelling: "Anulowanie…",
	cancelled: "Anulowano",
	done: "Gotowe",
	errors: details => `Błędy Oopie:\n${details}`,

	scanning: (folder, done, total) => `${folder}: skanowanie (${done}/${total})`,
	fetching: (folder, done, total) => `${folder}: pobieranie ${done}/${total}`,

	emptyAccounts: "Brak skonfigurowanych kont",
	addAccount: "Dodaj konto",
	accountName: index => `Konto ${index}`,
	editAccount: "Edytuj konto",
	label: "Nazwa",
	host: "Host IMAP",
	port: "Port IMAP",
	security: "Szyfrowanie",
	user: "Użytkownik IMAP",
	output: "Folder docelowy",
	outputDesc: "Folder w skarbcu, do którego trafia poczta tego konta",
	password: "Hasło IMAP",
	passwordDesc: "Przechowywane w SecretStorage Obsidiana, nie w data.json",
	testConnection: "Testuj połączenie",
	testing: "Testowanie…",
	testSuccess: "Połączenie działa",
	save: "Zapisz",
	cancel: "Anuluj",
	delete: "Usuń",
	deleteAccount: label => `Usunąć konto „${label}”?`,

	missingHostUser: "ustaw host i użytkownika IMAP",
	missingSecret: "ustaw hasło IMAP w SecretStorage",
};

const translations: Record<string, Translations> = { en, pl };

export function getTranslations(): Translations {
	const language = getLanguage().split("-")[0];
	return translations[language] ?? en;
}
