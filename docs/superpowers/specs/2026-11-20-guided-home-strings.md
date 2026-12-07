# Guided home + background: strings

Every user-facing string for the new and rewritten surfaces. Rewrite the
**Draft** column in place. `{braces}` are values filled in at runtime; keep
them or move them, but say if you drop one.

Mockups: `2026-11-20-guided-home-mockups.html` next to this file.

Not covered here (unchanged in this project): the sign-in, upload, pick-tracks
and scrobbling steps, the Complete step, the large-history gate, the
progress-file conflict dialogs and the error dialog.

## Header


| ID            | When         | Draft |
| ------------- | ------------ | ----- |
| `header.beta` | Beta browser | BETA  |


## Home: first visit


| ID                  | When        | Draft                                           |
| ------------------- | ----------- | ----------------------------------------------- |
| `home.title`        | Always      | Retroactively scrobble Spotify plays to last.fm |
| `home.lede`         | Always      |                                                 |
| `home.have.title`   | Card 1      | Already got your streaming history zip?         |
| `home.have.body`    | Card 1      |                                                 |
| `home.have.button`  | Card 1      | Start                                           |
| `home.need.title`   | Card 2      | Don't have it yet?                              |
| `home.need.body`    | Card 2      |                                                 |
| `home.need.button`  | Card 2      | Show me how                                     |
| `home.already`      | Below cards | Already scrobbling on scrobblify?                        |
| `home.already.link` | Below cards | Re-connect to last.fm                           |


## Home: "I need to get it" (replaces the cards)


| ID                  | When   | Draft                                                                                                  |
| ------------------- | ------ | ------------------------------------------------------------------------------------------------------ |
| `getExport.back`    | Always | ← Back                                                                                                 |
| `getExport.title`   | Always | Get your history from Spotify                                                                          |
| `getExport.step1`   | Always | Go to {your Spotify privacy settings} and request **Extended streaming history** (not "Account data"). |
| `getExport.step2`   | Always | Wait for Spotify's email. Usually a few days.                                                          |
| `getExport.step3`   | Always | Download the ZIP and upload it in {scrobble}                                                           |
| `getExport.already` | Always |                                                                                                        |


## Home: returning visitor


| ID                                | When                          | Draft                         |
| --------------------------------- | ----------------------------- | ----------------------------- |
| `returning.title`                 | Any returning state           | Scrobbling to {username}       |
| `returning.bar`                   | Has progress                  | {done} / {total} · {pct}%     |
| `returning.continue`              | Saved progress, signed in     | Continue                      |
| `returning.signIn`                | Saved progress, not signed in | Continue                      |
| `returning.server`                | Last known job on the server  | Scrobbling remotely, it's safe to close this tab. |
| `returning.newImport`             | Saved progress                | {Not you?} · {Start over}                    |
| `returning.noProgress.body`       | Username only                 |                               |
| `returning.noProgress.button`     | Username only                 | Upload Spotify zip            |
| `returning.noProgress.notYou`     | Username only                 | Not you?                      |
| `returning.noProgress.needExport` | Username only                 | Show me how                   |


## About

The page keeps its existing **Who built Scrobblify?** and **Contribute** sections. **Support Scrobblify** is dropped (`about.lede` carries the coffee link), and the old FAQ is replaced by the questions below.


