# darkbook-keeper

Cloudflare Worker that runs the Dark Book BSC testnet keeper on cron `* * * * *`.

See the root [README](../README.md#always-on-testnet-keeper-cloudflare-worker) for deploy, the kill switch, and the
cutover checklist. This package never deploys itself.

```bash
npm install
npm test
BSC_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com \
MAINNET_RPC_URL=https://bsc-rpc.publicnode.com \
MIRROR_FRESH_TIMESTAMPS=1 \
npm run dry-run
```
