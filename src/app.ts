import express from "express";
import cors from "cors";
import compression from "compression";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import {
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  TRUST_PROXY,
} from "./env.js";
import { pool } from "./db.js";
import { claimsRouter } from "./rest/claims.js";
import { ipfsRouter } from "./rest/ipfs.js";
import {
  blockCacheMiddleware,
  blockCacheStats,
} from "./cache/block-cache.js";
import { requestLogMiddleware } from "./request-log.js";
import { graphqlGetEtagMiddleware } from "./cache/http-cache.js";

const limiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many requests from this IP, please try again after 1 second",
});

export const app = express();
app.set("trust proxy", TRUST_PROXY);

// Browsers cache a preflight for at most Access-Control-Max-Age seconds
// (Chromium caps it at 7200, Firefox at 86400). Without it every cross-origin
// GraphQL POST (Content-Type: application/json is not CORS-safelisted) costs
// an extra OPTIONS round trip. The default origin "*" needs no Vary: Origin;
// cors() reflects the requested headers and adds
// Vary: Access-Control-Request-Headers itself.
export const CORS_MAX_AGE_SECONDS = 7200;
app.use(cors({ maxAge: CORS_MAX_AGE_SECONDS }));
app.use(compression());
// Request analytics: after compression() so byte counts are uncompressed
// payload sizes; before the rate limiter so 429s are logged too.
app.use(requestLogMiddleware);
// CSP disabled so Ruru (GraphiQL) can run; the API itself serves JSON only.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);
app.use(limiter);
// express.static("public") (the exported schema at /graphql/schema.graphql)
// is mounted by mountStatic() AFTER grafserv: public/graphql is a directory,
// so a static handler in front of grafserv answered GET /graphql?query=… with
// a 301 to /graphql/ instead of letting grafserv run the query.
export const mountStatic = (target: express.Express): void => {
  target.use(express.static("public"));
};

app.get("/", (_req, res) => {
  res.send("API is Running");
});

// Liveness/readiness: verifies a database round-trip.
app.get("/healthz", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, cache: blockCacheStats() });
  } catch (error: any) {
    res.status(503).json({ ok: false, error: error.message });
  }
});

// Block-aware response cache for GraphQL POSTs and GETs. express.json()
// parses the body (grafserv accepts a framework-parsed req.body); limit
// matches grafserv's maxRequestLength. The ETag layer sits in front of the
// cache so cache hits get an ETag (and a 304) too.
app.use(
  "/graphql",
  express.json({ limit: "500kb" }),
  graphqlGetEtagMiddleware,
  blockCacheMiddleware
);

app.use(claimsRouter);
app.use(ipfsRouter);

// NOTE: grafserv (the GraphQL endpoint) is attached in index.ts AFTER this
// middleware stack, so CORS / rate limiting / compression apply to /graphql
// exactly as they do in ixo-blocksync.
