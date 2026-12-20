# Pull request walkthroughs

Give someone enough evidence to judge a change without checking out the branch.
Record the final working interactions for a UI change or another experience that
needs human judgment, such as a terminal wizard. For a purely static result, show
the affected states in stills. Skip this for internal changes with no observable
effect to review.

## Decide what to show

Start from the diff and acceptance criteria. List each affected entry point,
control and outcome. Include changed defaults, alternate layouts, keyboard paths,
errors, recovery and persistence where they apply. Map each scenario to a clip or
timestamp and the check that establishes the result. A successful error scenario
shows the expected error and the way out.

For example, a color picker whose choice lasts only in the preview might have
this index. The last column covers facts a viewer cannot reliably infer by eye.

| Start | What to watch | What the checks establish |
| --- | --- | --- |
| 0:00 | Try each color by keyboard, then reset | Reset restores the original pixels |
| 0:29 | Open the narrow layout and select each swatch | All choices and Reset are reachable |
| 0:48 | Move the item, save, switch items and reopen | The move persists and the save request omits color |
| 1:14 | Disable graphics and turn the item | The form still works with the preview unavailable |

## Capture and review

- Use the repository's normal runner, fixtures and admission rules. Record during
  the existing validation run where possible. Keep assertions on. Use synthetic
  data and frame only the app. Keep credentials, personal details, notifications
  and unrelated windows out of the recording.
- Show the starting state, action and visible result at a readable pace. Make
  focus, clicks and small controls legible. Aim for about a minute, splitting
  longer flows into named parts as needed to cover every scenario. Keep setup,
  failed attempts and debugging out of the published footage.
- Watch the finished clips against the list. Fix unexpected behavior and rerun
  affected scenarios. Check for leaks before uploading, including in filenames
  and audio. Identify simulated conditions and distinguish a narrow browser
  window from a physical phone. State any failed or untested cases in the PR.

## Publish on the pull request

Use one GitHub [pull request artifact](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts)
named **UI walkthrough**. Give the reviewer one concrete question in the PR
summary, such as “Is it clear the color will disappear on save?” Point to
**Artifacts → UI walkthrough** in the initial body when planning an upload.
Share the verified link in the handoff or an authorized PR comment. Editing the
body just to add the URL restarts AFD's checks. Correct a misleading pointer if
publication fails. Keep required tests, independent reviews, screenshots and
existing owner holds in place. This practice adds no human approval step.

**Factory route.** Factory agents write only through the [factory gateway](factory-gateway.md).
Keep required experience screens. The gateway's `evidence-publish` accepts
images and a README for an issue. It cannot attach video to a PR. Until an
authorized route supports video, put the coverage, available evidence and the
upload gap in the handoff for the PR body. Never use personal credentials or
direct GitHub writes to work around the gateway.

**Interactive route.** Use `gh pr-artifact publish` only when authorized to
share evidence on the PR you opened or resumed. This attaches review material
to that PR. Release and package publishing stay with the maintainer.

GitHub enables **Feature preview → Pull Request Artifacts** per account. Check
access for the publisher and intended reviewers. Uploads need repository write
access. Use an authenticated GitHub CLI with the
[extension](https://github.com/github/gh-pr-artifact) installed
(`gh extension install github/gh-pr-artifact`).

Put `walkthrough.md` and the H.264 MP4 files together outside the checkout.
Include the question, duration, environment, timestamp index and check results.
Put each reference on its own line with blank lines around it, for example
`![](./preview.mp4)`. Pass one `--attach` per file.

After the final push, verify that the PR head matches the tested revision.
A message-only squash can change the SHA. Reuse footage only after proving the
trees identical and the runtime inputs unchanged. Otherwise revalidate and
recapture the affected flows. Set `PR_URL` to the full PR URL and `TESTED_SHA`
to the full verified head SHA. Run from the media directory.

```sh
gh pr-artifact publish "$PR_URL" --name 'UI walkthrough' \
  --commit "$TESTED_SHA" --body-file walkthrough.md --attach ./preview.mp4
gh pr-artifact list "$PR_URL" --json number,name,commitOid,url
```

Check the returned commit and open the artifact. Verify the uploaded clips play
or download and decode them. State which you checked. A successful download by
the publisher alone leaves reviewer access unconfirmed. After a new push,
recheck coverage and update the same artifact under the same account. Never
present an earlier head's recording as current.

If the preview is unavailable or access is uncertain, an authorized interactive
publisher can attach the safe MP4 directly to the PR. If sharing video is unsafe
or unsupported, include safe stills or reproduction steps instead. Report gaps
and the checks that ran in the PR or handoff. Keep test failures visible even
when a different take passed.

## Storage and lifetime

Leave the final walkthrough with the PR after merge or close, subject to the
repository's retention policy. Keep recordings out of Git and Git LFS. Use
temporary storage for raw takes and clean them up under the host's rules after
verification. Keep the scenario list and results in the PR's test plan so the
decision survives a missing video.

Treat [attachments](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files)
on public repositories as public. GitHub's PR artifacts are in preview. Do not
assume a fixed expiry, permanent availability or that replacing a report erases
old uploads. Follow the repository's incident process for an accidental disclosure.
