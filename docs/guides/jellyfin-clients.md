# Connecting Jellyfin clients

Tantalar can answer the Jellyfin client API on a second port, 8096 by default. Apps made for Jellyfin can then browse your Tantalar libraries and play them. You do not need a Jellyfin server. For apps made for Emby, read [Connecting Emby clients](emby-clients.md).

The listener is a separate port. It accepts only Jellyfin device tokens. Your Control sign-in cookie and `tantalar_` API keys do not work on it, and device tokens do not work on the Control port (8790).

## Turn on the listener

Add this section to `tantalar.yaml` and restart Tantalar:

```yaml
jellyfin:
  enabled: true
  port: 8096
  # Optional:
  # host: ""              # empty = the same address as server.host
  # serverName: Tantalar  # the name that apps show
```

Containers: set `TANTALAR_JELLYFIN=1` (and optionally `TANTALAR_JELLYFIN_PORT`) before the **first** start, and publish the port, for example `-p 8096:8096`. The entrypoint writes these values only into a new starter config. For an existing `/config/tantalar.yaml`, edit the file. The Unraid override (`docker/compose.unraid.yml`) already publishes 8096 and sets `TANTALAR_JELLYFIN=1`.

A change to `jellyfin.enabled` takes effect only after a restart. **Control → System → Jellyfin clients** shows whether the listener is on and which address it uses.

## Change the port

Open **Control → System → Jellyfin clients** and use **Port for apps**.

- **Docker and Unraid:** Docker decides which port your network uses. Change the host port there, for example `-p 8098:8096` when a Jellyfin server already uses 8096. Then enter `8098` in **Port for apps**, so that Control shows the correct address. Keep `jellyfin.port` at 8096.
- **Windows, Mac, Linux and source installs:** enter the new port, save it and restart Tantalar. Then enter the new address in each app. Tantalar refuses a port that another program uses.

Outside Docker, if you edit `jellyfin.port` in `tantalar.yaml` later, the value in the file replaces the port from Control.

## Add the server in an app

Use the address `http://<tantalar-host>:8096`, for example `http://192.168.1.20:8096` or `http://nas.local:8096`. Sign in with your Tantalar user name and password. Each user sees only the libraries that an administrator gave them in **Control → People**.

| App | Platforms | How to add the server |
|---|---|---|
| Zuno | Apple TV, iPhone, iPad, Mac | Add server → Jellyfin → enter the address → sign in |
| Infuse | Apple TV, iPhone, iPad, Mac | Settings → Add Files → Jellyfin → enter the address and the account |
| Swiftfin | Apple TV, iPhone, iPad | Connect to Server → enter the address → sign in |
| Findroid | Android phones and tablets | Add server → enter the address → sign in |
| Jellyfin (official) | Android TV | Add server → enter the address → sign in |

Findroid always plays the original file. If a phone cannot show a format, for example WMV, use another app.

Tantalar tells an app that it is Jellyfin 12.4.0, because Findroid refuses a server below 12. To report another version, set `reportedVersion` in the `jellyfin` section.

The official Jellyfin apps for Android phones, iPhone, iPad and desktop do not work with Tantalar, and you cannot open the address in a browser to watch. They show the web client that a Jellyfin server delivers, and Tantalar does not have it. In a browser, use the Tantalar player.

If an app does not find the server automatically, type the address by hand. Tantalar does not answer local network discovery.

## What works in this release

| Area | Supported |
|---|---|
| Sign-in | User name and password; one device token for each app installation |
| Browse | Libraries, movies, series, seasons, episodes, search, latest, continue watching, next up, artwork |
| Play | Direct play of the original file with seeking (HTTP range requests) |
| Fallback | HLS transcode to H.264/AAC when the app says that it cannot play the file, up to 1080p at home and 720p elsewhere, with seeking and a choice of the sound track |
| Versions | Each version that you may see is a separate media source |
| Subtitles | Subtitle tracks inside the file, when the app plays the original file. A subtitle file beside a movie does not reach the app |
| Progress | Resume points, played and unplayed marks, shared with the Tantalar player |
| Favourites | Shared with **Favourites** in the Tantalar player. A season or an episode counts as its show |
| List settings | Sort order and filters of the Android TV app |
| Downloads | Download of the original file; the app sends the watched position when it connects again |

Not in this release: remux, several transcode qualities, burned-in or extracted embedded subtitles, cast and crew, lists of genres, sign-in with a code (Quick Connect), playback in an external player app from the Android TV app, trickplay thumbnails, intro and credit markers, live TV, music and photos.

## Sign out a device

**Control → System → Jellyfin clients** lists each signed-in device with its user, app, device name and last activity. Select **Revoke**, then **Sign out app**. The next request from that device fails, also during playback, and the app must sign in again. The audit log records each revocation.

Each user can sign out all their own devices on **Your account → Sign-in → Sign out others**. A password change there does the same. Only the browser session that made the change stays signed in.

An import of a configuration file signs out all devices of all users, so each app must sign in again.

Changes to library access take effect at once too: when you remove a library from a user, the next request for its media fails.

## Play from outside your home

The listener is for your local network. To let invited people play over private HTTPS, follow [Private playback over HTTPS](private-playback.md). That optional setup uses Tailscale or your own private proxy. Control stays on your local network. Never forward port 8096 on your router. Register your own proxy as `remote` in `remote.proxies`. Without this entry, Findroid can get your home address in place of the HTTPS address, and then it plays nothing away from home. A proxy that is not registered must add the address of each visitor to `X-Forwarded-For`, or its visitors get the bitrate limits of your home network. If your home uses public IPv6 addresses, viewers at home behind such a proxy get the limits for remote viewers: connect their devices to the private IPv4 address of Tantalar without the proxy, or register a proxy that only your home can reach as `lan`.

## Troubleshooting

- **The app cannot connect.** Make sure that the listener is on (Control shows *Listening*), that the port is published from the container and that no firewall blocks it.
- **Playback starts a transcode for a file that should direct-play.** The app reported that it cannot play the container or codec. Use an app that supports the format, for example Infuse or Zuno for MKV with HEVC.
- **A user sees no libraries.** Give the user access to the libraries in **Control → People**.
