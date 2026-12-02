# VaporBets API (WIP)

VaporBets is a mobile app for simulated sports-betting using the virtual currency Vaporcredits. This repo contains the API and internal logic for the app.

## Market data

Market data goes through four services:

- `src/services/gammaIngestion.js` imports the sports events and markets from Polymarket's Gamma API. The server runs the sync every 120 seconds. It creates or updates the Sports category, events, markets, and outcomes in the database, including each outcome's CLOB token ID, initial probability, and initial odds from Gamma's outcome prices. It also refreshes event and market statuses. It is set to only get active events, so the service separately checks previously stored events that are missing from the response (those that have ended on Polymarket but still need to be marked completed on VaporBets). The sync returns the token IDs for outcomes that still need live price updates.
- `src/services/clobWebSocket.js` maintains a connection to Polymarket's CLOB market WebSocket and subscribes to those outcome token IDs. It handles order-book quotes, price changes, and trades, storing the best bid, best ask, last trade price, and Polymarket price. The baseline probability value is calculated as (best bid + best ask / 2) and the baseline odds value is calculated as (1 / baseline probability). As active tokens are added/removed by `gammaIngestion.js`, the WebSocket subscriptions are updated.
- `src/services/recalcProbabilities.js` recalculates the VaporBets probability and odds for every outcome in a market. It combines the current baseline probability with pending VaporBets wagers, so a market's displayed prices reflect both Polymarket data and local betting activity. The formula used is:
  `K` = `BASELINE_STRENGTH`
  `B` = an outcome's baseline probability
  `W` = the pending wager amount on that outcome
  `V` = the sum of pending wager amounts across all outcomes in the market
  `probability = (K * B + W) / (K + V)`
  `odds = 1 / probability`.
  Note: A larger `K` makes the result less sensitive to VaporBets wagers. The `BASELINE_STRENGTH` value currently used is 1000.
- `src/services/liveUpdates.js` provides the app's client-facing WebSocket endpoint at `/live`. Clients get single-use ticket through the API when connecting. When a new CLOB quote changes the baseline or a bet changes a market's calculated probabilities, the server publishes an `outcome.updated` message containing the event, market, and outcome IDs plus its probability and odds to connected clients.

## Vaporcredits allowance

New accounts are granted 10,000 Vaporcredits upon registration. To grant 10,000 more to every account each Sunday, a cron job has to run the grant-weekly-credits script at `0 0 * * 0` in UTC. The date is recorded in the ledger_entries table, so a duplicate grant in the same week is not possible.

## User authentication

This API uses Neon's Managed Better Auth for its authentication. Users have to sign up with an email and password. Email verification is required at sign up using a verification code.

## Database structure and relationships

Vaporbets uses a PostgreSQL schema built around user accounts, market data, bets, wallet activity, and progression/leaderboard data.

- `users` is the user table. Each user has a single wallet record in `vaporcredits_wallets`, and can also have related records in `ledger_entries`, `bets`, `leaderboard_entries`, `locations`, and `user_achievements`.
- `market_categories` defines the categories for sports markets. Each category can contain many `events`, and each event can contain many `markets`.
- `markets` contains the questions users bet on.
- `market_outcomes` stores each possible answer for a market, along with odds, probability, and price data pulled from Polymarket.
- `bets` represents a user wager. A single bet can include multiple `bet_legs`, where each leg references one `market_outcome` and stores the odds at the time the bet was placed.
- `ledger_entries` records wallet changes such as sign-up grants, weekly allowance, payouts, and bet settlements.
- `leaderboards` holds the different leaderboards for different regions and scopes.
- `leaderboard_entries` tracks user rankings on a leaderboard.
- `achievements` and `user_achievements` store achievement definitions and which users have earned them.
- `locations` stores a user's optional country/region information and consent status.

The relationship chain is:

- `users` -> `vaporcredits_wallets` (1-to-1)
- `users` -> `locations` (1-to-1)
- `users` -> `ledger_entries`
- `market_categories` -> `events` -> `markets` -> `market_outcomes`
- `users` -> `bets`
- `bets` -> `bet_legs`
- `market_outcomes` -> `bet-legs`
- `users` -> `leaderboard_entries`
- `leaderboards` -> `leaderboard_entries`
- `users` -> `user_achievements`
- `achievements` -> `user_achievements`
