/**
 * Persists Excalidraw designs in Postgres.
 *
 *   docker compose up -d postgres
 *   pnpm start:db
 *
 * DATABASE_URL defaults to
 * postgres://postgres:postgres@localhost:5432/arn_draw
 * Override it in server/.env (see server/.env.example).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import pg from "pg";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

const DEFAULT_DATABASE_URL =
  "postgres://postgres:postgres@localhost:5432/arn_draw";
const connectionString = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
const port = Number(process.env.PORT || 3010);
const host = process.env.HOST || "127.0.0.1";

const DESIGN_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isPlainObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);

const databaseName = (urlString) => {
  const url = new URL(urlString);
  return decodeURIComponent(url.pathname.replace(/^\//, ""));
};

const assertIdentifier = (name) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unsupported database name "${name}".`);
  }
  return name;
};

const adminConnectionString = (urlString) => {
  const url = new URL(urlString);
  url.pathname = "/postgres";
  return url.toString();
};

const databaseLabel = (urlString) => {
  try {
    const url = new URL(urlString);
    const name = url.pathname.replace(/^\//, "") || "postgres";
    return `${url.hostname}:${url.port || 5432}/${name}`;
  } catch {
    return "postgres";
  }
};

const formatStartupError = (error) => {
  if (error?.code === "ECONNREFUSED" || error?.code === "ENOTFOUND") {
    return `Postgres is not reachable at ${databaseLabel(
      connectionString,
    )}. Start it with: docker compose up -d postgres`;
  }
  if (error?.code === "28P01") {
    return "Postgres rejected the login. Set DATABASE_URL in server/.env.";
  }
  if (error?.code === "3D000") {
    return "The database does not exist and could not be created. Set DATABASE_URL in server/.env.";
  }
  return error?.message || "Failed to start the design API.";
};

const createDatabase = async (name) => {
  const admin = new pg.Pool({
    connectionString: adminConnectionString(connectionString),
    connectionTimeoutMillis: 5000,
  });
  try {
    const existing = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (existing.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${assertIdentifier(name)}`);
    }
  } finally {
    await admin.end();
  }
};

const connect = async () => {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 5000,
  });
  try {
    await pool.query("SELECT 1");
    return pool;
  } catch (error) {
    await pool.end();
    if (error?.code !== "3D000") {
      throw error;
    }
    await createDatabase(assertIdentifier(databaseName(connectionString)));
    const retry = new pg.Pool({
      connectionString,
      connectionTimeoutMillis: 5000,
    });
    await retry.query("SELECT 1");
    return retry;
  }
};

const ensureSchema = async (pool) => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS designs (
      id UUID PRIMARY KEY,
      elements JSONB NOT NULL,
      app_state JSONB NOT NULL,
      files JSONB NOT NULL DEFAULT '{}'::jsonb,
      client_revision BIGINT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`
    ALTER TABLE designs
    ADD COLUMN IF NOT EXISTS client_revision BIGINT NOT NULL DEFAULT 0;
  `);
};

const asyncRoute = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

const designIdFrom = (req, res) => {
  const id = req.params.id;
  if (!DESIGN_ID_RE.test(id)) {
    res.status(400).json({ error: "invalid design id" });
    return null;
  }
  return id;
};

const app = express();
app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "50mb" }));

let pool;

app.get(
  "/api/health",
  asyncRoute(async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  }),
);

app.get(
  "/api/designs/:id",
  asyncRoute(async (req, res) => {
    const id = designIdFrom(req, res);
    if (!id) {
      return;
    }
    const result = await pool.query(
      `SELECT id, elements, app_state, files, updated_at
     FROM designs
     WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.json({
      id: row.id,
      elements: row.elements,
      appState: row.app_state,
      files: row.files,
      updatedAt: row.updated_at,
    });
  }),
);

app.put(
  "/api/designs/:id",
  asyncRoute(async (req, res) => {
    const id = designIdFrom(req, res);
    if (!id) {
      return;
    }
    const body = req.body;
    if (!isPlainObject(body)) {
      res.status(400).json({ error: "expected a JSON object" });
      return;
    }
    if (
      !Array.isArray(body.elements) ||
      body.elements.some((element) => !isPlainObject(element))
    ) {
      res.status(400).json({ error: "elements must be an array of objects" });
      return;
    }
    if (!isPlainObject(body.appState)) {
      res.status(400).json({ error: "appState must be an object" });
      return;
    }
    if (!(body.files == null || isPlainObject(body.files))) {
      res.status(400).json({ error: "files must be an object or null" });
      return;
    }
    const revision = Number(body.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      res.status(400).json({ error: "invalid revision" });
      return;
    }

    const files = body.files == null ? null : JSON.stringify(body.files);
    const result = await pool.query(
      `INSERT INTO designs (id, elements, app_state, files, client_revision)
     VALUES ($1, $2::jsonb, $3::jsonb, COALESCE($4::jsonb, '{}'::jsonb), $5)
     ON CONFLICT (id) DO UPDATE SET
       elements = EXCLUDED.elements,
       app_state = EXCLUDED.app_state,
       files = COALESCE($4::jsonb, designs.files),
       client_revision = EXCLUDED.client_revision,
       updated_at = now()
     WHERE designs.client_revision <= EXCLUDED.client_revision
     RETURNING updated_at`,
      [
        id,
        JSON.stringify(body.elements),
        JSON.stringify(body.appState),
        files,
        revision,
      ],
    );
    res.json({
      id,
      stored: result.rowCount > 0,
      updatedAt: result.rows[0]?.updated_at ?? null,
    });
  }),
);

app.use((error, _req, res, next) => {
  if (error?.type === "entity.too.large") {
    res.status(413).json({ error: "design is too large" });
    return;
  }
  if (error instanceof SyntaxError && error.status === 400) {
    res.status(400).json({ error: "invalid JSON" });
    return;
  }
  console.error(error);
  if (!res.headersSent) {
    res.status(500).json({ error: "failed to store design" });
    return;
  }
  next(error);
});

const main = async () => {
  pool = await connect();
  await ensureSchema(pool);
  await new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.on("error", reject);
  });
  console.log(
    `Design API listening on http://${host}:${port} (database ${databaseLabel(
      connectionString,
    )})`,
  );
};

const shutdown = async () => {
  if (pool) {
    await pool.end();
  }
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

main().catch((error) => {
  console.error(formatStartupError(error));
  const known = new Set(["ECONNREFUSED", "ENOTFOUND", "28P01", "3D000"]);
  if (!known.has(error?.code)) {
    console.error(error);
  }
  process.exit(1);
});
