# Panic or Profit (Beta)

Virtual stock trading competition by Udyamita, The Entrepreneurship Cell, SGND Khalsa College.

- `/` team website
- `/admin` control room
- `/screen` projector

## Render settings

| Setting | Value |
| --- | --- |
| Build command | `npm ci` |
| Start command | `npm start` |
| `ADMIN_PASSWORD` | a long password only organisers know (admin login is off without it) |
| `DATABASE_URL` | Neon Postgres connection string (without it, data can be lost when Render restarts) |
| `NODE_VERSION` | `22` |

Run only one instance. The Beta saves under its own name in the database, so data from the earlier website is not touched or loaded.

## Before the event

1. **Control > 1-year data**: press **Load 1-year data** once (market closed). If Yahoo Finance refuses, upload CSV files named like `RELIANCE.csv`, or press **Use practice data** (made-up past prices from `practice-data/`, marked as such on the charts).
2. **Teams**: create teams with a Gmail and a game password. Download the login CSV when it appears, because passwords cannot be read later.
3. **IPO**: prepare IPOs. Teams see nothing until you press Open.
4. **News & prices**: set gold, silver and crude to that day's MCX price.
5. Do a full rehearsal, then press **Reset trading** in Control. Teams and prepared IPOs stay.
6. Download a backup.

## On the day

1. Control: set the intraday square-off time to just before your event ends, or turn it off.
2. IPO order: Open, Close (or the timer), Run allotment, List and start trading.
3. Press **Open Market**. Prices and charts move only while the market is open. After a server restart press it again.

## How prices move

- One real past day is played every minute. Days are drawn at random, all shares use the same day, and the year's overall rise or fall is taken out so that last year's winners are no advantage.
- 80% of the move comes from this data and 20% from what teams buy and sell (change it in Control). Demand counts in full at a net 5 lakh rupees in a minute, never moves a price more than 2%, and fades in a few minutes. Large orders pay the price they create.
- News and hand moves come on top in full.
- BSE is a game price within 0.08% of NSE. It is not the real BSE rate.
- Without loaded data the game uses random moves, and Control shows a warning.
- Charts and company numbers come from the saved data. No price website is used during the event.

## Charges

Each buy and each sell: brokerage 0.03%, tax 0.1%, Udyamita Platform Fee 0.01%, slippage 0.01%. Change them in Control. IPO allotment has no charge.

## Tests

`npm test`
