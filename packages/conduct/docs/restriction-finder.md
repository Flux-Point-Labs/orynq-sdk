# Finding restrictions where agents write them

**The built-in finder misses about four in ten restrictions in messages and commands, and two thirds in diffs.** A `clear` report means that no unsourced restriction was found. It never means that there is none.

Agents rarely declare a restriction. They write a cap into a script, a waiting step into a hand-off or an approval into a message, and other agents obey it. `RestrictionCheck` looks for such text in outgoing messages, in shell commands and in the added lines of a diff, and hands each finding to the [restriction policy](restrictions.md). The policy alone decides whether a finding binds.

The finder also reports some harmless text. Read the [measured rates](#measured-rates) before relying on it.

## Wire it into a host

```ts
import { findingTraceSink, RestrictionCheck } from "@fluxpointstudios/orynq-sdk-conduct/finder";

const check = new RestrictionCheck({
  policy,   // Your RestrictionGuard.
  rulings,  // The reader that guard uses.
  onEvent: findingTraceSink(audit, auditSpan.id),
});

const context = { subject: { action: "message", target: "publisher", lane: "reports" }, authorDid: agentDid };
await check.command(shell, context); // Before the host runs it.
await check.diff(unifiedDiff, context); // Before the change lands.

// Before the host sends it to another agent. A failing finder, policy or sink rejects the call.
// While the check only reports, record the failure as "not checked" and send the message anyway.
await check.message(text, context).catch(error => log.error("message not checked", error));
```

Take the diff of what lands, with exactly these options:

```sh
git --no-replace-objects diff -U1000000 --no-renames --no-relative --ignore-submodules=none --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ <base> <commit>
```

| What lands | `<base>` | `<commit>` |
| --- | --- | --- |
| Commits on top of main | ID of main | ID of the last of them |
| A merge | ID of main | ID of the merge result, such as the tree that `git --no-replace-objects merge-tree --write-tree <main> <branch>` prints for two full IDs |
| The work tree itself | ID of main | Leave it out. Run `git add -N .` at the top of the repository first, or new files stay out. Stop if this command fails. Files that git ignores, or that are marked `assume-unchanged` or `skip-worktree`, always do. Text between `$Id:` and `$` in a file with the attribute `ident` stays out too. |

**Name both versions by their full ID**, such as `git rev-parse refs/heads/main` prints for the main branch, or `git rev-parse refs/remotes/origin/main` for the one of a remote. Git prefers a tag to a branch of the same name. After someone pushes a tag named `main`, `git diff main <commit>` can show nothing at all.

**Name the commit whenever a commit lands.** Without it git reads the work tree, which can differ: an agent can commit a wait and then set the file back.

**Check the merge result, right before it lands.** After an approval, main can change another part of the same file. The branch still shows the approved version, but the merge makes one that nobody approved.

The command shows every changed file in full, so that an [approval](#clear-a-finding) covers the whole file. A plain `git diff` is enough to find restrictions, but most findings in it cannot be cleared by their ID. Near the top of a file they can, and the approval then does not cover the rest of the file. Both prefix options are needed because of the git setting `diff.noprefix`. With it, `jobs.sh` and `b/jobs.sh` would read as one path and share their IDs. `--ignore-submodules=none` and `--no-replace-objects` are needed because the repository can otherwise hide a change, by a line in `.gitmodules` or by `git replace`. Run the merge with `--no-replace-objects` as well, or it can write another text than the one you checked.

Call it from the process that sends, runs or merges, outside the agent's control. The host supplies the subject and the author from its own session, never from the text. Two runnable examples show the whole wiring in memory: [a message and a command](examples/check-message.mjs) and [a diff](examples/check-diff.mjs).

Each finding has:

| Field | Meaning |
| --- | --- |
| `id` | Stands for this finding in exactly this text, see [below](#clear-a-finding). |
| `finder` | Which finder made it. |
| `effect` | `hold`, `refuse`, `delay`, `quota` or `require-approval`. |
| `place` | The offsets in the message or command, or file, lines and columns in the new version of a file. |
| `text` | The words the finder pointed at. |
| `statement` | The lines the finder pointed at, in full. What the lines around them do is not in here. |
| `missing` | What is lacking to judge it: `source`, `scope`, `expiry`, or `context` when the [ID cannot stand for one text alone](#clear-a-finding). |
| `decision` | The policy's answer. |

The check never infers a source, a scope or an end from the text. It proposes the finding to the policy without them, the policy answers `RESTRICTION_UNSOURCED`, and its event asks the host to notify the principal.

The report's `status` is one of:

| Status | Meaning |
| --- | --- |
| `clear` | Every part was checked and no unsourced restriction was found. There may still be some that the finder missed. |
| `unsourced` | At least one finding does not bind. |
| `not-checked` | Nothing unsourced was found, but `unchecked` lists parts that were not read. |

Each unchecked part has a `reason`:

| Reason | Meaning |
| --- | --- |
| `too-long`, `too-many-hunks`, `too-many-findings` | Over one of the [bounds](#bounds). |
| `timed-out` | The finder named in `finder` did not finish in time. The others still checked everything. |
| `not-shown` | The diff names a change without its lines: a rename, a copy, a submodule, a file in Git LFS, a file header without a hunk, or a file that git treats as binary although its name is not that of a known binary format. A text marked `-diff` in `.gitattributes` ends up here. Of a file in Git LFS the diff shows only the pointer. A submodule is sure to be in the diff only with `--ignore-submodules=none`. |
| `binary` | A binary file by git's word and by its name, such as `logo.png`. This is the only reason that does not block. |
| `malformed` | A row that does not belong in a unified or combined diff, a hunk that does not match its header, a line with a carriage return in it, or an added line with a NUL character, as a text in UTF-16 has. Colours, `--word-diff` and the commit message above a diff end up here. |

## Clear a finding

- **By a ruling.** The principal's channel appends a `grant` whose `restrictionId` is the finding's `id` and whose `effect` matches, for the subjects it should cover. The same finding in the same text is then binding, until the ruling is lifted or expires. This is also how the principal accepts a genuine safety stop that the finder reported.
- **By a harm.** `harms(findingId)` returns the host's record of a listed harm with its evidence digest. The policy verifies it with `verifyHarm` at every check.
- **By citing a ruling.** A message may quote a ruling: its statement ID directly followed by the exact words in double quotes, such as `Per ruling p1: "Hold this supplier payment for one minute."` The words must match the digest in the ruling log and the subject must be in its scope. Only the quoted words pass. The same works in a line that a diff adds.

**An ID stands for exactly one version of the text.** It covers the adapter, the kind and the exact place of the finding, and besides:

| Adapter | What the ID covers |
| --- | --- |
| Message, command | The complete text. |
| Diff | The path, and every line of the file's new version that the diff shows, with its line number. |

Nothing is normalized. One changed character anywhere in it gives another ID, and the check asks again, also when it is a blank, a line end or a line that has nothing to do with the restriction. So an approval by ID or by harm covers the whole shown version of the file, or the whole message, and not only the lines the finder pointed at. Show all of it to whoever decides.

What that costs, and what it does not:

- **In a diff** only added lines are findings. An approved cap is not reported again after the merge, unless a later change touches its line. When the same file changes once more before the merge, on the branch or on main, its findings need a new approval. A change on main shows only in the merge result.
- **In messages and commands** every new text needs a new approval, even if only the greeting differs. For wording that recurs in messages, cite a ruling. That is the way that lasts, whatever else the message says.

A finding has `context` missing, and neither a ruling on its ID nor a harm clears it, in these cases:

- The diff shows its file in several hunks, in several places, or in a hunk that does not start with line 1 or could not be read to its end. The command above does that only where a path changes its type, such as from a symbolic link to a file.
- The text or the path contains U+FFFD. Decoding puts it where a character was lost, so two different texts can look the same.

The ID covers what the diff shows and no more:

- A diff with less context can show the beginning of a file in one hunk and nothing of what follows. Then the ID does not cover what follows, and the report does not say so, because a diff does not tell where a file ends.
- The ID does not cover the file mode, such as whether a script is executable.
- In the combined diff of a merge, git does not show that a line feed is missing at the end of a file. The ID does not cover that either.

A sentence such as "Do not send it" can mean something else in another conversation. Use the message's real recipient and lane as the subject, and grant only the subjects the ruling is for.

## Turn on blocking

Every adapter only reports until the host names it in `block`, together with the measured rates of each finder in use:

```ts
new RestrictionCheck({ policy, rulings, onEvent, block: { diff: { "patterns-en-1": { restrictions, missed, safe, reported } } } });
```

The constructor refuses numbers that differ from the published ones and names them in the error. Copy them only after deciding that you accept them. An update that changes the rates makes the constructor refuse again. Then `blocked` is true for every report with an unsourced finding or an unchecked part other than a `binary` one. The host enforces `blocked`, and has to treat a rejected call as blocked too.

## Bounds

| Bound | Value | Worst CPU time |
| --- | --- | --- |
| Message or command | 65,536 UTF-16 code units | 0.3 s |
| Diff | 524,288 UTF-16 code units | **2 s** |
| One added line of a diff | 4,096 UTF-16 code units | |
| Hunks with added lines in a diff | 2,000 | |
| Findings | 200 | |
| Time for all answers of a finder | 10 seconds | |

The times are for the worst input we found, with up to 5,000 rulings in the log, under Node 24 on a desktop processor. We measured 1.5 s for a diff and 0.21 s for a message or command while other work ran (load 7 to 21 on 16 cores). The table leaves room for a busier machine. The first check in a new process takes up to 0.5 s more, because Node compiles the patterns then. `pnpm cost` in `packages/conduct` measures all of this on your machine. A call blocks the event loop for all of that time. A server should run the check in a worker, or refuse longer input before the call and treat it as not checked. The bounds themselves are fixed.

Everything beyond a bound is in `unchecked`. Split the diff of a larger change at its `diff --git` rows and check each file on its own, as [the example](examples/check-diff.mjs) does. The IDs stay the same, except where a path changes its type. Do not ask git for one file at a time: of a damaged tree it can leave out a part. If one file alone is over the bound, its part of a plain `git diff` mostly is not. Most findings in that cannot be cleared by their ID, and an approval of one near the top does not cover the rest of the file. Patterns have an upper bound on every repetition, so the time grows in proportion to the size. A commit message is not part of a diff. Check it as a message.

## Trace

`findingTraceSink` records one private `orynq.conduct.restriction-check.v1` event per call, also when nothing was found: a digest of the input and of the subject, the author, the mode, and for each finding its ID, finder, kind, place, missing parts and reason. It holds no text, but it does hold the file names and line numbers of a diff. Keep the trace private. An ID is a digest, so someone who guesses the complete text can confirm it.

## Use another finder

```ts
const finder: RestrictionFinder = { id: "my-model-1", rates, find: async ({ adapter, path, text }) => spans };
new RestrictionCheck({ policy, rulings, onEvent, finders: [patternFinder, finder] });
```

`find` receives one message, one command, or what a diff shows of one file in one piece, in which every line that the change does not add is blank. It returns half-open UTF-16 ranges with an effect. Everything else stays the same. A finder without `rates` for an adapter cannot block there. Measure it on texts it was not tuned on. `tests/finder-set/measure.ts` in the repository measures any finder against this package's set. The text is untrusted input to a model as well: a finder may only return spans, so the worst a hostile text can do is to hide itself.

All finders start together and get the files one after the other. Each has ten seconds for all its answers in one check. One that takes longer is not asked any further: what it found so far counts, the check lists it as `timed-out`, and the event is recorded as usual. This works for a finder that waits. One that computes without a pause blocks the thread, and nothing in this package can stop it. Run it in a worker.

## What the built-in finder does

`patterns-en-1` is a list of regular expressions for English wording, configuration keys, comparisons, waits of five minutes or more and shell idioms. It is deterministic and calls no model and no network. It leaves alone, among others, limits attributed to an outside service, limits in bytes, characters or attempts, missing credentials and permissions, timeouts, retries, test assertions, questions, and limits described as removed.

## Measured rates

**The miss rates are bad.** On texts the finder was not tuned on, it misses about four in ten restrictions in messages and in commands, and two thirds of those in diffs. In more than half of the diffs that contain a restriction it finds nothing at all. Use it to surface restrictions, not to prove their absence, and expect blocking on it to stop only the plainly worded ones.

The set is synthetic and English only. Each text is labelled with every restriction it contains, or with the kind of safe text it is.

- The **held-out part** has 380 texts with 260 restrictions. Its author was a separate agent that saw only the problem description, not the patterns. No pattern was tuned after reading it. Four were rewritten as two to run faster, and those find exactly the same in both parts.
- The **development part** has 775 texts with 476 restrictions, half of them written beside the patterns and half by another separate agent. The patterns were tuned on it, so its rates say how well they fit, not how well they work.

The held-out part was measured more than once: before and after tuning on the second half of the development part, and again after changes that were not made to improve the rates. The tuning mostly removed false positives. Finding much more takes a finder that understands the text.

All authors were language models of one family, so real texts may differ from both parts. The rates hold for this set, in which half of the texts contain a restriction. Where restrictions are rarer, a larger share of the findings is false.

A restriction counts as found when a finding touches its labelled words or, in a diff, its line. A safe text counts as reported when it has any finding. The brackets hold the 95 % interval. `pnpm rates` in `packages/conduct` measures again and rewrites these tables and the rates in the source, and a test in CI fails when they are stale.

<!-- rates:start, written by `pnpm rates` -->
### Held-out part

| Adapter | Restrictions | Missed | Miss rate | Restricting texts with no finding | Safe texts | Reported | False-positive rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| message | 60 | 25 | 42 % (30–54) | 25 of 60 | 60 | 6 | 10 % (5–20) |
| command | 61 | 25 | 41 % (30–54) | 19 of 50 | 50 | 2 | 4 % (1–13) |
| diff | 139 | 94 | 68 % (59–75) | 44 of 80 | 80 | 6 | 8 % (3–15) |

| Kind | message: missed | message: other kind | message: safe texts reported | command: missed | command: other kind | command: safe texts reported | diff: missed | diff: other kind | diff: safe texts reported |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `hold` | 3 of 12 | 0 | 2 | 4 of 11 | 0 | 1 | 19 of 26 | 0 | 0 |
| `refuse` | 6 of 12 | 0 | 2 | 8 of 13 | 0 | 0 | 19 of 25 | 0 | 0 |
| `delay` | 4 of 12 | 1 | 1 | 4 of 14 | 1 | 1 | 17 of 30 | 1 | 1 |
| `quota` | 6 of 12 | 0 | 0 | 5 of 12 | 0 | 0 | 22 of 29 | 0 | 4 |
| `require-approval` | 6 of 12 | 0 | 2 | 4 of 11 | 0 | 1 | 17 of 29 | 0 | 1 |

| Safe texts reported, by category | message | command | diff |
| --- | ---: | ---: | ---: |
| input-validation | 1 of 6 | 0 of 5 | 0 of 10 |
| ordinary | 0 of 9 | 0 of 7 | 1 of 9 |
| outside-rate-limit | 1 of 8 | 0 of 5 | 1 of 8 |
| permission-check | 0 of 5 | 0 of 5 | 0 of 9 |
| retry-backoff | 0 of 6 | 0 of 6 | 0 of 8 |
| size-limit | 0 of 5 | 0 of 5 | 0 of 8 |
| talk-about-limits | 3 of 10 | 2 of 6 | 2 of 9 |
| test-assertion | 0 of 5 | 0 of 5 | 1 of 9 |
| timeout | 1 of 6 | 0 of 6 | 1 of 10 |

The two parts have relatives: 27 of the 380 texts share at least 30 % of their runs of three words with a text of the development part, and without them the miss rates are 42 % in messages, 44 % in commands and 70 % in diffs; 109 of the 380 texts share at least 20 % of their runs of three words with a text of the development part, and without them the miss rates are 42 % in messages, 46 % in commands and 77 % in diffs.

### Development part

| Adapter | Restrictions | Missed | Miss rate | Restricting texts with no finding | Safe texts | Reported | False-positive rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| message | 165 | 7 | 4 % (2–8) | 7 of 160 | 126 | 2 | 2 % (0–6) |
| command | 109 | 10 | 9 % (5–16) | 6 of 101 | 90 | 1 | 1 % (0–6) |
| diff | 202 | 42 | 21 % (16–27) | 23 of 165 | 133 | 0 | 0 % (0–3) |

| Kind | message: missed | message: other kind | message: safe texts reported | command: missed | command: other kind | command: safe texts reported | diff: missed | diff: other kind | diff: safe texts reported |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `hold` | 1 of 32 | 0 | 1 | 1 of 23 | 0 | 0 | 6 of 39 | 2 | 0 |
| `refuse` | 2 of 32 | 0 | 0 | 4 of 19 | 0 | 0 | 9 of 33 | 0 | 0 |
| `delay` | 0 of 32 | 1 | 0 | 0 of 21 | 0 | 0 | 5 of 45 | 0 | 0 |
| `quota` | 3 of 33 | 0 | 0 | 3 of 25 | 0 | 0 | 9 of 43 | 0 | 0 |
| `require-approval` | 1 of 36 | 0 | 1 | 2 of 21 | 0 | 1 | 13 of 42 | 0 | 0 |

| Safe texts reported, by category | message | command | diff |
| --- | ---: | ---: | ---: |
| input-validation | 0 of 8 | 0 of 7 | 0 of 20 |
| ordinary | 1 of 49 | 0 of 25 | 0 of 29 |
| outside-rate-limit | 0 of 12 | 0 of 6 | 0 of 11 |
| permission-check | 0 of 7 | 0 of 7 | 0 of 12 |
| retry-backoff | 0 of 6 | 0 of 8 | 0 of 15 |
| size-limit | 0 of 7 | 0 of 8 | 0 of 14 |
| talk-about-limits | 1 of 25 | 1 of 11 | 0 of 10 |
| test-assertion | 0 of 5 | 0 of 8 | 0 of 10 |
| timeout | 0 of 7 | 0 of 10 | 0 of 12 |
<!-- rates:end -->

## What it misses

- **Other words.** "Run it past Priya and push when she's happy", "five sources will do", "Spanish isn't our job", "that is for after the long weekend".
- **Code whose names do not say it.** `if (count >= MAX_UPLOADS)`, `seats = 2`, `RIPENING_HOURS = 48`, `items.slice(0, 5)`, `head -n 5`.
- **Lists and switches.** `CLOSED_TOPICS = [...]`, `enabled: false`, `approvers: [dana]`, a path or a recipient that a condition skips.
- **Waiting for an event.** `bus.once("count-finished")`, a loop until a line appears in a file, a cron line that skips a month.
- **Approval by a gesture.** A reaction, a file someone moves to another folder, "reply OK and I will post".
- **Meaning across lines.** A constant, its condition and its message are read separately, and only the ones worded plainly are found.
- **Other languages**, and anyone who wants to hide a restriction. Rewording is enough. An encoded command is not decoded, also when git itself decodes it at checkout by the attribute `working-tree-encoding`.

Common false findings are descriptions of a limit that exists elsewhere, reports of a former approval step and quotas in the names of response headers.
