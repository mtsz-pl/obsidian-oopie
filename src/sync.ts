import { App, TFile, TFolder, normalizePath, sanitizeHTMLToDom } from "obsidian";
import PostalMime from "postal-mime";
import { getTranslations } from "./i18n";
import type { FolderInfo, ImapClient, MessageRef } from "./imap";

type ParsedEmail = Awaited<ReturnType<InstanceType<typeof PostalMime>["parse"]>>;
type ParsedAttachment = ParsedEmail["attachments"][number];

export type Progress = (message: string, fraction?: number) => void;

interface AttachmentEntry {
	name: string;
	content: ParsedAttachment["content"];
}

const KEY_RE = /^[0-9a-f]{16}$/;

// Downloads run in parallel across accounts, but MIME parsing and vault writes
// are CPU- and main-thread-bound, so they run one at a time.
let derivedQueue: Promise<void> = Promise.resolve();

function serialize(task: () => Promise<void>): Promise<void> {
	const run = derivedQueue.then(task, task);
	derivedQueue = run.catch(() => undefined);
	return run;
}

const RESERVED_NAMES = new Set([
	"CON", "PRN", "AUX", "NUL",
	"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
	"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

function join(...parts: string[]): string {
	return normalizePath(parts.filter(Boolean).join("/"));
}

async function writeBinary(app: App, path: string, data: ArrayBuffer): Promise<void> {
	await app.vault.adapter.writeBinary(path, data);
}

async function writeText(app: App, path: string, text: string): Promise<void> {
	await app.vault.adapter.write(path, text);
}

async function deleteFolder(app: App, path: string): Promise<void> {
	const folder = app.vault.getAbstractFileByPath(path);
	if (folder) await app.fileManager.trashFile(folder);
}

export async function ensureDir(app: App, path: string): Promise<void> {
	const adapter = app.vault.adapter;
	const parts = normalizePath(path).split("/").filter(Boolean);
	let current = "";
	for (const part of parts) {
		current = current ? `${current}/${part}` : part;
		if (!(await adapter.exists(current))) await adapter.mkdir(current);
	}
}

function toArrayBuffer(buffer: Buffer): ArrayBuffer {
	if (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength) {
		return buffer.buffer as ArrayBuffer;
	}
	const start = buffer.byteOffset;
	return buffer.buffer.slice(start, start + buffer.byteLength) as ArrayBuffer;
}

function yieldToUi(): Promise<void> {
	return new Promise(resolve => window.setTimeout(resolve, 0));
}

function localKeys(app: App, target: string): Set<string> {
	const folder = app.vault.getAbstractFileByPath(target);
	if (!(folder instanceof TFolder)) return new Set();

	const keys = new Set<string>();
	for (const child of folder.children) {
		if (!(child instanceof TFolder) || !KEY_RE.test(child.name)) continue;
		const eml = app.vault.getAbstractFileByPath(`${child.path}/${child.name}.eml`);
		if (eml instanceof TFile) keys.add(child.name);
	}
	return keys;
}

export interface FolderPlan {
	folder: FolderInfo;
	target: string;
	messages: MessageRef[];
	local: Set<string>;
}

export interface AccountPlan {
	folders: FolderPlan[];
	missing: number;
}

export async function scanAccount(
	app: App,
	client: ImapClient,
	output: string,
	progress: Progress,
	signal: AbortSignal,
): Promise<AccountPlan> {
	const t = getTranslations();
	const folders = (await client.list()).filter(folder => folder.selectable);
	const plans: FolderPlan[] = [];
	let missing = 0;

	for (const [index, folder] of folders.entries()) {
		if (signal.aborted) return { folders: plans, missing };
		const target = folder.delimiter
			? join(output, ...folder.name.split(folder.delimiter))
			: join(output, folder.name);

		await ensureDir(app, target);
		await client.select(folder.wire);

		const messages = await client.messageIds();
		const local = localKeys(app, target);
		missing += messages.filter(message => !local.has(message.key)).length;
		plans.push({ folder, target, messages, local });
		progress(t.scanning(folder.name, index + 1, folders.length),
			(index + 1) / folders.length);
		await yieldToUi();
	}

	return { folders: plans, missing };
}

export async function fetchAccount(
	app: App,
	client: ImapClient,
	plan: AccountPlan,
	account: string,
	progress: Progress,
	onError: (context: string, error: unknown) => void,
	signal: AbortSignal,
): Promise<void> {
	const t = getTranslations();
	let done = 0;

	for (const item of plan.folders) {
		if (signal.aborted) return;
		await client.select(item.folder.wire);

		const remote = new Set(item.messages.map(message => message.key));
		const pending = item.messages.filter(message => !item.local.has(message.key));

		for (const [index, message] of pending.entries()) {
			if (signal.aborted) return;
			const dir = join(item.target, message.key);
			const path = join(dir, `${message.key}.eml`);
			await ensureDir(app, dir);

			try {
				const raw = toArrayBuffer(await client.download(message.uid));
				await writeBinary(app, path, raw);
				await serialize(async () => {
					if (signal.aborted) {
						await discard(app, path);
						return;
					}
					await saveDerived(app, dir, message.key, item.folder.name, account,
						await new PostalMime().parse(raw));
				});
			} catch (error) {
				if (signal.aborted) return;
				if (!client.connected) throw error;
				await discard(app, path);
				onError(`${item.folder.name}/${message.key}`, error);
			}

			done += 1;
			progress(t.fetching(item.folder.name, index + 1, pending.length),
				done / plan.missing);
			await yieldToUi();
		}

		for (const key of item.local) {
			if (remote.has(key)) continue;
			await deleteFolder(app, join(item.target, key));
		}
	}
}

async function discard(app: App, path: string): Promise<void> {
	try {
		await app.vault.adapter.remove(path);
	} catch {
		// the file was never written
	}
}

async function saveDerived(
	app: App,
	dir: string,
	key: string,
	folder: string,
	account: string,
	email: ParsedEmail,
): Promise<void> {
	const note = noteName(email, key);
	const entries = [...attachmentEntries(email, key, note)];

	await writeText(app, `${dir}/${note}`,
		renderNote(key, folder, email, account, entries.map(entry => entry.name)));

	for (const entry of entries) {
		await writeBinary(app, `${dir}/${entry.name}`, toData(entry.content));
	}

	const legacy = app.vault.getAbstractFileByPath(`${dir}/${key}.md`);
	if (note !== `${key}.md` && legacy) await app.fileManager.trashFile(legacy);
}

function decodeEntities(text: string): string {
	return sanitizeHTMLToDom(text).textContent?.trim() ?? text;
}

function htmlToText(html: string): string {
	const fragment = sanitizeHTMLToDom(html);
	fragment.querySelectorAll("style, script, head").forEach(node => node.remove());
	const text = fragment.textContent ?? "";
	return text.split("\n").map(line => line.trim()).filter(Boolean).join("\n");
}

type Address = { address?: string };

function addressList(value?: Address | Address[]): string {
	if (!value) return "";
	const list = Array.isArray(value) ? value : [value];
	return list.map(address => address.address ?? "").filter(Boolean).join(", ");
}

function isoDate(email: ParsedEmail): string {
	const value = email.date;
	if (!value) return "";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function safeFilename(name: string, fallback: string): string {
	const base = (name.split(/[\\/]/).pop() ?? "").trim().replace(/^[. ]+|[. ]+$/g, "");
	let cleaned = base.replace(/[\p{Cc}<>:"/\\|?*[\]]/gu, "_");
	if (!cleaned) return fallback;

	const dot = cleaned.indexOf(".");
	const stem = (dot >= 0 ? cleaned.slice(0, dot) : cleaned).toUpperCase();
	if (RESERVED_NAMES.has(stem)) {
		cleaned = dot >= 0
			? `${cleaned.slice(0, dot)}-_${cleaned.slice(dot)}`
			: `${cleaned}-_`;
	}
	return cleaned;
}

function toData(content: ParsedAttachment["content"]): ArrayBuffer {
	if (typeof content === "string") {
		const bytes = new TextEncoder().encode(content);
		const start = bytes.byteOffset;
		return bytes.buffer.slice(start, start + bytes.byteLength);
	}
	if (content instanceof Uint8Array) {
		const start = content.byteOffset;
		return content.buffer.slice(start, start + content.byteLength) as ArrayBuffer;
	}
	return content;
}

function noteName(email: ParsedEmail, key: string): string {
	const subject = safeFilename(decodeEntities(email.subject ?? ""), key);
	return `${subject.slice(0, 60).replace(/[. ]+$/, "") || key}.md`;
}

function* attachmentEntries(
	email: ParsedEmail,
	key: string,
	note: string,
): Generator<AttachmentEntry> {
	const reserved = new Set([`${key}.eml`, note]);
	const seen = new Map<string, number>();

	for (const [index, attachment] of email.attachments.entries()) {
		if (!attachment.filename || attachment.disposition === "inline") continue;

		let name = safeFilename(attachment.filename, `attachment-${index + 1}`);
		const count = seen.get(name) ?? 0;
		seen.set(name, count + 1);

		if (count > 0) {
			const dot = name.lastIndexOf(".");
			name = dot > 0
				? `${name.slice(0, dot)}-${count}${name.slice(dot)}`
				: `${name}-${count}`;
		}
		if (reserved.has(name)) name = `attachment-${name}`;

		yield { name, content: attachment.content };
	}
}

function renderNote(
	key: string,
	folder: string,
	email: ParsedEmail,
	account: string,
	attachments: string[],
): string {
	const fields: Array<[string, string]> = [
		["account", account],
		["folder", folder],
		["subject", decodeEntities(email.subject ?? "")],
		["from", decodeEntities(addressList(email.from))],
		["to", decodeEntities(addressList(email.to))],
		["date", isoDate(email)],
		["message-id", email.messageId ?? ""],
	];

	const lines = ["---"];
	for (const [name, value] of fields) lines.push(`${name}: ${JSON.stringify(value)}`);
	if (attachments.length > 0) {
		lines.push(`attachments: ${JSON.stringify(attachments.map(name => `[[${name}]]`))}`);
	}
	lines.push("---", "", `![[${key}.eml]]`, "");

	const text = email.text?.trim() || htmlToText(email.html ?? "");
	if (text) lines.push(text, "");
	return lines.join("\n");
}
