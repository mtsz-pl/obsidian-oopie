import { App, TFile, normalizePath, parseYaml, sanitizeHTMLToDom, stringifyYaml } from "obsidian";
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

const RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;

function join(...parts: string[]): string {
	return normalizePath(parts.filter(Boolean).join("/"));
}

async function ensureFolder(app: App, path: string): Promise<void> {
	if (app.vault.getFolderByPath(path)) return;
	try {
		await app.vault.createFolder(path);
	} catch (error) {
		if (!app.vault.getFolderByPath(path)) throw error;
	}
}

function toArrayBuffer(data: string | ArrayBuffer | ArrayBufferView): ArrayBuffer {
	if (typeof data === "string") return new TextEncoder().encode(data).buffer;
	if (data instanceof ArrayBuffer) return data;
	return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

function localKeys(app: App, target: string): Set<string> {
	const folder = app.vault.getFolderByPath(target);
	if (!folder) return new Set();

	return new Set(
		folder.children
			.filter(
				child =>
					KEY_RE.test(child.name) &&
					app.vault.getFileByPath(`${child.path}/${child.name}.eml`) !== null,
			)
			.map(child => child.name),
	);
}

async function frontmatterOf(app: App, file: TFile): Promise<Record<string, unknown> | null> {
	const cached = app.metadataCache.getFileCache(file)?.frontmatter;
	if (cached && ("key" in cached || "message-id" in cached)) return cached;

	const text = await app.vault.read(file);
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!match) return null;

	try {
		return parseYaml(match[1]) as Record<string, unknown> | null;
	} catch {
		return null;
	}
}

interface NoteInfo {
	file: TFile;
	frontmatter: Record<string, unknown>;
}

async function noteOf(app: App, dir: string, message: MessageRef): Promise<NoteInfo | null> {
	const folder = app.vault.getFolderByPath(dir);
	if (!folder) return null;

	for (const child of folder.children) {
		if (!(child instanceof TFile) || child.extension !== "md") continue;
		const frontmatter = await frontmatterOf(app, child);
		if (frontmatter?.key === message.key) return { file: child, frontmatter };
	}
	return null;
}

async function syncReadStatus(app: App, dir: string, message: MessageRef): Promise<void> {
	const note = await noteOf(app, dir, message);
	if (!note || note.frontmatter.read === message.seen) return;

	await app.fileManager.processFrontMatter(note.file, (data: Record<string, unknown>) => {
		data.read = message.seen;
	});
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
	stale: number;
}

export async function scanAccount(
	app: App,
	client: ImapClient,
	output: string,
	progress: Progress,
	signal: AbortSignal,
	onError: (context: string, error: unknown) => void,
): Promise<AccountPlan> {
	const t = getTranslations();
	const folders = (await client.list()).filter(folder => folder.selectable);
	const plans: FolderPlan[] = [];
	let missing = 0;
	let stale = 0;

	for (const [index, folder] of folders.entries()) {
		if (signal.aborted) return { folders: plans, missing, stale };
		const target = folder.delimiter
			? join(output, ...folder.name.split(folder.delimiter))
			: join(output, folder.name);

		await ensureFolder(app, target);
		await client.select(folder.wire);

		const messages = await client.messageIds();
		const remote = new Set(messages.map(message => message.key));
		const local = localKeys(app, target);
		missing += messages.filter(message => !local.has(message.key)).length;
		for (const message of messages) {
			if (!local.has(message.key)) continue;
			try {
				await syncReadStatus(app, join(target, message.key), message);
			} catch (error) {
				onError(`${folder.name}/${message.key}/read`, error);
			}
		}
		for (const key of local) if (!remote.has(key)) stale += 1;
		plans.push({ folder, target, messages, local });
		progress(t.scanning(folder.name, index + 1, folders.length), (index + 1) / folders.length);
		await window.sleep(0);
	}

	return { folders: plans, missing, stale };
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
			await ensureFolder(app, dir);

			try {
				const raw = toArrayBuffer(await client.download(message.uid));
				await app.vault.adapter.writeBinary(path, raw);
				await serialize(async () => {
					if (signal.aborted) {
						await discard(app, path);
						return;
					}
					const email = await new PostalMime().parse(raw);
					await saveDerived(app, dir, message.key, item.folder.name, account, email, message.seen);
				});
			} catch (error) {
				if (signal.aborted) return;
				if (!client.connected) throw error;
				await discard(app, path);
				onError(`${item.folder.name}/${message.key}`, error);
			}

			done += 1;
			progress(t.fetching(item.folder.name, index + 1, pending.length), done / plan.missing);
			await window.sleep(0);
		}

		for (const key of item.local) {
			if (remote.has(key)) continue;
			const folder = app.vault.getFolderByPath(join(item.target, key));
			if (folder) await app.fileManager.trashFile(folder);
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
	seen: boolean,
): Promise<void> {
	const note = noteName(email, key);
	const entries = attachmentEntries(email, key, note);
	const names = entries.map(entry => entry.name);

	await app.vault.adapter.write(`${dir}/${note}`, renderNote(key, folder, email, account, names, seen));

	for (const entry of entries) {
		await app.vault.adapter.writeBinary(`${dir}/${entry.name}`, toArrayBuffer(entry.content));
	}
}

