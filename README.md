# Panic or Profit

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

Run only one instance. This version saves under its own name in the database, so data from the older website is not touched or loaded.

## Before the event

1. **Teams**: create teams with a Gmail and a game password. Download the login CSV when it appears, because passwords cannot be read later.
2. **IPO**: prepare IPOs. Teams see nothing until you press Open.
3. **News & prices**: set gold, silver and crude to that day's MCX price.
4. Do a full rehearsal, then press **Reset trading** in Control. Teams and prepared IPOs stay.
5. Download a backup.

## On the day

1. Turn **Live market sync** on before you open the market (works 9:15 AM to 3:30 PM, Monday to Friday) and keep the admin page open. Outside those hours use SIMULATED prices.
2. IPO order: Open, Close (or the timer), Run allotment, List and start trading.
3. Press **Open Market** to start trading. After a server restart the market is paused, so press it again.

## Prices

- Stocks: NSE India, then Yahoo Finance, then Google Finance, plus TradingView's public scanner through the open admin page. All are free, unofficial and can be delayed or blocked.
- BSE: Yahoo Finance. The difference from NSE is capped at 0.08% so that switching exchange cannot beat the charges.
- Gold, silver, crude: they start at the price set in the game and follow the world price multiplied by USD/INR. They are not exact MCX prices.
- News and hand moves stay on top of live prices until you press "Put all stocks back on real market price".
- P/E, profit and past charts come from Yahoo Finance. Missing numbers show "Not available".

## Charges

Each buy and each sell: brokerage 0.03%, tax 0.1%, Udyamita Platform Fee 0.01%, slippage 0.01%. Change them in Control. IPO allotment has no charge.

## Tests

`npm test`
