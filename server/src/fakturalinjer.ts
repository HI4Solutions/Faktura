// Linjene på et fakturautkast (POST og PUT /fakturaer i api.ts, og lag_fakturautkast for
// KI-assistentene i mcp.ts): de gamle slettes, og de nye skrives i rekkefølge, med organisasjonens
// standard fakturagebyr som egen linje når det er valgt.
import { en, type Db } from "./db.js";

export type Linje = {
  produkt_id?: string | null;
  beskrivelse: string;
  antall: number;
  enhet?: string;
  enhetspris: number;
  mva_sats?: number;
  rabatt_prosent?: number | null;
  rabatt_belop?: number | null;
};

export async function skrivLinjer(db: Db, orgId: string, fakturaId: string, linjer: Linje[], gebyr: boolean) {
  await db.query("delete from faktura.faktura_linjer where faktura_id = $1", [fakturaId]);
  const alleLinjer = [...linjer];
  if (gebyr) {
    const o = await en(db, "select standard_gebyr from faktura.organisasjoner where id = $1", [orgId]);
    if (o?.standard_gebyr > 0) alleLinjer.push({ beskrivelse: "Fakturagebyr", antall: 1, enhetspris: o.standard_gebyr, mva_sats: 25 });
  }
  let rekke = 0;
  for (const l of alleLinjer) {
    rekke += 1;
    await db.query(
      `insert into faktura.faktura_linjer (org_id, faktura_id, rekke, produkt_id, beskrivelse, antall, enhet, enhetspris, mva_sats,
                                          rabatt_prosent, rabatt_belop)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [orgId, fakturaId, rekke, l.produkt_id ?? null, l.beskrivelse, l.antall, l.enhet ?? "stk", l.enhetspris, l.mva_sats ?? 25,
       l.rabatt_prosent ?? null, l.rabatt_belop ?? null],
    );
  }
}
