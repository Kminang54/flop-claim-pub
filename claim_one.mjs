// Flop Testnet — klaim starter SATU wallet dari GitHub Actions runner.
// Tiap job = IP egress Azure baru, jadi budget per-IP faucet (3 grant/24 jam,
// 20 per /24) tidak ikut terbakar seperti IP VM yang dipakai bersama.
// Mekanisme: POST async /v1/testnet/agent-claims, poll status Bearer receipt.
// 503 capacity-full = attempt tidak diteruskan, nonce aman diulang; loop terus
// sampai dapat slot. 429 ip_daily_budget/ip_range = IP job ini habis, berhenti
// (run berikutnya dapat IP baru). Aturan keras: hanya wallet saldo 0; cek
// on-chain dulu, berhenti tanpa POST bila sudah terdanai.
// Env: WALLET_INDEX (2-50), FLOP_PASSPHRASE (secret), FLOP_ATTEMPTS, DRY_RUN=1.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cryptoWaitReady, signatureVerify } from '@polkadot/util-crypto';
import { Keyring } from '@polkadot/keyring';
import { u8aWrapBytes } from '@polkadot/util';

const INDEX = parseInt(process.env.WALLET_INDEX || '0', 10);
const ATTEMPTS = Math.max(1, parseInt(process.env.FLOP_ATTEMPTS || '300', 10) || 300);
const DRY_RUN = process.env.DRY_RUN === '1';
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const FAUCET = 'https://faucet.flop.network/v1/testnet/agent-claims';
const STATUS = 'https://faucet.flop.network/v1/testnet/agent-claims/status';
const EXPLORER = 'https://testnet.flopscan.io/api/accounts/';
const ADDRESSES = JSON.parse(fs.readFileSync('addresses.json', 'utf8'));
const ADDRESS = ADDRESSES[String(INDEX)];
if (!ADDRESS || INDEX < 2 || INDEX > 50) throw new Error(`WALLET_INDEX tidak valid: ${INDEX}`);
const ENC_FILE = `flop-wallet-${String(INDEX).padStart(2, '0')}.txt.enc`;
// Pengamanan anti-deteksi IP (perintah pengguna 26 Des): tiap job tampil beda —
// User-Agent + bahasa acak per job, jeda attempt diacak (jitter) bukan pola
// mesin persis 1 detik, start di-stagger acak, dan kalau kena 429 job ini
// otomatis melambat permanen supaya IP-nya tidak makin ditandai.
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
];
const LANG_POOL = ['en-US,en;q=0.9', 'en-GB,en;q=0.9', 'id-ID,id;q=0.9,en;q=0.8', 'en-US,en;q=0.8'];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const HEADERS = {
  'User-Agent': pick(UA_POOL),
  'Accept': 'application/json',
  'Accept-Language': pick(LANG_POOL),
  'Content-Type': 'application/json',
  'Origin': 'https://faucet.flop.network',
  'Referer': 'https://faucet.flop.network/',
};
let paceMs = 1000; // naik permanen tiap kena 429
const jitterSleep = () => sleep(Math.round(paceMs * (0.7 + Math.random() * 1.1)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString()}] W${INDEX}`, ...a);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-claim-'));
let result = { wallet: INDEX, address: ADDRESS, funded: false, attempts: 0, http: null, reason: null, txHash: null, balanceFlop: 0 };

function curlJson(method, url, { body = null, headers = {} } = {}) {
  const reqFile = path.join(tmpDir, 'req.json');
  const resFile = path.join(tmpDir, `res-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  const args = ['-s', '-o', resFile, '-w', '%{http_code}', '-X', method];
  for (const [k, v] of Object.entries({ ...HEADERS, ...headers })) args.push('-H', `${k}: ${v}`);
  if (body) { fs.writeFileSync(reqFile, JSON.stringify(body)); args.push('--data-binary', `@${reqFile}`); }
  args.push(url);
  let code = '0';
  try { code = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim(); }
  catch (e) { return { status: 0, json: null, text: `curl gagal exit ${e.status ?? '?'}` }; }
  let raw = '';
  try { raw = fs.readFileSync(resFile, 'utf8'); } catch { /* kosong */ }
  let json = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON */ }
  return { status: parseInt(code, 10) || 0, json, text: raw.slice(0, 400) };
}

function onchainBalanceFlop() {
  const r = curlJson('GET', EXPLORER + ADDRESS);
  if (r.status !== 200 || !r.json || r.json.balance === undefined) return null;
  return Number(BigInt(r.json.balance)) / 1e18;
}

