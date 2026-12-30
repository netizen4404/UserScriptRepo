# Studio

A private, password-protected web app for making pictures from your phone or computer. API keys stay on the server.

**Ready:** text to photo, photo to text.
**Next, one at a time:** photo editing, characters, image search, text to video, photo to video, video editing.

## Run it

You need [Node.js](https://nodejs.org) 22.13 or newer.

```
cd studio
npm install
cp .env.example .env     # then set APP_PASSWORD and FAL_KEY and/or HF_TOKEN
npm start
```

Open http://localhost:3000. To use it from your phone on the same Wi-Fi, open `http://<your computer's IP address>:3000`. That traffic isn't encrypted, so only do it on a network you trust.

### Away from home

Use a host that runs a Dockerfile, provides HTTPS and offers a persistent disk (Fly.io, Railway and Render do). Mount the disk at `/data`, set the variables from `.env.example` in the host's settings, and set `TRUST_PROXY=1`. Run a single copy of the app. Without a persistent disk, your pictures and spending total are lost at each restart.

## Costs

- Every run is priced on the server first and refused if it would pass your monthly limit ($20 until you change it in Settings).
- fal.ai prices are fetched live where possible. Otherwise the list prices in `src/models.js` are used, and the app says so.
- Hugging Face models use one assumed price per picture, set in Settings.
- Photo to text shows the most a run is likely to cost, then records what the service reports it used.
- These are estimates. Set a spending limit with the provider too.
- A run whose outcome is unknown stays counted. Deleting history doesn't lower the total.

## Content filters

The models' own safety filters are left at the provider's defaults. Pictures a filter withholds are reported in the app. Hugging Face models flagged "not for all audiences" aren't listed.

## Your data

Everything is in `DATA_DIR` (`./data` by default): `studio.db` and `media/`. Back up that folder.

Photos you add are shrunk to at most 2048 pixels and stripped of hidden details such as location before they leave your phone. They're sent to the service whose model you pick, and deleted from the app along with the last run that used them.

## Tests

`npm test` uses a stand-in for the paid services, so it costs nothing.
