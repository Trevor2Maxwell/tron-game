# Light Cycle Battle repository guidance

## Start here

- Use the [developer guide](docs/developer-guide.md) for the code map, local setup and test flows.
- Run `node --test` for the Zoom launch and client-auth unit tests. Use a real Zoom meeting to verify changes to sign-in, hosting, invitations or the host play window.
- Make Zoom game changes in this repository. Make company website and game library changes in [NerdMetrics-Webpage](https://github.com/Trevor2Maxwell/NerdMetrics-Webpage).

## GitHub and production releases

GitHub is the source of truth for the game code and release history. Fly.io runs the customer-facing game and holds its persistent SQLite database on the `/data` volume. Keep the two services separate. Codex coordinates the handoff with a GitHub pull request and a separate Fly.io CLI deployment.

1. Put project changes on a branch and open a pull request targeting GitHub's default branch, currently `main`. Record the change and verification in the PR so the history is easy to review and revert.
2. For a production release, fetch the latest GitHub `main` after the release PRs merge. Use a clean checkout of that exact commit and verify the release checks for that revision.
3. Run the Fly.io deployment manually for `tron-game-zoom` using the [deployment checklist](DEPLOYMENT-CHECKLIST.md). Preserve the existing `/data` volume. GitHub Actions can run checks, while Codex runs the separate deployment command.
4. Verify the live app and record the deployed Git commit SHA and Fly.io release number. To revert a change, open and merge a revert PR, then deploy the resulting `main` commit through the same process.

See the [project README](README.md) for the overview and the [architecture diagram](output/pdf/light-cycle-battle-architecture.pdf) for how the game and storage fit together.
