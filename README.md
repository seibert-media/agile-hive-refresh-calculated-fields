# Refresh calculated fields

Refreshes the calculated Agile Hive fields of all work items directly after the app migration from Agile Hive DC to Agile Hive Cloud:
WSJF Value, Exposure, Residual Exposure, Involved Units, PI Involvement and Estimated Completion Date.

Agile Hive Cloud calculates these fields in the background, which runs into the rate limits of Atlassian after the many updates of a migration.
The fields are also calculated when a work item is opened in the issue view, which this script automates:
it opens all Agile Hive work items except subtasks in a browser and waits until the calculated fields show their values instead of a loading skeleton.

Before opening the work items, the script adds the calculated fields to the view screens of the Agile Hive projects, as Jira only shows the fields on the screen of a work item and Agile Hive only calculates the shown fields.
The migration keeps the screens of Agile Hive DC, which lack these fields. See [Screens](#screens).

The work items are opened layer by layer, as the higher layers aggregate the values of their children, and within a layer from the newest to the oldest:

1. team and shared service
2. ART
3. solution
4. portfolio

The script is published in the public GitHub repository [seibert-media/agile-hive-refresh-calculated-fields](https://github.com/seibert-media/agile-hive-refresh-calculated-fields).
Each of its [releases](https://github.com/seibert-media/agile-hive-refresh-calculated-fields/releases) contains the source of a version and the executables built from it.
[`CHANGELOG.md`](CHANGELOG.md) lists the changes of each release.

## Requirements

- Google Chrome or Microsoft Edge for the executable, or [Node.js](https://nodejs.org/) 24 or later to run the script from source
- A Jira administrator who can browse all projects with Agile Hive work items, ideally a dedicated user, as the rate limits apply per user

## Screens

The script adds each missing calculated field to the first tab of the view screen of the work types that Agile Hive Cloud shows the field for:

| Layer               | Work types                               | Calculated fields                                                     |
| ------------------- | ---------------------------------------- | --------------------------------------------------------------------- |
| Portfolio           | all except Milestone                     | WSJF Value                                                            |
| Solution            | all except Objective, Risk and Milestone | WSJF Value, PI Involvement                                            |
| ART                 | all except Objective, Risk and Milestone | WSJF Value, Involved Units, PI Involvement, Estimated Completion Date |
| ART                 | Objective                                | Estimated Completion Date                                             |
| Team                | all except Objective, Risk and Milestone | PI Involvement                                                        |
| Shared service      | all                                      | Estimated Completion Date                                             |
| Solution, ART, team | Risk                                     | Exposure, Residual Exposure                                           |

Subtasks get no calculated fields. Fields already on any tab of the screen stay where they are.
The script lists the fields it adds per screen. You may remove them from the screens again after the run, the stored values stay, but they are no longer shown or recalculated.

## Usage

### Executable

Download the executable for your platform from the [latest release](https://github.com/seibert-media/agile-hive-refresh-calculated-fields/releases/latest) and run it:

```shell
chmod +x refresh-calculated-fields-darwin-arm64
./refresh-calculated-fields-darwin-arm64 --site https://example.atlassian.net
```

The executables are built from the source of the release by its [release workflow](.github/workflows/release.yml). `SHA256SUMS` of the release lists their checksums, e.g. to verify a download with `sha256sum --check --ignore-missing SHA256SUMS`.
The executable opens the work items in the installed Google Chrome, use `--browser msedge` for Microsoft Edge.

On macOS, the executable is only signed ad hoc, so macOS blocks it after a download until it is allowed in the system settings under Privacy & Security, or its quarantine is removed with `xattr -d com.apple.quarantine <executable>`.
The Linux executables need the library `libatomic1`, which desktop distributions usually include, e.g. `apt install libatomic1` on Debian or Ubuntu.

### Source

Review the scripts in [`src`](src), starting with [`refresh-calculated-fields.ts`](src/refresh-calculated-fields.ts), before running them. It only depends on [Playwright](https://playwright.dev/) to control the browser and [Clack](https://bomb.sh/docs/clack/packages/prompts/) to structure its output.

```shell
npm install
npx playwright install chromium
npm start -- --site https://example.atlassian.net
```

A browser window opens to log in to Jira. The login stays in the browser profile `.browser-profile`, no credentials are part of the script, its arguments or its output.

| Option       | Description                                                                                                                         | Default                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `--site`     | URL of the cloud site                                                                                                               |                                                           |
| `--parallel` | Number of work items opened at the same time, 1 to 5                                                                                | 4                                                         |
| `--delay`    | Seconds to wait in each view before opening the next work item                                                                      | 1                                                         |
| `--profile`  | Browser profile directory that keeps the login                                                                                      | `.browser-profile`                                        |
| `--progress` | File listing the refreshed work items, which are skipped when running the script again                                              | `progress-<site host>.txt`                                |
| `--browser`  | Browser to open the work items in: `chromium` installed by Playwright, or the installed `chrome` or `msedge`                        | `chromium`, `chrome` in the single executable application |
| `--dry-run`  | Searches the work items, but simulates refreshing them without adding fields to screens, opening work items or writing the progress |                                                           |

More views at the same time raise the risk of rate limits, which affect all users of the site.
Without the script, the fields are also calculated over time when users open and update the work items.

The script shows a progress bar over all layers with an estimation of the remaining time, based on the time per work item so far.
When the fields of a work item are still loading after 30 seconds, mostly because of rate limits, all views pause and the work item is opened again later, up to 5 times, before the script continues with the next layer. The pause doubles with each timeout in a row, from 1 up to 8 minutes, and each view waits up to a quarter of the pause longer at random, so the views don't hit the rate limits at the same time again.
Running the script again skips the refreshed work items and retries the ones that still timed out or failed.
Delete the progress file to refresh all work items again.

## Single executable application

The script can be built into single executable applications, which run without installing Node.js and the dependencies:

```shell
npm run build:executable -- --target darwin-arm64,darwin-x64,linux-x64,linux-arm64,win-x64,win-arm64
```

Without `--target`, it builds for the current platform. The build needs Node.js 25.5 or later and writes `dist/refresh-calculated-fields-<target>`, with `.exe` for Windows, and `dist/THIRD-PARTY-LICENSES.md`.
Executables for other platforms are built from the official Node.js binaries of the same version, which the build downloads, verifies against the checksums of the release and caches in `dist/node`.
Executables for macOS can only be built on macOS, as they need to be signed.
The executables of a release are built natively on each platform by the [release workflow](.github/workflows/release.yml).

## License

The script is licensed under the [GNU General Public License v3.0](LICENSE).
The executables also contain Node.js and the dependencies of the script, whose licenses are listed in `THIRD-PARTY-LICENSES.md` of each release.
