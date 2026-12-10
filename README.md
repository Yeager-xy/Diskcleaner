# DiskCleaner

**English** | [简体中文](README.zh-CN.md)

A **checkup + cleanup** tool for Windows C: drives. The core idea: **the program does the sorting, the human only makes the final call.**

You do not get a raw directory tree and told to dig through it. After a scan you get a health report: every cleanable item has already been found, grouped, and pre-checked. All you do is skim it, uncheck what you want to keep, and confirm.

- Free and open source. If you paid for this, you were scammed.
- Plain **C# (.NET Framework 4.8)** compiled with the `csc.exe` that ships with Windows. No SDK, no Rust, no MSVC, no admin rights needed to build.
- Local web UI served on `127.0.0.1` — no Electron, no bundled runtime.

## Running

```
.\build.ps1            # compile, produces bin\DiskCleaner.exe
.\bin\DiskCleaner.exe  # start, opens a window automatically
```

| Flag | Effect |
|---|---|
| `--port 8080` | Fixed port; random by default |
| `--no-open` | Do not open a window |
| `--selftest C:\` | Scan and print stats, used to verify the core |

The UI lives at `http://127.0.0.1:<port>/`. Append `?mock=1` to preview the whole flow offline with built-in fake data.

## Permissions

It works without admin rights, but system directories such as `C:\Windows\Temp` and `SoftwareDistribution` are skipped when access is denied (measured on the dev machine: 583 unreadable directories as a normal user, 19 as administrator).

So the UI keeps a hint bar: **running with normal privileges, some system directories cannot be cleaned**, next to a "restart as administrator" button. Clicking it calls `POST /api/elevate`, shows the UAC prompt, and starts an elevated process; the current window just refreshes.

Elevation works by **port handover**, not by closing the window. The new process starts with `--port <old port> --no-open`; the old process releases its listener immediately and exits about 1.2 seconds later. The browser window stays put and its page reloads once the service answers again. That avoids the awkward "this window will now close" message on a window that does not actually close, and it never spawns a second window.

Whether to elevate is the user's decision — this is a local cleanup tool, it should not demand administrator rights at install time.

## Main flow

1. Click **Scan** and wait a few tens of seconds.
2. The **cleanup suggestions** page appears, containing:
   - one big number telling you how much can be freed;
   - "after cleanup, C: will have about X GB free out of Y GB", so you know whether it is enough;
   - **Recommended**: caches and temp files, all pre-checked, the system rebuilds them after deletion;
   - **Optional**: large files and old installers found by heuristics, unchecked by default, you pick;
   - a collapsed line: another N GB belongs to system and program files and has been excluded, nothing there will be touched.
3. Uncheck anything you want to keep, then click **Clean selected**.
4. A compact confirmation page lists how many items will be deleted, which ones exceed the Recycle Bin quota and would therefore be permanently deleted (red warning), and which are refused by the safety layer.
5. Confirm. The result page shows "freed X GB" plus three columns: deleted / skipped / failed, and can export a report.

The report page also has a right-hand column of **follow-up advice**: how much applications take, how much photos and videos take, how large hibernation and page files are, and whether each can be disabled or moved. These numbers are computed from the scan, not hard-coded text.

The "photos, videos and music total X GB" card carries a **move to another drive** button that opens the C: relocation flow: the program lists movable personal files (video / photo / music / archives), you pick a target drive, and it performs **copy → verify byte count → delete source**, landing in `<target>:\DiskCleaner\<original path>` with the directory structure preserved so you can find things again.

If you prefer to browse instead of following the report, **Browse disk** opens a three-pane view: directory list on the left, treemap in the middle (area strictly proportional to bytes), details on the right.

## Tier semantics

| tier | Meaning | On the report page |
|---|---|---|
| `safe` | Recommended, checked by default | Green, checked |
| `optional` | Optional, unchecked by default | Yellow |
| `forbidden` | Never delete | Not listed, excluded from totals |
| `unknown` | No rule matched | Only appears among large files |

