# Oopie

[English](README.md)

Synchronizuje pocztę IMAP do skarbca Obsidiana jako pliki EML, notatki Markdown i załączniki. Działa tylko na komputerze.

## Zasada działania

1. Dodaj konto pocztowe w ustawieniach wtyczki
2. Kliknij ikonę koperty na wstążce lub uruchom polecenie **Synchronizuj wszystkie konta** z palety poleceń

Wtyczka łączy się z każdym kontem przez TLS i pobiera wiadomości, których nie ma jeszcze w skarbcu, oraz usuwa te, których już nie ma na serwerze. Każda wiadomość zapisywana jest do pliku `.eml`, tworzona jest też notatka Markdown z metadanymi oraz treścią, a załączniki są zapisywane jako osobne pliki. Nazwy notatek pochodzą od tytułów emaili.

```
Poczta/INBOX/<sha1(message-id)[:16]>/
├── <key>.eml
├── <subject>.md
└── załączniki…
```

## Budowanie i instalacja

```sh
make build # buduje plugin
make deploy VAULT=/ścieżka/do/skarbca # kopiuje zbudowany plugin do `VAULT/.obsidian/plugins/oopie/`
```

## Bezpieczeństwo

Wtyczka łączy się wyłącznie z serwerem IMAP podanym w ustawieniach, przez SSL/TLS (port 993) albo STARTTLS (port 143), i nie wysyła danych nigdzie indziej. Hasła są przechowywane w SecretStorage Obsidiana (pęk kluczy systemu), a nie w `data.json`.

## Lustrzane kopie

To repozytorium jest źródłem prawdy i jest kopiowane do [GitHub](https://github.com/mtsz-pl/obsidian-oopie) za pomocą mechanizmu push mirror Codeberg. Wydania na GitHubie służą do dystrybucji w Obsidianie.

## Licencja

MIT. Zobacz [LICENSE](LICENSE).

Wtyczka zawiera [postal-mime](https://www.npmjs.com/package/postal-mime), MIT-0 © Andris Reinman.
