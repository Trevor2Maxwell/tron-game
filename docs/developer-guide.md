# Light Cycle Battle developer guide

Start here when changing the Zoom game. Read the [repository instructions](../AGENTS.md) for pull requests and production releases.

## Pattern for new Nerd Metrics Zoom games

- Design for remote play in a shared Zoom meeting. Each player uses their own device. Coordinate the game on the server so the group gets the feel of couch co-op while each player keeps their own controls and private inputs.
- Let the host sign in through Zoom and manage the lobby, invitations, and rounds. Verify the host’s Zoom identity, meeting context, and hosting access on the server. Guests can join from a browser using the host’s invite link.
- Package each game in Docker for its own Fly.io app. Keep the public library listing, instructions, support, and policies on the Nerd Metrics website.
- Playtest with a host and guests on separate devices in a real Zoom meeting. For simultaneous games, check that players can work independently, that submissions advance everyone together, and that hidden material appears at the intended reveal.

Drawing Telephone uses this pattern. Each player starts with a different prompt. Everyone draws or guesses at the same time, and each completed entry passes one seat to the right. After each chain visits every seat, the game reveals the whole progression. Custom prompts and used-prompt tracking belong to the active room.

## Where to make changes

| Area | Files |
| --- | --- |
| Public preview, Zoom meeting side panel, guest join, host play window and canvas rendering | [`index.html`](../index.html) |
| HTTP routes, lobby authorization, WebSocket messages, game simulation and SQLite | [`web-server.js`](../web-server.js) |
| Zoom launch context and client sign-in | [`zoom-meeting.js`](../zoom-meeting.js) and [`zoom-client-auth.js`](../zoom-client-auth.js) |
| Game server configuration and image | [`fly.toml`](../fly.toml) and [`Dockerfile`](../Dockerfile) |
| Company site, game library card, terms and privacy pages | [NerdMetrics-Webpage repository](https://github.com/Trevor2Maxwell/NerdMetrics-Webpage) |

The [architecture diagram](../output/pdf/light-cycle-battle-architecture.pdf) shows how the game, Zoom and storage fit together. The Python files are from the legacy desktop version.

## Run locally

From the repository root, run the Zoom launch and client-auth unit tests with Node.js. These use Node's built-in test runner and need no credentials or dependency install.

```sh
node --test
```

To open the browser preview, use Docker from the repository root. The container installs the locked dependencies and uses a dedicated local volume for SQLite.

```sh
docker build -t light-cycle-battle-dev .
docker run --rm -p 127.0.0.1:3000:3000 -v light-cycle-battle-dev:/data light-cycle-battle-dev
```

Open [localhost:3000](http://localhost:3000/) to check the public preview and its layout. Use only the local volume for local work. The Zoom OAuth callback is built from `GAME_ORIGIN` in `web-server.js`, so a local preview does not exercise Zoom sign-in. To test OAuth on a separate host, use the Zoom development configuration and match its home and callback URLs to the test origin.

## Zoom host and browser guests

1. In a Zoom meeting, the host launches Light Cycle Battle from the **Apps** menu. The side panel holds the sound, player limit and invitation controls. The server checks the Zoom launch context and the host's access when creating a lobby.
2. **Copy Lobby Link** gives the host a guest link to paste into Zoom chat. Guests can join in a browser with a display name. They do not need to own the game.
3. **Start Game** opens a separate host play window. The game waits for that window to connect before the round starts. Keep the host play link private and use the guest link for invitations.

The browser and Zoom client use the game's HTTP origin and its `/ws` WebSocket endpoint. Keep lobby permissions and game state authoritative on the server when changing client controls or messages. Live room state is in memory. Hosting entitlements, login sessions and OAuth tokens use SQLite at `/data/tron.db`.

## Verify a change

- For UI changes, check the public preview in a desktop browser and at a narrow viewport. For game changes, check the lobby and in-round views affected by the change.
- For Zoom, lobby or auth changes, use a real Zoom meeting. Launch from **Apps**, create a lobby, join from a separate browser with the guest link, then use **Start Game** and confirm the host window and guest both enter the round. Retest any sign-in or invitation path that changed.
- Put the checks you ran and any remaining manual checks in the pull request. GitHub runs the production dependency audit and CodeQL. See the [deployment checklist](../DEPLOYMENT-CHECKLIST.md) for Fly.io release and live verification steps.
