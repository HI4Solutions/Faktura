import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { Connector, AuthTypes, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { config } from "./config.js";

// numeric -> number og date -> "ÅÅÅÅ-MM-DD" (ikke Date, så tidssoner aldri flytter en dato).
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

let pool: pg.Pool | undefined;

async function lagPool(): Promise<pg.Pool> {
  if (config.dbInstans) {
    const connector = new Connector();
    const opts = await connector.getOptions({
      instanceConnectionName: config.dbInstans,
      ipType: IpAddressTypes.PRIVATE,
      authType: AuthTypes.IAM,
    });
    return new pg.Pool({ ...opts, user: config.dbBruker, database: config.dbNavn, max: 10 });
  }
  if (!config.databaseUrl) throw new Error("DB_INSTANCE eller DATABASE_URL må være satt");
  return new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
}

export async function hentPool(): Promise<pg.Pool> {
  pool ??= await lagPool();
  return pool;
}

export type Db = pg.PoolClient;

// Modulen forespørselen gjelder (0111_tilgangsroller.sql): mellomvaren i funksjoner.ts setter den
// for lønns- og regnskapsrutene, og transaksjonene for brukeren får den som app.modul. Med en egen
// rolle avgjør den om det er Lønn eller Personal som gir tilgangen til personaldataene.
export const modulKontekst = new AsyncLocalStorage<string>();

// Kjører fn i én transaksjon med app.bruker_id satt, slik at RLS og faktura.kan() virker.
export async function somBruker<T>(brukerId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return transaksjon(fn, brukerId);
}

// API-et har selv sjekket noe databasen ikke kan (e-postdomene, plattformadmin).
export async function somBetrodd<T>(brukerId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return transaksjon(async (db) => {
    await db.query("select set_config('app.betrodd', 'on', true)");
    return fn(db);
  }, brukerId);
}

// Et annet system med en nøkkel (0137_api_nokler.sql, apiV1.ts): app.api_nokkel i stedet for en
// bruker. RLS og faktura.kan() gir nøkkelen bare faktureringen i sin egen organisasjon.
export async function somNokkel<T>(nokkelId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return transaksjon(async (db) => {
    await db.query("select set_config('app.api_nokkel', $1, true)", [nokkelId]);
    return fn(db);
  });
}

// En KI-assistent (MCP, 0144_mcp.sql, mcp.ts): som brukeren som koblet den til, med tilkoblingen i
// revisjonsloggen (app.mcp_tilkobling).
export async function somAssistent<T>(brukerId: string, tilkoblingId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return transaksjon(async (db) => {
    await db.query("select set_config('app.mcp_tilkobling', $1, true)", [tilkoblingId]);
    return fn(db);
  }, brukerId);
}

// Workeren: ingen bruker; tilgangen kommer fra rollen faktura_system.
export async function somSystem<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return transaksjon(fn, undefined, config.systemDatabaseUrl ? (systemPool ??= new pg.Pool({ connectionString: config.systemDatabaseUrl, max: 5 })) : undefined);
}

// Bare i tester: workerens rolle (faktura_system) når API og worker kjører i samme prosess.
let systemPool: pg.Pool | undefined;

async function transaksjon<T>(fn: (db: Db) => Promise<T>, brukerId?: string, egenPool?: pg.Pool): Promise<T> {
  const p = egenPool ?? (await hentPool());
  const db = await p.connect();
  try {
    await db.query("begin");
    if (brukerId) await db.query("select set_config('app.bruker_id', $1, true)", [brukerId]);
    const modul = brukerId ? modulKontekst.getStore() : undefined;
    if (modul) await db.query("select set_config('app.modul', $1, true)", [modul]);
    const svar = await fn(db);
    await db.query("commit");
    return svar;
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  } finally {
    db.release();
  }
}

export async function en<T = any>(db: Db, sql: string, verdier: unknown[] = []): Promise<T | undefined> {
  const r = await db.query(sql, verdier);
  return r.rows[0] as T | undefined;
}

export async function alle<T = any>(db: Db, sql: string, verdier: unknown[] = []): Promise<T[]> {
  const r = await db.query(sql, verdier);
  return r.rows as T[];
}
