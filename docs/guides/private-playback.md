# Private playback over HTTPS

This guide lets invited people play your libraries in a Jellyfin app or an Emby app from outside your home. The route uses private HTTPS through Tailscale. It is optional. Tailscale on the computer that runs Tantalar also lets you watch away from home, with fewer steps: [Watch away from home](https://docs.tantalar.app/use/remote-playback/). Use this guide when invited people must reach only the listener for those apps.

The route serves one listener: the one for Jellyfin apps ([Connecting Jellyfin clients](jellyfin-clients.md)) or the one for Emby apps. The steps use Jellyfin. For Emby, read [Emby apps in place of Jellyfin apps](#emby-apps-in-place-of-jellyfin-apps) first. Invited devices do not get Control, the web player or MCP. The download VPN ([VPN setup](../vpn-setup.md)) is not changed and does not carry incoming connections.

**Block the companions in the host firewall.** The files of this guide cannot do this for you. If Control uses the LAN address of the host, the two companion containers can open Control through that address, and Tantalar cannot see that the request comes from them. An attacker who takes over a companion gets the same access to Control as a device in your home. Only a firewall rule on the host, or Control on `127.0.0.1`, stops this. [Step 7](#7-check-the-network-before-you-enable-playback) gives the rule and makes it permanent.

**What an invitation permits.** A viewer with network access and a Tantalar account can browse, play, save progress and download original files from the libraries of that account. A client setting alone cannot prevent downloads. Give each viewer a separate account with only the libraries that you want to share. Never use the administrator account in a shared player.

## How it fits together

```text
Invited Jellyfin app on Tailscale
  → Tailscale Serve: HTTPS on port 443, private network only   (tantalar-tailscale)
  → Caddy on 127.0.0.1:18096 in the same network namespace     (tantalar-playback-proxy)
  → Tantalar Jellyfin listener on the internal bridge           (tantalar-playback)

LAN owner          → the existing local Control address
Download clients   → the existing WireGuard namespace inside Tantalar
```

| Part | File | What it does |
|---|---|---|
| Compose overlay | `docker/compose.tailscale.yml` | Adds the internal bridge, the two companions and explicit host bindings |
| Host config folder | `docker/compose.host-config.yml` | Keeps `/config/tantalar.yaml` on the host. SQLite and PostgreSQL only |
| Serve settings | `docker/private-playback/serve/serve.json` | HTTPS on 443 to `http://127.0.0.1:18096`. No Funnel |
| Proxy settings | `docker/private-playback/Caddyfile` | Exact host name, clean forwarding fields, no access log |

The two companions run in their own network namespace. They never share the namespace of Tantalar. Neither receives the Docker socket, app storage or download credentials. Tailscale drops all Linux capabilities. Caddy runs as a non-root user with only `NET_BIND_SERVICE`. The official Caddy image needs that capability to start its executable, even on a high port. Leave the Unraid **Use Tailscale** switch off for the Tantalar container.

## Before you start

You need all of these:

- A Tantalar release that supports the `remote` section in `tantalar.yaml`. An older release only warns `unknown config key: remote` and treats proxy traffic as local traffic. Step 4 finds this. Do not continue if it does.
- Docker Compose 2.24.4 or later. The overlay uses `!override` to replace the inherited host ports. Run `docker compose version`.
- A Tailscale account with MagicDNS and HTTPS certificates turned on in the admin console.
- A separate Tantalar account for each viewer.

**Certificate names are public.** Tailscale requests a public certificate for the node name. Certificate Transparency logs publish the full DNS name of the node. Choose a node name and a tailnet name that tell nothing about you. The name alone gives nobody access.

**Your own domain instead of Tailscale.** If you already run a private reverse proxy with your own certificate, see [Use your own private proxy](#use-your-own-private-proxy). Do not publish a public DNS record or open router ports for this route.

Run the commands from the repository root in Bash or zsh. Define this function with the Compose files for your installation. Keep your existing project name and any other overrides. This example uses SQLite.

```sh
tantalar_compose() {
  docker compose -f docker/compose.sqlite.yml -f docker/compose.host-config.yml -f docker/compose.tailscale.yml "$@"
}
```

| Installation | Command inside the function, before `"$@"` |
|---|---|
| SQLite | `docker compose -f docker/compose.sqlite.yml -f docker/compose.host-config.yml -f docker/compose.tailscale.yml` |
| PostgreSQL | `docker compose -f docker/compose.postgres.yml -f docker/compose.host-config.yml -f docker/compose.tailscale.yml` |
| Unraid | `docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml -f docker/compose.tailscale.yml` |
| Release `compose.yml` | `docker compose -f compose.yml -f compose.host-config.yml -f compose.tailscale.yml` |

With the `compose.yml` of a release, copy `compose.host-config.yml`, `compose.tailscale.yml` and the folder `private-playback` from `docker/` in the repository into the folder of your `compose.yml`. Copy each other overlay that you add too. Run the commands there, and leave out `docker/` in each file name of this guide, also for `.env`. Follow the steps for SQLite, with `compose.yml` in place of `compose.sqlite.yml`.

Add `-f docker/compose.vpn.yml` before `compose.tailscale.yml` when you use download protection. Do not add `compose.host-config.yml` on Unraid: Unraid already maps `/config` to `/mnt/user/appdata/tantalar/config`.

**Existing LAN clients, including Unraid.** The private overlay removes inherited host ports for Jellyfin. To keep direct LAN playback, append `-f docker/compose.jellyfin-lan.yml` after `-f docker/compose.tailscale.yml` in the function. Set the LAN address in step 2.

## 1. Record the current installation

Define a second function for your **original** installation. This example uses SQLite. Include the same project name, file list and environment file that you use today.

```sh
tantalar_original() {
  docker compose -f docker/compose.sqlite.yml "$@"
}
```

Record these items for rollback. Save both function definitions and the backup folder name.

1. The exact Compose command and the `.env` file that you use now. Keep the rendered result outside the checkout. It can contain database passwords.

   ```sh
   umask 077
   BACKUP_DIR=$(mktemp -d "$HOME/tantalar-backup.XXXXXXXX")
   tantalar_original config > "$BACKUP_DIR/compose.before.yml"
   ```

2. The current config file. SQLite and PostgreSQL keep it inside the container, so copy it out:

   ```sh
   tantalar_original cp tantalar:/config/tantalar.yaml "$BACKUP_DIR/tantalar.yaml.before"
   ```

   On Unraid, copy `/mnt/user/appdata/tantalar/config/tantalar.yaml` to `$BACKUP_DIR/tantalar.yaml.before`.

3. The local recovery address of Control, for example `http://192.168.1.20:8790`.
4. The current host bindings: `ss -ltnp` and `tantalar_original ps`.
5. Download protection: **Control → Acquisition → VPN** shows the VPN status. Write it down.

## 2. Choose the settings

Put these values in `docker/.env` or in the shell. They are addresses and names, not keys. Never put a Tailscale auth key, a password or a token in these files.

| Variable | Example | Rule |
|---|---|---|
| `TANTALAR_PLAYBACK_SUBNET` | `172.31.240.0/24` | A private subnet that no other network on the host uses. Check `docker network ls` and `ip route` |
| `TANTALAR_PLAYBACK_APP_IP` | `172.31.240.10` | Tantalar on the bridge. Inside the subnet |
| `TANTALAR_PLAYBACK_PROXY_IP` | `172.31.240.2` | The proxy on the bridge. Must equal the address in `remote.proxies` |
| `TANTALAR_PLAYBACK_HOST` | `tantalar-play.example.org` | The exact HTTPS name: use the full DNS name assigned by Tailscale |
| `TANTALAR_CONTROL_BIND` | `192.168.1.20` | The LAN address of this host, or `127.0.0.1`. Keep your recovery address working |
| `TANTALAR_CONFIG_HOST_PATH` | `/srv/tantalar/config` | SQLite and PostgreSQL only. An existing host folder |
| `TANTALAR_JELLYFIN_LAN_BIND` | `192.168.1.20` | Required for the LAN overlay only. Use your existing LAN address or loopback |
| `TANTALAR_JELLYFIN_LAN_PORT` | `8096` (default) | Optional host port with the LAN overlay. Keep the port your clients use |
| `TANTALAR_JELLYFIN_PORT` | `8096` (default) | Set this to match the listener port in `tantalar.yaml` |
| `TANTALAR_PLAYBACK_PORT` | | The listener port that the proxy uses. Leave it out for Jellyfin apps. Set `8097` for Emby apps |
| `TANTALAR_TAILSCALE_NODE_NAME` | `tantalar-play` (default) | The first part of `TANTALAR_PLAYBACK_HOST` |
| `TANTALAR_TAILSCALE_IMAGE`, `TANTALAR_CADDY_IMAGE` | | Pin the companion images to a tested version |

The check commands in steps 4 to 8 read the same values from the shell. If you use a trusted, shell-compatible `docker/.env` file, load it in this shell. Skip this command if you exported the variables directly.

```sh
set -a; . docker/.env; set +a
```

The overlay replaces the host ports of Tantalar. Control listens only on `TANTALAR_CONTROL_BIND`. Only the optional LAN overlay publishes the Jellyfin port. Render the result and read the `ports` of `tantalar`:

```sh
tantalar_compose config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["tantalar"]["ports"])'
```

Each port must show the expected LAN or loopback `host_ip`. Stop if it shows `0.0.0.0` or `::`. If a port has no `host_ip`, or Compose reports an error about `!override`, stop. Your Compose cannot express the safe result. Update Docker Compose first.

## 3. Write the host file

Tantalar reads the remote policy only from `tantalar.yaml`. Control cannot change it. A change needs a restart.

**SQLite and PostgreSQL.** Create the host folder and put the saved file in it:

```sh
mkdir -p /srv/tantalar/config
cp "$BACKUP_DIR/tantalar.yaml.before" /srv/tantalar/config/tantalar.yaml
```

The file must exist before the first start with `compose.host-config.yml`. The entrypoint writes a new starter config when the file is absent. Never set `TANTALAR_RESET_CONFIG=1` during this setup.

**Unraid.** Edit `/mnt/user/appdata/tantalar/config/tantalar.yaml`.

Update the existing `jellyfin` section or add it if absent. Add the `remote` section. Do not duplicate YAML keys. Keep playback **disabled** for now:

```yaml
jellyfin:
  enabled: true
  port: 8096

remote:
  proxies:
    - address: 172.31.240.2   # the same value as TANTALAR_PLAYBACK_PROXY_IP
      class: remote
      target: jellyfin
  jellyfin:
    enabled: false
    publicUrl: https://tantalar-play.example.org   # the same name as TANTALAR_PLAYBACK_HOST
```

Rules for these values:

- `address` is one fixed IPv4 address. Use no subnet, no wildcard, no loopback and no gateway address.
- `publicUrl` is `https://` and the exact host name. Use no path, no query and no user name.
- The overlay gives Tantalar `TANTALAR_PLAYBACK_PROXY_IP`. Tantalar refuses to start when `remote.proxies` does not list that exact address. A missing or stale host file therefore stops the start. It never turns proxy traffic into local traffic.

Start Tantalar without the companions. The overlay does not start them without the `private-playback` profile:

```sh
tantalar_compose up -d
tantalar_compose logs tantalar | grep -iE 'remote|unknown config key|proxy'
tantalar_compose exec tantalar grep '^remote:' /config/tantalar.yaml
```

Check each result:

| Check | Required result |
|---|---|
| Startup log | No `unknown config key: remote`. No error about the proxy address |
| `/config/tantalar.yaml` | Shows the `remote:` heading. Verify the config mount with `docker inspect --format '{{json .Mounts}}' $(tantalar_compose ps -q tantalar)` |
| Local Control | The recovery address from step 1 opens Control |
| Local playback | With the LAN overlay, your existing Jellyfin app can still play a title at the LAN address |
| Networks | `docker inspect -f '{{json .NetworkSettings.Networks}}' $(tantalar_compose ps -q tantalar)` shows the original network with its gateway, and `tantalar-playback` with an empty gateway |
| Database | Control loads your libraries. PostgreSQL still connects |
| Download VPN | **Control → Acquisition → VPN** shows the same VPN status as in step 1 |

## 4. Confirm denial before you connect the companion

Send requests to Tantalar from the registered proxy address. The companion is not running yet, so a temporary container uses that address. It uses the Tantalar image, so you need no other image.

```sh
PROJECT=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$(tantalar_compose ps -q tantalar)")
NET=$(docker network ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.network=tantalar-playback)
IMAGE=$(docker inspect -f '{{.Config.Image}}' $(tantalar_compose ps -q tantalar))
docker run --rm --network "$NET" --ip "$TANTALAR_PLAYBACK_PROXY_IP" --entrypoint node "$IMAGE" -e '
const http = require("node:http");
const [app, host, jellyfinPort] = process.argv.slice(1);
const probe = (port, path, hostHeader) => new Promise((done) => {
  http.get({ host: app, port, path, headers: { host: hostHeader } }, (res) => { res.resume(); done(res.statusCode); })
    .on("error", (error) => done(error.code));
});
(async () => {
  for (const [port, path] of [[jellyfinPort, "/System/Info/Public"], [8790, "/"], [8790, "/api/v1/bootstrap/status"]]) {
    for (const hostHeader of [host, `${app}:${port}`]) {
      console.log(port, path, hostHeader, await probe(Number(port), path, hostHeader));
    }
  }
})();' "$TANTALAR_PLAYBACK_APP_IP" "$TANTALAR_PLAYBACK_HOST" "${TANTALAR_JELLYFIN_PORT:-8096}"
```

**Every line must end with `403`.** Port 8790 is Control and must always refuse the proxy. Port 8096 must refuse it while `remote.jellyfin.enabled` is `false`.

If any line shows `200`, `302`, `401` or another code, stop. Tantalar treats the proxy as a local client. Do not start the companions. Check the release, the `remote` section and the proxy address. Then repeat this step.

## 5. Prepare the Tailscale access policy

Do this in the Tailscale admin console **before** the node joins. The companion is a separate node only for playback.

1. Remove broad rules that give everyone access to every device, for example a grant with `"src": ["*"], "dst": ["*"]`. Replace them with the specific grants that you need for your other devices.
2. Add a tag for the playback node and a group for invited viewers. Give the viewers HTTPS on that tag only:

   ```json
   {
     "groups": { "group:tantalar-viewers": ["viewer@example.com"] },
     "tagOwners": { "tag:tantalar-play": ["autogroup:admin"] },
     "grants": [
       { "src": ["group:tantalar-viewers"], "dst": ["tag:tantalar-play"], "ip": ["tcp:443"] }
     ]
   }
   ```

3. Give no other grant to `tag:tantalar-play`. Do not allow Funnel, subnet routes, an exit node or Tailscale SSH for it. The companion advertises none of them.

Check the effective result in the access controls preview for one viewer and for one device that is not invited.

## 6. Start the companions and sign the node in

```sh
tantalar_compose --profile private-playback up -d
tantalar_compose --profile private-playback exec tantalar-tailscale \
  tailscale login --accept-dns=false --advertise-tags=tag:tantalar-play --hostname="${TANTALAR_TAILSCALE_NODE_NAME:-tantalar-play}"
```

`tailscale login` prints a sign-in link. Open it on a trusted device and approve the node. The command uses no auth key. The node key stays in the `tantalar-tailscale-state` volume. It is never in Tantalar, its backups, these Compose files or the Tantalar logs. Do not share the sign-in link or the container log.

Check the node:

```sh
tantalar_compose --profile private-playback exec tantalar-tailscale tailscale serve status
tantalar_compose --profile private-playback logs tantalar-playback-proxy
```

`serve status` must show `https://<TANTALAR_PLAYBACK_HOST>` for the tailnet only, with a proxy to `http://127.0.0.1:18096`. The name must equal `TANTALAR_PLAYBACK_HOST` exactly. If it does not, correct `TANTALAR_PLAYBACK_HOST` and `publicUrl` and recreate. The proxy log must show no error.

## 7. Check the network before you enable playback

Playback is still disabled. Use an invited device on mobile data with Tailscale on. Use a second device that is not invited.

| Test | Required result |
|---|---|
| Invited: `curl -sS -o /dev/null -w '%{http_code}\n' https://$TANTALAR_PLAYBACK_HOST/System/Info/Public` | `403`. HTTPS works and Tantalar still denies the route |
| Invited: `curl -m 5 http://$TANTALAR_PLAYBACK_HOST/` | Fails. No HTTP fallback |
| Invited: `curl -m 5 http://$TANTALAR_PLAYBACK_HOST:18096/` | Fails. If it connects, the grant is wider than `tcp:443`. Fix the grant |
| Invited: the node address on ports 8790, 8096 and 22 | Fails |
| Invited: your LAN address of Control | Fails, unless you allowed it on purpose through another route |
| Not invited: `https://$TANTALAR_PLAYBACK_HOST/` | Fails |

On the host, check the actual bindings for IPv4 and IPv6:

```sh
ss -ltnp | grep -E ':(8790|8096|18096)\b'
```

Port 8790 must listen only on `TANTALAR_CONTROL_BIND`. Check the configured LAN port if you changed it. Only the LAN overlay may publish Jellyfin, and only on `TANTALAR_JELLYFIN_LAN_BIND`. Port 18096 must not listen on the host. A bridge does not isolate ports on the same host. Check your firewall rules too. If the host already runs a VPN or a Tailscale subnet route (for example the Unraid WireGuard server), repeat the tests through that route.

**Block the host route to Control.** Serve sends viewers only to the loopback proxy. But a process inside a companion can also open the LAN address of the host. Docker then passes the request on with its own gateway address as the source. Requests from other containers on the host, for example your own reverse proxy, have the same source. Tantalar therefore cannot recognise the companion and treats the request as local. Do not register that gateway as a proxy.

You need this rule when `TANTALAR_CONTROL_BIND` or `TANTALAR_JELLYFIN_LAN_BIND` is a LAN address. You do not need it when both are `127.0.0.1`. Set the ports to the host ports that you use. The rule stops only the companions. Devices in your home keep their access.

The Compose file gives the companion network the fixed name `tantalar-egress` on the host. The rule uses this name, so it does not need Docker and stays correct when Docker creates the network again. If your companions are older than this rule, start them again first, as in step 6.

```sh
sudo tee /usr/local/sbin/tantalar-companion-firewall >/dev/null <<EOF
#!/bin/sh
# Stop the private playback companions from opening Tantalar through the host.
set -- PREROUTING -i tantalar-egress -p tcp -m multiport --dports 8790,${TANTALAR_JELLYFIN_LAN_PORT:-8096} -j DROP
iptables -t raw -C "\$@" 2>/dev/null || iptables -t raw -I "\$@"
EOF
sudo chmod 755 /usr/local/sbin/tantalar-companion-firewall
sudo /usr/local/sbin/tantalar-companion-firewall
ip link show tantalar-egress
```

The last command must show the network. A firewall rule is gone after a restart of the host, so run the script at each start. With systemd:

```sh
sudo tee /etc/systemd/system/tantalar-companion-firewall.service >/dev/null <<'EOF'
[Unit]
Description=Stop the Tantalar companions from opening Control
Before=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/tantalar-companion-firewall

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl enable --now tantalar-companion-firewall.service
```

On Unraid, `/usr/local` is empty after a restart. Keep the script in `/boot/config` and add the line `sh /boot/config/tantalar-companion-firewall` to `/boot/config/go`.

Now test from the companion before you enable playback. Repeat for a direct Jellyfin LAN binding with its address and port.

```sh
tantalar_compose --profile private-playback exec -T tantalar-playback-proxy \
  wget -T 5 -S -O /dev/null "http://$TANTALAR_CONTROL_BIND:8790/healthz"
```

Require a connection failure. If a service answers, stop the companions and correct the rule. Restart the host one time. In the new shell, define `tantalar_compose` again, load the variables of step 2, set `IMAGE` as in step 4, and repeat this test.

## 8. Enable playback

Set `enabled: true` under `remote.jellyfin` in `tantalar.yaml`. Restart Tantalar only:

```sh
tantalar_compose restart tantalar
```

Then check from the companion namespace. The source address is the proxy address:

```sh
docker run --rm --network container:$(tantalar_compose --profile private-playback ps -q tantalar-tailscale) \
  --entrypoint node "$IMAGE" -e '<the same script as in step 4>' \
  "$TANTALAR_PLAYBACK_APP_IP" "$TANTALAR_PLAYBACK_HOST" "${TANTALAR_JELLYFIN_PORT:-8096}"
```

| Line | Required result |
|---|---|
| Jellyfin port with `TANTALAR_PLAYBACK_HOST` | `200` |
| Jellyfin port with any other host | `403` |
| Port 8790, each line | `403` |

On the invited device, add the server in the Jellyfin app with `https://<TANTALAR_PLAYBACK_HOST>`. Do not add a port. Sign in with the viewer account. Play a film and seek. The app must show the HTTPS address, not a LAN address. In **Control → System → Jellyfin clients**, the **Remote playback** panel now shows the HTTPS address and **Proxy requests received**.

**Findroid on Android.** Findroid reports the film ID without the file version. If you play a different version, Tantalar records progress against the primary file.

The playback address contains a device token. Keep it out of logs, screenshots and support requests.

**Updates.** Run each later Compose command for Tantalar through `tantalar_compose`, also when you update. The update command that **Control → System → Updates** shows names no overlay files. It creates Tantalar again without them: the original host ports return, and private playback stops.

## Emby apps in place of Jellyfin apps

One registered proxy serves one listener. To serve [Emby apps](emby-clients.md) on this route, make these changes in the steps above:

1. In step 2, set `TANTALAR_PLAYBACK_PORT=8097`. Set the variable to the same value as `emby.port`. For direct LAN playback in Emby apps, set `TANTALAR_EMBY_BIND` to your LAN address and append `-f docker/compose.emby.yml` after `-f docker/compose.tailscale.yml`.
2. In step 3, write the `emby` section, and give the proxy the target `emby`:

   ```yaml
   emby:
     enabled: true
     port: 8097

   remote:
     proxies:
       - address: 172.31.240.2   # the same value as TANTALAR_PLAYBACK_PROXY_IP
         class: remote
         target: emby
     emby:
       enabled: false
       publicUrl: https://tantalar-play.example.org   # the same name as TANTALAR_PLAYBACK_HOST
   ```

3. In the checks of steps 4 and 8, use `8097` in place of `"${TANTALAR_JELLYFIN_PORT:-8096}"`. In step 7, test port 8097 too. If you publish that port on the host, add it to `--dports` in the firewall rule.
4. In step 8, set `enabled: true` under `remote.emby`. In the app, enter `https://<TANTALAR_PLAYBACK_HOST>` and the port `443`.
5. Revoke an app in **Control → System → Emby clients**. The **Remote playback** panel of step 8 is on that page too.
6. In the sections after this one, use `remote.emby` in place of `remote.jellyfin`, `emby.enabled` in place of `jellyfin.enabled`, `TANTALAR_PLAYBACK_PORT` in place of `TANTALAR_JELLYFIN_PORT`, and port 8097 in place of the Jellyfin port.

To serve both at the same time, you need a second proxy with its own address, its own HTTPS name and the other target. The files of this guide start one proxy.

We tested the rules of this route with automatic tests. We did not test an Emby app through Tailscale.

## Revoke access

- **One app.** **Control → System → Jellyfin clients → Revoke → Sign out app**. The next request from that app fails. A viewer with network access and a valid password can sign in again.
- **The person.** Remove the viewer from `group:tantalar-viewers` in the Tailscale admin console. Then revoke the device tokens and disable or change the Tantalar account.

## Logs and privacy

- Caddy writes errors only. Its log has no request path, query, headers or addresses, so no token or stream URL. Do not add a `log` directive to the Caddyfile: an access log would record `api_key` query values.
- Caddy sends Tantalar one fixed set of forwarding fields: `X-Forwarded-Proto: https` and `X-Forwarded-Host` with the expected name. It removes `X-Forwarded-For`, `Forwarded`, `X-Real-IP` and the `Tailscale-User-*` identity headers. Tantalar therefore treats the viewer address as unknown.
- Caddy passes range requests and long streams without buffering. It adds `Cache-Control: private, no-store` only when Tantalar sets no cache policy.
- Do not attach raw container logs, request logs or the Tailscale sign-in link to an issue.

## Roll back

Withdraw the remote route first. Keep every data volume.

1. Set `enabled: false` under `remote.jellyfin` and run `tantalar_compose restart tantalar`.
2. In the Tailscale admin console, remove the grant for `tag:tantalar-play` and the viewer group.
3. Stop and remove the companions only:

   ```sh
   tantalar_compose --profile private-playback rm -s -f tantalar-tailscale tantalar-playback-proxy
   ```

4. Verify remote denial: the invited device cannot open `https://<TANTALAR_PLAYBACK_HOST>`.
5. Remove the `remote` section from `tantalar.yaml`, or restore `$BACKUP_DIR/tantalar.yaml.before`. Do this only after step 3: proxy trust stays until the proxy is gone.
   - For SQLite and PostgreSQL, add `-f docker/compose.host-config.yml` before `"$@"` in `tantalar_original` for step 6. Keep `TANTALAR_CONFIG_HOST_PATH` set. Otherwise, recreating the container can replace the original configuration with a starter file.
6. Recreate Tantalar only, with your original Compose files and the original volumes. This restores the original host ports and removes the bridge from the container:

   ```sh
   tantalar_original up -d --no-deps --force-recreate tantalar
   # Read the project label from the restored container, even in a new shell.
   PROJECT=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$(tantalar_original ps -q tantalar)")
   for name in tantalar-playback tantalar-tailscale-egress; do
     id=$(docker network ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.network=$name")
     if [ -n "$PROJECT" ] && [ -n "$id" ]; then docker network rm "$id"; fi
   done
   ```

7. Verify local Control at the recovery address, LAN playback and **Control → Acquisition → VPN** download protection.
8. Remove the firewall rule of step 7: disable and delete `tantalar-companion-firewall.service` and its script. The rule itself is gone after the next restart of the host.
9. If exposure occurred, revoke the affected device tokens, change the viewer passwords and delete the node in the Tailscale admin console.

Never remove the Tantalar data, database or config volumes to disable access. Do not run `docker compose down` with volume removal for this rollback. Keep the `tantalar-tailscale-state` volume if you plan to enable the route again. Delete the node in the Tailscale admin console when you do not.

## Use your own private proxy

If you already have a domain, a certificate and a private reverse proxy, omit both companions. Use the overlay without the `private-playback` profile. Connect your proxy container to the `tantalar-playback` bridge with the address `TANTALAR_PLAYBACK_PROXY_IP`. Do steps 1 to 4 the same way. Your proxy must apply the same rules as `docker/private-playback/Caddyfile`:

- HTTPS only, with your certificate. No HTTP route.
- Accept only the exact host name in `publicUrl`. Refuse other names.
- Forward only to `TANTALAR_PLAYBACK_APP_IP` on the Jellyfin port. Never to port 8790.
- Overwrite the forwarding fields. Remove identity headers.
- No access log with query strings, cookies or authorization headers.
- No response buffering and no shared cache.

When your proxy applies these rules, set `enabled: true` as in step 8. Keep the route private. Do not publish a public DNS record and do not open router ports.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Tantalar does not start after you add the overlay | `remote.proxies` does not list `TANTALAR_PLAYBACK_PROXY_IP`, or the host file is not the mounted file. Correct `tantalar.yaml` |
| Compose reports `set TANTALAR_...` | A required variable is missing. See step 2 |
| Compose does not accept `!override` | Docker Compose is older than 2.24.4. Update it. Do not remove `!override` |
| `421 Misdirected request` | The request name is not `TANTALAR_PLAYBACK_HOST`. Correct the variable or use the exact name in the app |
| `403` through HTTPS | `remote.jellyfin.enabled` is `false`, or `publicUrl` does not match the name |
| `502` through HTTPS | Check `jellyfin.enabled` and `TANTALAR_JELLYFIN_PORT`. Use `tantalar_compose --profile private-playback restart tantalar-tailscale` for planned restarts. If Docker restarted Tailscale alone, Caddy can remain in the old network namespace. Run `tantalar_compose --profile private-playback up -d --force-recreate tantalar-tailscale tantalar-playback-proxy`. Check Serve again |
| Certificate warning | HTTPS certificates are off in the tailnet, or the first certificate is not issued yet. The app gets no HTTP fallback |
| The app finds no server | The device is not on Tailscale, or the grant does not include it |
| Sign-in fails with the right password after wrong ones | Through the proxy, Tantalar accepts 5 sign-in attempts for one account in 15 minutes, and 30 a minute for all viewers together. Wait up to 15 minutes. A sign-in at the local address has no such limit |
