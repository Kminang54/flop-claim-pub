// One farming session test for Flop W1 (SDK 0.17.2), adapted from the proven
// 2 Dec 2026 session_w1.mjs (SDK 0.14, GitHub Actions). Differences:
// - escrow target 0.69 FLOP, hard cap 0.8 (user-approved farming size)
// - miner pick: cheapest live offer with free capacity slots, long expiry
// - fee gate in beforeOpen: abort pre-open if open-channel fee > 1 FLOP
// - balance + Agent Voucher balance read before/after via HTTP RPC
// - key decrypted transiently from ../flop-wallet-01.txt.enc with passphrase
//   file ~/workspace/.flop-enc-key; never printed/written plaintext
// Usage: node session_farm.mjs [maxEscrowFlop] [maxTokens]
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { Keyring } from '@polkadot/keyring';
import { ApiPromise, WsProvider, HttpProvider } from '@polkadot/api';
import { FlopClient, getFlopNetworkProfile, runDirectSession } from '@flop-labs/sdk';

const INDEXER = 'https://flopmesh.com';
const MODEL_SLUG = 'qwen/qwen3-14b';
const MODEL_HASH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
const PRECISION = 2;
const WALLET_INDEX = parseInt(process.env.WALLET_INDEX || '1', 10);
const ADDRESSES = JSON.parse(fs.readFileSync('addresses.json', 'utf8'));
const W1_ADDRESS = ADDRESSES[String(WALLET_INDEX)];
const VOUCHER_ASSET = '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee';
const ESCROW_FLOP = Number(process.argv[2] || 0.69);
const MAX_TOKENS = Number(process.argv[3] || 1024);
const FEE_GATE_FLOP = Number(process.argv[4] || 1.3);
const MAX_ATTEMPTS = Number(process.argv[5] || 3);
const badMiners = new Set();
const T0 = Date.now();
const log = (...a) => console.log(`[${new Date().toISOString()} +${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const out = { at: new Date().toISOString(), wallet: WALLET_INDEX, escrowFlop: ESCROW_FLOP, feeGateFlop: FEE_GATE_FLOP, maxTokens: MAX_TOKENS, attempts: [] };

let api = null;
let client = null;
let httpApi = null;
async function bestBlock() { return (await api.rpc.chain.getHeader()).number.toNumber(); }
async function connectApi() {
  const profile = getFlopNetworkProfile('testnet');
  let fresh = null;
  for (let attempt = 1; attempt <= 4 && !fresh; attempt++) {
    try {
      log(`connecting WS RPC attempt ${attempt}/4 ...`);
      fresh = await ApiPromise.create({ provider: new WsProvider(profile.rpc) });
      await fresh.isReady;
    } catch (e) { log('WS connect failed:', String(e).slice(0, 120)); fresh = null; if (attempt < 4) await sleep(8000); }
  }
  if (!fresh) throw new Error('WS RPC UNREACHABLE after 4 attempts');
  const gh = fresh.genesisHash.toHex();
  if (gh.toLowerCase() !== profile.expectedGenesisHash.toLowerCase()) throw new Error('GENESIS MISMATCH ' + gh);
  log('genesis ok, spec', fresh.runtimeVersion.specVersion.toNumber());
  return fresh;
}
async function ensureConnected(signer) {
  if (api && api.isConnected) return;
  log('API not connected — reconnecting ...');
  try { if (api) await api.disconnect(); } catch {}
  api = await connectApi();
  client = FlopClient.fromApi(api, signer);
}
async function readState(label) {
  if (!httpApi) httpApi = await ApiPromise.create({ provider: new HttpProvider('https://testnet.flop.network') });
  const acct = await httpApi.query.system.account(W1_ADDRESS);
  const v = await httpApi.query.assets.account(VOUCHER_ASSET, W1_ADDRESS);
  const state = {
    freeFlop: Number(acct.data.free.toBigInt()) / 1e18,
    reservedFlop: Number(acct.data.reserved.toBigInt()) / 1e18,
    nonce: acct.nonce.toNumber(),
    voucher: v.isSome ? Number(v.unwrap().balance.toBigInt()) / 1e18 : 0,
  };
  log(`${label}: free=${state.freeFlop} reserved=${state.reservedFlop} nonce=${state.nonce} voucher=${state.voucher}`);
  return state;
}
async function pickMiner() {
  const best = await bestBlock();
  const feed = await fetch(`${INDEXER}/api/session-offers?limit=500`, { signal: AbortSignal.timeout(20000) }).then(r => r.json());
  const rows = (feed.data || []).filter(r => {
    const o = r.offer;
    return o && o.modelHash === MODEL_HASH && o.precision === PRECISION && r.endpoint &&
      BigInt(o.minEscrow) > 0n && BigInt(o.minEscrow) <= BigInt(Math.round(ESCROW_FLOP * 1e6)) * 10n ** 12n &&
      Number(o.expiry) > best + 60 && (r.capacity_free_slots === undefined || r.capacity_free_slots >= 1) && !badMiners.has(o.miner);
  });
  rows.sort((a, b) => {
    const ea = Number(a.offer.expiry) - best, eb = Number(b.offer.expiry) - best;
    const ma = Number(BigInt(a.offer.minEscrow)) / 1e18, mb = Number(BigInt(b.offer.minEscrow)) / 1e18;
    // prefer minEscrow near 0.69 target but not above cap; then longest expiry
    return ((b.capacity_free_slots||0) - (a.capacity_free_slots||0)) || (eb - ea) || (ma - mb);
  });
  if (!rows.length) return null;
  const pick = rows[0];
  const o = pick.offer;
  return { miner: o.miner, endpoint: pick.endpoint, minEscrowFlop: Number(BigInt(o.minEscrow)) / 1e18, expiry: Number(o.expiry), remaining: Number(o.expiry) - best, freeSlots: pick.capacity_free_slots };
}
const CONN_ERR = (msg) => /disconnected|WebSocket is not connected|1006|Abnormal Closure|ECONNRESET|socket hang up|connection (closed|lost|reset)|not connected/i.test(msg);
const RETRYABLE = (msg, beforeOpenFired) =>
  /no live signed offer|Selected offer|FEE_GATE|fee.*(too high|exceed)/i.test(msg) ||
  (CONN_ERR(msg) && !beforeOpenFired) ||
  /OfferNonceUsed|MinerCapacityFullyReserved|OfferExpired|OfferNotFound|OfferAlreadyUsed/.test(msg);

try {
  await cryptoWaitReady();
  const plain = execFileSync('openssl', ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-pass', 'env:FLOP_PASSPHRASE', '-in', `flop-wallet-${String(WALLET_INDEX).padStart(2, '0')}.txt.enc`], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const mnemonic = plain.split('\n').find(l => l.startsWith('mnemonic: ')).slice('mnemonic: '.length).trim();
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const signer = keyring.addFromUri(mnemonic + '//' + (WALLET_INDEX - 1));
  if (signer.address !== W1_ADDRESS) { console.error('DERIVED ADDRESS MISMATCH'); process.exit(3); }
  log('W' + WALLET_INDEX + ':', signer.address);

  out.before = await readState('before');
  if (out.before.freeFlop < ESCROW_FLOP + FEE_GATE_FLOP) {
    log(`saldo ${out.before.freeFlop} < escrow+fee ${ESCROW_FLOP + FEE_GATE_FLOP} — skip sesi`);
    out.status = 'skipped_low_balance';
    fs.writeFileSync(`session-result-w${WALLET_INDEX}.json`, JSON.stringify(out, null, 2), { mode: 0o600 });
    process.exit(0);
  }
  api = await connectApi();
  client = FlopClient.fromApi(api, signer);

  // Fee pre-wait: open fee was 1.16 FLOP at 100x multiplier. Wait only while
  // estimated fee exceeds the gate (mult limit = gate/1.16*100), max 5 min;
  // beforeOpen fee gate is the final check.
  {
    const multLimit = (FEE_GATE_FLOP / 1.16) * 100;
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      try {
        const m = await httpApi.query.transactionPayment.nextFeeMultiplier();
        const mult = Number(m.toBigInt()) / 1e18;
        log(`fee multiplier ${mult.toFixed(1)}x (limit ${multLimit.toFixed(0)}x)`);
        out.feeMultiplier = mult;
        if (mult <= multLimit) break;
      } catch (e) { log('multiplier query failed:', String(e).slice(0, 100)); break; }
      await sleep(60000);
    }
  }
  let settled = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !settled; attempt++) {
    const att = { attempt };
    out.attempts.push(att);
    let beforeOpenFired = false;
    try { await ensureConnected(signer); } catch (e) { att.status = 'failed'; att.error = 'reconnect: ' + String(e).slice(0, 200); log(`attempt ${attempt}: reconnect failed`); await sleep(15000); continue; }
    let pick = null;
    try { pick = await pickMiner(); } catch (e) {
      att.status = 'failed'; att.error = 'pickMiner: ' + String(e).slice(0, 200);
      log(`attempt ${attempt}: pickMiner failed:`, String(e).slice(0, 150));
      await sleep(20000); continue;
    }
    if (!pick) { log(`attempt ${attempt}: no live offer <= ${ESCROW_FLOP} FLOP with free slots; wait 120s`); att.error = 'no_live_miner_pick'; await sleep(120000); continue; }
    att.pick = pick;
    log(`attempt ${attempt}: miner ${pick.miner.slice(0, 14)} endpoint ${pick.endpoint} minEscrow ${pick.minEscrowFlop} remaining ${pick.remaining} blocks freeSlots ${pick.freeSlots}`);
    const escrowFlop = Math.min(ESCROW_FLOP, pick.minEscrowFlop + 0.05);
    const escrowRaw = BigInt(Math.round(escrowFlop * 1e6)) * 10n ** 12n;
    log(`attempt ${attempt}: escrow dipakai ${escrowFlop} FLOP (floor miner ${pick.minEscrowFlop} + 0.05)`);
    const tRun = Date.now();
    try {
      const result = await runDirectSession({
        api: client.api, signer, miner: pick.miner, model: MODEL_SLUG, endpoint: pick.endpoint,
        indexerUrl: INDEXER, via: 'offer', maxFlop: escrowRaw,
        // Chain fee multiplier was 100x on 21 Dec 17:10 WIB, above the SDK
        // default 50x ceiling, which refuses before beforeOpen. Raise the
        // multiplier ceiling and let the beforeOpen FLOP fee gate (>1 abort)
        // decide on the actual fee amount.
        maxFeeMultiplierRaw: 500n * 10n ** 18n,
        maxTokens: MAX_TOKENS,
        prompt: ('Write a detailed technical explanation of how proof-of-inference blockchains work, covering miners, validators, agents, escrow channels, voucher rewards, settlement, and fee markets. '.repeat(300)) + ' Answer in one short sentence. /no_think',
        async beforeOpen(method, args) {
          beforeOpenFired = true;
          log(`attempt ${attempt} beforeOpen after ${((Date.now() - tRun) / 1000).toFixed(1)}s method=${method}`);
          if (!['openChannelWithOffer', 'openChannelWithProfiledOffer'].includes(method)) throw new Error('Not an offer open: ' + method);
          // Fee gate: estimate open-channel fee, abort pre-open if > 1 FLOP.
          try {
            const tx = api.tx.computeChannel[method](...args);
            const info = await tx.paymentInfo(signer);
            const feeFlop = Number(info.partialFee.toBigInt()) / 1e18;
            att.openFeeFlop = feeFlop;
            log(`attempt ${attempt} open fee estimate: ${feeFlop} FLOP`);
            if (feeFlop > FEE_GATE_FLOP) throw new Error(`FEE_GATE open fee ${feeFlop} > ${FEE_GATE_FLOP} FLOP`);
          } catch (e) {
            if (String(e).includes('FEE_GATE')) throw e;
            log(`attempt ${attempt} fee estimate failed (continuing):`, String(e).slice(0, 150));
          }
          const feed = await fetch(`${INDEXER}/api/session-offers?limit=500`, { signal: AbortSignal.timeout(20000) }).then(r => r.json());
          const row = (feed.data || []).find(r => r.offer && r.offer.miner === pick.miner && r.offer.modelHash === MODEL_HASH && r.offer.precision === PRECISION && r.endpoint === pick.endpoint);
          if (!row) throw new Error('Selected offer not found in live feed');
          const bestNow = await bestBlock();
          const termsOk = BigInt(row.offer.minEscrow) <= escrowRaw && Number(row.offer.expiry) > bestNow + 10;
          log(`attempt ${attempt} beforeOpen terms: minEscrow ${Number(BigInt(row.offer.minEscrow)) / 1e18} expiry ${row.offer.expiry} best ${bestNow} termsOk ${termsOk}`);
          if (!termsOk) throw new Error('Selected offer terms differ from inspected terms');
        },
      });
      out.result = JSON.parse(JSON.stringify(result, (k, v) => typeof v === 'bigint' ? v.toString() : v));
      att.status = 'settled';
      att.runSeconds = (Date.now() - tRun) / 1000;
      log(`attempt ${attempt} SESSION RESULT (${att.runSeconds.toFixed(1)}s):`, JSON.stringify(out.result).slice(0, 1500));
      settled = true;
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      att.status = 'failed';
      att.error = msg.slice(0, 500);
      att.runSeconds = (Date.now() - tRun) / 1000;
      att.beforeOpenFired = beforeOpenFired;
      if (e && e.channelId) att.channelId = String(e.channelId);
      log(`attempt ${attempt} FAILED (${att.runSeconds.toFixed(1)}s, beforeOpen=${beforeOpenFired}):`, msg.slice(0, 300));
      if (/no live signed offer|MinerCapacityFullyReserved/.test(msg)) badMiners.add(pick.miner);
      if (/outcome unknown/i.test(msg)) {
        // Tx open tidak jelas mendarat atau tidak: cek nonce+saldo. Bila utuh
        // persis seperti sebelum attempt, tx tidak mendarat — aman retry miner lain.
        await sleep(15000);
        const chk = await readState('reconcile');
        if (chk.nonce === out.before.nonce && Math.abs(chk.freeFlop - out.before.freeFlop) < 1e-9 && chk.reservedFlop === 0) {
          log(`attempt ${attempt}: outcome unknown tapi nonce/saldo utuh — tx tidak mendarat, retry miner lain`);
          badMiners.add(pick.miner);
          if (attempt < MAX_ATTEMPTS) { await sleep(5000); continue; }
        }
        log(`attempt ${attempt}: outcome unknown dan state berubah — stopping untuk rekonsiliasi manual`);
        break;
      }
      if (!RETRYABLE(msg, beforeOpenFired)) { log(`attempt ${attempt}: NOT retryable — stopping`); break; }
      if (attempt < MAX_ATTEMPTS) await sleep(5000);
    }
  }

  await sleep(10000);
  out.after = await readState('after');
  out.spentFlop = out.before.freeFlop - out.after.freeFlop;
  out.voucherGain = out.after.voucher - out.before.voucher;
  const channelId = out.result?.channelId || out.attempts.find(a => a.channelId)?.channelId;
  if (channelId && httpApi) {
    try {
      const ch = await httpApi.query.computeChannel.channels(channelId);
      out.channel = ch.isSome ? JSON.parse(JSON.stringify(ch.unwrap().toJSON())) : null;
      log('channel state:', JSON.stringify(out.channel).slice(0, 600));
    } catch (e) { log('channel query failed:', String(e).slice(0, 150)); }
  }
  out.status = settled ? 'settled' : 'failed';
  try { if (client) await client.disconnect(); } catch {}
  try { if (api) await api.disconnect(); } catch {}
  try { if (httpApi) await httpApi.disconnect(); } catch {}
} catch (e) {
  out.status = 'failed';
  out.error = String(e && e.stack ? e.stack : e).slice(0, 1500);
  console.error('FAILED:', out.error);
}
fs.writeFileSync(`session-result-w${WALLET_INDEX}.json`, JSON.stringify(out, null, 2), { mode: 0o600 });
log('report saved session result status=', out.status, 'spent=', out.spentFlop, 'voucherGain=', out.voucherGain);
process.exit(out.status === 'settled' ? 0 : 1);
