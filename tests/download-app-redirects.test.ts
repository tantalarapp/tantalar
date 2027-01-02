import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { testConnection as deluge } from "../plugins/deluge/src/connection.js";
import { testConnection as nzbget } from "../plugins/nzbget/src/connection.js";
import { testConnection as qbittorrent } from "../plugins/qbittorrent/src/connection.js";
import { testConnection as sabnzbd } from "../plugins/sabnzbd/src/connection.js";
import { testConnection as transmission } from "../plugins/transmission/src/connection.js";

for (const [app, test] of Object.entries({ deluge, nzbget, qbittorrent, sabnzbd, transmission })) {
  it.each([307, 308])(`${app} refuses a %i redirect before sending credentials to another endpoint`, async status => {
    let requests = 0;
    const server = createServer((request, response) => {
      request.resume();
      requests++;
      if (request.url === "/other") response.writeHead(403).end();
      else response.writeHead(status, { location: "/other" }).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      await expect(test({ baseUrl, username: "test", password: "example", apiKey: "example" })).rejects.toThrow();
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}
