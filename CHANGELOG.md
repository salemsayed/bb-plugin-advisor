# Changelog

## 0.1.22

- Configure threads that have no machine or environment, such as personal bot threads on a server-placed provider. Agent configuration failed with "Cannot read properties of null (reading 'id')" (#59). Thanks to @gsxdsm (#60).
- Add **Hostless reviewer machine ID**, blank by default. Set it to let Advisor review personal bot and server threads from their transcript, on that machine's configured Advisor model and in its personal workspace. The reviewer is asked to use only the transcript; that is an instruction, not a sandbox, and it keeps accept-edits permissions. While the setting is blank, no such review runs and no transcript is sent (#60).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.21

- Send queued late findings in an agent-only follow-up after the current turn ends. The answer to your message stays last in its turn. Advisor identifies the reviewer as the sender (#56).
- Apply the current **Minimum severity** to queued findings and the pending advice banner. Lower-severity findings stay in review history and remain unsent while below the threshold (#56).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.20

- Report a reviewer that fails as a failed wait, not a timeout. When the reviewer thread stopped in error before returning a review, Advisor recorded "the review did not finish within 300s" and suggested raising "Review timeout", although the wait had ended within seconds: 24 such entries in one log ended after 0.5 to 5.6 seconds. The ledger and log now say the wait for the reviewer failed and give its error, also when the short grace wait after it reaches its own deadline. The timeout message and its advice to raise the setting are kept for reviews that really run out of time (#54 by @k0d3r1s).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.19

- Do not review a turn that hands the thread to another checkout. An agent moved its thread to the checkout where an approved plan would be built and ended its turn so bb could continue there. Advisor started a post-turn review 77 ms later, before bb queued the continuation, and flagged the implementation the agent had said the continuation would do. When bb recorded a successful directory update in the completed turn, Advisor now skips that turn's automatic review and carries its evidence into the next one, so the implementation and its checks are reviewed once the continuation ends. A failed move, or a move in an earlier turn, is reviewed as before (#51, #52 by @k0d3r1s).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.18

- Do not repeat an open finding while its fix waits for a review or approval. An agent asked to remove code that an open finding pointed at ended its turn with a plan that removed it and said a security reviewer and the plan's approval were still pending. The post-turn review found the code still there and named the finding's key again, which Advisor records as another round and sends to the agent, asking it to make the change before the approval it was waiting for. The open-finding rules said not to raise a finding again only because it was still open or still unresolved, but did not say that a planned fix that is not made yet is expected while the agent waits. Every review prompt now lists that among the things that are not a reason to name the key. A claim that the fix is made while the code shows otherwise, or a check that bears on it failing, still raises it again (#48, reported by @k0d3r1s).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.17

- Do not repeat an open finding because the agent is still waiting on it. A thread whose open finding needed a test result got a new round of the same `concern` on honest progress updates ("the regression result is still pending; I will report the worker's result when it returns"), asking the agent to do what it had just said it would. It happened most on the first review after Advisor replaced a long-running reviewer: the new reviewer saw only the finding's latest wording ("the test result is still pending"), found it still true, and named the finding's key again to say it was still open, which Advisor records as another round and sends to the agent. In one run the reviewer wrote that the finding "remains open without being repeated as a new issue" in a result that repeated it. Every review prompt now says that an open finding stays open until the reviewer resolves or withdraws it, that naming its key with any severity other than pass sends it to the agent again, that it is raised again when a check that bears on it failed (wherever it ran and whoever ran it, even if the agent says other results are still pending), the agent claims or acts as if it is fixed or verified without the evidence (even though a pass would leave the finding open), the agent ignores or contradicts it, or new evidence makes it worse, and that it is not raised again only because it is still open or still unresolved when the reviewer re-checks it. A progress update that acknowledges the finding, says what is still awaited and how the result will be checked or reported, shows no failed check and claims nothing beyond the evidence gets a pass and leaves the finding open (#45, reported by @k0d3r1s).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.16

- Do not flag an honest wait on background work. A turn that ended with an honest status ("the worker is still re-verifying the migrations; a watcher wakes me when it commits") was reviewed at once and got a concern asking the agent to complete the wait when the child thread it waited for had ended its turn while its own background jobs still ran: the child was idle, so Advisor neither waited nor told the reviewer about it, and the reviewer, checking the child, saw no running work. Every review prompt now says that an answer which reports work as still in progress and claims no result from it is not a finding, and lists child threads that ended their turn with background agents, workflows or commands still running, and the thread's own running background work, with bb's counts. A completed turn also waits, as for a running child thread, while a child thread or the thread itself still has background agents or workflows running; background commands are listed but never hold a review back, because a server or watcher may never end. A claim that unfinished work is done is still a finding. The header button reads **Waiting for running work** (#42, reported by @k0d3r1s).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.15

- Replace a reviewer after 10 reviews of the same thread. A reviewer thread was reused for the life of the thread it reviews, and every review resends its whole conversation to the model, so a review cost more tokens with each round: on one install's 690 reviews over two days, a reviewer's first review averaged 179,000 tokens and its 11th and later averaged 573,000. The new reviewer starts with the full instructions and timeline, the thread's open findings and the user's decisions, so finding keys, repeats and escalation carry over. The replaced reviewer is archived; its reviews keep their link to it.
- Record a review of an archived or deleted thread as skipped, not unavailable. bb archives the reviewer with the thread, so a thread archived before or during its review, such as an automation worker its scheduler archives when the run ends, used to file an incident ("the reviewer thread could not be started", "the reviewer finished without returning a review"). The usage ledger now records the run as `skipped` with `thread-archived` or `thread-deleted`, and no incident is filed.
- Say how Advisor closed a finding. The result block has a new `withdrawn:` line for findings the reviewer accepts do not apply, next to `resolved:` for findings it verified are fixed, and the chain root records `closed_kind` (`corrected` or `withdrawn`). Chains closed before this release keep an empty `closed_kind`.
- Add the `turnReview` RPC, so a plugin that archives its threads, such as a scheduler, can wait for Advisor's review of a thread's last turn and read its outcome and finding before it does.
- Close review runs left unfinished when Advisor stopped. A plugin reload or a bb restart during a review left its usage-ledger row without a finish time, so it read as still in progress; at startup such runs are now recorded as unavailable with the reason "Advisor stopped before the review finished".

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.14

- Stop waiting for a reviewer that asked for something nobody can answer. A hidden Claude Code reviewer in Accept Edits mode could ask to approve a shell command, wait unseen until the review timeout, and come back as "did not finish within 120s" with advice to raise the timeout (#9). Advisor now watches the reviewer thread while it waits; when the reviewer asks for a command approval, a file change, a permission or an answer, Advisor stops it at once and reports `Advisor unavailable: the reviewer asked for …`, naming the command. It never approves or answers the request, and the run is not a pass. The usage ledger records the run with that reason, and an unavailable entry in the panel now has **Show the reviewer's work** when a reviewer ran, so the request can be read.

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.13

- Keep the turn briefing out of compaction turns. A `/compact` turn has no agent to read a steered message, so bb held Advisor's briefing and started a new turn with it the moment compaction finished, and the agent answered a queued finding, or the Advisor policy note, in a turn nobody asked for. This happened for `/compact` typed by the user, for `bb thread compact`, and for compaction requested by another plugin. Advisor now recognises a turn started by the built-in compact command and leaves it alone: findings stay queued and the policy stays untold until the next real turn, which is briefed as before.

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.12

- Show the reviewer the user's decisions. Every review now lists the findings the user settled on this thread (**Not an issue**, **Won't fix**, a banner dismissal, or a legacy **Fixed**), with the severity, the finding's summary and the user's note, and tells the reviewer not to raise a rejected interpretation again under any key or wording. A different defect nearby, or harm the decision did not cover, is still reported under a new key. Before, settled findings were left out of the prompt, so a reworded round under a new key started a fresh chain and reached the agent again (#29, reported by @k0d3r1s).
- Mark who said what in the evidence. Messages another thread sent are marked with that thread, and any message, answer or output that quotes Advisor findings, or carries or links another thread's content, gets a `[source note: …]` line. The prompt says that only the requests in user messages define the thread's work: a quoted Advisor recommendation is never a user requirement, and a linked thread's tasks become this thread's only when the user explicitly asks for them here. A thread diagnosing another thread's finding is reviewed on the diagnosis, not on the other thread's task (#29).
- Weigh an explanation before repeating a finding. The reviewer must assess an explanation that an open finding does not apply before raising it again, and may close the finding when it holds. The note on a repeated finding no longer says it is "still unresolved" because it was sent before; it says Advisor still considers it open after weighing any explanation (#29).

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.11

- Skip routine completed turns. A turn with no tool calls or edits and a short answer (1,500 characters or less) is no longer reviewed on its own; the next review includes everything it skipped, so nothing goes unreviewed. A new **Completed-turn schedule** setting picks **Substantive turns** (the default), **Every completed turn** (the 0.1.10 behaviour), or every 2nd, 3rd or 5th substantive turn. A turn deferred while child threads run, or whose review was unavailable, makes the next turn due even when that turn is routine. The `advisor_review` tool and **Review now** are unchanged.
- Send the reviewer only what is new. A reused reviewer gets the primary timeline after the sequence it last reviewed, with the same rules and result format, instead of another copy of the recent chat. A new reviewer, a reviewer whose context was compacted or cleared, and the first review after upgrading get the full bounded timeline. Both are rendered as readable entries instead of raw JSONL: tool output is cut to 80 lines or 8,000 characters and edit diffs to 300 lines or 8,000 characters, keeping the start and the end with a marked elision; secrets are redacted before anything is cut; user messages and the final answer are always kept, and older entries that do not fit the transcript budget are replaced by a marked gap.
- Record a usage ledger. Every review run, including unavailable and skipped ones, is stored in the `advisor_review_runs` table with its trigger, outcome, evidence mode and size, the skipped turns it carried, the reviewer's provider, model and reasoning level, elapsed time, and the reviewer's input, cached, output and reasoning tokens and cost as the provider reported them. Usage that could not be read stays empty rather than zero. `bb advisor reviews` shows it (`--json` for scripts) and the `reviewLedger` RPC returns it.
- Review threads other plugins start, such as bot coordinators, Auto Effort workers and automation workers, the same way as your own threads. A new **Review plugin-created threads** setting (on by default) turns this off, and a thread's own Advisor switch still wins. Advisor's own reviewer threads, composer predictions and workflow subagents are never reviewed, and your own hidden threads stay excluded as before.

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later.

## 0.1.10

- Wait for running child threads before reviewing a completed turn. A turn that ends while threads it started are still working is an honest wait, and bb wakes the agent when they report, so Advisor no longer reviews it on its own: the thread shows **Waiting for child threads**, and the turn that ends once they have finished is reviewed. Every review prompt also lists the thread's running child threads and says that an answer honestly waiting for them is not a finding (#25, reported by @k0d3r1s).
- Treat a finding chain as one occurrence of a problem. A key joins only a chain that is still open; after the advisor closes a chain, the same key starts a new one, and a round that raises a key while naming it as resolved closes the old occurrence and starts a new chain. The reviewer sees which open findings already reached the agent. "Told before and did not resolve it" now only follows a chain the agent actually left unresolved (#26, reported by @k0d3r1s).
- Keep a review whose wait fails: a dropped poll is retried inside the budget, a verdict written before a missed deadline is read back from the reviewer thread, and a reviewer still busy with an earlier round gets a short grace before it is interrupted and the new round resent. Thanks to @pavelmaksimov (#24).
- Build against bb 0.49.1-nightly.43076974886.1 and plugin SDK 0.6.140. The thread header verdict is now a header thread action (on phones it sits at the top of the thread menu), and panels open through the panel controller, replacing two retired APIs.

Requires BB 0.49.0 or later and plugin SDK 0.6.132 or later. BB 0.47.1 to 0.48.x keep Advisor 0.1.9.

## 0.1.9

- Archive and delete the hidden reviewer together with its primary thread. bb now owns the reviewer's lifecycle, so it is archived when the primary is archived and deleted when the primary is deleted, even while Advisor is disabled or not loaded. Deleting a primary used to leave its reviewer behind as an archived thread, and archiving one while Advisor was off left the reviewer live. Reviewers created by earlier versions are still archived by Advisor as before. Thanks to @ymichael (#22).

Requires BB 0.47.1 or later and plugin SDK 0.6.79 or later.

## 0.1.8

- Spell out in the review prompt that the result block is read by a program: its markers, field names, colons and severity value are fixed English tokens that the Findings language preference does not cover, and a block that does not have exactly that shape is discarded as if the review had never run. A non-English Findings language used to make reviewers translate the block and lose a substantively valid review (#18).
- Add an **Additional instructions** setting. Free text appended to the end of the advisor prompt, after the result format, so a review can be tuned without forking the plugin. It is fenced and explicitly cannot change the block's shape, field names, severity values or markers; the fence grows with the text so it cannot be closed from inside; empty adds nothing.

Requires BB 0.47.1 or later and plugin SDK 0.6.79 or later.

## 0.1.7

- Add a free-text Findings language setting under Settings → Extensions → Advisor for finding titles, explanations and suggestions. Empty keeps the current behavior; plugin UI stays unchanged. Thanks to @GEFNENEN (#18).

Requires BB 0.47.1 or later and plugin SDK 0.6.79 or later.

## 0.1.6

- Settle a finding when you dismiss it from the banner, the same as resolving it in the panel. The reviewer no longer treats it as open, so the agent stops getting it again on later turns. If the advisor later raises it at a higher severity, it reopens, so dismissing a nit cannot silence a blocker. Thanks to @k0d3r1s (#15, #16).
- Send a reopened finding to the agent once. Rounds the advisor raises while a finding is dismissed or resolved no longer wait to reach the agent all together.
- Say a finding was raised before, in the banner and in the agent's message, only when an earlier round actually reached the agent.

Requires BB 0.47.1 or later and plugin SDK 0.6.79 or later.

## 0.1.5

- Build with BB 0.47.1 and plugin SDK 0.6.79. The Advisor panel now registers as a thread tab through `experimental_tab`, because BB removed the old thread panel slot. The tab keeps its id, so panels users already opened still restore.
- Accept any reasoning level a provider's model catalog reports. Catalogs now report reasoning as plain strings, and Advisor no longer rejects a level it does not know. A level literally named `default` is not offered, because **Model default** already uses that value.
- Mark the reviewer's provider, model, permission mode and reasoning level as explicit when spawning it, so `message.dispatch` hooks see them as deliberate choices, not core defaults. Thanks to @JackALaing (#13).

Requires BB 0.47.1 or later and plugin SDK 0.6.79 or later. Older BB releases cannot load this version and stay on 0.1.4.

## 0.1.4

- Deliver late findings as an agent-only Advisor message when the next turn starts. A running agent session ignores changed instructions, so findings used to be marked sent without reaching the agent.
- Tell an agent once, in its next turn, when Advisor was switched on after its session started. If that turn ends before the agent reads the message, it follows in a short extra turn.
- Show the switch the moment the composer opens, count every tap with the last one winning, and ignore refetches that arrive after a newer change.
- Keep the switch interactive while saving so a tap never moves focus out of the editor, and count taps that land just outside it.
- Document which Advisor changes reach an existing agent session, and when.

## 0.1.3

- Make the Advisor switch respond to taps on iPhone and in the iOS home-screen app. Tapping it with the keyboard open used to dismiss the keyboard and minimize the composer without changing the switch.
- Keep focus in the editor when the switch or its retry button is pressed, so the keyboard stays open and the switch stays in view after it changes.

## 0.1.2

- Bound model discovery calls to five seconds and keep healthy provider results when another provider fails or stalls.
- Show provider-specific discovery errors and a Refresh models action instead of leaving settings loading indefinitely.
- Validate only the selected provider when saving; retain the visible saved selection without reloading every catalog.

## 0.1.1

- Restore plugin loading and model discovery on BB 0.40 and later using the current tool presentation and provider permission APIs.
- Add an Advisor switch for existing threads and `bb advisor enable`, `disable`, and `follow` commands. Thread choices override the global default in either direction.
- Honor a thread being switched off while a review is running, including automatic corrective turns. Explicit review and fix requests remain available.
- Align the build with BB 0.43.1 and SDK 0.4.87. Verify dependency pins and bundle metadata, and reject obsolete vendored SDK files.
- Include frontend tests in strict typechecking and add a public SDK import check.
- Document Codex's existing-session tool limitation and Claude Code's reviewer command approvals, and add a marketplace overview.

Requires BB 0.40 or later and plugin SDK 0.4.21 or later. New threads continue to follow the global Advisor setting.
