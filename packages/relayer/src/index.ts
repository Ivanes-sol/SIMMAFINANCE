import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { z } from "zod";
import { openDb } from "./db";
import { SqliteNonceStore } from "./nonces_sqlite";
import { applyHardening, notFoundHandler, errorHandler } from "./hardening";

import {
  createPublicClient,
  createWalletClient,
  http,
  getAddress,
  isAddress,
  keccak256,
  encodeAbiParameters,
  hexToBytes,
  bytesToHex,
  parseAbiItem,
  decodeEventLog,
  recoverAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { fallback } from "viem";
import { decodeAbiParameters, encodePacked } from "viem";
import { base } from "viem/chains";

import { NonceStore } from "./nonces";
import {
  parseCsvAddrs,
  parsePairs,
  ensureAllowed,
  assertAllowlistsConfigured,
} from "./allowlist";

// ---------------------------
// Types
// ---------------------------
type SwapIntent = {
  signer: `0x${string}`;
  adapter: `0x${string}`;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amountIn: bigint;
  minAmountOut: bigint;
  deadline: bigint;
  nonce: bigint;
  adapterData: `0x${string}`;
};

// ---------------------------
// ABI (minimal)
// ---------------------------
const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;


const settlementViewAbi = [
  {
    type: "function",
    name: "SWAP_INTENT_TYPEHASH",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "bytes32" }],
  },
  {
    type: "function",
    name: "eip712Domain",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { type: "bytes1" },
      { type: "string" },
      { type: "string" },
      { type: "uint256" },
      { type: "address" },
      { type: "bytes32" },
      { type: "uint256[]" },
    ],
  },
  {
    type: "function",
    name: "execute",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "intent",
        type: "tuple",
        components: [
          { name: "signer", type: "address" },
          { name: "adapter", type: "address" },
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "minAmountOut", type: "uint256" },
          { name: "deadline", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "adapterData", type: "bytes" },
        ],
      },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ type: "uint256" }],
  },
] as const;

const intentExecutedEvent = parseAbiItem(
  "event IntentExecuted(address indexed signer,address indexed adapter,address indexed tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,uint256 feePaid,uint256 nonce)"
);

// ---------------------------
// Helpers: JSON response (BigInt safe)
// ---------------------------
function sendJson(res: any, status: number, obj: any) {
  const body = JSON.stringify(
    obj,
    (_k, v) => (typeof v === "bigint" ? v.toString() : typeof v === "string" ? v.replace(/https?:\/\/[^\s"']+/g, "<rpc>") : v),
    2
  );
  res.status(status);
  res.setHeader("content-type", "application/json");
  return res.send(body);
}

// ---------------------------
// EIP-712 helpers (match your Solidity domain logic)
// ---------------------------
function utf8ToHex(s: string): `0x${string}` {
  const bytes = new TextEncoder().encode(s);
  let hex = "0x";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex as `0x${string}`;
}

function domainSeparatorFromEip712Domain(
  fieldsHex: string,
  name: string,
  version: string,
  chainId: bigint,
  verifyingContract: `0x${string}`,
  salt: `0x${string}`
): `0x${string}` {
  const fieldsByte = BigInt(fieldsHex);
  const saltIsZero = salt === ("0x" + "0".repeat(64));
  const hasSalt = (fieldsByte & 0x10n) !== 0n || !saltIsZero;

  if (hasSalt) {
    const typeHash = keccak256(
      hexToBytes(
        utf8ToHex(
          "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)"
        )
      )
    );
    return keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "bytes32" },
          { type: "uint256" },
          { type: "address" },
          { type: "bytes32" },
        ],
        [
          typeHash,
          keccak256(hexToBytes(utf8ToHex(name))),
          keccak256(hexToBytes(utf8ToHex(version))),
          chainId,
          verifyingContract,
          salt,
        ]
      )
    );
  }

  const typeHash = keccak256(
    hexToBytes(
      utf8ToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
    )
  );
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
      ],
      [
        typeHash,
        keccak256(hexToBytes(utf8ToHex(name))),
        keccak256(hexToBytes(utf8ToHex(version))),
        chainId,
        verifyingContract,
      ]
    )
  );
}

function buildSwapIntentDigest(
  domainSeparator: `0x${string}`,
  typeHash: `0x${string}`,
  intent: SwapIntent
): `0x${string}` {
  const structHash = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        typeHash,
        intent.signer,
        intent.adapter,
        intent.tokenIn,
        intent.tokenOut,
        intent.amountIn,
        intent.minAmountOut,
        intent.deadline,
        intent.nonce,
        keccak256(intent.adapterData),
      ]
    )
  );

  return keccak256(
    (`0x1901${domainSeparator.slice(2)}${structHash.slice(2)}`) as `0x${string}`
  );
}

