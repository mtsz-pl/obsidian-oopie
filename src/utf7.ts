export function decodeImapUtf7(name: string): string {
	return name.replace(/&([^-]*)-/g, (_match, chunk: string) => {
		if (!chunk) return "&";
		const base64 = chunk.replace(/,/g, "/");
		const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
		const bytes = Buffer.from(padded, "base64");
		bytes.swap16();
		return bytes.toString("utf16le");
	});
}

export function quoteMailbox(name: string): string {
	return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
