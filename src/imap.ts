import { createHash } from "crypto";
import * as net from "net";
import * as tls from "tls";
import { decodeImapUtf7, quoteMailbox } from "./utf7";

export type Security = "tls" | "starttls";

const TIMEOUT_MS = 30_000;
const MAX_LINE = 64 * 1024;
const MAX_LITERAL = 256 * 1024 * 1024;
const LIST_RE = /^\* LIST \((?<flags>[^)]*)\) (?:"(?<delimiter>[^"]*)"|NIL) (?<name>.*)$/;

export function defaultPort(security: Security): number {
	return security === "starttls" ? 143 : 993;
}

export interface FolderInfo {
	wire: string;
	name: string;
	delimiter: string;
	selectable: boolean;
}

export interface MessageRef {
	uid: string;
	key: string;
	seen: boolean;
}

interface Item {
	line: string;
	literal?: Buffer;
}

export function messageKey(messageId: string | undefined, uid: string): string {
	const value = messageId ? Buffer.from(messageId, "utf8") : Buffer.from(uid, "utf8");
	return createHash("sha1").update(value).digest("hex").slice(0, 16);
}

export class ImapClient {
	private socket: net.Socket | null = null;
	private buffer = Buffer.alloc(0);
	private literals: Buffer[] = [];
	private literalSize = 0;
	private needBytes = 0;
	private waiters: Array<() => void> = [];
	private failure: Error | null = null;
	private tag = 0;

	async connect(host: string, port: number, security: Security = "tls"): Promise<void> {
		if (security === "starttls") {
			const plain = net.connect({ host, port });
			this.attach(plain);
			await this.ready(plain, "connect");

			const greeting = await this.readLine();
			if (!greeting.startsWith("* OK")) throw new Error(greeting);

			await this.command("STARTTLS");
			this.detach(plain);
			this.reset();

			const secure = tls.connect({ socket: plain, servername: host });
			this.attach(secure);
			await this.ready(secure, "secureConnect");
			return;
		}

		const socket = tls.connect({ host, port, servername: host });
		this.attach(socket);
		await this.ready(socket, "secureConnect");

		const greeting = await this.readLine();
		if (!greeting.startsWith("* OK")) throw new Error(greeting);
	}

	get connected(): boolean {
		return this.socket !== null && this.failure === null;
	}

	private readonly onData = (chunk: Buffer): void => {
		if (this.needBytes > 0) {
			this.literals.push(chunk);
			this.literalSize += chunk.length;
		} else {
			this.buffer = Buffer.concat([this.buffer, chunk]);
		}
		this.wake();
	};

	private readonly onError = (error: Error): void => {
		this.failure = error;
		this.wake();
	};

	private readonly onClose = (): void => {
		if (!this.failure) this.failure = new Error("connection closed");
		this.wake();
	};