`rules/rules.json` holds 42 rules, evaluated in array order with first match winning; `safe` and `optional` rules take precedence and `forbidden` acts as a fallback classification.

```json
{
  "id": "temp.user", "tier": "safe", "label": "User temp files",
  "paths": ["%TEMP%"], "search": "walk.all",
  "exclude": ["*.log"], "requiresAdmin": false,
  "regen": "rebuilt automatically while programs run", "reason": "temp files hold no persistent data"
}
```

`search` decides the deletion unit: `walk.all` and `walk.files` delete **the contents of a directory**, not the directory itself; `walk.top` deletes the directory too; `file` and `glob` target individual files.

Beyond the rule set, the program also discovers two things rules cannot express: **files of 800 MB or more**, and **installers of 200 MB or more that have not been touched for 180 days**. These are labeled "large file" and "old installer", appear only under Optional, and are never checked by default.

## Safety

1. Directories classified as `forbidden` are always refused. Individual files are not subject to this rule (they usually just inherit a blanket tier from their parent) and are guarded by the path checks instead.
2. Path checks: deny-directory table, denied extensions, NTFS metafiles, root system files.
3. A node must exist in the current scan result, which prevents forged requests.
4. No reparse points anywhere on the path — a junction could redirect a delete elsewhere.
5. Identity recheck: compare the MFT record number to confirm the file is still the one that was scanned.
6. Recycle Bin first; failures are reported honestly instead of silently downgrading to permanent deletion.
7. A dry run lets you see the result before committing.
8. Results are split into deleted / skipped / failed, each with a reason and Win32 error code.

## API

| Endpoint | Purpose |
|---|---|
| `GET /api/volumes` | Local fixed drives and capacity |
| `POST /api/scan` | Start a scan in the background |
| `GET /api/scan/status` | Progress (nodes, current path, unreadable count, deduplicated count) |
| `GET /api/children` | Children of a node, paged, sorted, filtered |
| `GET /api/treemap` | Treemap rectangles for the current level |
| `GET /api/node` | Single node details and tier rationale |
| `GET /api/checkup` | **Health report**: grouped cleanup suggestions |
| `GET /api/advice` | **Follow-up advice**: app size, media size, hibernation and page file |
| `GET /api/move/candidates` | Movable personal files and target drives |
| `GET /api/move/check` | Target drive availability and free space |
| `POST /api/move/execute` | Start moving (copy → verify → delete source) |
| `GET /api/move/status` | Move progress |
| `GET /api/move/report` | Move receipt |
| `GET /api/elevation` | Whether the process is elevated |
| `POST /api/elevate` | Restart with administrator rights |
| `POST /api/open` | Open a directory in Explorer |
| `POST /api/plan` | Turn selected nodes into a per-item deletion plan |
| `POST /api/execute` | Execute, returns a job id |
| `GET /api/report` | Execution receipt |

## Measured

Dev machine (C: 223.8 GB, NTFS, SSD, non-admin):

| Metric | Value |
|---|---|
| Full scan | 1,316,879 nodes / **50.7 s** |
| Logical size | 174.52 GB (volume in use: 178 GB) |
| Allocated size | 144.4 GB |
| Unreadable directories | 583 (counted in stats, not silently skipped) |
| Hardlink deduplication | 97,225 files, 18.88 GB not double-counted |
| Recommended cleanup | 76 items / 9.00 GB |
| Optional cleanup | 13 items / 14.37 GB |
| Rule matching | 42 rules / 185 ms |

Delete throughput (300 files, same machine):

| Strategy | Time | Per item |
|---|---|---|
| Recycle one at a time | 27,909 ms | 93 ms |
| Batched Recycle Bin (current) | 6,351 ms | 21 ms |
| Permanent, one at a time | 258 ms | 0.86 ms |
| Permanent, parallel (current) | 131 ms | 0.44 ms |

