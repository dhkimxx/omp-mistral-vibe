# omp-mistral-vibe

Run `mistral-vibe/*` models in [omp](https://github.com/can1357/oh-my-pi) through Mistral's official `vibe-acp` agent. Vibe owns the login, model access and subscription. omp runs the tools and asks for approvals.

| | `mistral-vibe/*` | `mistral/*` |
| --- | --- | --- |
| Model provider | This plugin, over ACP | Built into omp, over the Mistral API |
| Login | Run `vibe` and sign in to Vibe | omp's `/login mistral` or API key |
| Usage | Vibe allowance, including weekly limits when available | API budget, with the optional monitor below |

There is **no automatic switch between the two** in either plugin. To keep inference on Vibe, select a `mistral-vibe/*` model and remove any personal retry/fallback rules pointing to an API model. The plugins never edit those rules. If you want a hard spending ceiling, also turn off pay-as-you-go in Mistral: Vibe can bill overages on its own plan even with no API fallback.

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

### Upgrading from `omp-mistral` 0.4.x

```sh
omp plugin uninstall omp-mistral
omp plugin install github:dhkimxx/omp-mistral-vibe
```

Restart any previously running sessions to unload the old extension. Keep your `mistral-vibe/*` model IDs, `~/.omp/mistral-vibe` and existing logins. The old combined `mistral` usage row, reserve check and injected fallback chains are gone. Install the optional monitor if you want to keep seeing API usage. Uninstalling it does not log you out of either account.

## Optional API usage monitor

`omp-mistral-api-usage` can be installed with or without Vibe. It registers only a usage reader for omp's built-in `mistral` provider. It does not add models, change the active model, send inference requests or supply credentials to Vibe.

```sh
omp plugin marketplace add dhkimxx/omp-mistral-vibe
omp plugin install omp-mistral-api-usage@mistral-tools
omp usage --provider mistral
```

The monitor uses the built-in provider's current API credential and only contacts `https://api.mistral.ai/v1/billing/` without redirects. Billing permissions may be required. Custom API endpoints are not queried. Having a key in omp still permits explicitly using `mistral/*`; this monitor is not an access control mechanism.

## Usage and costs

- `/usage` and `omp usage --json` show separate rows. The status bar follows the active provider. You can monitor both allowances without running an API model.
- Vibe reports percentages used, reset times and overage policy via ACP `_account/read`. A standalone usage query opens a short-lived session without sending a prompt. If the account has no visible allowance, no percentage is invented. An exhausted allowance is reported, not used as a plugin-side preflight cutoff.
- Model sizes, image support and effort levels come from Vibe's catalog. A small bootstrap list is used until a usable catalog is available. Refresh the catalog in `vibe` and restart omp after a plan change.
- Dollar costs on **messages** are token-price equivalents from omp's matching model rate card, not Vibe invoices or allowance deductions. Zero may mean no matching price was available. The API monitor shows USD only when the billing service supplies a USD amount; otherwise it reports percentages.

## Isolation and settings

Vibe runs in a managed home under `~/.omp/mistral-vibe/home`. Its native tools are disabled there. The plugin mirrors the non-secret login mechanism and links the user's `.env` if present. It does not rewrite the user's Vibe config. Vibe itself can write session data and caches to the managed home.

| Environment variable | Effect |
| --- | --- |
| `VIBE_HOME` | Source Vibe profile (default `~/.vibe`) |
| `OMP_MISTRAL_VIBE_DIR` | Plugin state directory; keep its `home` separate from the source profile |
| `OMP_MISTRAL_VIBE_ACP` | Path to a specific `vibe-acp` executable |
| `OMP_MISTRAL_VIBE_AUTO_INSTALL=off` | Disable `uv tool install` if a selected Vibe model has no executable |
| `OMP_MISTRAL_VIBE=off` | Disable the Vibe extension without affecting the optional monitor |

## Development

`npm ci && npm run verify` checks TypeScript and runs the Bun tests for both packages. To work from a checkout, use `omp plugin link .` or `omp plugin link ./api-usage` instead of the corresponding remote installation.