// ---- Multi-hop routes (UniswapV3PathAdapter) ----
// adapterData = abi.encode(bytes path, uint256 deadline); path = tokenIn|fee|token|fee|...|tokenOut
const ROUTE_FEES = new Set([100, 500, 3000, 10000]);
type Route = { tokens: `0x${string}`[]; fees: number[] };

function validateRoute(
  route: Route,
  tokenIn: string,
  tokenOut: string,
  allowTokens: Set<string>,
  allowPairs: Set<string>
) {
  const t = route.tokens.map((x) => getAddress(x));
  if (t.length < 2 || t.length > 4) throw new Error("route must have 2-4 tokens");
  if (route.fees.length !== t.length - 1) throw new Error("route fees must be tokens-1");
  if (t[0] !== getAddress(tokenIn) || t[t.length - 1] !== getAddress(tokenOut)) throw new Error("route does not match tokenIn/tokenOut");
  for (let i = 0; i < t.length - 1; i++) {
    const f = route.fees[i];
    if (!ROUTE_FEES.has(f)) throw new Error(`route fee not allowed: ${f}`);
    if (allowTokens.size && (!allowTokens.has(t[i]) || !allowTokens.has(t[i + 1]))) throw new Error(`route token not allowed: ${t[i]} or ${t[i + 1]}`);
    if (allowPairs.size && !allowPairs.has(`${t[i]}>${t[i + 1]}`)) throw new Error(`route hop not allowed: ${t[i]}>${t[i + 1]}`);
  }
  return t;
}

function encodeRouteData(route: Route, deadline: bigint): `0x${string}` {
  const types: string[] = [];
  const values: any[] = [];
  route.tokens.forEach((tk, i) => {
    types.push("address"); values.push(getAddress(tk));
    if (i < route.fees.length) { types.push("uint24"); values.push(route.fees[i]); }
  });
  const packed = encodePacked(types as any, values as any);
  return encodeAbiParameters([{ type: "bytes" }, { type: "uint256" }], [packed, deadline]);
}

function decodeRouteData(adapterData: `0x${string}`): Route {
  const [packed] = decodeAbiParameters([{ type: "bytes" }, { type: "uint256" }], adapterData) as [`0x${string}`, bigint];
  const hex = packed.slice(2);
  const tokens: `0x${string}`[] = [];
  const fees: number[] = [];
  let i = 0;
  tokens.push(getAddress(`0x${hex.slice(i, i + 40)}`)); i += 40;
  while (i < hex.length) {
    fees.push(parseInt(hex.slice(i, i + 6), 16)); i += 6;
    tokens.push(getAddress(`0x${hex.slice(i, i + 40)}`)); i += 40;
  }
  if (i !== hex.length) throw new Error("malformed route");
  return { tokens, fees };
}

// adapterData = abi.encode(uint24 fee, uint256 deadline)
function abiEncodeFeeDeadline(fee: bigint, deadline: bigint): `0x${string}` {
  const feeHex = fee.toString(16).padStart(64, "0");
  const dlHex = deadline.toString(16).padStart(64, "0");
  return (`0x${feeHex}${dlHex}`) as `0x${string}`;
}

// ---------------------------
// Validation schemas
// ---------------------------
const ExecuteBody = z.object({
  chainId: z.number(),
  intent: z.object({
    signer: z.string(),
    adapter: z.string(),
    tokenIn: z.string(),
    tokenOut: z.string(),
    amountIn: z.string(),
    minAmountOut: z.string(),
    deadline: z.string(),
    nonce: z.string(),
    adapterData: z.string(),
  }),
  signature: z.string(),
});

const BuildBody = z.object({
  signer: z.string(),
  tokenIn: z.string(),
  tokenOut: z.string(),
  amountIn: z.string(),
  minAmountOut: z.string().optional(),
  fee: z.number().optional(),
  adapter: z.string().optional(),
  route: z.object({ tokens: z.array(z.string()).min(2).max(4), fees: z.array(z.number()).min(1).max(3) }).optional(),
  aggregator: z.boolean().optional(),
  slippageBps: z.number().optional(),
});

// ---------------------------
// Boot / env
// ---------------------------
const Env = z.object({
  PORT: z.string().default("8787"),
  RELAYER_BASE_RPC_URL: z.string().url(),
  RELAYER_PK: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
  RELAYER_DB_PATH: z.string().optional(),
  NONCE_STORE: z.string().optional(),
  SETTLEMENT: z.string().regex(/^0x[a-fA-F0-9]{40}$/),

  INTENT_TTL_SECONDS: z.string().optional(),
  NONCE_DB_PATH: z.string().optional(),

  ALLOWED_ADAPTERS: z.string().optional(),
  ALLOWED_TOKENS: z.string().optional(),
  ALLOWED_PAIRS: z.string().optional(),
});

