# Mainframe Commander

Mainframe Commander brings Total Commander-style file management to VS Code.
Use two panes to work with local files, MVS data sets, USS directories, JES
job output and IBM MQ messages. For z/OS, mc uses your existing
[Zowe](https://www.zowe.org/) profiles, certificates and credentials.

**[Version 1.5.4](https://github.com/SMoRG75/mc/releases/tag/v1.5.4)** keeps a
copy that cannot read its source from emptying the file it was to replace. Like
1.5.3, it is about not losing data: `Ctrl+S` keeps a USS file's code set and
asks before it overwrites somebody else's changes, `F5` and `F6` read
Windows-1252 and UTF-16 files, and MQ messages keep their place in a group. See
the [changelog](CHANGELOG.md) for all of it.

## Getting started

1. In VS Code, install [Mainframe Commander](https://marketplace.visualstudio.com/items?itemName=ubidk.mainframe-commander)
   from the Extensions view. If you have a `.vsix` file, run
   **Extensions: Install from VSIX…** in the Command Palette and select it.
2. Run **Mainframe Commander: Open** or press `Ctrl+Shift+Alt+M`
   (`Cmd+Shift+Alt+M` on macOS).
3. Press `F1` in the panel for shortcuts. The
   [user's guide](https://smorg75.github.io/mc/user-guide.html) covers
   connections, navigation and settings.

To install a specific GitHub release, [build its VSIX from source](#building-from-source).
For IBM MQ, run **Mainframe Commander: Install MQ Support** once and
configure an `mqi` profile. See [MQ](#mq) for details.

### z/OS connections

A pane can be on a `zosmf` profile or an `rse` one. An `rse` profile goes
through IBM's RSE API instead of z/OSMF, and needs IBM's RSE API plug-in for
Zowe CLI:

```bash
zowe plugins install @ibm/rse-api-for-zowe-cli
```

mc uses the plug-in where Zowe CLI installed it (under `ZOWE_CLI_HOME`, or
`~/.zowe`) and does not ship it: it is IBM's code under IBM's licence. Without
it, a `zosmf` profile works as before, and an `rse` one says what to install.

The design sketch it started from is in
[`docs/mainframe-commander-mockup.html`](docs/mainframe-commander-mockup.html) — kept as it
was drawn, so it differs from what was built in places.

## Building from source

To build [v1.5.4](https://github.com/SMoRG75/mc/releases/tag/v1.5.4), extract
the source archive and open its root directory. Use Node.js 22, as CI does.
Set `MQIJS_NOREDIST=true` before installing dependencies to skip the IBM MQ
client download. In PowerShell, use `$env:MQIJS_NOREDIST = 'true'`.

```bash
export MQIJS_NOREDIST=true
npm ci
npm run vsix
code --install-extension mainframe-commander-1.5.4.vsix
```

The Marketplace version is published from its tag by
[`publish.yml`](.github/workflows/publish.yml): GitHub Actions builds and tests
the tag, and the maintainer approves the package before it goes out. It may
therefore lag behind the GitHub release.

### Development and testing

Run `npm run build` for a development build or `npm run watch` to rebuild
on changes. Press `F5` in VS Code to start an Extension Development Host,
then run **Mainframe Commander: Open**. The shortcut list is `SHORTCUTS`
in [`webview/keymap.ts`](webview/keymap.ts), next to the bindings it describes.

`npm run typecheck` runs TypeScript over both the extension and the webview
half, and `npm test` runs the unit tests. Both run in CI on Linux and
Windows, and again before `vsce` packages anything.

`npm run test:host` runs the providers against a real z/OSMF, through the
default Zowe profile (or `MC_HOST_PROFILE`), which CI has no way to reach. It
writes members into the PDS named by `MC_HOST_PDS`, and files into the USS
directory named by `MC_HOST_USS_DIR` — only names starting with `MCT` or `mct`,
all removed again at the end, and never the data set or directory itself — and
reads JES without changing anything. Either of the two may be left out, and its
tests are skipped. `MC_HOST_VB_PDS` names a library with variable-length records
for the test of Alt+F3's record mode, which is skipped without it and on an
`rse` profile, since only z/OSMF has that mode.
`MC_HOST_DEBUG=1` shows every request.

```bash
MC_HOST_PDS=USER.SCRATCH MC_HOST_USS_DIR=/u/user/scratch npm run test:host
```

In Git Bash, prefix it with `MSYS_NO_PATHCONV=1`, or the USS path arrives as a
Windows one.

The MQ tests run against a queue manager instead: `MC_HOST_MQ_PROFILE` names
an `mqi` profile, `MC_HOST_MQ_QUEUE` a local queue they may put three messages
on, which they take off again by their CorrelId. `MC_HOST_MQ_REMOTE`, if set,
names a remote queue definition whose transmission queue no channel empties,
for the transmission-queue test. Set alone, they are the only tests that run —
against the WSL queue manager below, for instance:

```bash
MC_HOST_MQ_PROFILE=qm1 MC_HOST_MQ_QUEUE=DEV.QUEUE.1 MC_HOST_MQ_REMOTE=DEV.REMOTE.1 npm run test:host
```

`MC_HOST_PROFILE` may name an `rse` profile too, and the same tests then run
through RSE API. Outside VS Code the plug-in fails to load, because it asks for
the `vscode` module the moment it is required; give it a stand-in, a
`node_modules/vscode/index.js` anywhere that exports a do-nothing `Proxy`, and
point `NODE_PATH` at that `node_modules`.

### Packaging

One package covers every platform: the only native code is the Zowe credential
manager, and it ships a prebuilt binary for each of the eleven targets in the
same npm package — so there is no `vsce package --target` per architecture.
[`scripts/package-vsix.mjs`](scripts/package-vsix.mjs) checks that before
handing over to `vsce`, because the credential manager is the one package that
cannot be bundled: a package built without it in `node_modules` installs
perfectly and then reads every secure value in `zowe.config.json` as empty.

## MQ

The MQ world, new in 1.5.0: `Alt+5`, or the MQ tab in a pane. A pane is on
one queue manager and lists its queues — local, alias, remote, model, with
their depth; `SYSTEM.*` hidden until `Ctrl+F` shows them — and `Enter` on a
local or alias queue lists the messages on it, browsed, so looking takes
nothing off the queue. `F3` on a message shows its MQMD and its body, as text
when the MQMD says `MQSTR` in a CCSID mc can read and in hex otherwise;
`Shift+F3` shows the body decoded as EBCDIC. `F3` on a queue shows its
attributes.

The MQ world is new, and has been tried against a test queue manager far more
than against real ones. The first time a pane opens on it, mc says so and asks
for care on queue managers with production data — browsing changes nothing,
but `F4`, `F5`, `F6` and `F8` do — and opens it only once that is accepted;
the answer is kept for every workspace, and Cancel leaves the pane where it
was.

Put times are shown in this machine's time zone, its name in the Put column's
title — `Put (CET)` — and beside every time in `F3`; a message put in the other
half of the year says its own, `CEST`, as summer time is that of each moment.
The queue manager writes them in UTC on every platform; `mc.mq.timeZone: UTC`
shows them as written, and an IANA name such as `America/New_York` shows them
in that zone.

Headers at the front of a body are read and shown for what they are: a
transmission header (MQXQH) with the queue and queue manager the message is
going to and the MQMD it was put with; a
dead-letter header (MQDLH) with the reason the message died, spelled out, and
the queue it was going to; an MQRFH2 with its folders as properties —
`usr.Color  red`, `jms.Dst  queue:///APP.Q`; an IMS bridge header (MQIIH)
with its LTERM override, MFS map, reply format, transaction instance and the
transaction state, commit mode and security scope in words, the IMS data
behind it read segment by segment; and a CICS bridge header (MQCIH), version
1 or 2, with the return code, completion code and reason, function and abend
code a reply carries, and the transaction, facility, link type, unit-of-work
control, wait interval, output length and remote system a request does. The
Format column shows the chain, `DLH › RFH2 › MQSTR`; on a dead-letter queue
the Data column starts with the reason and the destination, on a transmission
queue with where the message is going, `→ APP.ORDERS at QM2`, and a CICS
bridge reply that went wrong with what did, `APPLICATION_ABEND ASRA`.
Properties are browsed as an RFH2 whatever the queue's PROPCTL says, so none
are left out. `SYSTEM.*` and temporary dynamic queues — programs' reply
queues, mc's own among them — stay out of the list until `Ctrl+F` asks for
them.

A body that is JSON or XML is laid out in `F3` one member or element to a
line, indented, however it travelled. What the RFH2's `mcd.Msd` says decides
which it is — `xmlnsc` or `jms_map` is XML, `json` is JSON, and `mrm`, `blob`
or `jms_bytes` is neither — and the first character decides when there is no
domain. JSON keeps its numbers and keys exactly as written; a body that is not
well-formed, or was cut short, is shown as it came.

A PCF message — format `MQEVENT`, `MQADMIN` or `MQPCF`: the events a queue
manager puts on its `SYSTEM.ADMIN.*.EVENT` queues, its statistics and
accounting, its command server's replies — is shown in `F3` one parameter to a
line by IBM's names, groups indented under their name, and a value that is one
of MQ's constants by that constant's name: `MQIA_Q_TYPE  MQQT_LOCAL (1)`. The
Data column says what it is about: `Q_FULL: APP.ORDERS`,
`COMMAND_MQSC: DELETE_Q APP.OLD by mqm`, `INQUIRE_Q UNKNOWN_OBJECT_NAME`. One
that does not hold together is read as far as it does, and the rest is shown in
hex.

Only the view changes: `F5` copies the bytes as they are on the queue, and
`mc.mq.formatBodies: false` shows every body as it came.

`F5` copies messages out as files, byte for byte, and files onto an open
queue as messages: text as `MQSTR` in UTF-8, bytes with no format, by the same
mode and binary extensions as any other copy. Between two MQ panes a message
keeps its format, CCSID, encoding, persistence, priority, expiry, CorrelId,
reply-to and place in a message group, and gets a new MsgId, as every put
does; the context (who put it,
when) is the user's own. Puts go one at a time, so several arrive in the order
they were marked. `F6` moves: a copy, then the original got off. A dead letter
copied or moved onto a queue goes on without its dead-letter header, in the
format, CCSID and encoding the header kept — as a dead-letter handler retries
one; copied out to a file, it keeps the header. A message copied or moved off
a transmission queue onto an ordinary one goes as it was put — without its
transmission header, and with the persistence, priority, expiry, CorrelId and
reply-to its MQMD in there kept — which is how messages stuck behind a channel
that is down are delivered by hand. Onto a transmission queue it keeps the
header, and a message without one is refused there: the channel would only
send it to the dead-letter queue. A bridge header is no such wrapping but the
request itself, and stays on wherever the message goes. A file that starts
with an MQ header, as a message saved with `F5` does, is put with that
header's format — a saved bridge request goes back as `MQIMS` or `MQCICS`.
`F8` gets the marked messages off the queue. A whole queue copied onto the
queue list goes into the queue of the same name there, which has to exist: mc
defines, deletes and empties no queues itself.

`F4` on a message edits its properties, one to a line as name, type and value
(`usr.Color  string  red`, `usr.Count  i4  3`, `usr.Gone  null`). On save, mc
looks for the original `MsgId` and `CorrelId` together. If the message has
gone or another message has the same pair, mc refuses the save. Press
`F2` to refresh the queue before choosing a message again. A segment of a larger
message cannot be edited: another length would leave the rest at the wrong offset.

To save the properties, `Ctrl+S` takes the message off the queue and puts it
back in one unit of work. If the put fails, the message stays where it was.
It keeps its MsgId, CorrelId, body, priority,
persistence, remaining expiry, report options and place in a message group,
and goes to the back of the queue among messages of its priority; who put it
and when become you and now.
Only the folders whose properties changed are written anew, every property
taken away takes the RFH2 with it, and a property on a message without any
gives it one — in front of an IMS or CICS bridge header, never between it and
the data the bridge hands on. `Enter` on a message shows it, as `F3` does.

A queue manager is a Zowe profile of type `mqi` in the same `zowe.config.json`,
user and password in the credential store as for any other profile:

```json
"mqt1": {
  "type": "mqi",
  "properties": {
    "host": "mvs1.example.com",
    "port": 1414,
    "queueManager": "MQT1",
    "channel": "MC.SVRCONN"
  },
  "secure": ["user", "password"]
}
```

`queueManager` can be left out to take whichever queue manager the channel
leads to. No Zowe plug-in describes the `mqi` type, so VS Code's schema check
may underline it in `zowe.config.json`; mc reads it all the same, and takes
`host`, `user` and `password` from the base profile when the `mqi` profile
has none of its own. For a TLS channel, `cipherSpec` is the channel's `SSLCIPH`,
`keyRepository` the key database without its `.kdb`, and `certificateLabel`
the certificate to present, if not the default. Listing queues sends PCF to
the command server and needs `+inq` and the command queue; browsing needs
`+browse` (READ on z/OS). A queue manager that answers `MQRC_NOT_AUTHORIZED`
to the connection gets nothing more with the same credentials, as a z/OSMF
401 does, since on z/OS each attempt is a failed logon.

MQ support is installed separately, by those who use MQ. The panes talk MQI
through IBM's [`ibmmq`](https://www.npmjs.com/package/ibmmq) package, which
needs IBM's MQ C client on the machine VS Code runs on, and mc ships neither:
the client is IBM's code under IBM's licence, and the two are 45 MB zipped.
*Mainframe Commander: Install MQ Support*, in the Command Palette, installs
both. It runs `npm install ibmmq@2` in `~/.mainframe-commander/mq` — outside
the extension, so it outlives its updates; `mc.mq.modulePath` names another
folder — and ibmmq's install script downloads IBM's free *Redistributable
Client* from ibm.com and unpacks it beside the package, on Windows and Linux
x64. It needs Node.js with npm. An MQ pane that finds MQ support missing says
so, and offers the command.

By hand, it is the same three steps. The `allowScripts` line is for npm 12
and later, which run no install script a project has not allowed, and without
it ibmmq comes without its client; older npm ignores it. On Windows:

```powershell
New-Item -ItemType Directory -Force "$HOME\.mainframe-commander\mq" | Out-Null; Set-Location "$HOME\.mainframe-commander\mq"
'{ "private": true, "allowScripts": { "ibmmq": true } }' | Set-Content package.json
npm install ibmmq@2
```

On Linux or macOS:

```bash
mkdir -p ~/.mainframe-commander/mq && cd ~/.mainframe-commander/mq
echo '{ "private": true, "allowScripts": { "ibmmq": true } }' > package.json
npm install ibmmq@2
```

An ibmmq without a client of its own — installed with `MQIJS_NOREDIST` set,
or behind a proxy that keeps the download from ibm.com from happening — uses
an MQ client installed the usual way: `ibmmq` looks for it in
`C:\Program Files\IBM\MQ\bin64` on Windows and `/opt/mqm/lib64` on Linux.
Unpacked there on Windows, the folder is not on PATH, which the client's DLLs
need to find one another; mc puts it there itself (or
`%MQ_INSTALLATION_PATH%\bin64`, when that is set). The Redistributable Client
goes there, on Windows in a PowerShell run as administrator:

```powershell
$v = '10.0.1.0'
curl.exe -fLo "$env:TEMP\mqc.zip" "https://public.dhe.ibm.com/ibmdl/export/pub/software/websphere/messaging/mqdev/redist/$v-IBM-MQC-Redist-Win64.zip"
New-Item -ItemType Directory -Force 'C:\Program Files\IBM\MQ' | Out-Null
tar -xf "$env:TEMP\mqc.zip" -C 'C:\Program Files\IBM\MQ'
```

On Linux x64:

```bash
v=10.0.1.0
sudo mkdir -p /opt/mqm
curl -fL "https://public.dhe.ibm.com/ibmdl/export/pub/software/websphere/messaging/mqdev/redist/$v-IBM-MQC-Redist-LinuxX64.tar.gz" | sudo tar -xz -C /opt/mqm
```

There is no Redistributable Client for macOS; IBM's MQ toolkit for macOS is
the way there.

To have a queue manager to try against, IBM MQ Advanced for Developers is free
for development and installs in WSL's Ubuntu (or any Ubuntu x64).
[`scripts/mq/setup-wsl.sh`](scripts/mq/setup-wsl.sh) downloads it, installs the
server, creates queue manager `QM1` with the queues and channel in
[`scripts/mq/dev-qm.mqsc`](scripts/mq/dev-qm.mqsc) — among them transmission
queue `QM2`, for a queue manager that is not there, and `DEV.REMOTE.1`, which
sends to it, so what is put there stays with its transmission header, as on a
channel that is down — and puts three messages on
`DEV.QUEUE.1`. `--accept-license` accepts IBM's licence for it, which the
download carries in `MQServer/licenses`. From the repository:

```bash
wsl -d Ubuntu-24.04 -u root -- bash scripts/mq/setup-wsl.sh --accept-license
```

It ends with what to connect with: `localhost`, port `1414`, queue manager
`QM1`, channel `DEV.APP.SVRCONN`, user `mcapp`, password `passw0rd`
(`MQ_APP_PASSWORD` sets another). `mcapp` is an MQ administrator, so the
pane can inquire about and browse every queue. That is fine on a test queue
manager and on nothing else.

[`scripts/mq/put-samples.mjs`](scripts/mq/put-samples.mjs) puts one message of
each kind the pane shows differently on a queue (`DEV.QUEUE.1` unless named):
text, EBCDIC, bytes, JSON and XML for `F3` to lay out, a body that only looks
like JSON, properties of every type `F4` edits, a request to the IMS bridge
and a CICS bridge reply that abended (built by hand, as `QM1` has neither
behind it), a genuine dead letter — a confirm-on-arrival report with nowhere
to go — a message on its way to `QM2` through `DEV.REMOTE.1`, and the command
server's PCF replies to an inquiry about the queue and about one that is not
there. It connects
over the channel, as mc does, with what `setup-wsl.sh` set up; `MQ_HOST`,
`MQ_PORT`, `MQ_QMGR`, `MQ_CHANNEL`, `MQ_APP_USER` and `MQ_APP_PASSWORD` point
it elsewhere.

```bash
node scripts/mq/put-samples.mjs DEV.QUEUE.2
```

WSL shuts Ubuntu down a while after the last window into it closes, and `QM1`
goes with it. To start `QM1` again later, and keep it up for as long as the
window stays open:

```bash
wsl -d Ubuntu-24.04 -u mqm -- bash -c "/opt/mqm/bin/strmqm QM1; exec sleep infinity"
```

## How it fits together

```
src/
├─ extension.ts            Activation: registers providers, commands and file system
├─ commanderPanel.ts       The webview panel and all state (where each pane points)
├─ copybookPanel.ts        The Alt+F3 tab: records through a copybook
├─ mqSupport.ts            Install MQ Support: npm, run for the user
├─ shared/
│  ├─ protocol.ts          The message contract between host and webview — imported by both
│  ├─ copybookProtocol.ts  The same for the Alt+F3 tab
│  └─ commandHistory.ts    The command line's history, which both of them keep
├─ core/
│  ├─ provider.ts          The PaneProvider interface + registry
│  ├─ cursorHistory.ts     Which row the cursor was on, per listing
│  ├─ ebcdic.ts            Local EBCDIC decoding for Shift+F3
│  ├─ copybook.ts          Alt+F3: COBOL copybooks read for the record layout they describe
│  ├─ recordDecode.ts      A record's bytes through a layout: zoned, packed, binary, HFP
│  ├─ records.ts           Records told apart: by LRECL, z/OSMF's record mode, or RDWs
│  ├─ recordSelection.ts   The Alt+F3 filter: which records to show, as one typed line
│  ├─ templateFile.ts      Alt+F3 templates to share: the copybook with *MC- comment lines in front
│  ├─ copybookModel.ts     What the Alt+F3 view asks the host for: layouts per record, fields, filter, templates
│  ├─ transferQueue.ts     Background queue for F5: streams source into target, with cancellation
│  ├─ treeCopy.ts          Turns F5/F6 on folders into folders made and files queued
│  ├─ search.ts            Alt+F7: walks down from a pane, matching names and text
│  ├─ spool.ts             Temporary file for uploads that must be checked before they are sent
│  ├─ editorBridge.ts      FileSystemProvider, so F3/F4 open in a real editor
│  ├─ charset.ts           What a file's bytes stand for: UTF-8, UTF-16, Windows-1252, ISO 8859
│  ├─ text.ts              Text/binary choice and LRECL fitting, whole or streamed
│  ├─ askOnce.ts           A question asked until it is answered yes, such as the MQ warning
│  ├─ serial.ts            One call at a time per key, in order
│  ├─ settings.ts          Typed reading of the mc.* settings
│  ├─ log.ts               The Output channel, filtered by mc.log.level
│  ├─ trace.ts             Debug tracing of provider calls and their z/OSMF requests
│  └─ errors.ts            Digs the readable sentence out of z/OSMF errors
├─ providers/
│  ├─ localProvider.ts     Local disk
│  ├─ dsProvider.ts        MVS: dataset filters, PDS members, allocation, submit
│  ├─ ussProvider.ts       USS: paths, permissions, tagging
│  ├─ jesProvider.ts       JES: jobs as folders, spool DDs as files
│  └─ mqProvider.ts        MQ: queues as folders, messages as files
├─ mq/
│  ├─ client.ts            MQI through ibmmq: connections, browse, put, replace, and what MQ errors mean
│  ├─ queues.ts            Queues as the pane lists them, read out of PCF replies
│  ├─ message.ts           A message as a row, and the page F3 opens
│  ├─ headers.ts           The headers a body can start with: dead-letter, transmission, RFH2, IMS, CICS
│  ├─ envelope.ts          How a message keeps its MQMD from one MQ pane to another
│  ├─ properties.ts        Properties as text to edit, and back: F4 on a message
│  ├─ pcf.ts               PCF commands and replies, as bytes
│  ├─ pcfView.ts           PCF bodies as F3 shows them: events, statistics, command replies
│  ├─ formatters.ts        JSON and XML bodies laid out for reading
│  ├─ codepages.ts         What a CCSID means as characters
│  └─ install.ts           Install MQ Support, apart from VS Code
└─ zowe/
   ├─ sessions.ts          ProfileInfo → session or host, cached per profile name
   ├─ zosApi.ts            The z/OS calls the providers make, and a zosmf profile's way in
   ├─ profileInUse.ts      Another attempt when z/OSMF finds the ISPF profile in use
   ├─ version.ts           ETags for F4 and Ctrl+S, and what a USS file is tagged with
   ├─ rse.ts               An rse profile's way in: the same calls, through IBM's RSE API plug-in
   ├─ tso.ts               TSO commands through z/OSMF's stateless TSO service
   ├─ console.ts           Console commands through z/OSMF's console service
   └─ flow.ts              Backpressure and cancellation for the SDK's streaming calls

webview/
├─ index.ts                App: layout, messages, actions
├─ pane.ts                 One pane: header, path, rows, footer, selection
├─ virtualList.ts          Windowed rendering — only visible rows are built
├─ keymap.ts               Key → action, with dedup of forwarded keys, and the F1 list
├─ search.ts               The Alt+F7 dialog, filled in as hits arrive
├─ dialogs.ts              F1 help, F5 transfer, F7 allocation, Ctrl+F filter, Ctrl+D saved views, prompts
├─ vscode.ts               The webview API handle; every request to the host goes through send()
├─ progress.ts             The busy pointer — from the webview, the host and the transfer queue
├─ style.css               Total Commander layout in the user's VS Code theme
├─ copybook.ts             The Alt+F3 tab: a record a row, or one record a field a line
└─ copybook.css            Its layout, in the editor font so the columns line up
```

### The load-bearing idea

`PaneProvider` is the whole extension. Local disk, datasets, USS, JES and
MQ implement the same interface, so every key has exactly one implementation no
matter which world the pane is showing — and F5 from LPAR1 to LPAR2 is not a
special case, just `source.readTo()` streaming into `target.writeFrom()`.

### Decisions worth knowing

- **Transfers stream, and are paced.** F5 never holds a whole file: the source
  writes into a stream the target reads from, so memory stays flat however big
  the data set. The Zowe SDK streams but ignores backpressure in both
  directions, so `zowe/flow.ts` finds the HTTP request each call makes (through
  Node's `http.client.request.created` channel and an `AsyncLocalStorage` set
  around the call) and waits on it — which is also what makes cancelling a
  running transfer actually stop it. The one exception is text going into a
  data set with *Long lines: Abort*: the refused line can be the last one, so
  the fitted records are spooled to a temporary file and sent only once all of
  them fit. A local target is written beside the real name and renamed at the
  end, so a failed copy never leaves half a file behind.
- **F5 and F6 can allocate a new sequential data set.** With the other pane
  on an MVS data set list, choose *New data sets → Custom (sequential)* to
  set RECFM, LRECL, BLKSIZE, space and SMS attributes or use a sequential
  *Like existing* model. For example, VB with LRECL 1028 holds 1024 data
  bytes per record. *Long lines → Truncate* discards any excess text.
  The choice applies to new files in this transfer only. Existing data sets
  and PDS members keep their own record format. *Automatic* remains the default.
- **A folder is whatever holds files.** F5 on a directory, a PDS or a job
  walks it and copies what is inside, so the same key copies a PDS to another
  LPAR, a job's spool to a folder on disk, or a folder of JCL into a new PDS.
  The walk happens before anything is queued: folders are made at the target
  first — a PDS allocated with the original's organisation, record format,
  length, block size and space, or, for a directory, as an FB 80 PDS/E sized
  for its files — so each transfer only ever writes a file into a place that
  exists. What cannot be copied is left out with a reason and the rest goes
  ahead: a folder inside a PDS, a load library (z/OSMF moves records, not load
  modules), two files that would become the same member, and anything that
  would be copied onto or into itself.
- **A move is a copy that tidies up after itself.** F6 takes the same dialog
  and the same walk as F5, and deletes each file once it has landed. The
  local and USS directories it walked are removed last, with a non-recursive
  delete that fails if a file has arrived in the meantime. F6 leaves the
  source PDS in place after moving its members because the host cannot
  condition deletion on the library still being empty. Job output is
  not moved — JES deletes whole jobs, never a spool file — so F5 it and F8 the
  job. Shift+F6 offers the full local filename, including its extension,
  and asks before replacing an existing file.
- **RSE API fits under the providers, not beside them.** The providers call
  z/OS through `ZosApi` in `zowe/zosApi.ts`: the calls of the z/OSMF SDKs,
  in the SDKs' own shape, down to z/OSMF's field names. For a `zosmf` profile
  that is the SDKs themselves, exactly as before. For an `rse` profile,
  `zowe/rse.ts` answers the same calls through the Zowe Explorer classes of
  IBM's RSE API plug-in, which already answer in z/OSMF's shapes, so no
  provider knows which way it came. Where RSE API cannot do what z/OSMF does,
  the comment in `rse.ts` says so. A text file written to USS is tagged with
  its code page. An allocation takes no volume or SMS classes, though LIKE
  still brings the model's. Members have no ISPF statistics. `tso` goes
  through RSE API's TSO service as typed, but RSE API has no console, so a
  console command from an `rse` pane asks for a `zosmf` profile instead of
  guessing one: a host name does not tell TEST from PROD.
- **JES is a file system.** Jobs are folders, spool DDs are files. That is why
  F3/F5/F8 mean the same thing there as everywhere else, without a separate
  command palette just for jobs.
- **The JES filter is a dialog, not a path.** Which jobs a JES pane shows comes
  down to owner, job name and queue, and writing that as
  `owner=IBMUSER;prefix=BK*;status=output` is a syntax to remember rather than a
  question to answer. `Ctrl+F` — or a click on the path bar, which is showing
  exactly those three things — asks for them as fields and hands the answer back
  to the provider, which is still the only side that knows how a JES path is
  spelled. The dialog opens on the *resolved* values, so the owner it shows is
  the one being listed even when the path never said one. The fields themselves
  are the provider's (`Listing.filter`), so the mechanism is not JES-specific:
  any world that is a filter rather than a path can declare one and get the same
  dialog. The four view tabs stay honest about the filter rather than beside it:
  `Mine` and `All` claim to be every job of an owner, so they clear the job name
  as well — a `Mine` that still hides everything but `RACF*` is not mine —
  while `Active` and `Output` only claim a queue and keep what is in force. And
  a tab is lit only when the pane is showing exactly what that tab points at, so
  a filter typed into Ctrl+F that none of the four describes lights up none of
  them instead of one that is not true.
- **Saved views are favourites with a name.** `Ctrl+D` saves where a pane is
  standing — LPAR, world and filter — under a name, and every saved view for the
  world and profile a pane is in turns up as a ★ tab beside the provider's own
  views, because they are the same kind of thing: a name and a place to stand.
  They live in `mc.favourites` rather than in the extension's own storage: this
  is the user saying "this is a view I want back", which belongs somewhere they
  can read, edit and share, next to `mc.panes.*`. The name is the identity, so
  saving over one replaces it, and the list is validated on the way in — it is
  an array people will edit by hand.
- **F7 asks for more than a name on MVS.** RECFM, LRECL and the space cannot be
  changed afterwards, so allocation has a real dialog with the four shapes it
  actually comes down to (FB 80, FBA 133, VB 255, load module) — and a LIKE
  field, because the answer is most often "like the dataset that already
  exists". Inside a PDS and on USS/local disk, F7 is still just a name prompt.
- **Dataset names are read as in TSO.** A name without apostrophes is relative to
  the user's own HLQ, so `TEST.JCL` becomes `IBMUSER.TEST.JCL`; `'SYS1.PARMLIB'`
  is used exactly as typed. This holds for both F7 and Shift+F6, and both dialogs
  therefore pre-fill with apostrophes — the field already carries a full
  qualifier, which the user should not get their own put on top of.
- **File system provider rather than temp files.** F3/F4 open `mc://LPAR1/BACKUP01`,
  so syntax colours, diff, search and `Ctrl+S` work as on a local file. The
  read-only views use schemes of their own — `mc-view` for F3 and `mc-ebcdic`
  for Shift+F3 — because VS Code can only set readonly per provider.
- **The codepage is picked, not typed, and is remembered.** `IBM-277` is only
  right in Denmark and Norway, so the F5 dialog offers the national EBCDIC pages
  by country and writes the choice back to `mc.transfer.codepage` — into
  whichever settings scope already defines it, so a workspace value is not
  silently shadowed by a global one. The offered set is `mc.transfer.codepages`
  for sites with a page of their own. It applies to every direction: F3/F4 read
  with it, and F5 uses it at both ends. Ctrl+S writes with the one the file was
  *opened* in, whatever the setting says by then — a file read in one codepage
  and written back in another is how national characters get lost. A USS file's
  own tag goes before the setting, and Ctrl+S leaves the tag as it was. The ISO
  8859 sets z/OSMF hands over as bytes are converted in
  [`src/core/charset.ts`](src/core/charset.ts).
- **Ctrl+S replaces the version you edited, and no other.** F4 keeps the
  host's ETag, and the save sends it as `If-Match`, so the host compares and
  writes in one step. If somebody else has saved in between, nothing is written
  until you choose *Overwrite*; *Compare* opens the two side by side. A server
  that sends no ETags gets a comparison of the content just before the write,
  which leaves a small gap.
- **A local text file is read for what it is.** Text goes to the host as UTF-8,
  but a file on a PC may be Windows-1252 or UTF-16. A byte order mark decides;
  without one, text that is not UTF-8 is taken to be Windows-1252, and the log
  says so. Another ANSI page, such as Windows-1250, cannot be told from it: save
  such a file as UTF-8 first. What is neither is refused before any of it is
  sent, because F6 deletes the original afterwards.
- **The panes reopen where you left them.** `mc.panes.*` says where a pane
  *starts*; after that the position that last listed successfully is what comes
  back, so the PDS or USS directory you were working in — which LPAR it was on,
  and the row the cursor was on — survives closing VS Code. Within a session
  every listing keeps its own cursor, so stepping into a PDS and back out lands
  on the member you came from rather than at the top. It is kept in the extension's own storage
  rather than written back into `mc.panes.*`, because it changes on every
  navigation and that settings file is often under git. The setting still wins
  whenever it has been edited since: the position is remembered together with
  the `mc.panes.*` value it was remembered against, so changing the setting is
  never silently ignored.
- **`Shift+F3` decodes the bytes here, not on the host.** F3 asks z/OSMF for a
  conversion, which only works for content the host agrees is text. A load
  module, a data set read in binary, or an EBCDIC file that was FTP'd down to
  the PC has no service left to convert it — so `Shift+F3` fetches the raw bytes
  and translates them locally, using IBM's own CDRA tables in
  [`src/core/ebcdic.ts`](src/core/ebcdic.ts). Records come out one per line:
  split on x'15' when the bytes carry one, otherwise on the data set's LRECL
  (`mc.view.ebcdicRecordLength` when there is none). The page is
  `mc.view.ebcdicCodepage`, falling back to the transfer codepage, and it is in
  the tab title — the same bytes are equally valid as IBM-037 and as IBM-277,
  so which one you chose is part of what you are looking at. Content that is
  already text is refused rather than decoded: ASCII read as EBCDIC comes out as
  pages of accented letters that look like a wrong codepage rather than like the
  wrong question, and a USS file tagged ISO8859-1 — z/OSMF's own `.properties`
  files are — has no EBCDIC in it at all.
- **`Alt+F3` decodes records the way `Shift+F3` decodes bytes.** It reads the
  data set unconverted and lays each record out by the copybook here, in
  [`src/core/recordDecode.ts`](src/core/recordDecode.ts) — z/OSMF has no
  conversion that knows a packed field from a character one. The bytes stay
  in the extension host and the tab asks for the rows it is about to show, so
  a million records are a million records of bytes and a screenful of decoded
  rows. Fixed-length records are read in binary and cut at the LRECL. A binary
  read of a variable-length data set would lose the length in front of each
  record, and with it where one ends, so those are read in z/OSMF's record
  mode (`X-IBM-Data-Type: record`, `record: true` in the Zowe SDK), which
  puts each record's length in front of it —
  [`src/core/records.ts`](src/core/records.ts) splits on that. RSE API has no
  such mode, and a VB data set on an `rse` profile is refused rather than
  guessed at. `npm run test:host` covers it when `MC_HOST_VB_PDS` names a VB
  library to write a member into.
- **`longLines: 'abort'` by default.** A 132-character line going into FB 80 is
  the classic way to ruin an upload. The user has to choose wrap or truncate
  deliberately.
- **`auto` uses the source extension.** F5 and F6 choose the transfer mode
  once per file, before applying a new name. Renaming a ZIP file to a name
  without an extension keeps the transfer binary.
- **The Zowe SDKs are bundled; the credential manager is not.** Left in
  `node_modules`, the SDKs drag in some 5,000 files. Imperative's dynamic
  `require()` calls — command handlers, plugins, custom credential managers —
  all belong to the CLI and are never reached through `ProfileInfo` and the REST
  client, so esbuild can take the rest. `@zowe/secrets-for-zowe-sdk` loads a
  native `.node` binary, so it stays `external` in `esbuild.mjs` and is the only
  runtime dependency; the SDKs themselves are devDependencies.

## Status

[GitHub Actions](https://github.com/SMoRG75/mc/actions/workflows/ci.yml)
runs the test suite on Linux and Windows. The transfer regression tests
use local files and a simulated z/OSMF service to check record lengths,
catalog name matches and what happens to the source file after a move.

Local disk, MVS, USS and JES are written against the Zowe v8 API and
tested against a real z/OSMF (IBM Z Xplore) with
`npm run test:host`, alongside the unit tests for the parts that can lose data
quietly: the EBCDIC tables, LRECL fitting, transfer-mode choice and error
parsing. Recall of migrated data sets, which Z Xplore cannot show for want of
DFSMShsm, has been tried by hand on a z/OS that has it, and works. RSE API
profiles pass the same `npm run test:host` against a simulated RSE API written
from IBM's swagger for RSE API 1.1.4, and have since been tried on a real
mainframe, where they work too.

The MQ world, new in 1.5, is tested against IBM MQ Advanced for Developers in WSL
(`scripts/mq/setup-wsl.sh`) with its own `npm run test:host` tests, message
groups and segments included, and has
not yet been used against a queue manager on z/OS, nor with real IMS or CICS
bridge traffic; it says as much the first time a pane opens on it.

Known limitations:

- A directory with many thousands of entries lists slowly on some systems:
  z/OSMF builds a listing one entry at a time, about 30 ms each on Z Xplore,
  and gives up after 30 seconds. A pane asks only for `mc.list.pageSize`
  entries; lower it, `cd` straight to where you are going, or in a library
  `l` to the member — `l PAYCPY` lists from it on, `l PAY*` only those.
  Use `F3` to view or `F4` to edit the selected member even when it falls
  beyond the first page of the original listing.
- Transfers run in parallel. Concurrent listings were shown to collide over
  the user's ISPF profile and are sent one at a time; concurrent reads do so
  rarely, once in some 200 on Z Xplore, and are tried again. So are writes
  that can be sent twice, which leaves out what is streamed as it is read — a
  copy into USS, and one into a data set that is binary or has *Long lines* on
  Wrap or Truncate — and `Ctrl+S` on a USS file. Those fail with a message that
  says why. `mc.transfer.concurrency` 1 makes it rarer still.
- **A user with no console authority at all has not been tried.** A command
  beyond the user's authority is answered by the console (`IEE345I`), and
  that is shown as it is. But how z/OSMF refuses someone who may not use its
  console service at all is known only from IBM's documentation. If
  `/D T` gives you a message that makes no sense, please
  [open an issue](https://github.com/SMoRG75/mc/issues) with what the pane
  said and the log at `mc.log.level` `debug`.
- **Members are listed whole over RSE API.** A pane asks z/OSMF for
  `mc.list.pageSize` members at a time, but asking RSE API for a page of
  them needs RSE API 1.1.6, so an `rse` pane gets a library's members all at
  once. If an `rse` profile does
  something a `zosmf` one on the same host does not, please open an issue
  with the log at `mc.log.level` `debug`.

1.1 did what 1.0 put off: TSO and console commands on the command line, and
moving files and folders with F6. 1.2 adds RSE API profiles beside the z/OSMF
ones, for everything but the console. 1.3 gives the command line a history,
makes `cd` read data set names as ISPF does, shapes a new data set for the
file copied into it, and never sends a refused password twice. 1.4 lays a
data set's records out by a COBOL copybook with `Alt+F3`, as File Manager
does, with templates to share. What changed is in the
[CHANGELOG](CHANGELOG.md); the designs of the two commands, and what was
measured on a host for them, are in [docs/tso-commands.md](docs/tso-commands.md)
and [docs/console-commands.md](docs/console-commands.md).

## Sponsor

If Mainframe Commander saves you time: [github.com/sponsors/SMoRG75](https://github.com/sponsors/SMoRG75).

## License

Copyright © 2026 ubi.dk - Søren Andersen. Released under EPL-2.0, like the rest of the Zowe ecosystem.

The extension bundles the Zowe SDKs (EPL-2.0) and their dependencies. Their
licenses, and where to get the Zowe source, are in `dist/THIRD-PARTY-NOTICES.txt`,
which every build regenerates and the `.vsix` includes.

## Disclaimer and Limitation of Liability

Mainframe Commander (MC) is provided "AS IS" and "AS AVAILABLE", without
warranties or conditions of any kind, whether express, implied or statutory, to
the fullest extent permitted by applicable law.

Although reasonable efforts are made to ensure the quality, reliability and
correctness of the software, no guarantee is given that Mainframe Commander is
free from defects, errors or unintended behaviour.

Use of Mainframe Commander is at your own risk.

Mainframe Commander interacts directly with local and remote systems and may
perform operations that permanently modify, overwrite, move or delete data.

To the fullest extent permitted by applicable law, the author, copyright holder,
publisher, developers and contributors shall not be held liable for any direct,
indirect, incidental, special, consequential or other damages arising out of or
in connection with the installation, use, misuse or inability to use Mainframe
Commander, including but not limited to:

- Loss, corruption, deletion or unintended modification of data.
- Incorrect, incomplete or interrupted file transfers.
- Errors related to character encoding, record formats, data conversion or truncation.
- Unintended execution of commands, jobs or system operations.
- Loss of availability, business interruption or system downtime.
- Loss of revenue, profits or business opportunities.
- Costs associated with data recovery, restoration or system repair.
- Failures caused by defects in Mainframe Commander, third-party components,
  external services or connected systems.

These limitations apply regardless of the legal basis of the claim, even if the
possibility of such damages has been communicated in advance.

### User Responsibilities

Users are responsible for:

- Maintaining adequate, verified and recoverable backups of important data.
- Verifying the selected environment, connection profile, source and destination
  before performing operations.
- Ensuring that appropriate permissions and security controls are in place.
- Testing the software in a non-production environment before using it with
  production or business-critical data.
- Verifying the integrity and correctness of data following transfers,
  conversions or modifications.
- Complying with applicable organisational policies, security requirements and
  change management procedures.

Nothing in this disclaimer excludes or limits any liability or statutory rights
that cannot lawfully be excluded or limited under applicable law.

This disclaimer supplements, and does not replace or modify, the terms of the
Eclipse Public License 2.0 (EPL-2.0) under which Mainframe Commander is
distributed.
