# Connecting Emby clients

Tantalar can answer the Emby client API on its own port, 8097 by default. Apps made for Emby can then browse your Tantalar libraries and play them. You do not need an Emby server.

This listener works next to the one for [Jellyfin apps](jellyfin-clients.md). You can turn on one of them or both. Each one has its own port and its own device tokens, so a sign-in on one does not work on the other. Your accounts, libraries, watched marks and favourites are the same everywhere.

## Emby Premiere

Some official Emby apps play only a short part of a title until you unlock the app or have Emby Premiere. Emby sells both. The app checks this with Emby, not with Tantalar, and Tantalar cannot change it. In our tests the two Android apps played for more than one minute without a purchase, but Emby can change this. If an app stops, use a [Jellyfin app](jellyfin-clients.md) or the Tantalar player.

## Turn on the listener

Add this section to `tantalar.yaml` and restart Tantalar:

```yaml
emby:
  enabled: true
  port: 8097
  # Optional:
  # host: ""              # empty = the same address as server.host
  # serverName: Tantalar  # the name that apps show
```

A change to `emby.enabled` takes effect only after a restart. **Control → System → Emby clients** shows whether the listener is on and which address it uses.

**Containers.** Add [`docker/compose.emby.yml`](../../docker/compose.emby.yml) as the last file. It publishes port 8097:

```sh
docker compose -f docker/compose.sqlite.yml -f docker/compose.emby.yml up -d
```

It also sets `TANTALAR_EMBY=1`, which turns the listener on in a **new** starter config only. For an existing `/config/tantalar.yaml`, edit the file. These variables change the ports:

| Variable | Default | Purpose |
|---|---|---|
| `TANTALAR_EMBY_HOST_PORT` | `8097` | The port on your network |
| `TANTALAR_EMBY_BIND` | `0.0.0.0` | The address of the host that opens the port |
| `TANTALAR_EMBY_PORT` | `8097` | The port in the container. Keep it equal to `emby.port` |

With `docker run` or your own Compose file, publish the port yourself, for example `-p 8097:8097`.

## Change the port

Open **Control → System → Emby clients** and use **Port for apps**. It works as for [Jellyfin apps](jellyfin-clients.md#change-the-port): in Docker it corrects the address that Control shows, and on other installs it moves the listener after a restart. Emby itself uses port 8096. You can use that port here if neither an Emby server nor the listener for Jellyfin apps uses it.

## Add the server in an app

Choose to add a server by hand. Enter the address as `http://<tantalar-host>` and the port `8097`, for example `http://192.168.1.20` and `8097`. Sign in with your Tantalar user name and password. Emby Connect does not work: it needs an account at Emby and a server that is registered there.

We tested these official Emby apps against Tantalar on an Android emulator:

- **Emby for Android** 3.5.88: sign-in, home, library, title page, direct play, resume, a subtitle track inside the file, played marks and favourites.
- **Emby for Android TV** 2.5.14: sign-in, home, library, title page, direct play and resume.

We also tested the web client of Emby 4.10.3, from another server, with seeking, a change of the sound track, search and series. It does not show subtitles that are inside the file.

We did not test the apps for iPhone, iPad, Apple TV and smart TVs, and no other apps that support Emby. Those can fail. Emby makes its apps for its own server only, so a later version of an app can also stop working with Tantalar.

Tantalar tells an app that it is Emby 4.10.3.0. To report another version, set `reportedVersion` in the `emby` section.

You cannot open the address in a browser to watch. An Emby server delivers its own web client there, and Tantalar does not have it. In a browser, use the Tantalar player.

If an app does not find the server automatically, type the address by hand. Tantalar does not answer local network discovery.

## What works in this release

| Area | Supported |
|---|---|
| Sign-in | User name and password; one device token for each app installation |
| Browse | Home with libraries, continue watching, next up and latest; movies, series, seasons, episodes, search, artwork |
| Play | Direct play of the original file with seeking (HTTP range requests) |
| Fallback | HLS transcode to H.264/AAC when the app says that it cannot play the file, up to 1080p at home and 720p elsewhere, with seeking and a choice of the sound track |
| Versions | Each version that you may see is a separate media source |
| Subtitles | Subtitle tracks inside the file, when the app plays the original file and reads them itself. A subtitle file beside a movie does not reach the app |
| Progress | Resume points, played and unplayed marks, shared with the Tantalar player |
| Favourites | Shared with **Favourites** in the Tantalar player. A season or an episode counts as its show |
| App settings | Saved for the account: home rows, sort order and display settings |

Not in this release: remux, several transcode qualities, burned-in or extracted embedded subtitles, cast and crew, lists of genres, tags and studios, Emby Connect, sync for offline use, remote control of an app, trickplay thumbnails, intro and credit markers, live TV, music and photos.

## Sign out a device

**Control → System → Emby clients** lists each signed-in device with its user, app, device name and last activity. Select **Revoke**, then **Sign out app**. The next request from that device fails, also during playback, and the app must sign in again. The audit log records each revocation.

**Your account → Sign-in → Sign out others**, a password change and an import of a configuration file sign out Emby apps too. When you remove a library from a user, the next request for its media fails.

## Play from outside your home

The listener is for your local network. Never forward port 8097 on your router. To let invited people play over private HTTPS, follow [Private playback over HTTPS](private-playback.md), with the changes in [Emby apps in place of Jellyfin apps](private-playback.md#emby-apps-in-place-of-jellyfin-apps).

## Troubleshooting

- **The app cannot connect.** Make sure that the listener is on (Control shows *Listening*), that the port is published from the container and that no firewall blocks it. Check that the app uses port 8097, not 8096.
- **Playback stops after a short time and the app asks for a purchase.** See [Emby Premiere](#emby-premiere).
- **Playback starts a transcode for a file that should direct-play.** The app reported that it cannot play the container or codec.
- **A user sees no libraries.** Give the user access to the libraries in **Control → People**.
