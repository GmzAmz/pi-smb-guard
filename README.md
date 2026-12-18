# pi-smb-guard (SMB Guard)

An Obsidian plugin that makes vault writes **atomic**, so a crash, a hung write or a dropped network share
can no longer leave a note at 0 bytes.

## Why

Obsidian writes every note in place, with a truncating write:

```js
// FileSystemAdapter.write (Obsidian 1.15.1)
write(path, data, opts) {
  return this.queue(async () => {
    const full = this.getFullPath(path);
    try {
      await this.fsPromises.writeFile(full, data, "utf8");   // O_TRUNC, then write — no temp file, no fsync
      await this.applyWriteOptions(full, opts);
    } finally { await this.reconcileInternalFile(path); }
  });
}
```

`O_TRUNC` empties the file *before* the new bytes land. On a local SSD that window is tiny. On an SMB/WebDAV
share it is long: if Obsidian dies, the machine sleeps, the share drops, or the adapter's 60-second watchdog
fires (`"File system operation timed out."` — it rejects the queued promise, it does not cancel the write),
the share is left with a 0-byte or half-written note.

## What it does

`SMB Guard` patches the vault's file-system adapter (`write`, `writeBinary`, `append`, `appendBinary`,
`process`) to write like this instead:

1. write the new content to `.NAME.smbguard.tmp` in the **same folder** (same share/volume, so rename is atomic);
2. `fsync` the temp file (optional, on by default);
3. `rename` the temp file over the note — readers see either the old note or the new note, never a truncated one;
4. keep Obsidian's `applyWriteOptions` (mtime) and `reconcileInternalFile` bookkeeping.

If the temp write fails, the note is untouched — the two failure modes (temp fails, rename fails) both leave the
previous content in place. If the filesystem refuses rename-over-existing (some WebDAV mounts, `EPERM`/`EACCES`),
the plugin says so once and falls back to direct writes for the rest of the session.

Dot-prefixed temp files are ignored by Obsidian's index and produce no vault `create`/`delete` events
(checked against 1.15.1).

## Install

### From source

```sh
npm install
npm run build
```

Then copy (or symlink) `main.js`, `manifest.json` into `<vault>/.obsidian/plugins/pi-smb-guard/` and enable
**SMB Guard** in Settings → Community plugins.

## Settings

| Setting | Default | What it does |
|---|---|---|
| Guard writes | on | Off = pass every write straight to Obsidian's own implementation |
| fsync before rename | on | Flush the temp file to the share before replacing the note |
| Verbose logging | off | Log each guarded write to the developer console |

The settings tab also shows whether the guard is active, on which base path, and whether it is using
temp-file + rename or the direct-write fallback.

## Commands

- **Clean up leftover temp files** — walks the vault and removes any `.NAME.smbguard.tmp` left behind by a
  crash or a killed Obsidian.

## Limits

- Only covers writes Obsidian itself makes. Scripts, sync clients and other tools writing the same files are
  not guarded — and if the *other* computer also edits the vault, the plugin has to be installed there too.
- Atomic rename protects the *file*; it does not resolve last-writer-wins between two machines editing the same
  note at once, and it cannot stop a sync client from mangling files on its own.
- `mtime` is preserved through `applyWriteOptions`; `birthtime`/`ctime` change, because the note is a new
  inode after the rename.
- The temp file is created next to the note, so a read-only folder or a full disk fails the save (safely) where
  a direct write might have squeezed through.
- Desktop only (`isDesktopOnly: true`): mobile vaults do not use the Node file-system adapter.

## Development

```sh
npm run dev     # esbuild watch
npm run build   # typecheck + minified main.js
npm test        # node:test suite against a fake adapter (incl. simulated mid-write failure)
```

Release notes: bump `manifest.json` version, add it to `versions.json`, push a matching tag — the GitHub
Actions workflow tests, builds and attaches `main.js` + `manifest.json` to the release.

## License

MIT — see [LICENSE](LICENSE).
