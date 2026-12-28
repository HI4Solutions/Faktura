-- 0149_mcp_sending.sql
-- KI-assistentene gjør selve arbeidet, ikke bare utkastene (mcp.ts, docs/mcp.md). Med den nye
-- tilgangen faktura:send kan de utstede og sende fakturaer og kreditnotaer, sende påminnelser og
-- inkassovarsler, lage og endre gjentakende fakturaer og registrere betalinger, slik brukeren kan i
-- appen. Tilgangen krever faktura:utkast, og at brukeren kan sende fakturaer
-- (faktura.kan(..., 'utsted')) i minst én av organisasjonene; verktøyene sier fra i de andre.
-- Brukeren krysser av for den selv på godkjenningssiden. Tilkoblinger fra før har den ikke: de må
-- kobles til på nytt.
--
-- Hver utsending fra en assistent telles (faktura.mcp_utsending, i samme transaksjon som
-- utsendingen): høyst 100 per tilkobling det siste døgnet. En assistent som går i ring, sender ikke
-- hundrevis av fakturaer. Revisjonsloggen viser assistenten som før (0144).

-- ---------------------------------------------------------------------------
-- Tilgangene
-- ---------------------------------------------------------------------------

alter table faktura.oauth_tilkoblinger drop constraint oauth_tilkoblinger_tilganger_check;
alter table faktura.oauth_tilkoblinger add constraint oauth_tilkoblinger_tilganger_check
  check (tilganger <@ array['faktura:les', 'faktura:utkast', 'faktura:send', 'rapporter:les']
         and 'faktura:les' = any (tilganger)
         and ('faktura:utkast' = any (tilganger) or not ('faktura:send' = any (tilganger))));