const env = Env.parse({
  PORT: process.env.PORT ?? "8787",
  RELAYER_BASE_RPC_URL: process.env.RELAYER_BASE_RPC_URL,
  RELAYER_PK: process.env.RELAYER_PK,
  RELAYER_DB_PATH: process.env.RELAYER_DB_PATH,
  NONCE_STORE: process.env.NONCE_STORE,  
  SETTLEMENT: process.env.SETTLEMENT,

  INTENT_TTL_SECONDS: process.env.INTENT_TTL_SECONDS,
  NONCE_DB_PATH: process.env.NONCE_DB_PATH,

  ALLOWED_ADAPTERS: process.env.ALLOWED_ADAPTERS,
  ALLOWED_TOKENS: process.env.ALLOWED_TOKENS,
  ALLOWED_PAIRS: process.env.ALLOWED_PAIRS,
});

const PORT = Number(env.PORT);
const settlement = getAddress(env.SETTLEMENT) as `0x${string}`;

const ttlSeconds = Number(env.INTENT_TTL_SECONDS || "1200");

// Nonce storage:
// - default: JSON file (existing behavior)
// - optional: SQLite (set NONCE_STORE=sqlite)
const nonceDbPath = env.NONCE_DB_PATH || "./data/nonces.json";
const dbPath = env.RELAYER_DB_PATH || "./data/relayer.db";
const nonceStoreMode = (env.NONCE_STORE || "json").toLowerCase();

let nonceStore: any = null;
let db: any = null;

if (nonceStoreMode === "sqlite") {
  db = openDb(dbPath);
  nonceStore = new SqliteNonceStore(db, ttlSeconds);
  console.log("NonceStore: sqlite", dbPath);
} else {
  nonceStore = new NonceStore(nonceDbPath, ttlSeconds);
  console.log("NonceStore: json", nonceDbPath);
}

const intentsDbPath = process.env.INTENTS_DB_PATH || "./data/intents.jsonl";

const ALLOW_ADAPTERS = parseCsvAddrs(env.ALLOWED_ADAPTERS);
const ALLOW_TOKENS = parseCsvAddrs(env.ALLOWED_TOKENS);
const ALLOW_PAIRS = parsePairs(env.ALLOWED_PAIRS);
const PATH_ADAPTER = process.env.PATH_ADAPTER ? getAddress(process.env.PATH_ADAPTER) : null;

// ---- Aggregator routes (KyberSwap) via AggregatorAdapter ----
const AGG_ADAPTER = process.env.AGG_ADAPTER ? getAddress(process.env.AGG_ADAPTER) : null;
const AGG_ROUTERS = parseCsvAddrs(process.env.AGG_ROUTERS ?? "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
const KYBER_BASE = process.env.KYBER_API ?? "https://aggregator-api.kyberswap.com/base/api/v1";
const KYBER_HEADERS: Record<string, string> = { "x-client-id": process.env.KYBER_CLIENT_ID ?? "simma-finance", "content-type": "application/json" };
const aggQuoteCache = new Map<string, { t: number; v: any }>();
async function kyberFetch(url: string, init?: any): Promise<any> {
  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { ...(init || {}), headers: KYBER_HEADERS, signal: ctl.signal });
    const j: any = await r.json().catch(() => null);
    if (!r.ok || !j || (j.code !== undefined && j.code !== 0)) throw new Error(`aggregator unavailable (${r.status}${j?.message ? ": " + String(j.message).slice(0, 80) : ""})`);
    return j;
  } finally {
    clearTimeout(tm);
  }
}
async function kyberRoute(tin: string, tout: string, amt: bigint) {
  const key = `${tin}|${tout}|${amt}`;
  const c = aggQuoteCache.get(key);
  if (c && Date.now() - c.t < 5000) return c.v;
  const j = await kyberFetch(`${KYBER_BASE}/routes?tokenIn=${tin}&tokenOut=${tout}&amountIn=${amt}`);
  const rs = j?.data?.routeSummary;
  if (!rs?.amountOut) throw new Error("aggregator returned no route");
  const v = { routeSummary: rs, amountOut: BigInt(rs.amountOut), dexes: [...new Set(((rs.route || []) as any[]).flat().map((x: any) => x.exchange))] };
  if (aggQuoteCache.size > 500) aggQuoteCache.clear();
  aggQuoteCache.set(key, { t: Date.now(), v });
  return v;
}
async function kyberBuild(tin: string, tout: string, amt: bigint, sender: string, recipient: string, slipBps: number, deadline: bigint) {
  const r = await kyberRoute(tin, tout, amt);
  const j = await kyberFetch(`${KYBER_BASE}/route/build`, {
    method: "POST",
    body: JSON.stringify({ routeSummary: r.routeSummary, sender, recipient, slippageTolerance: slipBps, deadline: Number(deadline) }),
  });
  const d = j?.data;
  if (!d?.data || !d?.routerAddress || !d?.amountOut) throw new Error("aggregator build failed");
  return { router: getAddress(d.routerAddress), data: d.data as `0x${string}`, amountOut: BigInt(d.amountOut), dexes: r.dexes };
}

