<div align="center">

<h1>LonoSync</h1>

<p>End-to-end encrypted, self-hosted sync for your Obsidian vault</p>

<p><a href="https://github.com/LonoxX/LonoSync/issues/new"><img src="docs/images/icons/bug.svg" width="14" height="14" alt=""> Report Bug</a> · <a href="https://github.com/sponsors/LonoxX"><img src="docs/images/icons/heart.svg" width="14" height="14" alt=""> Support me</a> · <a href="https://ko-fi.com/lonoxx"><img src="docs/images/icons/coffee.svg" width="14" height="14" alt=""> Ko-fi</a> · <a href="https://buymeacoffee.com/lonoxx"><img src="docs/images/icons/pizza.svg" width="14" height="14" alt=""> Buy me a Pizza</a></p>

<p>
<img src="https://img.shields.io/github/v/release/LonoxX/LonoSync" alt="GitHub Release">
<img src="https://img.shields.io/github/actions/workflow/status/LonoxX/LonoSync/check.yml?label=check" alt="Check Workflow">
<img src="https://img.shields.io/github/license/LonoxX/LonoSync" alt="GitHub License">
<img src="https://img.shields.io/github/stars/LonoxX/LonoSync" alt="GitHub Stars">
</p>

</div>

![LonoSync settings with connection and sync status](docs/images/settings.png)

The Obsidian plugin for [LonoSync Server](https://github.com/LonoxX/LonoSync-Server). It keeps your vault in sync across your devices. Files are encrypted on your device before they leave it, so whoever runs the server cannot read your notes.

## Installation

LonoSync needs Obsidian 1.15.1 or later.

### Manual

1. Download `main.js`, `manifest.json` and `styles.css` from the latest [release](https://github.com/LonoxX/LonoSync/releases)
2. Put them into `<vault>/.obsidian/plugins/lonosync/`
3. Reload Obsidian and enable the plugin under **Community plugins**

### Community plugins

Once LonoSync is listed in the community plugin directory:

1. Open **Settings → Community plugins**
2. Click **Browse** and search for "LonoSync"
3. Click **Install**, then **Enable**

## Getting started

1. **Server:** You need a [LonoSync server](https://github.com/LonoxX/LonoSync-Server), self-hosted or run by someone you trust.
2. **Connect:** In **Settings → LonoSync** enter the server address, then your username and password, or click **Create account**.
3. **Sync:** Click **Start**. The first sync uploads the vault or downloads it from the server.
4. **More devices:** Install the plugin there and sign in with the same account.

## Features

### Sync

- End-to-end encrypted files, file names and folder names
- Live sync between devices, offline changes are sent later
- Conflict handling: keep a copy, merge text, newer wins, or always local or server
- Excluded folders, file types and a receive-only mode
- Optional sync of settings, themes, hotkeys and plugins
- Power saver mode for mobile

### Version history and trash

- Saved versions of every file, compared side by side before you restore
- Deleted files can be restored from the trash
- See who last edited a line, inline in the editor

![Version history with a side-by-side comparison](docs/images/version-history.png)

### Sharing

- Share a note as a read-only link, including its images, embeds and canvases
- Limit a link to a number of views and/or a time
- One list of all shared notes from every device
- Share folders with other users of the same server, with safety numbers to check their keys

![Share dialog with view and time limits](docs/images/share-limits.png)

![List of shared notes](docs/images/shared-notes.png)

## Privacy and network use

- **Account required:** Syncing needs an account on a LonoSync server. The plugin is free and has no paid features. Whoever runs the server decides who gets an account.
- **Network:** The plugin only connects to the server address you enter, over HTTP(S) and WebSocket. Use an `https://` address. It sends your encrypted files and, so you can tell your devices apart in the device list, the device name, the platform and on desktop the computer name.
- **Encryption:** The vault key is created on your device and reaches the server only wrapped with a key derived from your password. To sign in, the plugin sends a key derived from your password, not the password itself. The plain password never leaves the device.
- **Share links:** The decryption key sits after the `#` in the link, which browsers never send to the server.
- **No telemetry:** No usage data, no analytics, no ads, no third parties.

## File access

- The plugin reads and writes files inside your vault only. Files and folders at the top level that start with a dot are not synced, except the configuration folder when configuration sync is on.
- Configuration sync is off by default. When you turn it on, the plugin also writes the selected files in the vault configuration folder (usually `.obsidian`). With community plugin sync, that includes code and settings of other plugins. Workspace layout and LonoSync itself are never synced.
- Device state (device ID, sync index, session, share keys) stays in the app's IndexedDB, not in the vault.
- If another device asks to remove the data on this device, the plugin asks before deleting its synced files. Your Obsidian setting for deleted files decides whether they go to the trash.

## Development

Requires Node.js 26.

```bash
npm ci
npm run dev        # build in watch mode
npm run typecheck
npm run lint
npm run build      # production build into main.js
```

- `src/sync/`, `src/transport/`: sync engine and connection to the server
- `src/crypto/`: key handling on the device
- `src/ui/`, `src/i18n/`: settings, dialogs and translations
- `src/shared/`: protocol types and encryption code, partly shared with the server

Every push and pull request runs type check, lint and build in the `Check` workflow. Work happens on `develop`. Every push to `master` creates a release when there are new commits: the version follows from the commit messages (`fix:` raises the patch version, `feat:` the minor version, `feat!:` the major version), and the release contains `main.js`, `manifest.json` and `styles.css`.

## Security

Please report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## Credits

- Hashing: [hash-wasm](https://github.com/Daninet/hash-wasm) (MIT)
- Icons from [Lucide](https://lucide.dev) (ISC)

## License

MIT, see [LICENSE](LICENSE).
