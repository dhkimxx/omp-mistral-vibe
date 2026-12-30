# omp-mistral-vibe

Run `mistral-vibe/*` models in [omp](https://github.com/can1357/oh-my-pi) through Mistral's official `vibe-acp` agent. Vibe owns the login, model access and subscription. omp runs the tools and asks for approvals.

| | `mistral-vibe/*` | `mistral/*` |
| --- | --- | --- |
| Model provider | This plugin, over ACP | Built into omp, over the Mistral API |
| Login | Run `vibe` and sign in to Vibe | omp's `/login mistral` or API key |
| Usage | Vibe allowance, including weekly limits when available | API budget via [omp-mistral-api-usage](https://github.com/dhkimxx/omp-mistral-api-usage), installed separately |

This plugin **never switches to the API**. To keep inference on Vibe, select a `mistral-vibe/*` model and remove any personal retry/fallback rules pointing to an API model. The plugin never edits those rules. If you want a hard spending ceiling, also turn off pay-as-you-go in Mistral: Vibe can bill overages on its own plan even with no API fallback.

## Install

Use omp 19.9 and a recent [Mistral Vibe CLI](https://docs.mistral.ai/vibe/code/cli/work-with-cli) with ACP account support (3.2.1 or newer; 3.2.9 recommended).

```sh
uv tool install mistral-vibe   # skip if already installed
vibe                         # sign in, check /whoami, then exit
omp plugin install github:dhkimxx/omp-mistral-vibe
omp models mistral-vibe
omp usage --provider mistral-vibe
```

Restart omp. Choose a model in `/model`, or run `omp --model mistral-vibe/mistral-large-4-0 -p 'Hello'`. No omp Mistral credential is needed. `vibe` must use a Vibe account, not a workspace API key. An exported `MISTRAL_API_KEY` is not passed to `vibe-acp`.

The plugin looks for Vibe's login marker or `.env` before registering models. Login is verified when an ACP session opens. Run `vibe --setup` and restart omp after signing in, switching accounts or changing profiles. Profiles using the system keyring or a Vibe-managed `.env` are supported. The plugin does not copy file-only OIDC tokens. It uses omp's keyless marker; it does not write a key to omp's credential store.

### Replacing `omp-mistral`

```sh
omp plugin uninstall omp-mistral
omp plugin install github:dhkimxx/omp-mistral-vibe
```

Restart any previously running sessions to unload the old extension. Keep your `mistral-vibe/*` model IDs, `~/.omp/mistral-vibe` and existing logins. The old combined usage row, reserve check and injected fallback chains are gone.

## Usage and costs

- `/usage` and `omp usage --provider mistral-vibe --json` show the Vibe allowance. The status bar follows the active provider.
- Vibe reports percentages used, reset times and overage policy via ACP `_account/read`. A standalone usage query opens a short-lived session without sending a prompt. If the account has no visible allowance, no percentage is invented. An exhausted allowance is reported, not used as a plugin-side preflight cutoff.
- Model sizes, image support and effort levels come from Vibe's catalog. A small bootstrap list is used until a usable catalog is available. Refresh the catalog in `vibe` and restart omp after a plan change.
- Dollar costs on **messages** are token-price equivalents from omp's matching model rate card, not Vibe invoices or allowance deductions. Zero may mean no matching price was available.

## Isolation and settings

Vibe runs in a managed home under `~/.omp/mistral-vibe/home`. Its native tools are disabled there. The plugin mirrors the non-secret login mechanism and links the user's `.env` if present. It does not rewrite the user's Vibe config. Vibe itself can write session data and caches to the managed home.

| Environment variable | Effect |
| --- | --- |
| `VIBE_HOME` | Source Vibe profile (default `~/.vibe`) |
| `OMP_MISTRAL_VIBE_DIR` | Plugin state directory; keep its `home` separate from the source profile |
| `OMP_MISTRAL_VIBE_ACP` | Path to a specific `vibe-acp` executable |
| `OMP_MISTRAL_VIBE_AUTO_INSTALL=off` | Disable `uv tool install` if a selected Vibe model has no executable |
| `OMP_MISTRAL_VIBE=off` | Disable the Vibe extension |

## Development

`npm ci && npm run verify` checks TypeScript and runs the Bun tests. To work from a checkout, use `omp plugin link .` instead of the GitHub installation.
