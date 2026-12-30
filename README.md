# stripe-bookkeeping

Exports Swedish bookkeeping records from a Stripe account: transactions, balance, payouts, Stripe's fees and a VAT summary. No dependencies, and it changes no billing data.

## Set up a project

1. Copy `stripe-bookkeeping.example.json` to `stripe-bookkeeping.json` in the project folder and fill it in.
2. Add `STRIPE_ACCOUNTING_KEY=` to that folder's `.env.local`. Use a restricted key that can create and read reports and read files, payouts and the account.

| Setting | Required | Default |
|---|---|---|
| `company` | yes | |
| `slug` | yes | |
| `vatRate` (25, 12 or 6) | no | `25` |
| `outDir` | no | `~/Desktop` |

## Run

From the project folder:

```sh
node /path/to/stripe-bookkeeping/index.mjs                        # last month
node /path/to/stripe-bookkeeping/index.mjs 2026-11                # one month
node /path/to/stripe-bookkeeping/index.mjs 2026-11-04 2026-12-31  # date range
node /path/to/stripe-bookkeeping/index.mjs all                    # everything
```

Files are saved to `<outDir>/bokforing-<slug>-<period>/`. Running the same period again overwrites them.

## Limits

- The summary covers SEK only. Other currencies are in the CSV files and flagged in `LASMIG.txt`.
- VAT assumes every price includes VAT at the same rate. It does not handle foreign VAT, OSS or reverse charge.
- Reverse-charge VAT on Stripe's own fees is not calculated. The summary includes a reminder to check it with your accountant.

## License

MIT
