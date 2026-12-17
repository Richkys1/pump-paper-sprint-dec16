# Dip Ladder — pump.fun 6H paper sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Richkys1/pump-paper-sprint-dec16/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Richkys1/pump-paper-sprint-dec16/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic, paper-only trading bot for make.fun's
[Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
bounty. No real funds are traded — the harness replays pump.fun bonding-curve
events against 10 SOL of paper money and ranks entries by net PnL.

New here? Join make.fun with referral code `xmc7n7gx`:
https://make.fun/?ref=xmc7n7gx

## Strategy in plain words

Coins that already attracted real SOL, ran up, and then got knocked
25–55% below their recent high often bounce part-way back once buyers
return. Dip Ladder buys that dip, but never all at once:

- **Probe first, scale harder later.** Entries use a back-loaded ladder
  (8% / 16% / 32% / 44% of the position budget). Later tranches only fire
  if price sags further below the first entry, so the
  average entry improves exactly when the dip gets cheaper.
- **Liquidity tiers.** Curves holding ≥22 SOL of real reserve get full
  size, ≥12 SOL half size, thinner curves only a small probe — which also
  keeps turnover up for the 20-distinct-coins guardrail.
- **Flow check.** The last few prints must show buyers still stepping in;
  a dip that is still in freefall is skipped.
- **Exits.** Take profit at +20% liquidation value, bank a smaller gain
  if price recovers near the old high, a trailing exit after +10%, a
  −11% stop, and time/stale stops so dead positions recycle into fresh
  coins instead of sitting idle.
- **Guardrails.** At most 5 open positions, every buy inside the 1%-of-
  real-reserve reply cap, unseen coins preferred until the distinct-coin
  bar is comfortably met, and a portfolio brake that halves budgets below
  −8% equity and stops new entries below −18% — far from the 50% max
  drawdown limit.

The bot is a pure function of the harness batches: no clock, no
randomness, no network, no files. Two graded runs produce identical
action logs.

## Layout

- `main.ts` — the whole strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored as-is
- `.makefun/owner.json` — wallet claim file for the entry

## License

MIT — see [LICENSE](LICENSE).