-- Som i 0145, med faktura:send: den krever faktura:utkast, og at brukeren kan sende fakturaer i minst
-- én av organisasjonene.
create or replace function faktura.oauth_lag_kode(_kode_hash bytea, _klient text, _org_ider uuid[], _tilganger text[], _ressurs text,
                                                  _tilbakeadresse text, _utfordring text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _adresser text[];
  _orger uuid[] := (select array_agg(distinct o order by o) from unnest(_org_ider) o where o is not null);
  _org uuid;
begin
  if faktura.bruker_id() is null then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  select k.tilbakeadresser into _adresser from faktura.oauth_klienter k where k.id = _klient;
  if not found then raise exception 'Ukjent klient' using errcode = 'FA400'; end if;
  if not faktura.oauth_uten_port(_tilbakeadresse) = any (select faktura.oauth_uten_port(a) from unnest(_adresser) a) then
    raise exception 'Tilbakeadressen er ikke registrert for klienten' using errcode = 'FA400';
  end if;
  if _tilganger is null
     or not (_tilganger <@ array['faktura:les', 'faktura:utkast', 'faktura:send', 'rapporter:les'] and 'faktura:les' = any (_tilganger)) then
    raise exception 'Ugyldige tilganger' using errcode = 'FA400';
  end if;
  if 'faktura:send' = any (_tilganger) and not ('faktura:utkast' = any (_tilganger)) then
    raise exception 'Å sende krever også tilgangen til å lage kunder og fakturaer' using errcode = 'FA400';
  end if;
  if _orger is null then raise exception 'Velg minst én organisasjon' using errcode = 'FA400'; end if;
  if cardinality(_orger) > 100 then raise exception 'Velg høyst 100 organisasjoner' using errcode = 'FA400'; end if;
  foreach _org in array _orger loop
    perform faktura.krev(_org, 'les');
    if not faktura.har_funksjon(_org, 'faktura') then
      raise exception 'Faktura er ikke slått på for %', (select o.navn from faktura.organisasjoner o where o.id = _org)
        using errcode = 'FA403';
    end if;
  end loop;
  if 'faktura:utkast' = any (_tilganger) and not exists (select 1 from unnest(_orger) o where faktura.kan(o, 'skriv')) then
    raise exception 'Du kan ikke lage fakturaer i noen av organisasjonene' using errcode = 'FA403';
  end if;
  if 'faktura:send' = any (_tilganger) and not exists (select 1 from unnest(_orger) o where faktura.kan(o, 'utsted')) then
    raise exception 'Du kan ikke sende fakturaer i noen av organisasjonene' using errcode = 'FA403';
  end if;
  if (select count(*) from faktura.oauth_tilkoblinger t
       where t.bruker_id = faktura.bruker_id() and faktura.oauth_aktiv(t.id)) >= 20 then
    raise exception 'Du har 20 KI-assistenter koblet til. Koble fra en av dem først.' using errcode = 'FA409';
  end if;
  delete from faktura.oauth_koder where utloper < now() - interval '1 day';
  insert into faktura.oauth_koder (kode_hash, klient_id, bruker_id, org_ider, tilganger, ressurs, tilbakeadresse, utfordring, utloper)
  values (_kode_hash, _klient, faktura.bruker_id(), _orger, (select array_agg(distinct t order by t) from unnest(_tilganger) t),
          _ressurs, _tilbakeadresse, _utfordring, now() + interval '10 minutes');
end $$;

-- ---------------------------------------------------------------------------
-- Utsendingene og grensen
-- ---------------------------------------------------------------------------

-- Det assistentene har sendt (eller satt opp til å sendes av seg selv): fakturaer, fakturaer sendt på
-- nytt, kreditnotaer, purringer og gjentakende fakturaer. Stengt: bare funksjonen under bruker den.
create table faktura.mcp_utsendinger (
  id            bigint generated always as identity primary key,
  tilkobling_id uuid not null references faktura.oauth_tilkoblinger (id) on delete cascade,
  org_id        uuid not null references faktura.organisasjoner (id) on delete cascade,
  type          text not null check (type in ('faktura', 'paa_nytt', 'kreditnota', 'purring', 'gjentakelse')),
  ref_id        uuid not null,
  tid           timestamptz not null default now()
);
create index mcp_utsendinger_tilkobling_idx on faktura.mcp_utsendinger (tilkobling_id, tid);
create index mcp_utsendinger_org_idx on faktura.mcp_utsendinger (org_id);
alter table faktura.mcp_utsendinger enable row level security;

-- Før hver utsending fra en assistent, i samme transaksjon som utsendingen (feiler den, rulles
-- tellingen tilbake med den): tilkoblingen må ha faktura:send og fortsatt gjelde organisasjonen, og
-- den kan ha sendt høyst 100 ganger det siste døgnet. Rettighetene i organisasjonen sjekker
-- funksjonene som sender (faktura.utsted, krediter, lag_purring).
create function faktura.mcp_utsending(_org uuid, _type text, _ref uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  _tk uuid := faktura.mcp_tilkobling();
  _antall int;
begin
  if faktura.bruker_id() is null or _tk is null then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if not exists (
    select 1
      from faktura.oauth_tilkoblinger t
      join faktura.oauth_tilkobling_organisasjoner o on o.tilkobling_id = t.id and o.org_id = _org and o.fjernet_at is null
     where t.id = _tk and t.bruker_id = faktura.bruker_id() and t.trukket_at is null and 'faktura:send' = any (t.tilganger)
  ) then
    raise exception 'Tilkoblingen har ikke tilgang til å sende fakturaer i organisasjonen' using errcode = 'FA403';
  end if;
  -- Én om gangen per tilkobling, så grensen holder når assistenten sender flere samtidig. (Ikke en lås
  -- på raden i oauth_tilkoblinger: den oppdateres ved hvert kall, med sist_brukt.)
  perform pg_advisory_xact_lock(hashtextextended('mcp_utsending:' || _tk::text, 0));
  select count(*) into _antall from faktura.mcp_utsendinger u where u.tilkobling_id = _tk and u.tid > now() - interval '24 hours';
  if _antall >= 100 then
    raise exception 'Assistenten har sendt 100 ganger det siste døgnet, som er grensen. Resten kan brukeren sende i Admin Konsoll, eller vent til i morgen.'
      using errcode = 'FA429';
  end if;
  delete from faktura.mcp_utsendinger u where u.tilkobling_id = _tk and u.tid < now() - interval '7 days';
  insert into faktura.mcp_utsendinger (tilkobling_id, org_id, type, ref_id) values (_tk, _org, _type, _ref);
end $$;
revoke all on function faktura.mcp_utsending(uuid, text, uuid) from public;
grant execute on function faktura.mcp_utsending(uuid, text, uuid) to faktura_app;
