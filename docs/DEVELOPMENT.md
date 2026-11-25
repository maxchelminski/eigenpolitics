# Local development

## View the explorer

The frontend is plain HTML, CSS, JavaScript, and checked-in JSON. It does not require npm, a frontend build, an account, or a data-service credential.

With Python 3.11 or newer installed, run this from the repository root:

```bash
python scripts/serve.py
```

Open [localhost:4173](http://127.0.0.1:4173). Stop the server with `Ctrl+C`. The server serves only `site/` and binds to the loopback address by default.

On Windows:

```powershell
.\scripts\start.ps1 -OpenBrowser
```

Both launchers resolve paths from their own location, so they also work when invoked with an absolute path from another directory. If PowerShell's script policy prevents the convenience launcher from running, use the Python command.

An alternate port is available:

```bash
python scripts/serve.py --port 4174 --open
```

Use an HTTP server instead of opening `site/index.html` as a file: the application fetches its JSON over HTTP.

## Optional local automatic refresh

Install the dependencies described below, then enable the refresh loop:

```bash
python scripts/serve.py --refresh-hours 6
```

The equivalent Windows launcher command is:

```powershell
.\scripts\start.ps1 -Live -OpenBrowser
```

The server immediately starts a background `refresh_data.py --congress current --refresh` subprocess. After each attempt completes, it waits the configured number of hours before trying again. Only one refresh runs at a time; each attempt has a 20-minute timeout. Output and failures are logged in the server terminal. The HTTP server keeps serving the available snapshot during this work.

`--refresh-hours` accepts a finite positive number, including fractions. Omit it to serve the existing files without automatic refresh. `Ctrl+C` stops the server and terminates an active refresh subprocess.

This is an in-process convenience, not an installed operating-system schedule. It runs only while the server is running and the computer is awake; closing it or restarting the computer ends the loop. Voteview may publish data later than the Senate's latest activity, so a successful fetch does not imply that every recent vote is available.

The browser periodically checks the published data manifest; reload the page to check immediately. No HTTP endpoint can start a refresh. The server's timer and explicit command-line actions control updates.

## Refresh the underlying data

Viewing the included snapshot uses only the Python standard library. Recomputing it requires the scientific Python dependencies:

```bash
python -m venv .venv
```

Activate the environment:

```powershell
# Windows PowerShell
.\.venv\Scripts\Activate.ps1
```

```bash
# macOS or Linux
source .venv/bin/activate
```

Then install dependencies and refresh the current Congress:

```bash
python -m pip install -r requirements.txt
python scripts/refresh_data.py --congress current --refresh
```

The refresh downloads current Voteview inputs, computes the selected Senate's graph and spectral results, and recomputes the chronological alignment of all available Congresses from their raw coordinates. Other Congresses retain their graph calculations; a change to an early map can update later aligned positions. Reload the browser to use the new snapshot. The browser does not poll Voteview; the data timestamp records when the pipeline last retrieved its inputs.

See the command's current options:

```bash
python scripts/refresh_data.py --help
```

Source downloads are cached locally under `.cache/`, which is excluded from Git. The `--refresh` flag asks for new source data rather than reusing that cache. Keep generated `site/data/` snapshots under version control when you want a reproducible repository state.

The GitHub Pages workflow also commits `site/data/` to `main` when scheduled or manual refreshes find changed source content. Before starting local changes, run `git pull --ff-only origin main` to include those bot commits. The hosted job refreshes the current and previous Congress every six hours; it retains older analyses in Git and realigns the complete history. It does not rely on a persistent source cache. Timestamp-only refreshes deploy without a commit, so the site's retrieval timestamp can be newer than the copy in Git. See [deployment and update behavior](DEPLOYMENT.md#how-the-hosted-data-stays-current).

After a methodology/schema change, rebuild all published Congresses with `python scripts/refresh_data.py` before committing. This can reuse validated local source caches; add `--refresh` to download fresh inputs for the whole history. A partial refresh cannot mix incompatible method versions. Check the snapshot without contacting Voteview with `python scripts/refresh_pages.py --check`.

## Project layout

| Path | Purpose |
| --- | --- |
| `site/index.html` | Explorer page structure |
| `site/styles.css` | Responsive visual design |
| `site/app.js` | Data loading, controls, and charts |
| `site/data/index.json` | Available Congresses and aggregate history |
| `site/data/congresses/` | Detailed generated snapshot for each Congress |
| `site/research/thesis.pdf` | Unmodified copy of the original thesis for the site's PDF link |
| `scripts/refresh_data.py` | Source download and spectral analysis |
| `scripts/refresh_pages.py` | Hosted current/previous refresh, snapshot validation, and content-change detection |
| `eigenpolitics/` | Reusable analysis, source-validation, and command-line implementation |
| `scripts/serve.py` | Local static server |
| `scripts/start.ps1` | Windows convenience launcher |
| `tests/` | Data and mathematical regression tests |
| `docs/images/` | Real screenshots and generated figures |
| `.github/workflows/` | Validation and opt-in six-hour Pages refresh/deployment |
| `.github/actions/wait-for-pages-artifact/` | Bounded artifact readiness check and its isolated Node dependency lockfile |

The four original files remain at the repository root so their original names and contents are preserved.

## Checks

```bash
python -m unittest discover -s tests -v
python -m compileall -q scripts eigenpolitics
python scripts/refresh_pages.py --check
node --check site/app.js
node --test .github/actions/wait-for-pages-artifact/index.test.cjs
```

Tests should run without downloading live data. Network retrieval is a separate operation so upstream downtime does not turn mathematical regression checks into flaky tests.

The artifact readiness tests use a simulated clock and artifact client, so they need no GitHub credentials or dependency installation. The actual action runs on Node 24 in the deployment job and installs its separately locked official `@actions/artifact` dependency there. It checks GitHub's internal artifact listing before the Pages deploy action runs; see [deployment behavior](DEPLOYMENT.md#how-the-hosted-data-stays-current).

After changing the interface, inspect it at desktop and narrow mobile widths. Check loading and error states, change Congress, search for a member, and verify that the selected member's numbers match the generated JSON.

### Browser checks and screenshots

The optional Node development dependency is locked in `package-lock.json`. With Node 22+:

```bash
npm ci
npx playwright install chromium
```

Keep the local server running in another terminal, then run:

```bash
npm run test:browser
npm run screenshots
```

These checks exercise live timeline input, clickable Congress points, keyboard navigation, the separate Geometry and Aligned tabs, fixed global frames, zoom and pan, selection clearing, rapid-selection races, failure rollback, minimum-vote exclusions, search, comparison, downloads, and narrow layouts. The screenshots command replaces the application screenshots under `docs/images/` with real captures of the current snapshot.

The slider indexes the available manifest entries, so gaps in historical data do not create invalid selections. Requests carry a selection counter: only the latest selection can replace the chart, and a failed latest request restores the last displayed Congress. In-flight loads are shared and scoped to the manifest generation. Plot bounds are calculated during publication from all retained snapshots, so the browser does not download every Congress merely to establish a fixed plotting frame.

Geometry is the default tab and displays the original eigenvector coordinates. The separate Aligned tab uses the rigid transformations calculated in the pipeline, leaving the original node coordinates and graph statistics intact. Network and Brokerage also use the original coordinates. Switching tabs never refits the model in the browser. A missing adjacent Congress or a degenerate overlap starts a new segment, so member trails in Aligned must not connect separate segments. See [Methodology](METHODOLOGY.md#alignment-through-shared-senators) for the fitting rule and interpretation.

Generated node `x`/`y` fields remain raw; `aligned_x`/`aligned_y` contain the linked coordinates. Each Congress's `alignment` object stores its segment, reference, anchors, transform, and fit diagnostics. The manifest's `axis_bounds` and `aligned_axis_bounds` provide fixed frames for raw and aligned modes respectively. Publication always reruns alignment from raw coordinates for the complete available history, even after a partial source refresh.

All four main-chart views support zoom from 1× to 8× with the toolbar or mouse wheel, plus dragging to pan. Each view retains its own viewport across Congress changes; Reset returns it to the manifest's global bounds. Comparison charts stay at the global bounds. Plot contents are clipped to the drawing rectangle. A click on empty plot space clears the tracked senator; dragging to pan must not clear the selection.

To use an installed Edge browser on Windows instead of downloading Chromium:

```powershell
$env:BROWSER_CHANNEL = "msedge"
npm run screenshots
```

Set `SITE_URL` to test another local server address. For data figures, install `python -m pip install -e ".[figures]"` and run `python scripts/render_figures.py --svg`. Figure generation reads the existing JSON without downloading data.

## Common issues

| Symptom | Fix |
| --- | --- |
| Python is not recognized | Install Python 3.11+, or use the Windows `py -3` launcher. |
| Port 4173 is already in use | Add `--port 4174`. |
| Browser reports a data-loading error | Use the local HTTP server and check that `site/data/index.json` exists. |
| Results still show an older retrieval date | Run the refresh command or start the server with `--refresh-hours 6`, then inspect the logs and reload the page. The default server command does not refresh data. |
| Download or refresh fails | Check the command's error, network access, and Voteview availability. The checked-in snapshot remains available for local browsing. |
| A chart differs from the thesis | Read [the method and interpretation notes](METHODOLOGY.md); the companion uses refreshed inputs and an explicit implementation. |
