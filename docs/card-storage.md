# Card storage

Where a Lightweaver card keeps things, how big a project can be, and what a
bench run has to prove before firmware 1.4.0 ships.

## Two stores on one flash chip

The ESP32-S3 card has 16 MB of flash. Two parts of it hold the owner's data.

| Store | Size | What lives there |
| --- | --- | --- |
| NVS (key/value) | 20 KB partition, about 16 KB usable | Wi-Fi and the network a USB change replaced, the card name, the piece name, slot pointers (`kgSlot`, `cdSlot`, `prevSlot`), the wiring candidate state and ids, saved pattern controls, look tuning, the playlist record, the live-look record, the `cfgFileStore` marker |
| Built-in filesystem (LittleFS, partition label `spiffs`) | 3,538,944 bytes | the playable project (`/lw-config/slot0.json`, `/lw-config/slot1.json`), the complete editable project backups (`/lw-projects`), recordings (`/sequences`), LED position tables (`/positions`) |

Up to release 1.3.3 the playable project was an NVS blob as well. From 1.4.0 it
is a file, so the slot pointers and every small record stay in NVS and only the
project bytes move.

The card keeps the project in one of two slots. Slot 0 is the usual home; slot 1
holds a staged wiring change. Confirming a wiring change just points `kgSlot` at
the other slot, so it never needs room for a third copy.

## Limits

- **Project (playable config): 65,536 bytes** when the card keeps it as a file.
  The number is `configFileCapacityBytes` in
  `packages/lightweaver-contract/card-hardware.json`, generated into
  `LW_CARD_HARDWARE_CONFIG_FILE_CAPACITY_BYTES`. It is a round 64 KiB: far above
  any project Studio makes today, small enough that a save's few in-memory
  copies sit comfortably in the card's 8 MB PSRAM, and small enough that two
  slots and a temporary copy fit the filesystem reserve below.
- **3,968 bytes** (`configCapacityBytes`) stays the limit for cards on older
  firmware, for a card whose filesystem is not mounted and that has never saved
  a file, for each NVS record (playlist, saved pattern controls, look tuning,
  live look), and for a single native recipe.
- `limits.configStorageBytes` in `/api/status` and `/api/firmware-info` is the
  room a save has right now, never more. `limits.configStore` says which store
  a save would use: `file`, `nvs`, or `unavailable` (the project was saved as a
  file but the filesystem is not mounted; saves are refused).
  `capabilities.configFileStore` is `1` on firmware that has the file store.
- The room for a file save is the filesystem's free space, counted in whole
  4,096-byte blocks at 4,064 usable bytes each, minus 16 KiB held back for the
  directory and the rename. It is capped at 65,536.
- An `/api/config` or `/api/wiring/candidate` body over 65,536 bytes (65,550
  with the candidate envelope) is refused from its Content-Length with 413
  before anything is read. A body under that but over the room the card has is
  refused by the save with "config too large for card storage (N bytes, max
  M)", and nothing changes.

### The filesystem budget

The project repository's quota counts the whole filesystem, so the slot files
get their own reserve inside it:

| Use | Bytes |
| --- | --- |
| Recordings | 655,360 |
| LittleFS overhead | 65,536 |
| Project repository worst case (3 x 768 KiB + 64 KiB) | 2,424,832 |
| Config slot files (live + candidate + temp, block rounded, margin) | 262,144 |
| **Quota** (`LW_PROJECT_REPOSITORY_QUOTA_BYTES`) | **3,407,872** |
| Partition | 3,538,944 |

Static asserts in `LightweaverMediaStorePolicy.h` and `LightweaverStorage.cpp`
fail the build if any of these drift.

## How a save is written

1. The JSON is written to `/lw-config/slotN.tmp`, closed, re-opened and compared
   byte for byte.
2. The temp file is renamed over `slotN.json`. LittleFS replaces the old file in
   one step.
3. Only then are the slot's old NVS blob and legacy string removed.

A power cut before step 2 leaves the old project. A power cut between 2 and 3
leaves both, and the file (the newer one) wins. A reader never sees half of a
project.

## Moving from an older release

A card updated over Wi-Fi from 1.3.3 keeps playing its NVS project: when a slot
has no file, the card reads NVS exactly as before. The first save after the
update writes the file and removes the NVS copy. Nothing happens to the project
until the owner saves.

If the filesystem cannot be mounted on a card that has saved a file, the card
boots in safe mode with "project file store unavailable" instead of booting as
a blank card. On a normal boot the repository then formats a filesystem that
cannot be mounted, and the next save works again.

## Downgrade caveat (bench only)

Flashing an older firmware over USB and saving there writes the project to NVS
while the 1.4.0 file stays on the filesystem. Back on 1.4.0 the file wins, so
the card plays the older file. Wi-Fi updates refuse downgrades, so an owner
cannot reach this. On a bench card, save once more after returning to 1.4.0.

## Clear project and factory reset

Clear project removes the slot pointers and wiring markers first, then both
slot files and any temp copy, and keeps Wi-Fi, the card name and the piece
name. Factory reset removes the slot files before it erases NVS, so a reset
card can never come back with the old project. Both refuse, and change nothing,
if the project was saved as a file and the filesystem is not mounted.

## What the bench run must prove

On the physical test card, holding it for the session, with a full copy of its
project saved first:

1. **A large project saves and plays.** Save a project of about 60,000 bytes.
   `/api/status` shows `limits.configStore: "file"` and a
   `limits.configStorageBytes` near 65,536. Power-cycle: it plays the same
   project. A project over the reported room is refused with the "config too
   large" message and the old one keeps playing.
2. **A power cut mid-save loses nothing.** Pull power during a large save, a few
   times at different moments. Every boot plays either the old or the new
   project, whole.
3. **An update from 1.3.3 keeps the project.** With 1.3.3 and a saved project,
   update over Wi-Fi to 1.4.0. The same project plays and `/api/status` reports
   `configStore: "file"`. Save once: `/lw-config/slot0.json` now exists and the
   project still plays after a power cycle.
4. **Wiring changes still confirm and roll back.** Stage a wiring change, let
   it boot, confirm it: the new wiring stays after a power cycle. Stage another,
   let it boot, roll it back (and once, power-cycle during the trial): the
   previous wiring comes back.
5. **Factory reset clears the files.** Factory reset, then confirm the card
   boots blank and `/lw-config` holds no slot file. Clear project likewise
   boots blank and keeps Wi-Fi.
6. **Rename replaces an existing file.** Two saves in a row both succeed (the
   second replaces `slot0.json`), which is the arduino-esp32 rename behaviour
   the code relies on (marked BENCH-VERIFY in `LightweaverConfigFileStore.h`).

Restore the card's saved project afterwards.

## Code

- `firmware/lightweaver-controller/src/LightweaverConfigFileStore.h`: slot file
  read, write, removal and room; host test `tests/config-file-store.mjs`.
- `firmware/lightweaver-controller/src/LightweaverProjectStore.h`: the NVS blob
  layer, still used when there is no file; host test
  `tests/project-store-nvs-room.mjs`.
- `firmware/lightweaver-controller/src/LightweaverStorage.cpp`: slot choice,
  limits, clear project.
- `firmware/lightweaver-controller/src/LightweaverProjectRepository.cpp`: the
  only filesystem mounts (`lightweaverConfigFilesystem()` never formats).
