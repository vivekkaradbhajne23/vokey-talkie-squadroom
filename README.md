# Squadroom

A mobile-friendly group voice-room website. The browser handles audio with WebRTC; the Node server serves the static site and relays room signaling.

## Run locally

Requires Node.js 18 or newer. No packages to install.

```sh
npm start
```

Open [http://localhost:3000](http://localhost:3000). Create a room, share its code or invite link, and allow microphone access. Microphone access requires HTTPS when the site is hosted outside `localhost`.

## Hosting notes

Run `npm start` on a Node.js host and serve it over HTTPS. Room membership and signaling are held in server memory, so rooms reset when the server restarts and a single server instance is expected. WebRTC uses a public STUN server for peer connections; some networks require a TURN relay to pass audio reliably. For a public production deployment, configure a TURN service and persistent/shared signaling as needed.

## GitHub Pages

The workflow in `.github/workflows/pages.yml` publishes the `public/` folder when changes are pushed to `main`. GitHub Pages only hosts the static website; it cannot run `server.js`, so voice rooms need the Node server hosted separately. Set the `api-base-url` meta tag in `public/index.html` to the HTTPS URL of that server, and set the server's `CORS_ORIGIN` environment variable to the Pages site origin (for example, `https://YOUR-USER.github.io`). Without that backend URL, the room forms explain that live rooms are unavailable.