const relayerAccount = privateKeyToAccount(env.RELAYER_PK as `0x${string}`);

const publicClient = createPublicClient({
  chain: base,
  transport: fallback([http(env.RELAYER_BASE_RPC_URL), http(process.env.FALLBACK_RPC_URL || "https://mainnet.base.org")]),
});

const walletClient = createWalletClient({
  chain: base,
  transport: fallback([http(env.RELAYER_BASE_RPC_URL), http(process.env.FALLBACK_RPC_URL || "https://mainnet.base.org")]),
  account: relayerAccount,
});

const app = express();
const allowedOrigins = new Set(
  [
    "https://app.simma.finance",
  ].map((o) => new URL(o).origin)
);

app.use((req, res, next) => {
  const rawOrigin = req.headers.origin;
  const origin =
    typeof rawOrigin === "string"
      ? (() => {
          try {
            return new URL(rawOrigin).origin;
          } catch {
            return rawOrigin;
          }
        })()
      : "";

  const isAllowed = origin && allowedOrigins.has(origin);

  if (isAllowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  next();
});

applyHardening(app);
app.use(express.json({ limit: "1mb" }));

console.log("RELAYER_BOOT", new Date().toISOString());
console.log("Relayer address:", relayerAccount.address);
console.log("Settlement:", settlement);

// ---------------------------
// Health
// ---------------------------
app.get("/health", async (_req, res) => {
  return sendJson(res, 200, {
    ok: true,
    relayer: relayerAccount.address,
    settlement,
    chainId: 8453,
  });
});
// ---------------------------
// ---------------------------
// Balances + allowances (debug UX)
// GET /v1/balances?signer=0x...
// ---------------------------
app.get("/v1/balances", async (req, res) => {
  try {
    const signerRaw = typeof req.query.signer === "string" ? req.query.signer : "";
    if (!isAddress(signerRaw)) {
      return sendJson(res, 400, { error: "Invalid signer address" });
    }
    const signer = getAddress(signerRaw);

    // ALLOW_TOKENS is a Set<string> of checksummed addresses
    const tokens = Array.from(ALLOW_TOKENS);

    // simple decimals hints for known tokens (purely for UX display)
    const decimalsHint: Record<string, number> = {
      [getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")]: 6,  // USDC
      [getAddress("0x4200000000000000000000000000000000000006")]: 18, // WETH
      [getAddress("0xfcB4Ac2cb9266E00C44B8e1b872B92a04Cd28156")]: 18, // SIMMA
    };

    const out: any[] = [];
    for (const token of tokens) {
      const tokenAddr = getAddress(token);

      const bal = (await (publicClient as any).readContract({
        address: tokenAddr as `0x${string}`,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [signer],
      })) as bigint;

      const allow = (await (publicClient as any).readContract({
        address: tokenAddr as `0x${string}`,
        abi: erc20Abi,
        functionName: "allowance",
        args: [signer, settlement],
      })) as bigint;

      out.push({
        token: tokenAddr,
        decimalsHint: decimalsHint[tokenAddr] ?? null,
        balance: bal.toString(),
        allowance: allow.toString(),
      });
    }

    return sendJson(res, 200, {
      ok: true,
      chainId: 8453,
      signer,
      settlement,
      tokens: out,
    });
  } catch (e: any) {
    return sendJson(res, 500, { error: e?.message || String(e) });
  }
});

// ---------------------------
// Indexer status (SQLite kv + intents count)
// GET /v1/indexer/status
// ---------------------------
app.get("/v1/indexer/status", async (_req, res) => {
  try {
    const dbPath = process.env.RELAYER_DB_PATH ?? "./data/relayer.db";

    if (!fs.existsSync(dbPath)) {
      return sendJson(res, 200, {
        ok: true,
        dbPath,
        lastProcessedBlock: null,
        lastHeartbeatMs: null,
        intentsCount: 0,
      });
    }

    const db = openDb(dbPath);

    const rowBlock = db.stmts.kvGet.get("indexer:lastProcessedBlock") as any;
    const rowHb = db.stmts.kvGet.get("indexer:lastHeartbeatMs") as any;

    const lastProcessedBlock = rowBlock?.v ? Number(rowBlock.v) : null;
    const lastHeartbeatMs = rowHb?.v ? Number(rowHb.v) : null;

    const countRow = db.db.prepare("SELECT COUNT(*) as n FROM intents").get() as any;
    const intentsCount = Number(countRow?.n ?? 0);

    return sendJson(res, 200, {
      ok: true,
      dbPath,
      lastProcessedBlock: Number.isFinite(lastProcessedBlock as any) ? lastProcessedBlock : null,
      lastHeartbeatMs: Number.isFinite(lastHeartbeatMs as any) ? lastHeartbeatMs : null,
      intentsCount,
    });
  } catch (e: any) {
    return sendJson(res, 500, { error: e?.message || String(e) });
  }
});

// ---------------------------
// Recent indexed intents
// GET /v1/recent-intents?limit=50
// - If RECENTS_STORE=sqlite, read from SQLite (relayer.db)
// - else fallback to jsonl file
// ---------------------------
app.get("/v1/recent-intents", async (req, res) => {
  try {
    const limitRaw = typeof req.query.limit === "string" ? req.query.limit : "50";
    const limit = Math.max(1, Math.min(500, Number(limitRaw || "50") || 50));

    const recentsStore = (process.env.RECENTS_STORE ?? "json").toLowerCase();
    const dbPath = process.env.RELAYER_DB_PATH ?? "./data/relayer.db";

    if (recentsStore === "sqlite") {
      // If DB doesn't exist yet, return empty
      if (!fs.existsSync(dbPath)) {
        return sendJson(res, 200, { ok: true, count: 0, intents: [] });
      }

      const db = openDb(dbPath);
      const intents = db.stmts.intentsRecent.all(limit) as any[];
      return sendJson(res, 200, { ok: true, count: intents.length, intents });
    }

    // ---- JSONL fallback (existing behavior) ----
    // if file doesn't exist yet, return empty
    if (!fs.existsSync(intentsDbPath)) {
      return sendJson(res, 200, { ok: true, count: 0, intents: [] });
    }

    const text = fs.readFileSync(intentsDbPath, "utf8");
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);

    // take last N lines
    const slice = lines.slice(Math.max(0, lines.length - limit));

    // parse + dedupe by txHash:logIndex (also fixes duplicates from multiple indexer runs)
    const seen = new Set<string>();
    const intents: any[] = [];
    for (let i = slice.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(slice[i]);
        const key = `${obj.txHash}:${obj.logIndex}`;
        if (seen.has(key)) continue;
        seen.add(key);
        intents.push(obj);
      } catch {}
    }

    // return newest-first
    return sendJson(res, 200, { ok: true, count: intents.length, intents });
  } catch (e: any) {
    return sendJson(res, 500, { error: e?.message || String(e) });
  }
});