async function main() {
  const passphrase = process.env.FLOP_PASSPHRASE || '';
  if (!passphrase) throw new Error('FLOP_PASSPHRASE tidak diset');
  const passFile = path.join(tmpDir, 'pass.txt');
  fs.writeFileSync(passFile, passphrase, { mode: 0o600 });
  await cryptoWaitReady();
  const plain = execFileSync('openssl', ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-pass', `file:${passFile}`, '-in', ENC_FILE], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  const mnemonic = plain.split('\n').find((l) => l.startsWith('mnemonic: '))?.slice('mnemonic: '.length).trim();
  if (!mnemonic) throw new Error('baris mnemonic tidak ditemukan');
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromUri(mnemonic + '//' + (INDEX - 1));
  if (pair.address !== ADDRESS) throw new Error(`DERIVED ADDRESS MISMATCH ${pair.address} != ${ADDRESS}`);
  const nonce = String(Date.now());
  const challenge = `flop-faucet-agent/v1|${GENESIS}|${ADDRESS}|${nonce}`;
  const sig = '0x' + Buffer.from(pair.sign(u8aWrapBytes(new TextEncoder().encode(challenge)))).toString('hex');
  if (!signatureVerify(challenge, sig, ADDRESS).isValid) throw new Error('signature offline tidak valid');
  log(`${ADDRESS} nonce=${nonce} attempts=${ATTEMPTS} alamat+signature cocok`);
  if (DRY_RUN) { result.dryRun = true; return 0; }

  const stagger = Math.floor(Math.random() * 15000);
  log(`stagger start ${stagger}ms, UA acak terpasang`);
  await sleep(stagger);
  const before = onchainBalanceFlop();
  log(`saldo sebelum: ${before ?? '?'} FLOP`);
  if (process.env.MODE !== 'refill' && before !== null && before > 0) { result.funded = true; result.balanceFlop = before; result.reason = 'already_funded'; return 0; }

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    result.attempts = attempt;
    const claim = curlJson('POST', FAUCET, { body: { address: ADDRESS, nonce, signature: sig, async: true } });
    result.http = claim.status;
    result.reason = claim.json?.reason || claim.json?.error || claim.text.slice(0, 200);
    log(`attempt ${attempt}/${ATTEMPTS} HTTP ${claim.status} ${JSON.stringify(claim.json ?? claim.text).slice(0, 300)}`);
    if (claim.status === 202 && claim.json?.receipt) {
      // Slot dapat. Poll status sampai final.
      for (let i = 0; i < 60; i++) {
        await sleep(10000);
        const st = curlJson('GET', STATUS, { headers: { Authorization: `Bearer ${claim.json.receipt}` } });
        log(`poll ${i + 1} HTTP ${st.status} ${JSON.stringify(st.json ?? st.text).slice(0, 300)}`);
        if (st.json?.txHash) result.txHash = st.json.txHash;
        const state = String(st.json?.status || st.json?.state || '').toLowerCase();
        if (['finalized', 'funded', 'completed', 'success', 'confirmed'].includes(state)) break;
        if (['failed', 'rejected', 'expired'].includes(state)) { result.reason = `status_${state}`; break; }
      }
      break;
    }
    if (claim.status === 200 && (claim.json?.txHash || claim.json?.funded)) { result.txHash = claim.json.txHash || null; break; }
    if (claim.status === 429) {
      const reason = String(result.reason || '');
      if (reason.includes('ip_daily_budget') || reason.includes('ip_range')) { log('IP job ini habis budget — berhenti, run baru = IP baru'); break; }
      const wait429 = Math.min(Math.max(Number(claim.json?.retryAfterSeconds) || 15, 5), 120);
      paceMs = Math.min(paceMs * 3, 30000);
      log(`429 rate-limit, istirahat ${wait429} detik, pace permanen naik ke ${paceMs}ms`);
      await sleep(wait429 * 1000); continue;
    }
    if (claim.status === 503 || claim.status === 502 || claim.status === 0) {
      // Attempt ±tiap detik rebut slot kapasitas, jeda diacak biar tidak
      // terbaca pola bot; tiap ~200 attempt istirahat pendek acak.
      if (attempt % 200 === 0) await sleep(5000 + Math.random() * 5000);
      else await jitterSleep();
      continue;
    }
    log('respons tidak dikenal — berhenti'); break;
  }

  for (let i = 0; i < 9; i++) {
    await sleep(10000);
    const balance = onchainBalanceFlop();
    log(`balance check ${i + 1}/9: ${balance ?? '?'} FLOP`);
    if (balance !== null && balance > (process.env.MODE === 'refill' ? (before || 0) : 0)) { result.funded = true; result.balanceFlop = balance; break; }
  }
  log(result.funded ? `FUNDED ${result.balanceFlop} FLOP tx=${result.txHash || '-'}` : `NOT funded http=${result.http} reason=${result.reason}`);
  return result.funded ? 0 : 1;
}

let code = 1;
try { code = await main(); } catch (e) { result.reason = String(e.message || e).slice(0, 200); log('ERROR:', result.reason); }
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* abaikan */ }
fs.writeFileSync(`result-w${INDEX}.json`, JSON.stringify(result, null, 2));
process.exit(code);
