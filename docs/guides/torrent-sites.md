# Searching a torrent site with a site file

Tantalar can search a public torrent site itself. You give it a **site file**: a small text file that says where the site has its search page and how to read the results. You then need no separate indexer program for that site.

Tantalar includes no site files and offers no list of sites. You choose the sites and supply the files. Search only for content that you may download.

## What you need

- A site file in the Cardigann format, with the ending `.yml`. The largest file that Tantalar accepts is 256 KB.
- A public site. Tantalar refuses a file for a site that needs an account.

For a site with an account, add a Torznab indexer instead.

## Add a site

1. Open **Control → Acquisition → Indexers** and select **Add indexer**.
2. Set **Protocol** to **Site file (torrent)**.
3. Choose the file. Tantalar reads it, shows the settings of that site and fills in the name.
4. Select an address if the file lists more than one.
5. Select **Save indexer**, then **Test**.

Tantalar now uses the site in manual and automatic searches, together with your other indexers. To use a newer file, edit the indexer and choose the new file.

## Network and VPN

The Tantalar server sends the searches, and gets the `.torrent` files, over its normal connection. They do **not** go through the download VPN. The site and your internet provider can see that the server contacted the site. The VPN setting applies to the download itself.

Tantalar contacts only public internet addresses for a site file. It refuses an address on your own network, also after a redirect.

## If it does not work

| You see | Cause |
|---|---|
| Tantalar refuses the file | The message gives the reason: for example, the site needs an account, or the file uses a function that Tantalar does not support |
| The site asks for a browser check | Tantalar cannot pass such a check. Try another address of the site, or another site |
| The test finds nothing, but the site has results | The site changed its pages. Get a newer file |
| A release is rejected because of its quality | Its title does not name a quality that your profile accepts. You can review the reason and override it in a manual search |
| A download stays at 0% | No other person shares the complete file now. Some sites depend on web seeds, which are normal web downloads named in the torrent. Tantalar does not use web seeds |
