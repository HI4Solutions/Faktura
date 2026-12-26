-- 0134_bank_forslag_fra_brukeren.sql
-- Forslagene appen lager av seg selv, sjekkes på nytt ved hver henting fra banken
-- (sjekkForslagene i server/src/bank.ts): det reglene nå er sikre på, registreres, og et forslag
-- som ikke lenger passer, blir uavklart. Et forslag brukeren selv har bedt AI-en om
-- («Foreslå med AI»), skal ikke røres av det. Nå lagres det hvem som ba om forslaget og når
-- (behandlet_av og behandlet), som for det brukeren ellers gjør med innbetalingen.

create or replace function faktura.foresla_banktransaksjon(_id uuid, _faktura uuid, _grunn text)
returns faktura.banktransaksjoner
language plpgsql security definer set search_path = '' as $$
declare
  t faktura.banktransaksjoner;
begin
  select * into t from faktura.banktransaksjoner where id = _id for update;
  if not found then raise exception 'Fant ikke innbetalingen' using errcode = 'FA404'; end if;
  perform faktura.krev(t.org_id, 'bokfor');
  if t.status <> 'uavklart' then
    raise exception 'Innbetalingen er allerede behandlet' using errcode = 'FA409';
  end if;
  if not exists (select 1 from faktura.fakturaer f where f.id = _faktura and f.org_id = t.org_id and f.type = 'faktura' and f.status = 'utstedt') then
    raise exception 'Fant ikke fakturaen' using errcode = 'FA404';
  end if;
  update faktura.banktransaksjoner
     set status = 'forslag', faktura_id = _faktura, grunn = left(_grunn, 500),
         behandlet_av = faktura.bruker_id(), behandlet = now()
   where id = _id
  returning * into t;
  return t;
end $$;