	private attach(socket: net.Socket): void {
		this.socket = socket;
		socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error("connection timed out")));
		socket.on("data", this.onData);
		socket.on("error", this.onError);
		socket.on("close", this.onClose);
	}

	private detach(socket: net.Socket): void {
		socket.off("data", this.onData);
		socket.off("error", this.onError);
		socket.off("close", this.onClose);
		socket.setTimeout(0);
	}

	private ready(socket: net.Socket, event: string): Promise<void> {
		return new Promise((resolve, reject) => {
			const fail = (error: Error): void => reject(error);
			socket.once("error", fail);
			socket.once(event, () => {
				socket.off("error", fail);
				resolve();
			});
		});
	}

	private reset(): void {
		this.buffer = Buffer.alloc(0);
		this.literals = [];
		this.literalSize = 0;
		this.needBytes = 0;
	}

	async login(user: string, password: string): Promise<void> {
		await this.command(`LOGIN ${quoteMailbox(user)} ${quoteMailbox(password)}`);
	}

	async list(): Promise<FolderInfo[]> {
		const folders: FolderInfo[] = [];
		for (const item of await this.command('LIST "" "*"')) {
			if (!item.line.startsWith("* LIST")) continue;
			const match = LIST_RE.exec(item.line);
			const groups = match?.groups;
			if (!groups) continue;

			let wire = groups.name.trim();
			if (wire.startsWith('"') && wire.endsWith('"')) {
				wire = wire.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
			}

			folders.push({
				wire,
				name: decodeImapUtf7(wire),
				delimiter: groups.delimiter ?? "",
				selectable: !groups.flags.toUpperCase().includes("\\NOSELECT"),
			});
		}
		return folders;
	}

	async select(wire: string): Promise<void> {
		await this.command(`EXAMINE ${quoteMailbox(wire)}`);
	}

	async messageIds(): Promise<MessageRef[]> {
		const refs: MessageRef[] = [];
		const query = "UID FETCH 1:* (FLAGS BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])";
		for (const item of await this.command(query)) {
			if (!item.literal) continue;
			const uid = /UID (\d+)/.exec(item.line)?.[1];
			if (!uid) continue;

			const header = item.literal.toString("utf8");
			const messageId = /^message-id:\s*(.+?)\s*$/im.exec(header)?.[1];
			const seen = /\\Seen\b/i.test(item.line);
			refs.push({ uid, key: messageKey(messageId, uid), seen });
		}
		return refs;
	}

	async download(uid: string): Promise<Buffer> {
		const items = await this.command(`UID FETCH ${uid} (BODY.PEEK[])`);
		const item = items.find(candidate => candidate.literal);
		if (!item?.literal) throw new Error(`no message body for uid ${uid}`);
		return item.literal;
	}

	disconnect(): void {
		const socket = this.socket;
		this.socket = null;
		this.failure = new Error("cancelled");
		this.wake();
		socket?.destroy();
	}

	async logout(): Promise<void> {
		const socket = this.socket;
		if (!socket) return;
		try {
			await this.command("LOGOUT");
		} catch {
			// the server may close the socket before the tagged response
		}
		this.socket = null;
		socket.end();
	}

	private wake(): void {
		for (const waiter of this.waiters.splice(0)) waiter();
	}

	private async need(): Promise<void> {
		const before = this.failure;
		if (before) throw before;

		await new Promise<void>(resolve => this.waiters.push(resolve));

		const after = this.failure;
		if (after) throw after;
	}

	private async readLine(): Promise<string> {
		let end = this.buffer.indexOf("\r\n");
		while (end < 0) {
			if (this.buffer.length > MAX_LINE) throw new Error("response line too long");
			await this.need();
			end = this.buffer.indexOf("\r\n");
		}
		if (end > MAX_LINE) throw new Error("response line too long");

		const line = this.buffer.subarray(0, end).toString("utf8");
		this.buffer = this.buffer.subarray(end + 2);
		return line;
	}

	private async readBytes(count: number): Promise<Buffer> {
		this.needBytes = count;

		if (this.buffer.length > 0) {
			const size = Math.min(count, this.buffer.length);
			this.literals.push(this.buffer.subarray(0, size));
			this.literalSize += size;
			this.buffer = this.buffer.subarray(size);
		}

		while (this.literalSize < count) await this.need();

		const data = Buffer.allocUnsafe(count);
		let offset = 0;
		while (offset < count) {
			const chunk = this.literals[0];
			const size = Math.min(chunk.length, count - offset);
			chunk.copy(data, offset, 0, size);
			offset += size;
			if (size === chunk.length) this.literals.shift();
			else this.literals[0] = chunk.subarray(size);
		}
		this.literalSize -= count;
		this.needBytes = 0;

		if (this.literals.length > 0) {
			this.buffer = Buffer.concat([...this.literals, this.buffer]);
			this.literals = [];
			this.literalSize = 0;
		}

		return data;
	}

	private async command(text: string): Promise<Item[]> {
		const socket = this.socket;
		if (!socket) throw new Error("not connected");

		const tag = `a${++this.tag}`;
		socket.write(`${tag} ${text}\r\n`);

		const items: Item[] = [];
		let appendTo: Item | null = null;
		for (; ;) {
			const line = await this.readLine();
			const literal = /\{(\d+)\}$/.exec(line);
			if (literal) {
				const size = Number(literal[1]);
				if (size > MAX_LITERAL) throw new Error(`literal too large (${size} bytes)`);
				const item: Item = { line, literal: await this.readBytes(size) };
				items.push(item);
				appendTo = item;
				continue;
			}
			if (line.startsWith(`${tag} `)) {
				if (!line.startsWith(`${tag} OK`)) throw new Error(line);
				return items;
			}
			if (line.startsWith("* ")) {
				const item: Item = { line };
				items.push(item);
				appendTo = null;
			} else if (appendTo) {
				appendTo.line += line;
				appendTo = null;
			}
		}
	}
}
