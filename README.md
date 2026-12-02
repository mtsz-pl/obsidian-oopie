# Oopie

[Polski](README.pl.md)

Sync IMAP mail into an Obsidian vault as EML files, Markdown notes and attachments. Desktop only.

## How it works

1. Add a mail account in the plugin settings
2. Click the envelope icon in the ribbon or run **Sync all accounts** from the command palette

The plugin connects to each account over TLS and fetches messages that are not yet in the vault, and removes those that are no longer on the server. Each message is saved as an `.eml` file, a Markdown note with metadata and body is created, and attachments are saved as separate files. Note names come from the email subjects.

```
Poczta/INBOX/<sha1(message-id)[:16]>/
├── <key>.eml
├── <subject>.md
└── attachments…
```

## Build and installation

```sh
make build # builds the plugin
make deploy VAULT=/path/to/vault # copies the built plugin to `VAULT/.obsidian/plugins/oopie/`
```

## Security

The plugin connects only to the IMAP server configured in its settings, over SSL/TLS (port 993) or STARTTLS (port 143), and sends data nowhere else. Passwords are stored in Obsidian's SecretStorage (the OS keychain), not in `data.json`.

## Mirrors

This repository is the source of truth and is mirrored to [GitHub](https://github.com/mtsz-pl/obsidian-oopie) using Codeberg's push mirror. GitHub releases are used for Obsidian distribution.

## License

MIT. See [LICENSE](LICENSE).

Bundles [postal-mime](https://www.npmjs.com/package/postal-mime), MIT-0 © Andris Reinman.
