# Donna HQ v2

Owner console for Donna.AI (gated by HQ_PASS), served by `server.js` on Railway service `donna-hq` (project shop-os-demos).

- `template.html`: the single-page app (client views + HQ). HQ tabs: Overview, Get paid, Clients, Catalog, Engine, Demos, Pricing, To do.
- `gen.py`: builds the HQ config (clients, latest deal terms, 12-module catalog, Donna engine, demos, tasks) and the gzip payload (`hq_vars.json`).
- Deploy: payload is split into 8 chunks (P0..P7) with sha1 prefixes in HS and NCH=8; the server checks every chunk on boot and logs `BAD CHUNKS` if one is wrong.
- `patch.py`: the v2 patch applied to the original template (kept for reference).

Client-page numbers in the template are sample data. Never present them as a client's real results.
