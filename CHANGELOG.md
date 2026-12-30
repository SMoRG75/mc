# Changelog

## 1.5.4 — 2026-12-31

[Release notes](https://github.com/SMoRG75/mc/releases/tag/v1.5.4) ·
[Changes since 1.5.3](https://github.com/SMoRG75/mc/compare/v1.5.3...v1.5.4)

- **A copy whose source cannot be read no longer empties the target.** When the
  host refused to hand over a member or file during `F5` or `F6`, the copy
  failed as it should, but a file of that name in USS or MVS could already
  have been replaced with an empty one. Local files were not affected.
- **A collision over the ISPF profile is tried again.** When z/OSMF cannot open
  your ISPF profile because another request has it (`ISPT036`), mc waits and
  asks again, up to three times in 3.5 seconds. The message that comes if it
  still fails no longer says that the other request came from outside mc.
- **Copying a spool file over an old RSE API says why it cannot.** It takes RSE
  API 1.0.10 or later; with an older one the copy never finished.

## 1.5.3 — 2026-12-30

[Release notes](https://github.com/SMoRG75/mc/releases/tag/v1.5.3) ·
[Changes since 1.5.2](https://github.com/SMoRG75/mc/compare/v1.5.2...v1.5.3)

### Editors

- **USS files keep their code set.** `Ctrl+S` writes a file back in the code
  set it is tagged with, and leaves the tag as it was. It used to convert
  every text file to `mc.transfer.codepage` and tag it with that. Files tagged
  ISO 8859 now also open with their national characters. A character the code
  set does not have stops the save, with the line it is in.
- **Somebody else's changes are not overwritten unasked.** If a member, data
  set or USS file has changed on the host since you opened it, `Ctrl+S` saves
  nothing and offers *Compare* or *Overwrite*. It also asks when it no longer
  knows which version you started from, as after reloading the window with
  unsaved changes.
- **The code page stays the one the file was opened in**, also when `F5` has
  changed `mc.transfer.codepage` in the meantime.
- `F4` refuses a file whose bytes are not valid UTF-8 after conversion, since
  saving it would replace them.

### Transfers and deletes

- **Local text files need not be UTF-8.** `F5` and `F6` to MVS, USS and MQ
  recognize Windows-1252 ("ANSI") and UTF-16, and leave out a byte order mark.
  Text that is neither UTF-8 nor Windows-1252 is left out of the copy with a
  message, and `F6` keeps the original. Copies between local folders, and
  binary files, are still byte for byte.
- **Text copied to USS gets LF line ends on every platform.** On Linux and
  macOS, `F5` and `F6` sent the CR of a file with Windows line ends along.
- **`F8` deletes where it asked.** A pane that moved to another system while
  the question was open could have the delete sent there.
- **`F8` that fails halfway shows what is left.** The panes list again before
  the error is shown. Rows already deleted used to stay.
- **Copying many files to USS starts sooner.** The target directory is listed
  once per copy, not once per file. Copying into the root directory of a pane
  that has just been switched to USS works too; every file was refused there.
- **`mc.transfer.skipDialog` works.** With it on, `F5` copies at once with the
  `mc.transfer` settings. It had no effect before. `F6` still shows the
  dialog. Changes to the `mc.transfer` settings now apply without reopening
  the panel.

### JES

- **A slow job list is no longer started over.** The automatic refresh waits
  for a listing that is still running, so a queue that takes longer to list
  than `mc.jes.autoRefreshSeconds` is shown.
- **A cut-off job list says so.** z/OSMF returns at most 1000 jobs. A list that
  long is marked *truncated*; `Ctrl+F` narrows it down.

### MQ

- **Messages keep their place in a group.** `F4`, `F5` and `F6` between MQ
  panes keep GroupId, sequence number, offset and flags, which were lost.
- `F4` refuses a segment of a larger message, since the message could not be
  put together again if its length changed.

### Dependencies

- The Zowe SDK is updated to 8.46.
- `sanitize-html`, `domutils`, `js-yaml`, `minimatch` and `parse5` are updated
  to versions without known vulnerabilities. All but `parse5` come with the
  Zowe SDK.

## 1.5.2 — 2026-12-17

[Release notes](https://github.com/SMoRG75/mc/releases/tag/v1.5.2) ·
[Changes since 1.5.1](https://github.com/SMoRG75/mc/compare/v1.5.1...v1.5.2)

- **F5 and F6.** Choose *New data sets → Custom (sequential)* to set
  allocation attributes or use a sequential LIKE model when copying or
  moving files to MVS. Automatic allocation remains the default. Wrap,
  Truncate and Abort use the space available for text in each record.
  For example, VB with LRECL 1028 holds 1024 data bytes per record.
  Existing data sets and library members keep their record format.
- **MVS name conflicts.** A longer catalog entry such as `USER.OUT.OLD`
  no longer makes F5 or F6 treat `USER.OUT` as an existing data set and
  skip automatic allocation.
- **Transfer destination.** The dialog identifies the destination even
  when a remote pane uses the default profile. The debug log distinguishes
  an existing data set's record length from the 80-character fallback.

Compared with the v1.5.1 Git tag, this release also includes the changes
to search result rendering and credential fingerprints already in the
1.5.1 Marketplace package. The build now cleans production output before
packaging, and the CI workflow uses read-only repository permissions.

## 1.5.1 — 2026-12-13

[Release notes](https://github.com/SMoRG75/mc/releases/tag/v1.5.1) ·
[Changes since 1.5.0](https://github.com/SMoRG75/mc/compare/v1.5.0...v1.5.1)

### Transfers and renames

- **Copying or moving onto the source.** `F5` and `F6` now skip a file
  when the destination resolves to the same file, even through a relative
  path or two different data set filters on the same profile.
- **Move cleanup.** `F6` removes local and USS directories only if they
  are still empty when the delete runs. A file arriving during cleanup
  stays in place. **Source PDS libraries are kept** after their members
  move because the host cannot enforce that check for a library.
- **Local renames.** `Shift+F6` now includes the extension in the proposed
  filename and asks before replacing an existing file.
- **Automatic transfer mode.** `F5` and `F6` choose text or binary once
  per source file. Moving `backup.zip` to `backup` in Auto mode keeps the
  transfer binary even though the destination has no extension.

### Editors

- **IBM MQ properties.** `F4` identifies a message by both `MsgId` and
  `CorrelId`. If the message disappears or another message has the same
  pair, `Ctrl+S` stops without replacing a different message.
- **Located data sets and members.** After a command such as `l CPY2500`,
  `F3` and `F4` look up the selected entry by its exact ID. Entries beyond
  the first page no longer produce a spurious `FileNotFound` error.

## 1.5.0 — 2026-12-11

A fifth world: IBM MQ. `Alt+5` puts a pane on a queue manager, with its
queues as folders and their messages as files — browsed, so looking takes
nothing off a queue — and the F-keys put, copy, move and delete messages as
they do files. The MQ world is new and has been tried far more against a test
queue manager than against real ones, so the first time a pane opens on it,
mc says so.

- **Queues and their messages.** A queue manager is a Zowe profile of type
  `mqi` — host, port, queue manager, channel, and the user and password in
  the credential store, TLS if the channel needs it. Its queues are listed
  with their type, depth, maximum and open handles; `SYSTEM.*` and programs'
  temporary reply queues stay hidden until `Ctrl+F` asks for them. `Enter` on
  a queue lists its messages by browsing them: when each was put and by whom,
  its format, its length and the start of its data. `F3` shows a message's
  MQMD and its body, as text where the MQMD says `MQSTR` in a CCSID mc can
  read and in hex otherwise; `Shift+F3` shows it as EBCDIC, and `F3` on a
  queue its attributes.
- **MQ support is installed by those who use it.** mc talks MQI through IBM's
  `ibmmq` package and IBM's MQ client, and ships neither. *Mainframe
  Commander: Install MQ Support*, in the Command Palette, installs both with
  npm in `~/.mainframe-commander/mq` (or where `mc.mq.modulePath` says): IBM's
  free Redistributable Client comes with ibmmq on Windows and Linux x64. It
  needs Node.js; an MQ pane that finds MQ support missing offers the command,
  and the README has the steps by hand.
- **Put, copy, move and delete.** `F5` puts files onto an open queue — text
  as `MQSTR` in UTF-8, other files with no format — and copies messages to
  disk byte for byte. Between two MQ panes, even on different queue managers,
  a message keeps its format, CCSID, encoding, persistence, priority, expiry,
  CorrelId and reply-to. `F6` moves: a copy, then the original got off. `F8`
  gets the marked messages off their queue. mc defines, deletes and empties
  no queues itself.
- **The headers in front of a body, read for what they are.** A dead-letter
  header (MQDLH) with why the message died, spelled out, and where it was
  going; an MQRFH2 with its folders as properties; a transmission header
  (MQXQH) with where the message is going and the MQMD it was put with; an
  IMS bridge header (MQIIH) and a CICS bridge header (MQCIH) with what the
  bridge is to run and, in a reply, how it went. The Format column shows the
  chain, `DLH › RFH2 › MQSTR`, and the Data column leads with what matters:
  `UNKNOWN_OBJECT_NAME → APP.ORDERS` on a dead-letter queue, `→ APP.ORDERS
  at QM2` on a transmission queue, `APPLICATION_ABEND ASRA` for a CICS reply
  that went wrong. ASCII or EBCDIC, either byte order.
- **Dead letters and stuck messages go back as they were.** A dead letter
  copied or moved onto a queue goes on without its dead-letter header, as a
  dead-letter handler retries one. A message copied off a transmission queue
  onto an ordinary one goes without its transmission header and with its own
  MQMD — how messages held behind a channel that is down are delivered by
  hand; onto a transmission queue it keeps the header, and one without a
  header is refused there. A file that starts with an MQ header, as a
  message saved with `F5` does, is put back with that header's format.
- **`F4` edits a message's properties**, one to a line as name, type and
  value. MQ cannot change a message where it is, so `Ctrl+S` gets it off the
  queue and puts it back with the new properties in one unit of work: if the
  put fails, the message stays as it was. It keeps its MsgId, CorrelId and
  body. A property put in front of an IMS or CICS bridge header goes in front
  of it, never between it and the data the bridge reads.
- **JSON, XML and PCF laid out in `F3`.** A JSON or XML body is shown one
  member or element to a line, by what its RFH2 says it is or by its first
  character, numbers and keys exactly as written. A PCF message — the events
  a queue manager puts on its `SYSTEM.ADMIN.*.EVENT` queues, its statistics
  and accounting, its command server's replies — is shown one parameter to a
  line by IBM's names, a value that is one of MQ's constants by its name:
  `MQIA_Q_TYPE  MQQT_LOCAL (1)`; in the Data column, `Q_FULL: APP.ORDERS` or
  `COMMAND_MQSC: DELETE_Q APP.OLD by mqm`. `mc.mq.formatBodies: false` shows
  every body as it came.
- **Put times in your own time zone.** The queue manager writes them in UTC;
  the Put column and `F3` show them in this machine's zone, named — `Put
  (CET)` — and a message from the other half of the year says its own,
  `CEST`. `mc.mq.timeZone` sets `UTC` or any other zone by its IANA name.
- **A test queue manager to try it on.** `scripts/mq/setup-wsl.sh` installs
  IBM MQ Advanced for Developers in WSL with a queue manager, queues, a
  channel, a transmission queue and a remote queue, and
  `scripts/mq/put-samples.mjs` puts one message of each kind the pane shows
  differently.

## 1.4.1 — 2026-12-08

- **`l` finds a member in a library of thousands, as `L` does in ISPF.** A
  pane lists `mc.list.pageSize` members at a time, so one far down a big
  library could not be reached. `l PAYCPY` on the command line lists the
  library from that member on, with the cursor on it; `l PAY*` lists only the
  members that match; `l` on its own lists everything again. z/OSMF does the
  work, so it is as quick in a library of twenty thousand members as in one of
  twenty. In a list of data sets, `l PAY` starts at the name under the
  filter's qualifiers — `IBMUSER.PAY` under `IBMUSER.*`. `F2` keeps what `l`
  narrowed the list to; moving anywhere else drops it. RSE API can start a
  member list part-way only from 1.1.6, so on an `rse` profile the whole list
  is fetched, as before, and cut at the member.
- The heading of the `Alt+F3` view no longer lets the records show through
  when they are scrolled under it. Many themes give section headers a
  see-through colour, and the record numbers and the single-record field
  table were drawn in it too.

## 1.4.0 — 2026-12-06

File Manager's record view in a tab of mc: `Alt+F3` lays a data set's records
out by a COBOL copybook, with templates to choose fields and filter records,
a layout for each kind of record, and templates a team can share as
copybooks in its own library.

- **Records through a copybook, as in File Manager.** `Alt+F3` on a data set
  lays its records out by a COBOL copybook: a record a row and a field a
  column, with the field's type and place under its name. `Enter` shows one
  record alone, a field a line with its groups around it; `←` and `→` go to
  the previous and next record. The copybook is the file the cursor is on in
  the other pane — a member of the copy library, or a `.cpy` on disk — and it
  is remembered for the data set, so the next `Alt+F3` needs nothing there; a
  generation of a GDG is remembered for the whole group. PICTURE, USAGE
  (DISPLAY, COMP, COMP-3, COMP-5, COMP-1, COMP-2), OCCURS with DEPENDING ON,
  REDEFINES, SIGN and SYNC are understood, and a copybook with several
  01-levels offers each as a layout. A field whose bytes are not what its
  picture says — spaces in a packed field — is shown in red as its hex.
  Variable-length data sets are read in z/OSMF's record mode, so each record
  keeps its length: a `Len` column shows it, a text field a short record ends
  inside shows what there is of it, and the bar says how many records are
  shorter or longer than the layout — usually the header and trailer another
  01 is for. RSE API has no record mode, so a VB data set on an `rse` profile
  is refused and says why. A file on disk sent down with FTP's `SITE RDW` is
  split on its record descriptor words; any other file is cut at the
  copybook's length. The records are decoded in `mc.view.ebcdicCodepage`, as
  `Shift+F3` does.
- **Templates in the copybook view, as in File Manager.** Above the table,
  **Fields** (or `F`) chooses which fields to show — in the table and in the
  one-record view — and **Filter** (or `/`) which records:
  `CUST-STATUS = 'A' AND CUST-BALANCE > 1000`. Comparisons are `=` `<>` `>`
  `<` `>=` `<=` and `CONTAINS` (or `EQ` `NE` `GT` `LT` `GE` `LE` `CO`), joined
  with `AND`, `OR`, `NOT` and brackets. A number compares as a number, digit
  for digit however long the packed field; text in quotes as text, trailing
  blanks ignored. A field in a table named without subscripts matches when any
  occurrence does; `SALES(3)` is that one. A field shown in red never matches.
  The bar counts the records let through, and each keeps its own record number.
  **Save…** keeps the fields and the filter under a name, for every data set
  viewed through that copybook; the template list puts one back, marks it
  `(changed)` once it no longer matches, and `Alt+F3` opens a data set on the
  template it last had. A template made before the copybook changed is applied
  as far as it still fits, and the bar says what did not.
- **Each record in its own layout, as File Manager's record identification.**
  In a copybook with several 01-levels, **Identify…** next to the layout says
  which records are that layout's, in the filter's language:
  `REC-TYPE = 'H'`. Each record is the first layout it matches; a layout left
  without takes the records no other claims — the one their length fits, if
  several are left. The layout list then counts each layout's records, the
  table shows only the chosen layout's, and a record no layout claims is
  counted in the bar rather than shown through the wrong one. Fields and filter
  are now kept for each layout, so going from the detail records to the
  trailer and back loses neither, and a template keeps all of it. Templates
  saved before this are read as they were.
- **Templates to share.** **Export…** writes the copybook with the template in
  front of it as comment lines — `*MC-TEMPLATE`, `*MC-LAYOUT`, `*MC-FILTER`
  and so on, a `*` in column 7 and nothing past column 72 — so the file is
  still the copybook to the compiler, and fits a member of an FB 80 library.
  Copy it there with `F5`, and anyone's `Alt+F3` with the cursor on it lays a
  data set out with the template applied, listed as `(from the file)`. A file
  changed since is picked up the next time `Alt+F3` reads it. As in File
  Manager, the template is a data set the team reads, rather than something
  kept in each person's VS Code.
- cross-spawn is at 7.1.2 and minimatch at 11.0.10, out of reach of a
  command-injection advisory on Windows and a quadratic-time pattern advisory;
  both come in with the bundled Zowe SDK.

### Known limitations

- A VB data set on an `rse` profile cannot be laid out: RSE API has no record
  mode, and a binary read loses where each record ends. FB data sets work on
  both kinds of profile.
- Copybooks are COBOL. PL/I and assembler record descriptions are not read.
- **Export…** saves on the PC; `F5` takes the file on to a library.

## 1.3.0 — 2026-11-26

Smaller things that make the day go easier: a command line that remembers,
`cd` that reads a data set name the way ISPF does, and copies to MVS that
fit the file. Besides that, a password the host has refused is never sent
again, so an expired one cannot get the user revoked.

- **The command line remembers.** Commands are kept between sessions, each
  once, where it was last used: `↑` and `↓` go back and forth through them as
  in a shell, and `history` lists them newest first, to put one on the
  command line to run or change. `history clear` forgets them. How many are
  kept is `mc.commandLine.historySize`, 25 to begin with; 0 keeps none.
- **`cd` in a DS pane reads names as ISPF would.** A PDS lists its members,
  `DSN(MEMBER)` opens the PDS on that member, a level such as `IBMUSER.TEST`
  that is no data set lists `IBMUSER.TEST.*` — a name with nothing at it or
  under it is refused, and the pane stays put — and a sequential or migrated
  data set is shown in its level with the cursor on it. `..` goes up and
  TSO's apostrophes are dropped. Before, everything without a wildcard was
  listed as a PDS, and `..` and `'NAME'` went to z/OSMF as data set names.
  A filter of wildcards only, like `*`, is refused with a message that says
  why, rather than one about migrated data sets.
- **A file copied to a new data set gets one shaped for it.** F5 or F6 of
  a file from local disk to a data set that is not there yet reads its lines
  first. When they all fit in 80 it is allocated as sequential FB 80; when
  one does not, the F7 dialog opens with VB and a record length for the
  longest line, to take or change — Cancel leaves that file out. Before, the
  data set was left to z/OSMF's defaults, and long lines did not fit.
- **A file is not written over a library.** Copying a file to the name of a
  PDS or PDS/E failed in z/OS with "EDC5047I An invalid file name"; it now
  says that the target is a library and that a file goes into one as a
  member.
- **Text going into a VB data set is fitted to what a record holds**, four
  bytes less than the LRECL, where it was fitted to the LRECL itself.
- **A refused password is not sent again.** The first 401 from z/OSMF or
  RSE API stops every pane, transfer and command on that profile from
  trying the same credentials, where a listing used to try twice and each
  pane on its own — every attempt a failed logon, and enough of them revoke
  the user. The message says to set a new password, put it in the profile
  with `zowe config secure` and press F2; the new one is picked up then,
  where before mc kept the old one until the window was reloaded.
- Built on Zowe SDK 8.43.0. The repository has a security policy
  (`SECURITY.md`) and a user's guide at
  [smorg75.github.io/mc/user-guide.html](https://smorg75.github.io/mc/user-guide.html).

### Known limitations

- Only a file from local disk is measured for a new data set. A folder still
  becomes an FB 80 PDS/E, since one long line should not make a library of
  JCL variable; a file from USS is not read twice to find out.

## 1.2.0 — 2026-11-10

A second way in: RSE API profiles beside the z/OSMF ones, for DS, USS, JES
and TSO. Besides that, a neon theme and Ctrl+L to the command line.

- **RSE API profiles.** An `rse` Zowe profile now sits beside the `zosmf`
  ones in the DS, USS and JES panes' profile selector, and everything those
  panes do goes through IBM's RSE API: listing, F3, saving, copying and
  moving both ways, F7, F8, renaming, recall, submitting and purging. It
  needs IBM's RSE API plug-in for Zowe CLI
  (`zowe plugins install @ibm/rse-api-for-zowe-cli`), which mc uses where
  Zowe CLI installed it and does not ship. Where RSE API differs: a text file
  written to USS is tagged with its code page, an allocation takes no volume
  or SMS classes (LIKE still brings the model's), and members have no ISPF
  statistics. `tso` goes through RSE API too; console commands need a
  zosmf profile, as RSE API has no console, and say so.
- **A neon theme**, `mc.theme: "neon"`: a dark panel with glowing accents —
  the panes as cards with the active one lit, the path bar as an LED readout,
  folders in cyan, each F-key in a colour of its own and the transfer bar in
  LED segments. *Mainframe Commander: Switch Theme* flips between it and the
  standard look, which still takes its colours from the VS Code theme. Either
  takes effect at once in an open panel.
- **Ctrl+L goes to the command line**, as to a browser's address bar. Esc
  gives the keyboard back to the pane, as before.
- A pane whose listing fails in another world or on another profile now
  shows that world's header, so the profile selector can take it off a
  profile that does not work.

### Known limitations

- RSE API has been tried against a simulated host only, written from IBM's
  swagger for RSE API 1.1.4; no real RSE API host was within reach. Members
  are listed whole over RSE, since asking for a page of them needs RSE API
  1.1.6.

## 1.1.0 — 2026-10-24

Everything 1.0 put off until "around 1.2": TSO and console commands on the
command line, and moving folders — which turned out to need moving at all,
since no key had ever sent a move.

- **F6 moves to the other pane, Shift+F6 renames in place**, as in Total
  Commander. Until now F6 renamed, and nothing moved. A move takes the F5
  dialog — always shown, since it deletes — and is the same copy, with each
  file deleted once it has landed. Folders go last, once every transfer has
  run, and only those left empty: a file skipped at a conflict, left out or
  failed keeps its folder and the folders around it where they were, and a
  warning that stays until dismissed names them, with Show Log for the
  particulars. Job output is not moved — JES deletes whole jobs, never a
  spool file — so F5 it and F8 the job.
- **`tso <command>`** on the command line runs one TSO command through
  z/OSMF's stateless TSO service (z/OS 2.4 and later) on the active pane's
  host, or the other pane's from the local disk. The answer goes to an Output
  channel, *Mainframe Commander: TSO*, echoed with the profile it went to.
  Measured on Z Xplore not to collide with the file services over the ISPF
  profile; see [docs/tso-commands.md](docs/tso-commands.md). A command that
  stops to ask for something is said to have done so, as mc cannot answer.
- **`/<command>`**, as in SDSF, or `console <command>`, runs an operator
  command through z/OSMF's console service, answered in *Mainframe Commander:
  Console* as the messages come in. Nothing asks first: the console authority
  decides. A path typed without `cd`, like `/u/tester`, is refused rather
  than sent. See [docs/console-commands.md](docs/console-commands.md).
- F3 shows members, data sets, USS files and spool files that contain
  low-values — a CICS `CEEMSG`, or one copied into a PDS — with control
  characters as dots, as ISPF browse does. VS Code refused them as binary.
  Enter and F4 on a data set or file with low-values refuse with a message
  naming F3 and Shift+F3, as Ctrl+S would write the dots back. F5 copies the
  bytes as they are.
- Recall of migrated data sets, untested against DFSMShsm in 1.0.0, has been
  tried by hand on a z/OS that has it, and works.

### Known limitations

- How z/OSMF refuses a user with no console authority at all has not been
  tried. A command beyond the user's authority is answered by the console
  (`IEE345I`) and shown as it is.

## 1.0.0 — 2026-09-30

The first release with everything 0.9.0 listed under *Not yet* that belongs in
1.0: streaming transfers, recursive copying, `Alt+F7` search, recall of
migrated data sets, and tests of the providers against a real host. What
changed on the way is in the 0.10.0 – 0.13.1 entries below. New in this
release itself:

- A link to GitHub Sponsors on the extension's page — a Sponsor button in its
  header, and a line in the details.
- The ubi.dk logo at the foot of the left column in the F1 shortcuts.
- F1 on a short window scrolls instead of pushing sections into a column off
  to the right, where they could only be reached with a sideways scrollbar.

### Known limitations

- Recall has not been tried against a real DFSMShsm. IBM Z Xplore, where the
  host tests run, has none for its users, so the recall is tested against a
  fake z/OSMF only.
- Very large directories list slowly on some systems, since z/OSMF builds a
  listing one entry at a time and gives up after 30 seconds; a pane asks for
  no more than `mc.list.pageSize` entries.
- Concurrent writes to the host have not been measured for collisions over the
  user's ISPF profile, the way concurrent listings were.

### Later

- TSO and console commands on the command line, and moving folders — planned
  for around 1.2.

## 0.13.1 — 2026-09-28

- `F7` without the dialog — the command line — allocates in tracks, as the
  dialog does. Left without a unit, the SDK asked for cylinders, which some
  installations' SMS refuses outright: on IBM Z Xplore even one cylinder is
  turned down, while the same data set in tracks goes through.
- Copying a PDS that was allocated in cylinders to a system that refuses them
  allocates the same space in tracks instead, and says so in the log.
- Cylinders chosen in the F7 dialog are left as chosen, but when SMS refuses
  them the message says so and suggests tracks, instead of SMS's own advice
  about storage classes nobody gave.

## 0.13.0 — 2026-09-28

- Migrated data sets can be recalled from the pane. Enter, F3 or F4 on one
  asks whether to recall it; `recall <name>` (or `hrecall`) on the command line
  does it without asking. The recall is queued at DFSMShsm rather than waited
  on at z/OSMF — a recall from tape can take many minutes, and a waiting
  request would hold up every listing behind it — and a notification waits
  for it instead, which can be dismissed. Once it is back, the panes showing
  it are refreshed and it opens, if the pane is still where it was.
- F5 leaves migrated data sets out, with the reason, rather than starting a
  recall for each one; F10 refuses one the same way.
- Stopping a read after its response had ended — which is what Alt+F7 does
  when it finds the text in a small member, since z/OSMF answers gzipped and
  the hit arrives only once inflated — destroyed a keep-alive socket nobody
  was listening to, and threw an uncaught error in the extension host.
- `npm run test:host` runs the providers against a real z/OSMF: MVS, USS and
  JES. Text and binary round trips, a check that æøå really are IBM-277 on the
  host, streaming both ways, LRECL fitting, rename and delete, folders made
  and reused, page-sized listings, concurrent listings, Alt+F7, F5 of a whole
  tree there and back, and reading spool. It found the socket error above.

## 0.12.0 — 2026-09-28

- `Alt+F7` finds files below where the pane is standing, in any of the four
  worlds: by name, with `*` and `?` and several patterns at once
  (`*.jcl;*.cbl`), and by text inside them — in what F3 would show, converted
  from the codepage, so æøå is found in a member. It goes down through
  folders, libraries and jobs, so a search from a data set filter looks in
  every member, and one from JES in every spool file. Hits appear as they are
  found, with the line the text is on; Enter shows the hit in the pane.
- A file is read only as far as the first line with the text on it. Migrated
  data sets are left unread, since reading one starts a recall, and so are the
  binary names in `mc.transfer.binaryExtensions`; the dialog says how many.
- Listings and the other z/OSMF file requests that are not transfers go one at
  a time per user. With two at once z/OSMF starts a second TSO address space,
  which finds the user's ISPF profile held by the first and stops at `ISPT036
  Table in use` — "received TSO Prompt when expecting
  TSO_SERVLET_DISPATCHER_READY". Opening the panel lists both panes at once,
  which was enough. Reproduced with Zowe CLI alone on IBM's Z Xplore: four
  listings at once failed 3 times in 12, one after another never. Reading and
  writing content was measured not to collide, so transfers stay parallel.
- When `ISPT036` does come — from another client using z/OSMF as the same user
  at that moment — the message says what it is.
- Opening the panel no longer builds two sessions for one profile.

## 0.11.1 — 2026-09-28

- A pane asks z/OSMF for no more entries than it shows (`mc.list.pageSize`),
  where it used to ask for all of them and drop the rest. z/OSMF builds a
  listing one entry at a time in the user's TSO address space and gives up
  after 30 seconds: on IBM's Z Xplore that is about 30 ms an entry, so `/z`,
  which holds every user's home directory, timed out every time. It now lists
  the first page, marked as cut off. A copy of a folder still lists all of it.
- A cut-off data set or member list says `1000+`, not the one extra entry that
  was only fetched to find out there were more.
- A TSO timeout is explained as what it usually is — more than z/OSMF could do
  in 30 seconds — before the stuck address space it can also be.
- The log takes out anything that looks like a credential, whatever wrote it,
  and a failed operation's z/OSMF detail is written once rather than twice.

## 0.11.0 — 2026-09-28

- `F5` copies folders. A directory, a PDS or a job is copied with everything
  in it, empty folders included: to another LPAR, between USS and local disk,
  or from a folder of files into a new PDS. A PDS is allocated like the
  original — organisation, record format, length, block size and space — and a
  directory going to MVS becomes an FB 80 PDS/E, sized for its files, named the
  way TSO reads an unquoted name. A job becomes a folder of its spool files.
- Copying into a folder that is already there merges into it, and the
  overwrite question offers *Overwrite All* and *Skip All* when more than one
  thing is being copied.
- What a copy has to leave out is listed with the reason, and the rest still
  goes: a folder that would go inside a PDS, a load library, two files that
  would become the same member (`a.jcl` and `a.txt` are both `A`).
- A file can no longer be copied onto itself. With both panes in the same
  place, *Overwrite* would have read and rewritten the same file at once.
- Spool files are named with their spool id, `JOB01234.004.SYSPRINT.txt`: the
  DD name alone repeats in every step, and copying several spool files of one
  job made them overwrite each other.
- The copy dialog says what it is about to copy — `2 folders and 5 files`.
- A pane showing where a copy is going re-lists a few times a second at most,
  not once per finished file.
- A log of its own in the Output panel, *Mainframe Commander* (also *Mainframe
  Commander: Show Log*). `mc.log.level` decides how much goes in: errors with
  their full z/OSMF detail by default, each transfer and which host each
  profile connects to at `info`, and at `debug` every pane operation and every
  z/OSMF request with its status and time. Headers are never written, so
  neither are passwords or tokens.
- When z/OSMF's TSO address space for the user is stuck at a prompt or not
  answering, the message says so — naming the address space, so an operator
  can cancel it — instead of repeating z/OSMF's `TSO_SERVLET_DISPATCHER_READY`
  or `TsoServerConnection` text. It shows up in any world, USS included,
  because z/OSMF runs all its file services there.

## 0.10.0 — 2026-09-28

- Transfers stream. `F5` and `F6` no longer read the whole source into memory
  before writing it: the bytes go from one side to the other through a stream,
  paced so that neither a slow host nor a slow disk makes the other end buffer
  the rest. Spool files are streamed too.
- Cancelling a running transfer stops it, rather than letting it finish and
  then calling it cancelled. A download whose connection breaks off now fails
  instead of waiting for ever.
- A copy to local disk is written under a temporary name and renamed at the
  end, so a transfer that fails leaves the old file, or none, instead of half
  of one.
- Text into a data set with *Long lines: Abort* is checked in full, spooled
  through a temporary file, before anything is sent — the transfer is still
  refused before the host is touched.
- The status bar shows how much has been moved, which is the only measure there
  is for members and spool files, whose size column counts records.
- An empty text file written to a data set becomes an empty member, not one
  with a single blank record.
- Spool files copied to local disk on Windows now get CRLF line endings, like
  data sets and USS files already did.
- Dropdowns in the dialogs are drawn like the text fields next to them — same
  height, border and width, in the theme's dropdown colours — instead of by
  the operating system.
- The bundled Zowe SDKs are updated to 8.38.0.

## 0.9.0 — 2026-09-20

First release. Feature-complete for day-to-day work on the four worlds, but
short of 1.0 on the points listed under *Not yet* below.

- Dual-pane, Total Commander-style file manager for z/OS in a VS Code panel,
  connecting through the existing Zowe `zowe.config.json`.
- Four worlds per pane — local disk, MVS data sets, USS and JES — switched with
  `Alt+1` … `Alt+4`.
- F-key bar: view (`F3`), raw EBCDIC view (`Shift+F3`), edit (`F4`), copy
  between panes and LPARs (`F5`), rename (`F6`), create member, folder or data
  set (`F7`), delete (`F8`), submit JCL (`F9`) and compare (`F10`). `F1` lists
  every shortcut.
- Transfers with text/binary mode, a codepage picker that remembers the choice,
  and a safe default for lines longer than the target LRECL.
- JES jobs shown as folders and spool DDs as files, with an owner/job name
  filter (`Ctrl+F`) and auto-refresh.
- Saved views (`Ctrl+D`), quick filter, column sorting, and panes that reopen
  where they were left.

### Not yet

- Streaming for large transfers — a copy reads and writes the whole buffer, so
  a very large data set or file is held in memory end to end. *(Done since.)*
- Recursive copying of directories and PDSes. `F5` on a folder is refused
  rather than attempted.
- `Alt+F7` search, TSO and console commands on the command line.
- Recall of migrated data sets. They are listed and marked, and opening one
  names the `HRECALL` to run, but the extension will not issue it for you.
- Tests against a real host. The parts that can lose data quietly — the
  EBCDIC tables, LRECL fitting, transfer-mode choice and error parsing —
  are covered by unit tests, but the four providers are not: they need an
  LPAR to talk to.