That is why caches go through permanent deletion (they are rebuilt anyway, and putting them in the Recycle Bin is 100x slower with no recovery value) while personal files go to the Recycle Bin. If you want everything in the Recycle Bin, the confirmation page lets you choose it at the cost of a much longer run.

Hardlink inflation is real: `C:\Windows\WinSxS` reports 24.77 GB, of which 16.66 GB survives deduplication.

## Distribution and installation

### Requirements

| Item | Requirement | Reason |
|---|---|---|
| OS | **Windows 10 1809 (build 17763) or later** | Earlier builds lack Edge Chromium, so the UI cannot run |
| Runtime | **.NET Framework 4.7.2+** | Win10 1809 ships 4.7.2, 1903+ ships 4.8 |
| Browser | Edge or Chrome | The UI uses ES modules; IE cannot run them. Falls back to the default browser if neither is found |
| Architecture | x86 / x64 | Compiled as AnyCPU |
| Privileges | Standard user is enough | System directories need admin; the UI has a one-click elevation button |

If the first two are missing the program shows an explanatory dialog with a download link instead of crashing in a console window. The installer also sets `MinVersion=10.0.17763`, so it refuses to install on older systems up front.

All Windows 11 versions qualify. Windows 7 and 8.1 are not supported: `FileIdExtdDirectoryInfo` requires Windows 8, and Edge Chromium requires Windows 10.

### Building the installer

```powershell
powershell -ExecutionPolicy Bypass -File installer\build-installer.ps1
```

Output goes to `dist\`: `DiskCleaner-1.0.0-setup.exe` (about 2.5 MB) and `SHA256SUMS.txt`. Requires Inno Setup 6; the script locates `ISCC.exe` in the usual install locations or via the registry.

### Installer behaviour

- **Installs to `D:\DiskCleaner` by default.** This tool exists to clean C:, so putting another copy on C: would be self-defeating. Without a D: drive it falls back to the first non-C fixed drive with more than 200 MB free, and only then to `%LOCALAPPDATA%\Programs\DiskCleaner`.
- **Standard users can install; no UAC prompt at any point.** Features that need administrator rights are elevated from inside the app.
- The install path can be **chosen freely**.
- **Creating a desktop shortcut is optional**; a Start Menu entry with an uninstall link is always created.
- If you pick a directory you cannot write to (for example `D:\Program Files\...`), the installer stops before the next step, explains why, and offers two ways out: switch to the default `D:\DiskCleaner`, or close and re-run with **Run as administrator**. You never reach the end only to be hit with "Error 5: Access is denied".
- If you really want `Program Files`, use `setup.exe /ALLUSERS` or run it as administrator.
- The licence page shows the full free-software declaration and must be accepted.
- Uninstall first signals any running instance to exit, then deletes files. Directory, shortcuts and registry entries are all removed (measured: zero leftovers).

### Application icon

`installer\app.ico` is a multi-size icon (16/24/32/48/64/128/256, rounded corners) used for the embedded exe resource, the installer, shortcuts and the in-app favicon. Regenerate with:

```powershell
python installer\make-icon.py your-image.png
```

Any format Pillow can read works (png / jpg / webp). The script writes the ICO and favicon into `installer\`; rebuild to pick them up.

### About code signing

**Signing requires a code-signing certificate purchased from a CA (OV certificates run roughly USD 200–400/year). That is not a technical problem.** The distributed installer is **unsigned**, so first-time users see the SmartScreen "unknown publisher" prompt and must click "More info → Run anyway".

Once you have a certificate, sign both the program and the installer with `installer\sign.ps1`:

```powershell
powershell -ExecutionPolicy Bypass -File installer\sign.ps1 `
    -PfxPath D:\certs\mycert.pfx -PfxPassword your-password
```

The script uses the built-in `Set-AuthenticodeSignature`, so no Windows SDK or signtool is needed, and it timestamps the signature (so it stays valid after the certificate expires). `-SelfTest` signs throwaway copies with a temporary self-signed certificate to verify the script works — **but a self-signed certificate still shows "unknown publisher" on other machines, so do not distribute with one**.

