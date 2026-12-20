# Garmin Activities

A small local page for browsing your Garmin Connect activities. It shows date, name, route, distance, time, pace, heart rate, elevation, and calories.

The page talks only to a local server. Your personal API key stays in `.env` and is never sent to the browser.

## Requirements

- Node.js 18 or newer
- A Garmin Connect personal API key

## Setup

1. Sign in at [Garmin Connect](https://connect.garmin.com/) and create a personal API key. Garmin shows the key only once, so save it before closing the page.
2. Copy `.env.example` to `.env` and put the key on that line:

```env
GARMIN_API_KEY=your-personal-api-key
```

Do not put the key in `.env.example`. That file is only a template. `.env` is ignored by git.

3. Start the server:

```shell
npm start
```

4. Open [http://localhost:3000](http://localhost:3000).

Open the page through that address. Opening `public/index.html` directly will not load activities.

To use another port:

```shell
PORT=3001 npm start
```

## Using the page

- Search by activity name.
- Filter by activity type, or by route. The route filter can show activities with a GPS track, activities without one, or activities that start in the same place and cover a similar distance.
- Click a column header to sort ascending, then click it again for descending.
- Click an activity to highlight the whole row. The highlight stays with that activity after you sort. Click it again to clear it.
- Route drawings load as activities come into view. Activities without GPS show a dash.

## How it works

The server exchanges the personal API key for a short-lived Garmin access token, then reads activities from the Garmin Connect Personal API. Route thumbnails are built from the GPS points in each activity's FIT file.

This is a personal tool. The Garmin personal API key is for your own account and is not meant for a multi-user app.
