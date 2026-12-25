-- 0130_skjulte_moduler.sql
-- Moduler som er skjult i en installasjon: de som ikke er lansert der ennå (KOMMER_SNART på API-et,
-- kommer_snart i infra/terraform/miljo/<miljø>.tfvars; Regnskap i produksjon). Funksjonene i en
-- skjult modul er av for alle organisasjonene (har_funksjon), så API-et avviser rutene, appen viser
-- dem ikke, rapportene i modulen er borte og bakgrunnsjobbene hopper over dem (som når funksjonen er
-- slått av). Det som er lagret og slått på, beholdes: tas modulen ut av listen, er alt som før.
--
-- Listen kommer fra API-et, som skriver den hit hver gang det starter (main.ts), så workeren og
-- databasefunksjonene ser det samme som API-et. Til da er ingen moduler skjult.

alter table faktura.moduler add column skjult boolean not null default false;

-- Modulene som er skjult; de andre vises.
create function faktura.sett_skjulte_moduler(_koder text[]) returns void
language sql security definer set search_path = '' as $$
  update faktura.moduler m set skjult = (m.kode = any (coalesce(_koder, '{}')))
   where m.skjult is distinct from (m.kode = any (coalesce(_koder, '{}')));
$$;
revoke all on function faktura.sett_skjulte_moduler(text[]) from public;
grant execute on function faktura.sett_skjulte_moduler(text[]) to faktura_app;

-- Som i 0119_uten_orgnr.sql, og av når modulen funksjonen hører til, er skjult (eller modulen til
-- funksjonen den bygger på).
create or replace function faktura.har_funksjon(_org uuid, _kode text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select x.slettet_at is null
                          and (x.orgnr is not null or f.uten_orgnr)
                          and o.aktiv
                          and not m.skjult
                          and (f.krever is null
                               or coalesce((select k.aktiv and not km.skjult
                                              from faktura.org_funksjoner k
                                              join faktura.funksjoner kf on kf.kode = k.kode
                                              join faktura.moduler km on km.kode = kf.modul
                                             where k.org_id = _org and k.kode = f.krever), false))
                     from faktura.organisasjoner x
                     join faktura.org_funksjoner o on o.org_id = x.id and o.kode = _kode
                     join faktura.funksjoner f on f.kode = o.kode
                     join faktura.moduler m on m.kode = f.modul
                    where x.id = _org), false)
$$;