### Signing does not prevent resale

To be clear: **code signing proves that this installer was published by the author and has not been modified since. It cannot stop someone from forwarding, re-uploading or selling it.**

What actually helps against resale:

1. the free-software declaration and MIT terms in the licence file, shown on the installer's mandatory licence page;
2. `SHA256SUMS.txt` publishing the official hash so anyone can verify what they have;
3. reporting sellers to the platform.

If someone sold you this free software, ask for a refund and report the seller.

## Deviations from the original plan

| Item | Planned | Actual |
|---|---|---|
| Stack | Tauri 2 + Rust | **C# (.NET Framework 4.8) + embedded web UI** |
| Reason | — | No Rust, no MSVC linker, no .NET SDK on the machine, and no admin rights to install VS Build Tools |
| MFT fast path | Planned | **Implemented, disabled by default** (see below) |
| Scan strategy | MFT with walker fallback | Walker parallelised (8 threads), 96.9 s → 59 s |

### Why the MFT fast path is off by default

Once administrator rights were available, direct `$MFT` reading was implemented in C# (`src/Scan/Mft.cs`), cutting a full-volume enumeration from 59 seconds to **2.6 seconds (about 21x)**. Logical sizes match the walker per directory, and files that previously parsed as zero bytes — `pagefile.sys`, `hiberfil.sys`, `WinSxS`, `USMT.PPKG` — are now correct (the `$DATA` segments inside `$ATTRIBUTE_LIST` extension records are merged back into their base record).

But **allocated size is still inaccurate on compressed volumes.** For compressed and sparse files the `AllocatedSize` field is a VCN span rather than a cluster count; summing the runlist instead misses segments that span extension records. Measured on the dev machine:

| Approach | Total for C: | Relative to 174.9 GB in use |
|---|---|---|
| Header `AllocatedSize` | 187.4 GB | 1.07 |
| Runlist cluster sum | 146.9 GB | 0.84 |
| Smaller of the two | 184.3 GB | 1.08 |

None of the three lands inside the 0.90–1.02 tolerance, so C: is rejected by the self-check and falls back to the walker.

**Why D: uses MFT while C: does not**: D: contains almost no compressed or sparse system files, so summing the header value is accurate (measured 201.79 GB against 203.45 GB in use, ratio 0.992, accepted). C: is full of them — the `WinSxS` component store, Office click-to-run, shadow copies, the WIMs under `$WinREAgent` — and that is where all the error concentrates.

So it is not that "C: does not support MFT"; it is that "the MFT result for C: fails the self-check". Making it pass requires fully expanding the cross-record `$ATTRIBUTE_LIST` segments and summing clusters, which is the next piece of work.

The self-check itself: if the MFT total falls outside 90–102% of the volume's used space, the scan automatically switches to the walker. Better to be slow once than to report wrong numbers. On this machine it triggers the fallback, hence the default.

To try it: send `"preferMft": true` to `POST /api/scan`. Once whole-volume allocated bytes are computed correctly, this can become the default.

## Known limitations

- Running without administrator rights skips system directories (583 on the dev machine); starting as administrator avoids it.
- `walk.all` deletes directory contents, so "clear Temp" does not remove the Temp directory itself.
- The Recycle Bin quota is estimated at 5% of volume capacity and used only for the warning; items over quota are reported as failures rather than silently switched to permanent deletion.
- **Relocation only moves personal files** (video / photo / music / archives). Applications, system files and program configuration are always refused — cutting an installed program would break its shortcuts and lose its uninstall information; the right approach is to uninstall and reinstall onto the target drive.
- Relocation verifies byte counts, not checksums; name collisions get a numeric suffix instead of overwriting.
- Not implemented yet: duplicate file search, registry cleaning, startup item management, scheduled cleaning.

## Licence

MIT. See [LICENSE](LICENSE). The software is free; if you paid for it, you were scammed.