function decodeEntities(text: string): string {
	return sanitizeHTMLToDom(text).textContent?.trim() ?? text;
}

function htmlToText(html: string): string {
	const fragment = sanitizeHTMLToDom(html);
	fragment.querySelectorAll("style, script, head").forEach(node => node.remove());
	const text = fragment.textContent ?? "";
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean)
		.join("\n");
}

type Address = { address?: string };

function addressList(value?: Address | Address[]): string {
	if (!value) return "";
	const list = Array.isArray(value) ? value : [value];
	return list
		.map(address => address.address ?? "")
		.filter(Boolean)
		.join(", ");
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
	if (RESERVED_NAME.test(stem)) {
		cleaned = dot >= 0 ? `${cleaned.slice(0, dot)}-_${cleaned.slice(dot)}` : `${cleaned}-_`;
	}
	return cleaned;
}

function noteName(email: ParsedEmail, key: string): string {
	const subject = safeFilename(decodeEntities(email.subject ?? ""), key);
	return `${subject.slice(0, 60).replace(/[. ]+$/, "") || key}.md`;
}

function attachmentEntries(email: ParsedEmail, key: string, note: string): AttachmentEntry[] {
	const reserved = new Set([`${key}.eml`, note]);
	const seen = new Map<string, number>();
	const entries: AttachmentEntry[] = [];

	for (const [index, attachment] of email.attachments.entries()) {
		if (!attachment.filename || attachment.disposition === "inline") continue;

		let name = safeFilename(attachment.filename, `attachment-${index + 1}`);
		const count = seen.get(name) ?? 0;
		seen.set(name, count + 1);

		if (count > 0) {
			const dot = name.lastIndexOf(".");
			name =
				dot > 0 ? `${name.slice(0, dot)}-${count}${name.slice(dot)}` : `${name}-${count}`;
		}
		if (reserved.has(name)) name = `attachment-${name}`;

		entries.push({ name, content: attachment.content });
	}

	return entries;
}

function renderNote(
	key: string,
	folder: string,
	email: ParsedEmail,
	account: string,
	attachments: string[],
	seen: boolean,
): string {
	const frontmatter: Record<string, string | string[] | boolean> = {
		key,
		account,
		folder,
		subject: decodeEntities(email.subject ?? ""),
		from: decodeEntities(addressList(email.from)),
		to: decodeEntities(addressList(email.to)),
		date: isoDate(email),
		"message-id": email.messageId ?? "",
		read: seen,
	};
	if (attachments.length > 0) {
		frontmatter.attachments = attachments.map(name => `[[${name}]]`);
	}

	const lines = ["---", stringifyYaml(frontmatter).trimEnd(), "---", "", `![[${key}.eml]]`, ""];

	const text = email.text?.trim() || htmlToText(email.html ?? "");
	if (text) lines.push(text, "");
	return lines.join("\n");
}
