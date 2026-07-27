# Voxpop

CEDA tools platform — hosts multiple small web tools under URL prefixes on SDP.

## Apps

| Path | Tool | Description |
|------|------|-------------|
| `/regiobijeenkomsten/` | Regiobijeenkomsten | Workshop tool with real-time WebSocket collaboration |

## Development

```bash
npm install
npm start          # http://localhost:8000
```

## Deployment

Deployed to SURF Developer Platform (SDP) via GitLab CI + FluxCD.

- Docker image: `cr.surf.nl/ceda-savvy/voxpop`
- Helm chart: `charts/savvy/`
- Manifests: `manifests/{base,development,test}/`

## Adding a new tool

1. Create `apps/<tool-name>/mount.js` exporting a mount function
2. Import and call it in `server.js`
3. Add a card to `public/index.html`

## License

[EUPL v1.2](LICENSE)