| ID                  | When      | Draft                                                                                                                                                                                                                                                                                  |
| ------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `about.title`       | Always    | About                                                                                                                                                                                                                                                                                  |
| `about.lede`        | Always    | Scrobblify is a free tool that scrobbles your Spotify listening history to last.fm. I built it to help out fellow music data nerds! If you want to say thank you, you can {buy me a coffee}(https://buymeacoffee.com/nikosavas) :)                                                                                         |
| `faq.dates.q`       | Collapsed | Why do old plays get today's date?                                                                                                                                                                                                                                                     |
| `faq.dates.a`       | Expanded  | Last.fm only accepts plays from the last two weeks with their real date (probably to avoid overloading their servers/gaming the system). If you have thoughts about this, please let them know! You won't run into this issue on {ListenBrainz} so I recommend checking that out if you want fully accurate data.                          |
| `faq.days.q`        | Collapsed | Why does it take so long?                                                                                                                                                                                                                                                              |
| `faq.days.a`        | Expanded  | [Last.fm](http://Last.fm) has a maximum 750 scrobbles per day per user, so scrobblify has to go that slowly.                                                                                                                                                                           |
| `faq.duplicates.q`  | Collapsed | Will it add duplicates?                                                                                                                                                                                                                                                                |
| `faq.duplicates.a`  | Expanded  | Yes, the idea of scrobblify is that you get the correct **counts** of each track listen, so it'll scrobble one time for every time you listened to a song on spotify. Plays already on Last.fm are skipped if you tick "Check for duplicates" (last two weeks only).                                                                                                                  |
| `faq.data.q`        | Collapsed | Where does my data go?                                                                                                                                                                                                                                                                 |
| `faq.data.a`        | Expanded  | Your zip file is never uploaded and stays on your browser. If you scrobble using the background service, the plays get uploaded there associated with your username. There is an option to do all the scrobbling locally in which case nothing is stored on Scrobblify's server. Scrobblify does log usage and errors so I can fix bugs. |
| `faq.leave.q`       | Collapsed |                                                                                                                                                                                                                                                                                        |
| `faq.leave.a`       | Expanded  |                                                                                                                                                                                                                                                                                        |
| `faq.wrongExport.q` | Collapsed |                                                                                                                                                                                                                                                                                        |
| `faq.wrongExport.a` | Expanded  |                                                                                                                                                                                                                                                                                        |
| `faq.newPlays.q`    | Collapsed |                                                                                                                                                                                                                                                                                        |
| `faq.newPlays.a`    | Expanded  |                                                                                                                                                                                                                                                                                        |


## Choosing how to send

The small-import dialog and the saved-progress prompt are unchanged.


| ID                              | When                                      | Draft                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `choice.title`                  | Beta, ≥ 750 left, server has room         | Scrobble {count} tracks?                                                                                                                                                                                                                                                                                                              |
| `choice.lede`                   | Same                                      | This will take {days} days to scrobble. Scrobblify can now do it for you, or you can do it yourself by returning each day to scrobble.<br><br>(only if the user selected the checkbox to scrobble older tracks) Plays older than 2 weeks **will not have the correct date** and instead show the date of whenever they got scrobbled. |
| `choice.server`                 | Same                                      | Let Scrobblify scrobble for me (beta)                                                                                                                                                                                                                                                                                                 |
| `choice.fine`                   | Same                                      | You'll need to sign in {Details}                                                                                                                                                                                                                                                                                                      |
| `choice.details.dates`          | Details open                              | Only your username and tracks listened to are uploaded, nothing else. Once the scrobbling is done, your tracks are removed from the service.                                                                                                                                                                                         |
| `choice.details.dates.already`  | Details open, every play already re-dated |                                                                                                                                                                                                                                                                                                                                       |
| `choice.details.key`            | Details open                              | You can stop the import at any time by returning here, or by {revoking access } in last.fm                                                                                                                                                                                                                                            |
| `choice.details.upload`         | Details open                              |                                                                                                                                                                                                                                                                                                                                       |
| `choice.details.beta`           | Details open                              | This is in BETA. See anything weird? Email me at niko@savas.ca                                                                                                                                                                                                                                                                        |
| `choice.tab`                    | Same                                      | or {scrobble locally}                                                                                                                                                                                                                                                                                                                 |
| `choice.midRun`                 | Scrobble step, stopped, offer allowed     | Scrobble the rest for me -&gt;                                                                                                                                                                                                                                                                                                        |
| `scrobble.savedHint`            | Scrobble step, stopped, progress saved    | Stopped. You can resume at any time.                                                                                                                                                                                                                                                                                                  |
| `scrobble.savedHint.background` | Same, offer allowed                       | Stopped. You can resume at any time, or {have scrobblify scrobble the rest for you}.                                                                                                                                                                                                                                                  |


## Status page


| ID                            | When                                             | Draft                                                                                                                                                          |
| ----------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status.bar`                  | All states                                       | {done} / {total} · {pct}%                                                                                                                                      |
| `status.pause`                | `active`                                         | Pause                                                                                                                                                          |
| `status.resume`               | `paused`                                         | Resume                                                                                                                                                         |
| `status.moveBack`             | Most states                                      | Scrobble the rest locally                                                                                                                                      |
| `status.cancel`               | Most states                                      | Cancel                                                                                                                                                         |
| `status.safeToClose`          | `active`                                         | You can close this tab.                                                                                                                                        |
| `status.active`               | `active`                                         | This will finish around {date}                                                                                                                                 |
| `status.dayFull`              | `active`, today's share sent                     | Can't upload any more due to [last.fm](http://last.fm) rules. Will continue at {time}                                                                          |
| `status.paused`               | `paused`                                         | Paused                                                                                                                                                         |
| `status.needsReauth`          | `needs_reauth`                                   | Last.fm signed us out                                                                                                                                          |
| `status.needsReauth.button`   | `needs_reauth`                                   | Sign in again                                                                                                                                                  |
| `status.needsAttention`       | `needs_attention`                                | Scrobblify stopped after repeated errors. (The server's reason goes in a tooltip.) |
| `status.dormant`              | `dormant`                                        | You paused your scrobbling. We'll delete your progress from our servers after {date} (any tracks you've scrobbled will stay on last.fm)                        |
| `status.dormant.full`         | `dormant`, no room                               | Paused by scrobblify. A lot of people are scrobbling! Feel free to {buy me a coffee}(https://buymeacoffee.com/nikosavas) so I can run more servers! You can {scrobble locally} or try again later. |
| `status.dormant.button`       | `dormant`                                        | Reconnect                                                                                                                                                      |
| `status.exporting`            | `exporting`                                      | Downloading progress from scrobblify servers...                                                                                                                |
| `status.completed`            | `completed`                                      | Done                                                                                                                                                           |
| `status.rejected`             | `completed`, failed > 0                          | · {n} rejected by [Last.fm](http://Last.fm) (if this is unexpected please email niko@savas.ca)                                                                 |
| `status.completed.button`     | `completed`                                      | Check it out!                                                                                                                                                  |
| `status.failed`               | `failed`                                         | Scrobbling stopped. (The server's reason goes in a tooltip.) |
| `status.noSession`            | No server sign-in (14 days passed, other device) | Scrobblify is scrobbling for you, expecting to finish around {date}                                                                                            |
| `status.noSession.button`     | Same                                             | Sign in                                                                                                                                                        |
| `status.noSession.hint`       | Same                                             | Sign in to manage it                                                                                                                                       |
| `status.cancel.confirm.title` | Cancel clicked                                   | Stop scrobbling                                                                                                                                                |
| `status.cancel.confirm.body`  | Cancel clicked                                   | Your remaining tracks will be deleted from our servers. The {done} already scrobbled to last.fm will stay there.    |
| `status.cancel.confirm.yes`   | Cancel clicked                                   | Cancel                                                                                                                                                         |
| `status.cancel.confirm.no`    | Cancel clicked                                   | Keep scrobbling                                                                                                                                                |
| `status.checking`             | Asking the server whether a job exists           | Checking for active scrobbling...                                                                                                                              |


## Server unreachable


| ID                     | When                            | Draft                                                                    |
| ---------------------- | ------------------------------- | ------------------------------------------------------------------------ |
| `outage.body`          | No answer from the server       | Can't reach scrobblify servers right now.                                |
| `outage.retry`         | Same                            | Try again                                                                |
| `outage.continue`      | Same, no local ownership record | Continue locally anyway                                                  |
| `outage.continue.warn` | Same                            | If scrobblify server is also sending, you may get duplicates on last.fm. |


## Notices (one line above the page)

These are today's `backgroundNotice` messages, shortened. Each currently
shows in the banner; in the new design they share one alert line above the
status page or the steps.


| ID                              | When                                                | Draft                                                                                                                  |
| ------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `notice.sessionExpired`         | Ownership check needs a fresh server sign-in        | Sign in again so we can check your scrobbling progress.                                                                |
| `notice.sessionExpired.button`  | Same                                                | Fix now                                                                                                                |
| `notice.reauthUnreachable`      | Server sign-in couldn't start                       | Couldn't reach our server. Try again in a few minutes.                                                                 |
| `notice.reauthFailed`           | Server sign-in came back failed                     | Signing in to our server didn't work. Try again.                                                                       |
| `notice.reauthNeedsLastfm`      | Server sign-in with no Last.fm user                 | Sign in to Last.fm first, then try again.                                                                              |
| `notice.reauth.button`          | Generic server sign-in button                       | Sign in to our server                                                                                                  |
| `notice.liveElsewhere`          | Server says a job is running for this user          | Your import is running on our server, so this tab won't send anything.                                                 |
| `notice.handedOver`             | This browser handed its queue over, no job visible  | These tracks are now being scrobbled by scrobblify's servers.{ It has sent {done} of {total}.} Sign in to check on it. |
| `notice.staleCopy`              | This tab's queue is out of date                     | This tab is out of date. Reload to continue.                                                                           |
| `notice.handoffOtherTab`        | Another tab is handing over                         | Another tab is moving this import to our server. One moment.                                                           |
| `notice.handoffOtherTabStuck`   | That handover didn't finish                         | A handover in another tab didn't finish. Refresh in a few minutes.                                                     |
| `notice.handedOverCouldntClear` | Handed over, old local copy couldn't be deleted     | Your import is running on our server. This tab won't send anything.                                                    |
| `notice.handedOverOk`           | Handover finished                                   | Your import is now running on our server.                                                                              |
| `notice.ownershipUnknown`       | Couldn't confirm whether the server took over       | We couldn't check with our server, so this tab is on hold. Refresh in a few minutes.                                   |
| `notice.haltTimeout`            | Tab couldn't stop sending in time to hand over      | Couldn't pause this tab in time, so nothing was moved. Try again in a moment.                                          |
| `notice.atCapacity`             | Server full at handover                             | Our server is full right now. Keep going in this tab, or try later.                                                    |
| `notice.handoffFailed`          | Handover refused for another reason                 | Couldn't move this to our server. Nothing changed.                                                                     |
| `notice.handoffAbandoned`       | User came back without finishing Last.fm approval   | The move wasn't finished, so nothing changed.                                                                          |
| `notice.handoffNoToken`         | Last.fm approval came back without a token          | Last.fm didn't finish the approval, so nothing changed.                                                                |
| `notice.handoffNoSession`       | Approval came back without a session                | Last.fm didn't finish the approval, so nothing changed.                                                                |
| `notice.uploading`              | Uploading the queue                                 | Uploading your tracks… {done} of {total}                                                                               |
| `notice.handoffUnknown`         | Upload finished, result unknown                     | We can't tell if the move worked. Reload in a minute, and don't resume here until then.                                |
| `notice.uploadFailed`           | Upload failed                                       | The upload didn't finish. Nothing changed.                                                                             |
| `notice.movedBack`              | Move back succeeded                                 | Your tracks are back in this tab. Press Resume to carry on.                                                            |
| `notice.movedBack.uncertain`    | Move back, some sends unconfirmed                   | Your tracks are back in this tab. {n} may show up twice on Last.fm because we couldn't confirm them.                   |
| `notice.movedBackStuck`         | Copied back, but the server job couldn't be stopped | Your tracks are back, but our server hasn't stopped yet. Try Move back again in a moment.                              |
| `notice.moveBackFailed`         | Move back failed (error dialog)                     | Couldn't move your progress back. It's safe on our server.                                                             |
| `notice.holdOn.beta`            | Scrobble pressed while still checking (beta)        | One moment, still checking our server.                                                                                 |
| `notice.holdOn`                 | Same, not beta                                      | One moment, still getting ready.                                                                                       |

## Added after the first rewrite

| ID | When | Draft |
| --- | --- | --- |
| `choice.over60` | Server choice, more than 60 days of plays | That's more than 60 days of scrobbling, so you'll need to come back after 60 days and sign in again to finish. |
| `signin.checking.title` | Back from Last.fm after choosing | Signed in as {username} |
| `signin.checking.body` | Same, "Check for duplicates" ticked | Checking for plays already on Last.fm… |
| `signin.dupes.title` | Some plays were skipped as duplicates | {count} plays to scrobble |
| `signin.dupes.body` | Same | Skipped {skipped} that are already on Last.fm. |
| `signin.dupes.button` | Same | Start |
| `signin.nothing.dialog` | "Already scrobbling on scrobblify?", nothing anywhere (a dialog over the upload step) | We weren't able to find an active scrobblify session for you. |
| `signin.nothing.ok` | Same; closes the dialog, leaving the upload step | OK |
| `moveBack.explain.title` | "Scrobble the rest locally", this browser has no Last.fm sign-in | Scrobble the rest locally? |
| `moveBack.explain.body` | Same | Scrobblify talks to Last.fm in two ways, one for its server and one for your browser, so Last.fm will ask you to approve Scrobblify again. You won't lose your progress. |
| `moveBack.explain.yes` | Same | Continue to Last.fm |
| `moveBack.explain.no` | Same | Cancel |
| `status.needsAttention.button` | `needs_attention` (the server hit repeated errors; it can be resumed) | Try again |
| `status.noSession.otherDevice` | No server sign-in, and this browser didn't hand the import over (no progress numbers available) | Scrobblify is scrobbling for you! |
| `status.dormant.signedOut` | `dormant`, was signed out (day 60, or access revoked) before going on hold | Your sign-in to scrobblify expired. If you don't sign in before {date} we'll delete your progress from our servers (any tracks already scrobbled will stay on last.fm). |
| `status.dormant.errors` | `dormant`, was stopped by repeated errors before going on hold | Scrobblify stopped after repeated errors. Please let me know at niko@savas.ca |
| `status.newImport` | `completed` or `failed` job | Start a new import |

## Added in Plan 2 (drafts)

New strings shipped with sign-in after choosing (PR 3). Placeholder copy; rewrite in place.

| ID | When | Draft |
| --- | --- | --- |
| `beta.banner` | Every page, beta browser (`isBackgroundEnabled()`) | You're trying the scrobblify beta. Something not working, or have a suggestion? Email niko@savas.ca. |
| `beta.banner.off` | Same, link at the end of the banner | Switch it off |
| `signin.signingIn` | `/scrobble`, back from Last.fm while the token is exchanged | Signing in to Last.fm… |
| `signin.signingIn.label` | Same, screen-reader label of the spinner | Signing in |
| `upload.dupesDeferred` | Upload log, "Check for duplicates" ticked while signed out | Duplicates will be checked after you sign in. |
| `signin.checking.body` | Back from Last.fm with a selection, "Check for duplicates" ticked (spinner line above the steps; reuses the ID above) | Checking for plays already on Last.fm… |
| `signin.checking.label` | Same, screen-reader label of the spinner | Checking for duplicates |
| `signin.dupes.body` | Same, some plays were skipped; shown until the run starts (reuses the ID above; `{skipped}` is the count) | Skipped {skipped} that are already on Last.fm. |
| `signin.dupes.failed` | Same, the check failed and everything will be sent (error dialog; same text as the upload step's) | An error occurred while checking for duplicates. Proceeding with all tracks. |
| `signin.banner.nothingSent` | Sign-in banner when this browser has no saved progress (a progress file was refused for want of a session) | Nothing has been scrobbled yet. |
| `signin.retry.title` | Back from Last.fm to send or resume, and the sign-in failed (expired link or a Last.fm error) | Sign-in didn't work. |
| `signin.retry.selection` | Same, a selection was waiting to be sent | Your selection is saved. |
| `signin.retry.progress` | Same, saved progress was being resumed | Your saved progress is kept. |
| `signin.retry.button` | Same, starts the same sign-in again | Sign in again |
| `send.replaceRefused` | "Start scrobbling" while signed out, and saved progress the confirmation didn't ask about would be replaced (error dialog) | You have saved progress that would be replaced. Go back and choose Resume or Start over. |
| `send.saveFailed` | "Start scrobbling" while signed out, and the selection couldn't be saved before going to Last.fm (error dialog) | Couldn't save your selection before signing in. |

Reused unchanged: `notice.holdOn` / `notice.holdOn.beta` (today's wording) also
show when a signed-out "Start scrobbling" comes before the server check has
answered. The existing sign-in banner line "Sign in to Last.fm first, then
choose Resume." is now slightly off: after signing in from that banner the
saved progress resumes by itself.

## Added in Plan 3 (drafts)

New or changed strings shipped with the server choice (PR 4). Placeholder
copy; rewrite in place.

| ID | When | Draft |
| --- | --- | --- |
| `notice.alreadyLive` | Back from a handover chosen signed out, and the Last.fm account that approved it already has an import on the server | You already have an import running on Scrobblify. |
| `notice.alreadyLive.button` | Same; signs in to the server to show that import | Sign in to see it |
| `notice.otherTabHandover.expiring` | `/scrobble`, another tab of this browser left for Last.fm to hand over more than 3 minutes ago and hasn't come back (no server sign-in to ask with); replaces "…Please refresh in a few minutes." until the handover is an hour old | A handover started in another tab and didn't finish, so scrobbling here is on hold until it does. If that tab was closed, the handover expires within the hour: refresh then. |
| `choice.cancel` | Server choice in the "Scrobble N tracks?" dialog, closes it | Cancel |
| `confirm.laterBackground` | "Scrobble N tracks?" without the choice, re-dated plays left for later days, and the rest would fit the server | You don't have to wait for it: choose "Scrobble the rest for me" when it stops, and Scrobblify's server will send them for you, even with this tab closed. |
| `confirm.todayBackground` | Same dialog, more than today's share selected, and the rest would fit the server | You can then choose "Scrobble the rest for me" and Scrobblify's server will send the rest for you, even with this tab closed. |
| `gate.background` | Large-history gate, the server could finish it | You don't have to come back each day, though: once today's share is sent, choose "Scrobble the rest for me" and Scrobblify's server will scrobble the rest for you, even with this tab closed. |

The last three replace "Finish this in the background" with the new button's
name; the rest of those sentences is unchanged. Reused: `choice.title` also
titles the mid-run and resume offer dialog ("Scrobble {count} tracks?", the
plays left), and `signin.nothing.*` is the "nothing to resume" dialog. The
stopped panel without the offer keeps today's "Your progress has been saved
automatically — just come back to this page later and choose "Resume"."
rather than `scrobble.savedHint`. No longer shown: `notice.reauthNeedsLastfm`
(the server sign-in works without a Last.fm user now), and the old offer
dialog's consent copy and "Not now".

## Added in Plan 4 (drafts)

New strings shipped with the status page. Placeholder copy; rewrite in place.

| ID | When | Draft |
| --- | --- | --- |
| `status.noSession.stopped` | No server sign-in, this browser handed the import over, and the job isn't sending (needs a sign-in, stopped by errors, on hold, being handed back) | Your import is waiting on Scrobblify. Sign in to see why. |
| `status.checking.retry` | Under `status.checking`, once Home's job lookup went unanswered with a worker session (it asks again by itself first) | Try again |
| `status.checking.label` | Same, screen-reader label of the spinner while it asks again | Checking |
| `status.title.unknown` | Status page title when no username is known, or the handover was approved as another account than the one remembered (otherwise `returning.title`) | Scrobbling to Last.fm |
| `status.dayFull.tomorrow` | `status.dayFull` when the worker gave no next-run time | Can't upload any more due to [last.fm](https://www.last.fm) rules. Will continue tomorrow |
| `status.dormant.noDate` | `status.dormant` when the job has no deletion date | You paused your scrobbling. We'll delete your progress from our servers later (any tracks you've scrobbled will stay on last.fm) |
| `status.dormant.signedOut.noDate` | `status.dormant.signedOut` when the job has no deletion date | Your sign-in to scrobblify expired. If you don't sign in soon we'll delete your progress from our servers (any tracks already scrobbled will stay on last.fm). |
| `status.unknown` | A job state this build doesn't know (one the worker adds later); keeps "Scrobble the rest locally" and Cancel | Scrobblify is scrobbling for you! |
| `status.reason.label` | Screen-reader label of the tooltip icon holding the server's reason (`needs_attention`, `failed`) | Why? |
| `status.actionUnreachable` | Under the status line, when Pause, Resume, Try again, Cancel or a sign-in couldn't reach the server | Couldn't reach our server. Try again in a few minutes. |
| `status.signInFailed` | Under the status line, back from a refused server sign-in (Reconnect, Sign in again, Sign in) | Signing in to the background service didn't work. Please try again. |
| `takeBack.downloading` | `/scrobble`, while "Scrobble the rest locally" takes the progress back (spinner line above the steps) | Downloading progress from scrobblify servers... |
| `takeBack.downloading.label` | Same, screen-reader label of the spinner | Downloading progress |
| `takeBack.stuck` | Take-back copied the tracks back but the server job couldn't be stopped (error dialog, then back to the status page) | Your tracks were copied back, but the background import could not be stopped, so this browser will not resume them yet. Use "Scrobble the rest locally" again in a moment. |
| `takeBack.signInFailed` | "Scrobble the rest locally" through Last.fm, and the sign-in failed (error dialog, then back to the status page) | Couldn't move your progress back. It's safe on our server. |
| `status.pending` | `pending`: approved on Last.fm, the browser's upload not finished (nothing sends yet; Cancel is the only button, and it rechecks every 30 seconds) | Uploading your tracks… |
| `status.pending.stalled` | `pending` for 5 minutes or more: nobody is uploading to it (a second Last.fm approval that got no session, #182); Cancel is still the only button | This upload didn't finish. Cancel it to start again. |

Reused: `status.checking` is now shown (with `status.checking.retry`) when
Home can't get an answer about the job, rather than the start page.
`notice.moveBackFailed` is the line of an `exporting` job whose take-back
failed in this tab, with "Scrobble the rest locally" to try again, and
`takeBack.signInFailed` is its text too. `takeBack.downloading` is
`status.exporting`'s text. `status.noSession` (with `status.noSession.hint` under it) is now
only shown while the job is sending; a paused job gets `status.paused` with
the same hint. `status.dayFull`'s `{time}` names the day when the next run
is past local midnight ("12:20 AM tomorrow", "12:20 AM on Friday"). The
"last.fm" in `status.dayFull` and the "Last.fm" in `status.rejected` link to
https://www.last.fm.

Changed from the tables above: the title is `returning.title` ("Scrobbling
to {username}"), and `active` and day-full jobs show
`returning.server` ("Scrobbling remotely, it's safe to close this tab.")
under the line instead of `status.safeToClose`; a `pending` job shows
`status.pending` with nothing under it. `status.rejected` is part of
the completed line ("Done · {n} rejected by Last.fm…"). `status.noSession.otherDevice`
gets `status.noSession.hint` under it. `takeBack.stuck` replaces
`notice.movedBackStuck` (today's wording, with the new button name), and
`status.actionUnreachable` and `status.signInFailed` are today's
`notice.reauthUnreachable` and server sign-in failure texts, now shown on
the status page. Not shown any more: the `/scrobble` job banner's copy (its
headlines, "{done} of {total} scrobbled", "Should finish in about {n} days",
"Next batch around…", "Last checked", the on-hold explanation, and the
Pause, "Resume on the server", "Reconnect Last.fm", "Take my progress back"
and Refresh buttons).