// ---------------------------
// Aggregator quote (KyberSwap), proxied so the browser needs no API access
// GET /v1/agg-quote?tokenIn&tokenOut&amountIn
app.get("/v1/agg-quote", async (req, res) => {
  try {
    if (!AGG_ADAPTER) return sendJson(res, 404, { error: "aggregator routes are not enabled" });
    const tin = String(req.query.tokenIn || ""), tout = String(req.query.tokenOut || ""), amtS = String(req.query.amountIn || "");
    if (!isAddress(tin) || !isAddress(tout) || !/^[0-9]{1,78}$/.test(amtS) || BigInt(amtS) === 0n) return sendJson(res, 400, { error: "bad query" });
    const a = getAddress(tin), b = getAddress(tout);
    if (a === b) return sendJson(res, 400, { error: "same token" });
    if (ALLOW_TOKENS.size && (!ALLOW_TOKENS.has(a) || !ALLOW_TOKENS.has(b))) return sendJson(res, 400, { error: "token not allowed" });
    const r = await kyberRoute(a, b, BigInt(amtS));
    return sendJson(res, 200, { ok: true, amountOut: r.amountOut.toString(), dexes: r.dexes });
  } catch (e: any) {
    return sendJson(res, 502, { error: e?.message || String(e) });
  }
});

