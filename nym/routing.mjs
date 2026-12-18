// Nym mixnet routing for Dark Book agents and keepers (Node.js 22+).
//
// enableMixnet() replaces globalThis.fetch so every HTTP(S) call the process makes through fetch
// (viem JSON-RPC, the Zama relayer SDK, price reads) leaves through the Nym mixnet via mixFetch.
// A ledger records every outbound flow and how it was routed, for the routing report.
//
// Strict mode adds a bypass guard: Node's http/https modules (which do NOT go through fetch) are
// wrapped so any clearnet request to a non-allowlisted host throws ClearnetBypassError instead of
// silently leaking the agent's IP.
import http from 'node:http';
import https from 'node:https';

/** Hosts that must be reached directly because they ARE the way into the mixnet. */
const NYM_INFRA = [/(^|\.)nymtech\.net$/i, /(^|\.)nym\.com$/i, /(^|\.)nymte\.ch$/i];
const LOCAL = [/^localhost$/i, /^127\.0\.0\.1$/, /^\[?::1\]?$/];

export class ClearnetBypassError extends Error {
  constructor(host) {
    super(`Blocked clearnet request to ${host}: Dark Book is running in strict Nym mode`);
    this.name = 'ClearnetBypassError';
    this.host = host;
  }
}

const state = {
  enabled: false,
  strict: false,
  clearFetch: globalThis.fetch.bind(globalThis),
  mixFetch: null,
  ledger: [], // { at, flow, host, method, route: 'mixnet' | 'clearnet' | 'nym-infra' | 'blocked', ms, ok }
  currentFlow: 'unlabelled',
};

const isMatch = (host, list) => list.some((re) => re.test(host));

/** Label the flow that the next requests belong to (for the report). */
export function withFlow(name, fn) {
  const prev = state.currentFlow;
  state.currentFlow = name;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      state.currentFlow = prev;
    });
}

export function ledger() {
  return state.ledger.slice();
}

export function isMixnetEnabled() {
  return state.enabled;
}

/** The original, direct fetch (used by the report for clearnet baselines). */
export function clearFetch(url, init) {
  return state.clearFetch(url, init);
}

async function routedFetch(input, init) {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const host = url.hostname;
  const method = (
    init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')
  ).toUpperCase();
  const entry = {
    at: new Date().toISOString(),
    flow: state.currentFlow,
    host,
    method,
    route: 'mixnet',
    ms: 0,
    ok: false,
  };
  const t0 = performance.now();
  try {
    let res;
    if (url.protocol === 'data:' || url.protocol === 'blob:') {
      entry.route = 'local';
      res = await state.clearFetch(input, init);
    } else if (isMatch(host, LOCAL)) {
      entry.route = 'local';
      res = await state.clearFetch(input, init);
    } else if (isMatch(host, NYM_INFRA)) {
      entry.route = 'nym-infra';
      res = await state.clearFetch(input, init);
    } else {
      let mixInit = init;
      if (input instanceof Request) {
        const hdrs = Object.fromEntries(input.headers.entries());
        const body =
          input.method !== 'GET' && input.method !== 'HEAD' ? await input.clone().arrayBuffer() : undefined;
        mixInit = { method: input.method, headers: hdrs, ...(body !== undefined ? { body } : {}), ...(init ?? {}) };
      }
      res = await state.mixFetch(input instanceof Request ? input.url : url.href, mixInit);
    }
    entry.ok = res.ok;
    return res;
  } finally {
    entry.ms = Math.round(performance.now() - t0);
    if (entry.route !== 'local') state.ledger.push(entry);
  }
}

function guardModule(mod, name) {
  for (const fn of ['request', 'get']) {
    const original = mod[fn];
    mod[fn] = function guarded(...args) {
      const a = args[0];
      const host =
        typeof a === 'string' || a instanceof URL ? new URL(a).hostname : (a?.hostname ?? a?.host ?? '').split(':')[0];
      if (state.strict && !isMatch(host, LOCAL) && !isMatch(host, NYM_INFRA)) {
        state.ledger.push({
          at: new Date().toISOString(),
          flow: state.currentFlow,
          host,
          method: `${name}.${fn}`,
          route: 'blocked',
          ms: 0,
          ok: false,
        });
        throw new ClearnetBypassError(host);
      }
      return original.apply(this, args);
    };
  }
}

/**
 * Start the Nym tunnel and route this process's fetch traffic through it.
 * @param {{ strict?: boolean, debug?: boolean, preferredIpr?: string }} opts
 */
export async function enableMixnet(opts = {}) {
  if (state.enabled) return;
  const { setupMixTunnel, mixFetch } = await import('@nymproject/mix-fetch');
  const t0 = performance.now();
  await setupMixTunnel({
    debug: Boolean(opts.debug),
    ...(opts.preferredIpr ? { preferredIpr: opts.preferredIpr } : {}),
  });
  state.mixFetch = mixFetch;
  state.enabled = true;
  state.strict = Boolean(opts.strict);
  globalThis.fetch = routedFetch;
  if (state.strict) {
    guardModule(http, 'http');
    guardModule(https, 'https');
  }
  return { setupMs: Math.round(performance.now() - t0) };
}

/** Fail fast if traffic is not really leaving through the mixnet: compare the IP an echo service sees. */
export async function assertRoutedEgress(echoUrl = 'https://api.ipify.org?format=json') {
  const direct = await (await state.clearFetch(echoUrl)).json();
  const viaMixnet = await (await routedFetch(echoUrl)).json();
  if (direct.ip === viaMixnet.ip)
    throw new Error(`Mixnet egress check failed: echo service saw the same IP (${direct.ip}) with and without Nym`);
  return { directIp: direct.ip, mixnetIp: viaMixnet.ip };
}

export async function disableMixnet() {
  if (!state.enabled) return;
  const { disconnectMixTunnel } = await import('@nymproject/mix-fetch');
  globalThis.fetch = state.clearFetch;
  state.enabled = false;
  await disconnectMixTunnel();
}
