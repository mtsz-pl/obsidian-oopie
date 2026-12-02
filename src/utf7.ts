const utf16be = new TextDecoder("utf-16be");

export function decodeImapUtf7(name: string): string {
	return name.replace(/&([^-]*)-/g, (_match, chunk: string) => {
		if (!chunk) return "&";
		const bytes = Buffer.from(chunk.replace(/,/g, "/"), "base64");
		return utf16be.decode(bytes);
	});
}

export function quoteMailbox(name: string): string {
	return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