// ---------------------------
// Build intent (server-side policy only; client still signs)
// POST /v1/build-intent
// ---------------------------
app.post("/v1/build-intent", async (req, res) => {
  try {
    // STRICT allowlists: block build if not configured
    assertAllowlistsConfigured(ALLOW_ADAPTERS, ALLOW_TOKENS, ALLOW_PAIRS);

    const body = BuildBody.parse(req.body);

    if (!isAddress(body.signer) || !isAddress(body.tokenIn) || !isAddress(body.tokenOut)) {
      return sendJson(res, 400, { error: "Invalid address in request" });
    }

    const now = BigInt(Math.floor(Date.now() / 1000));
    const deadline = now + BigInt(ttlSeconds);

    // generate nonce that is not known (used or reserved)
    let nonce = 0n;
    for (let i = 0; i < 20; i++) {
      const candidate = BigInt(Math.floor(Math.random() * 1e9));
      if (!nonceStore.isKnown(getAddress(body.signer), candidate)) {
        nonce = candidate;
        break;
      }
    }
    if (nonce === 0n) throw new Error("Failed to generate unique nonce (try again)");

    const fee = BigInt(body.fee ?? 3000);
    const useAgg = !!body.aggregator;
    if (useAgg && !AGG_ADAPTER) return sendJson(res, 400, { error: "aggregator routes are not enabled" });
    let aggData: `0x${string}` | null = null;
    if (useAgg) {
      const tin = getAddress(body.tokenIn), tout = getAddress(body.tokenOut);
      if (tin === tout) throw new Error("same token");
      if (ALLOW_TOKENS.size && (!ALLOW_TOKENS.has(tin) || !ALLOW_TOKENS.has(tout))) throw new Error(`token not allowed: ${tin} or ${tout}`);
      const slip = Math.min(Math.max(Math.round(body.slippageBps ?? 50), 1), 500);
      const built = await kyberBuild(tin, tout, BigInt(body.amountIn), AGG_ADAPTER as string, settlement, slip, deadline);
      if (!AGG_ROUTERS.has(built.router)) throw new Error(`aggregator router not allowed: ${built.router}`);
      if (body.minAmountOut && built.amountOut < BigInt(body.minAmountOut)) {
        return sendJson(res, 400, { error: "Price moved: the best route now returns less than your minimum. Please try again." });
      }
      aggData = encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "uint256" }], [built.router, built.data, deadline]);
    }
    const multiHop = !useAgg && !!body.route && body.route.tokens.length > 2;
    if (multiHop && !PATH_ADAPTER) return sendJson(res, 400, { error: "multi-hop routes are not enabled" });
    const adapter = useAgg
      ? (AGG_ADAPTER as `0x${string}`)
      : multiHop
      ? (PATH_ADAPTER as `0x${string}`)
      : getAddress(body.adapter ?? process.env.ADAPTER ?? "0x631B038B3Cf7Ac5f513dC74750345E48beceBCC0");
    const route: Route | null = multiHop ? { tokens: body.route!.tokens as `0x${string}`[], fees: body.route!.fees } : null;
    if (route) validateRoute(route, body.tokenIn, body.tokenOut, ALLOW_TOKENS, ALLOW_PAIRS);

    const intent: SwapIntent = {
      signer: getAddress(body.signer),
      adapter,
      tokenIn: getAddress(body.tokenIn),
      tokenOut: getAddress(body.tokenOut),
      amountIn: BigInt(body.amountIn),
      minAmountOut: BigInt(body.minAmountOut ?? "1"),
      deadline,
      nonce,
      adapterData: aggData ?? (route ? encodeRouteData(route, deadline) : abiEncodeFeeDeadline(fee, deadline)),
    };

    // allowlists (adapter/tokens/pair); multi-hop: every hop was validated above; aggregator: tokens + router checked above
    if (route || aggData) {
      if (ALLOW_ADAPTERS.size && !ALLOW_ADAPTERS.has(intent.adapter)) throw new Error(`adapter not allowed: ${intent.adapter}`);
    } else {
      ensureAllowed(intent, ALLOW_ADAPTERS, ALLOW_TOKENS, ALLOW_PAIRS);
    }

    // Nonce replay protection:
    // - allow RESERVED nonces (from /v1/build-intent)
    // - reject only if already USED (consumed by a successful execute)
    if (nonceStore.isUsed(intent.signer, intent.nonce)) {
      return sendJson(res, 400, { error: "Nonce already used" });
    }

    // reserve nonce immediately
    nonceStore.reserve(intent.signer, intent.nonce);

    return sendJson(res, 200, {
      chainId: 8453,
      intent: {
        ...intent,
        amountIn: intent.amountIn.toString(),
        minAmountOut: intent.minAmountOut.toString(),
        deadline: intent.deadline.toString(),
        nonce: intent.nonce.toString(),
      },
    });
  } catch (e: any) {
    return sendJson(res, 400, { error: e?.message || String(e) });
  }
});

