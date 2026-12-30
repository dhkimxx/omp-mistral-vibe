# Changelog

## 1.0.0

First release of `omp-mistral-vibe`.

- Run `mistral-vibe/*` models through the official Vibe agent with Vibe sign-in and omp tool approvals. No Mistral API key or automatic API fallback is required.
- See Vibe usage, reset times and pay-as-you-go policy in `omp usage` and `/usage`. The status bar follows the active provider.
- Use Vibe's model catalog for context, vision and reasoning support. Message costs are estimates from matching omp model prices, not Vibe allowance deductions.
- Optionally install `omp-mistral-api-usage` to monitor the built-in `mistral` provider's API budget independently.
