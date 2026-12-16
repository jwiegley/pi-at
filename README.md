# pi-at

`pi-at` is a [Pi](https://pi.dev) extension that sends a prompt after a delay, at the next occurrence of a clock time, or on a specified local calendar day.

```text
/at 4h check whether the nightly build passed
/at 4:35pm continue where you left off
/at 12pm tomorrow /goal-resume
/at Friday noon /skill:system-health
/at 2027-01-15 at noon review the release
```

The prompt is submitted as if you had typed it, once it is due and Pi is idle.

## Installation

Requires Node.js 22.19.0 or newer and Pi 1.3.0 or a later 1.x release. It is tested against Pi 1.3.0 and runs on the `jwiegley/pi` fork as well.

Install from a reviewed checkout:

```sh
pi install /absolute/path/to/pi-at
pi list
```

Run `/reload` or restart Pi afterward. To try it for one session instead, run `pi -e /absolute/path/to/pi-at`. Avoid loading both a Nix-managed copy and a local copy.

## Usage

| Command | Effect |
|---|---|
| `/at <time> <prompt>` | Send `<prompt>` at `<time>` |
| `/at` or `/at list` | List scheduled prompts with their ids and due times |
| `/at cancel <id>...` | Cancel prompts by id, written `3` or `#3` |
| `/at cancel all` | Cancel every scheduled prompt |

`/at` confirms each request with its id and resolved time, for example `Scheduled #1 for 4:35pm (in 3h 35m): continue where you left off`. While prompts are pending, the footer shows the next one: `◷ at 4:35pm +2`. Completion after `/at ` offers `list`, `today`, `tomorrow` and weekday names, plus `cancel` while prompts are pending; after `/at cancel ` it offers the pending ids.

### Times

A **delay** measures elapsed time from scheduling. A day (`1d`) is always 24 hours. Combine one or more `<number><unit>` parts:

| Unit | Spellings |
|---|---|
| seconds | `s`, `sec`, `secs`, `second`, `seconds` |
| minutes | `m`, `min`, `mins`, `minute`, `minutes` |
| hours | `h`, `hr`, `hrs`, `hour`, `hours` |
| days | `d`, `day`, `days` |

Parts may be combined and fractional: `90s`, `1h30m`, `1h 30m`, `1.5h`, `90 minutes`, `1 hour 30 minutes`, `2d`. A separate part continues the delay only in a smaller unit on the same line, so `/at 2h 3d printer status` waits two hours and `/at 30m 2 days ago the build broke` waits thirty minutes.

A **clock time** names the next occurrence of that time in Pi's local time zone; a time at or before the current instant means tomorrow. Accepted forms are `4:35pm`, `4:35 pm`, `4:35 p.m.`, `4pm`, `11:59:30pm`, `16:35`, `04:35`, `0:30`, `noon`, and `midnight`.

Two forms are rejected rather than guessed:

- `1:00` through `11:59` without `am` or `pm` reads differently on 12- and 24-hour clocks. Write `4:35pm`, `4:35am`, or a 24-hour time with a leading zero such as `04:35`.
- A bare number such as `5` needs a unit or `am`/`pm`.

### Calendar days

A day may precede or follow any clock time. When the day comes first, `at` is optional: `tomorrow at noon`, `tomorrow noon` and `12pm tomorrow` select the same instant. Day names are case-insensitive.

| Day | Example | Rule |
|---|---|---|
| **Today** | `/at 9am today review the build` | The time must still be in the future. At 9am or later this request fails. |
| **Tomorrow** | `/at tomorrow 9am /goal-resume continue with the tests` | Always the following local calendar day, even before 9am today. |
| **ISO date** | `/at 9am 2027-01-15 /goal-resume` | Use a valid Gregorian date in `YYYY-MM-DD` form. Invalid dates and elapsed instants are rejected. |
| **Weekday** | `/at Fri 4:30pm prepare the weekly summary` | Use a full English name or its first three letters. On Friday before 4:30pm this means today; at or after 4:30pm it means a week later. Use an ISO date rather than “next Friday” to specify a particular week. |

Pi uses its local time zone when the request is made and stores the resulting instant. Reloading or resuming the session does not reinterpret `tomorrow`. Calendar arithmetic preserves the requested wall time: from noon, `tomorrow noon` can be 23 or 25 hours away. Local JavaScript `Date` rules apply at a transition: a skipped time moves forward by the size of the gap (2:30am becomes 3:30am in a one-hour gap); a repeated time selects the earlier occurrence.

### Prompts

Everything after the time is the prompt, verbatim apart from surrounding whitespace, so multi-line prompts work. Prompt templates, skills (`/skill:name`), and extension commands, including `/at` itself, run as if typed when the prompt is sent.

Only the first line can contain scheduling tokens. A complete day token immediately after a bare clock qualifies that clock: `/at noon tomorrow review the build` sends “review the build” tomorrow. To send “tomorrow review the build” at the next noon, start the prompt on a new line:

```text
/at noon
tomorrow review the build
```

Punctuation matters: in `/at noon tomorrow's build`, the word `tomorrow's` belongs to the prompt. A delay never consumes a day name.

Registered commands use Pi's normal dispatch, permissions and error handling. They act on session state **at execution time**. For example, with the goal extension loaded, `/at 12pm tomorrow /goal-resume` resumes the paused goal focused then, not a goal captured when scheduling. Keep the command or skill available in that session. A nested command such as `/at tomorrow noon /at 30m check the build` starts the 30-minute delay when the inner `/at` runs.

Pi's built-in commands (`/compact`, `/new`, `/model`, and the rest) and `!` shell commands are refused when you schedule them. Pi runs those only from its editor; an extension can submit them only as plain text to the model.

## Delivery

- A due prompt waits until Pi is idle: it never interrupts or steers a running agent, and it waits out compaction. It is sent as soon as the current run settles.
- Prompts due together are dispatched in scheduling order, at most once each. An extension command may run without starting a model turn.
- Each prompt is announced with `Sending scheduled prompt #N` and then appears in the transcript as an ordinary user message; a scheduled command shows its own output.
- Timing follows the wall clock. The extension re-checks at least every 30 seconds, so a prompt that falls due while the machine sleeps is sent within 30 seconds of waking.

A prompt that does not go out is handed back rather than lost: its text goes into the editor, ahead of any draft, and a warning says why. That happens when:

- Pi rejects the prompt before starting its run, for example because no model is selected or a login expired. Pi reports its own error, and the prompt is not retried.
- You stop a run with Escape while prompts are waiting on it. As with Pi's own queued messages, those prompts are not sent once the run ends.
- The session was closed when the prompt fell due (see below).

In RPC mode the client's editor cannot be read, so instead of replacing a draft the warning carries the full text.

## Persistence

Every change to the pending prompts appends a snapshot to the session as a `pi-at/jobs` custom entry, which is never sent to the model. Prompts belong to the session rather than to a branch, so `/tree` navigation does not affect them (on upstream Pi, see [Compatibility](#compatibility)).

- **`/reload`** restores pending prompts. A prompt that fell due during the reload is sent once Pi is idle.
- **Quit, then resume** (`pi -c`, `/resume`) restores prompts that are still in the future. A prompt that fell due while the session was closed is not sent, since sending it unannounced could surprise; it is handed back instead.
- **`/new` or `/resume` into another session** leaves the current session's prompts with it; they do not follow you. Returning to the session restores them, handing back any that fell due meanwhile.
- **`/fork` and `/clone`** start the new session with no scheduled prompts, even though it copies the parent's history: each record names the session that wrote it, so a copy can neither revive a prompt cancelled later in the parent nor send one twice.
- **Print and JSON modes** exit before anything could fall due. There, `/at` reports an error and the extension leaves scheduled prompts untouched.

## Limitations

- Prompts are sent only while Pi is running with their session open; there is no background daemon.
- Pi writes a session file only once it holds a message, so prompts scheduled in a new, empty session survive `/reload` but not quitting Pi.
- Scheduled prompts are text only; images cannot be attached.
- An unexpected failure in the background, such as a full disk, stops the session's scheduled prompts with an error instead of taking Pi down; `/reload` restarts them.

## Compatibility

`pi-at` ships erasable TypeScript with no build step and no runtime dependencies; Pi supplies the `@earendil-works/pi-coding-agent` host peer. It restores prompts through the fork's indexed `getLatestCustomEntry` lookup when the host provides one. Upstream Pi has no such lookup, so there `pi-at` walks back along the active branch, at most ten thousand entries, rather than reading the whole history; after `/tree` navigation it restores what that branch last recorded.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run check
```

Development dependencies are exact-pinned. Tests drive the extension through a fake host and a fake clock that can simulate a sleeping machine, plus real Pi sessions on the faux provider; they make no network or paid model calls. The package test packs the release files, installs the tarball offline, and loads it through Pi's resource loader.

## Removal

```sh
pi remove /absolute/path/to/pi-at
```

Run `/reload` or restart Pi afterward. Without the extension, existing `pi-at/jobs` session entries are inert.
