# Hermes PR Review

A Manifest V3 extension for GitHub.com and Chrome 155 or later. It uses TypeScript, Vite, and CRXJS.

## Update an unpacked copy

Replace the files in the existing extension folder. Keep its path and Chrome profile unchanged. Select **Reload** on the extension card in `chrome://extensions`. Refresh the GitHub page. Version 0.2.0 starts saving reviews locally. Version 0.1.0 used temporary storage, so a reload cannot recover its previous reviews. Existing conversations stay in Hermes according to its retention policy.

## Set up

1. Unzip the extension archive into a permanent folder. The folder must contain `manifest.json`.
2. Open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose that folder.
3. Open **Hermes PR Review** from the Chrome Extensions menu.
4. Enter the Hermes API address, API server key, and Web UI address for the same Hermes profile.
5. Choose a model ID, thinking effort, and model speed, or keep the server defaults. Save and grant the requested host access.
6. Expand **Allow this extension on the API server**. Add the displayed `chrome-extension://…` origin to the server's `API_SERVER_CORS_ORIGINS` allowlist. Preserve existing entries. Restart the API server if its settings changed. Do not use a wildcard.
7. For local Hermes, run `hermes webapp`. Keep the signed-in Webapp tab open in the same Chrome window as GitHub. Match the exact hostname and port shown in Chrome. `localhost` and `127.0.0.1` are different origins.

The API address normally uses port `8642`. The Webapp normally uses port `9120`. The extension accepts HTTPS or loopback HTTP. Use base addresses without keys, query strings, or session fragments. The API key is the Hermes **server** key, not a provider key. Never paste it into a PR or a chat.

## Use

Reload existing GitHub tabs after installation. On a pull request, select **Review with Hermes**. Only an explicit click starts a review. Edit **Review prompt** in Options to change the instructions for new individual and batch reviews. The extension appends the PR link automatically. Existing reviews and queued requests retain their original prompt. Clear the field and save to restore this default:

```text
Review this PR for simplicity and verifiablity.

https://github.com/OWNER/REPO/pull/NUMBER
```

The extension removes tab suffixes, filters, and fragments. It sends no GitHub cookies or diff. Hermes needs its own read access to the repository. Use a trusted, read-only review profile. The extension never submits a GitHub comment or grants tool approvals.

The result appears below the button as formatted Markdown, even if Hermes wraps the whole review in a Markdown code block. Select **Open session** to place the real Hermes Webapp beside GitHub. Local Hermes stores sign-in per tab. Chrome duplicates a matching Webapp tab without exposing its token to the extension. A remote HTTPS Webapp opens directly and may require sign-in. If the PR already belongs to a split, separate it first.

## Leave and resume

On a repository's **Pull requests** list, select up to 25 visible PRs and click **Review selected**. Wait for the queue confirmation before leaving the page. Each selected PR gets its own review and Hermes session. The list marks queued, running, and completed reviews. Open a PR to read its saved result and resume its session. The batch skips PRs with a saved review or work already in progress. Use **Review again** on the PR to replace its saved review.

**Model speed** applies to new individual and batch reviews. Select **Hermes default**, **Normal**, **Fast (Priority)**, or **Ultrafast**. Speed does not change thinking effort. Faster tiers require support from the model, provider, and account, and can cost more.

Close the PR tab at any time after Hermes accepts the request. The extension checks the same run in the background. If Chrome closes, the saved run ID lets the extension continue checking when Chrome reopens.

Return to the same PR in the same Chrome profile. The saved review, timestamp, and **Open session** appear on any PR tab. Reading a completed review does not contact Hermes. **Open session** uses the original conversation, including follow-ups. For local Hermes, reopen the signed-in Webapp tab after a browser restart.

**Review again** explicitly starts a fresh review in a new session. Select it after new commits. The extension does not detect new commits automatically.

## Data and recovery

- The worker sends `POST /v1/runs` with an idempotency key. It uses `GET /v1/runs/{run_id}` to check progress. Chrome alarms start explicitly queued batch reviews and check progress without an open PR. Opening a PR or its list never queues a review.
- The session link uses the returned `session_id`, not the run ID. Use a Hermes instance that supports the Runs API and Webapp session routes.
- The key stays in trusted extension storage on this device. Chrome local storage is not a password vault. The extension saves the review text, session ID, and timestamp locally for each PR. It does not sync them between devices. Changing the API address or key starts a separate set of reviews. Changing the model or thinking effort does not invalidate a saved review. Hermes controls retention of the actual conversation.
- If a request loses its response, **Retry** reuses its admission key. After a polling interruption, **Retry** resumes that run. A terminal failure requires a new review.
- HTTP 401: check the API server key. HTTP 403: check the exact extension origin and server allowlist. Moving the unpacked folder can change the extension ID.
- If Hermes requests approval, resolve it in Hermes. The extension does not approve actions automatically.

## Build from source

Use Node.js 24.14+ and npm. Install the locked dependencies with `npm ci --ignore-scripts`. Run `npm test` and `npm run build`. The build runs `npm run check` (Biome and strict TypeScript checks) and writes the unpacked extension to `dist/`. Load `dist/`, not the source folder. `npm run dev` starts Vite for local development.

Run `npm run lint` to check for lint issues or `npm run format` to format files. Run `npm run fix` to format files, organize imports, and apply safe lint fixes. Use `npm run check` to verify the result without changing files.

The tests use Node's test runner, jsdom and local HTTP fixtures. They require no accounts or provider keys. To check in Chrome, close a PR tab while a review runs. After the background check, restart Chrome. Reopen the PR on another tab and verify the saved result and original conversation in Split View.