// ---------------------------
// Execute intent
// POST /v1/execute { chainId, intent, signature }
// ---------------------------
app.post("/v1/execute", async (req, res) => {
  try {
    // STRICT allowlists: block execute if not configured
    assertAllowlistsConfigured(ALLOW_ADAPTERS, ALLOW_TOKENS, ALLOW_PAIRS);

    const body = ExecuteBody.parse(req.body);

    if (body.chainId !== 8453) {
      return sendJson(res, 400, { error: "Unsupported chainId" });
    }

    const intent: SwapIntent = {
      signer: getAddress(body.intent.signer),
      adapter: getAddress(body.intent.adapter),
      tokenIn: getAddress(body.intent.tokenIn),
      tokenOut: getAddress(body.intent.tokenOut),
      amountIn: BigInt(body.intent.amountIn),
      minAmountOut: BigInt(body.intent.minAmountOut),
      deadline: BigInt(body.intent.deadline),
      nonce: BigInt(body.intent.nonce),
      adapterData: body.intent.adapterData as `0x${string}`,
    };

    const signature = body.signature as `0x${string}`;

    // deadline policy
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (intent.deadline < now) {
      return sendJson(res, 400, { error: "Intent expired (deadline < now)" });
    }

    // allowlists (multi-hop: decode the signed route and validate every hop)
    if (AGG_ADAPTER && intent.adapter === AGG_ADAPTER) {
      if (ALLOW_ADAPTERS.size && !ALLOW_ADAPTERS.has(intent.adapter)) throw new Error(`adapter not allowed: ${intent.adapter}`);
      if (ALLOW_TOKENS.size && (!ALLOW_TOKENS.has(intent.tokenIn) || !ALLOW_TOKENS.has(intent.tokenOut))) throw new Error(`token not allowed: ${intent.tokenIn} or ${intent.tokenOut}`);
      const [aggRouter] = decodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "uint256" }], intent.adapterData) as [`0x${string}`, `0x${string}`, bigint];
      if (!AGG_ROUTERS.has(getAddress(aggRouter))) throw new Error(`aggregator router not allowed: ${aggRouter}`);
    } else if (PATH_ADAPTER && intent.adapter === PATH_ADAPTER) {
      if (ALLOW_ADAPTERS.size && !ALLOW_ADAPTERS.has(intent.adapter)) throw new Error(`adapter not allowed: ${intent.adapter}`);
      validateRoute(decodeRouteData(intent.adapterData), intent.tokenIn, intent.tokenOut, ALLOW_TOKENS, ALLOW_PAIRS);
    } else {
      ensureAllowed(intent, ALLOW_ADAPTERS, ALLOW_TOKENS, ALLOW_PAIRS);
    }

    // nonce replay protection (USED = reject)
    if (nonceStore.isUsed(intent.signer, intent.nonce)) {
      return sendJson(res, 400, { error: "Nonce already used" });
    }

    // ---- Read EIP712 domain + typehash from contract
    let fields: string,
      name: string,
      version: string,
      chainIdOnContract: bigint,
      verifyingContract: string,
      salt: `0x${string}`;

    try {
      const ret = (await (publicClient as any).readContract({
        address: settlement,
        abi: settlementViewAbi,
        functionName: "eip712Domain",
      })) as any;
      fields = ret[0];
      name = ret[1];
      version = ret[2];
      chainIdOnContract = BigInt(ret[3]);
      verifyingContract = ret[4];
      salt = ret[5];
    } catch (err: any) {
      return sendJson(res, 500, {
        error: "Failed to read eip712Domain() from settlement",
        detail: err?.message || String(err),
      });
    }

    let typeHash: `0x${string}`;
    try {
      typeHash = (await (publicClient as any).readContract({
        address: settlement,
        abi: settlementViewAbi,
        functionName: "SWAP_INTENT_TYPEHASH",
      })) as `0x${string}`;
    } catch (err: any) {
      return sendJson(res, 500, {
        error: "Failed to read SWAP_INTENT_TYPEHASH() from settlement",
        detail: err?.message || String(err),
      });
    }

    const domainSep = domainSeparatorFromEip712Domain(
      fields,
      name,
      version,
      chainIdOnContract,
      getAddress(verifyingContract),
      salt
    );

    const digest = buildSwapIntentDigest(domainSep, typeHash, intent);

    // ---- Recover signer & verify
    let recovered: `0x${string}`;
    try {
      recovered = await recoverAddress({
        hash: digest,
        signature,
      });
    } catch (err: any) {
      return sendJson(res, 400, {
        error: "Signature recover failed",
        detail: err?.message || String(err),
      });
    }

    if (getAddress(recovered) !== getAddress(intent.signer)) {
      return sendJson(res, 400, {
        error: "Invalid signature (recovered != intent.signer)",
        recovered,
        expected: intent.signer,
      });
    }

    // ---- Pre-flight: tokenIn balance + allowance (clear error instead of an on-chain revert)
    try {
      const [bal, allow] = await Promise.all([
        (publicClient as any).readContract({ address: intent.tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [intent.signer] }) as Promise<bigint>,
        (publicClient as any).readContract({ address: intent.tokenIn, abi: erc20Abi, functionName: "allowance", args: [intent.signer, settlement] }) as Promise<bigint>,
      ]);
      if (bal < intent.amountIn) {
        return sendJson(res, 400, { error: "Insufficient balance: the wallet holds less of the input token than the swap amount", balance: bal.toString(), amountIn: intent.amountIn.toString() });
      }
      if (allow < intent.amountIn) {
        return sendJson(res, 400, { error: "Approve needed: the input token is not approved to the settlement contract for this amount", allowance: allow.toString(), amountIn: intent.amountIn.toString(), spender: settlement });
      }
    } catch (err: any) {
      console.error("preflight read failed:", String(err?.shortMessage || err?.message || err).replace(/https?:\/\/\S+/g, "<rpc>"));
    }

    // ---- Execute with relayer wallet
    let txHash: `0x${string}`;
    try {
      txHash = await (walletClient as any).writeContract({
        address: settlement,
        abi: settlementViewAbi,
        functionName: "execute",
        args: [intent as any, signature],
      });
    } catch (err: any) {
      const reason = String(err?.shortMessage || err?.details || "unknown error").replace(/https?:\/\/\S+/g, "<rpc>");
      console.error("execute writeContract failed:", intent.signer, reason);
      return sendJson(res, 500, { error: `Swap would fail on-chain: ${reason}` });
    }

    // Wait receipt
    // Wait receipt. Resilient: a fallback RPC node can lag a few seconds behind the sequencer,
    // so retry instead of reporting a trade that was already sent as failed.
    let receipt: any = null;
    for (let attempt = 0; attempt < 3 && !receipt; attempt++) {
      try {
        receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 45_000, pollingInterval: 1_000, retryCount: 10 });
      } catch {
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
    if (!receipt) {
      return sendJson(res, 202, { txHash, status: "pending", note: "Sent. Confirmation not seen yet; check the explorer." });
    }

    // Parse IntentExecuted event (best-effort)
    let intentExecuted: any = null;
    try {
      for (const log of receipt.logs) {
        if (getAddress(log.address) !== getAddress(settlement)) continue;
        const decoded: any = decodeEventLog({
          abi: [intentExecutedEvent],
          data: log.data,
          topics: log.topics,
        });
        if (decoded.eventName === "IntentExecuted") {
          const a: any = decoded.args;
          intentExecuted = {
            logIndex: Number(log.logIndex),
            signer: a.signer,
            adapter: a.adapter,
            tokenIn: a.tokenIn,
            tokenOut: a.tokenOut,
            amountIn: a.amountIn.toString(),
            amountOut: a.amountOut.toString(),
            feePaid: a.feePaid.toString(),
            nonce: a.nonce.toString(),
          };
          break;
        }
      }
    } catch {
      intentExecuted = null;
    }

    // Mark nonce used after success
    if (receipt.status === "success") {
      nonceStore.markUsed(intent.signer, intent.nonce);
    }

    // recordTradeNow: put the trade in history right away (the indexer adds the same row later; insert is idempotent)
    if (receipt.status === "success" && intentExecuted) {
      try {
        const hdb = db ?? (globalThis as any).__simmaHistoryDb ?? ((globalThis as any).__simmaHistoryDb = openDb(dbPath));
        hdb.stmts.intentInsert.run(
          8453, Number(receipt.blockNumber), txHash, intentExecuted.logIndex,
          intentExecuted.signer, intentExecuted.adapter, intentExecuted.tokenIn, intentExecuted.tokenOut,
          intentExecuted.amountIn, intentExecuted.amountOut, intentExecuted.feePaid, intentExecuted.nonce,
          Date.now()
        );
      } catch (err: any) {
        console.error("history insert failed (indexer will add it):", String(err?.message || err).slice(0, 160));
      }
    }

    return sendJson(res, 200, {
      txHash,
      status: receipt.status,
      blockNumber: receipt.blockNumber.toString(),
      intentExecuted,
    });
  } catch (e: any) {
    return sendJson(res, 400, { error: e?.message || String(e) });
  }
});

app.use(notFoundHandler);
app.use(errorHandler);

const HOST = "127.0.0.1";

app.listen(PORT, HOST, () => {
  console.log(`Relayer running on http://${HOST}:${PORT}`);
});
