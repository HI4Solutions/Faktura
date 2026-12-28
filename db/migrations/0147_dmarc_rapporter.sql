-- 0147_dmarc_rapporter.sql
-- DMARC-rapportene (server/src/dmarc.ts, docs/domene.md «DMARC-rapportene»). Mottakerne (Gmail,
-- Outlook og andre) sender en rapport om dagen til adressen i rua (post@adminkonsoll.no), og den
-- kommer inn i innboksen for plattformen (0132_innboks.sql). Workeren leser rapporten (XML, ofte
-- pakket i zip eller gzip) og lagrer den her: hvem som rapporterte, perioden, regelen mottakeren så,
-- og for hver avsender (IP-adresse) hvor mange e-poster som besto DMARC og ikke. En e-post besto når
-- SPF eller DKIM besto for domenet i From, slik mottakeren vurderte det.
--
-- E-posten med en rapport der alt besto, arkiveres og regnes som lest, uten varsel. Består noe ikke,
-- blir den liggende i innboksen, og workeren varsler plattformadministratorene. Den samme rapporten
-- i en ny e-post (samme rapportør og rapport-id) lagres ikke på nytt, og e-posten arkiveres.
-- Plattform → Drift → E-post viser rapportene (admin_dmarc).
--
-- Rapportene tas vare på i 12 måneder etter perioden de gjelder (den daglige jobben), også når
-- e-posten de kom med, er slettet. Tabellen er stengt; alt går gjennom funksjonene under.
--
-- Radene (rader), én per avsender og resultat, slik rapporten har dem:
--   {ip, antall, disposisjon, dkim, spf, header_from, envelope_from,
--    dkim_resultater: [{domene, selektor, resultat}], spf_resultater: [{domene, resultat}],
--    grunner: [{type, kommentar}]}
-- dkim og spf er mottakerens vurdering for DMARC (pass eller fail); består én av dem, besto e-posten.

create table faktura.dmarc_rapporter (
  id uuid primary key default gen_random_uuid(),
  epost_id uuid references faktura.innboks (id) on delete set null, -- e-posten rapporten kom med
  rapportor text not null check (length(rapportor) between 1 and 255),  -- org_name, f.eks. google.com
  rapportor_epost text check (length(rapportor_epost) <= 255),
  rapport_id text not null check (length(rapport_id) between 1 and 255),
  domene text not null check (length(domene) between 1 and 255),        -- domenet regelen gjelder
  fra timestamptz not null,
  til timestamptz not null,
  regel jsonb not null default '{}' check (jsonb_typeof(regel) = 'object'), -- p, sp, np, adkim, aspf, pct
  rader jsonb not null default '[]' check (jsonb_typeof(rader) = 'array' and jsonb_array_length(rader) <= 5000),
  antall bigint not null check (antall >= 0),
  bestatt bigint not null,
  opprettet timestamptz not null default now(),
  unique (rapportor, rapport_id),
  check (til >= fra),
  check (bestatt >= 0 and bestatt <= antall)
);
create index dmarc_rapporter_til_idx on faktura.dmarc_rapporter (til desc);
create index dmarc_rapporter_epost_idx on faktura.dmarc_rapporter (epost_id);

alter table faktura.dmarc_rapporter enable row level security;
revoke all on faktura.dmarc_rapporter from public, faktura_app, faktura_system;

-- ---------------------------------------------------------------------------
-- Workeren
-- ---------------------------------------------------------------------------

-- Rapporten fra e-posten (_epost_id), lest av workeren. Antallet og hvor mange som besto, regnes ut fra
-- radene. En ny rapport der alt besto, og den samme rapporten i en ny e-post: e-posten arkiveres og
-- regnes som lest. Den samme e-posten igjen (workeren prøvde på nytt): ingenting endres. «ny»: om
-- rapporten ble lagret nå (bare da varsler workeren). null: e-posten er slettet i mellomtiden.
create function faktura.lagre_dmarc_rapport(_epost_id uuid, _r jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  _id uuid;
  _ny boolean;
  _rader jsonb := coalesce(_r->'rader', '[]');
  _antall bigint;
  _bestatt bigint;
  _arkiver boolean;
  _epost_for uuid;
begin
  perform 1 from faktura.innboks where id = _epost_id for update;
  if not found then return null; end if;
  if jsonb_typeof(_rader) is distinct from 'array' then
    raise exception 'Radene i rapporten må være en liste' using errcode = 'FA400';
  end if;
  select coalesce(sum((x->>'antall')::bigint), 0),
         coalesce(sum((x->>'antall')::bigint) filter (where x->>'dkim' = 'pass' or x->>'spf' = 'pass'), 0)
    into _antall, _bestatt
    from jsonb_array_elements(_rader) x;

  insert into faktura.dmarc_rapporter (epost_id, rapportor, rapportor_epost, rapport_id, domene, fra, til, regel, rader, antall, bestatt)
  values (_epost_id, btrim(_r->>'rapportor'), nullif(btrim(_r->>'rapportor_epost'), ''), btrim(_r->>'rapport_id'),
          lower(btrim(_r->>'domene')), to_timestamp((_r->>'fra')::bigint), to_timestamp((_r->>'til')::bigint),
          coalesce(_r->'regel', '{}'), _rader, _antall, _bestatt)
  on conflict (rapportor, rapport_id) do nothing
  returning id into _id;

  _ny := _id is not null;
  if _ny then
    _arkiver := _bestatt = _antall;
  else
    select d.id, d.epost_id, d.antall, d.bestatt into _id, _epost_for, _antall, _bestatt
      from faktura.dmarc_rapporter d
     where d.rapportor = btrim(_r->>'rapportor') and d.rapport_id = btrim(_r->>'rapport_id');
    _arkiver := _epost_for is distinct from _epost_id;
  end if;
  if _arkiver then
    update faktura.innboks set arkivert = coalesce(arkivert, now()), lest = coalesce(lest, now()) where id = _epost_id;
  end if;
  return jsonb_build_object('id', _id, 'ny', _ny, 'antall', _antall, 'bestatt', _bestatt, 'arkivert', _arkiver);
end $$;

-- Den daglige jobben: rapportene for perioder som sluttet for mer enn 12 måneder siden.
create function faktura.slett_gamle_dmarc_rapporter() returns int
language plpgsql security definer set search_path = '' as $$
declare
  _antall int;
begin
  delete from faktura.dmarc_rapporter where til < now() - interval '12 months';
  get diagnostics _antall = row_count;
  return _antall;
end $$;

-- ---------------------------------------------------------------------------
-- Plattformadministratoren (betrodd)
-- ---------------------------------------------------------------------------

-- Plattform → Drift → E-post: summene for rapportene for perioder som sluttet de siste _dager dagene
-- (1 til 400). Summene regnes ut her, så de stemmer også for et helt år med rapporter, og så API-et
-- ikke må hente alle radene:
--   rapporter, antall, bestatt, rapportorer (de første 50), siste_feil (slutten av den siste perioden
--   der noe ikke besto);
--   domener (høyst 50): per domene, med regelen i den nyeste rapporten, perioden og hvor mange døgn
--   (UTC) det er rapporter for;
--   kilder (høyst 50): per avsender (IP-adresse), de der flest ikke besto, først, med hvor mange som
--   besto DKIM og SPF, rapportørene og domenene i From (høyst ti av hver);
--   siste: de 30 nyeste rapportene uten radene. epost_id er null når e-posten er slettet.
create function faktura.admin_dmarc(_dager int default 30) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _d int := least(greatest(coalesce(_dager, 30), 1), 400);
  _svar jsonb;
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  with r as (
    select * from faktura.dmarc_rapporter where til >= now() - make_interval(days => _d)
  ),
  x as (
    select r.rapportor, r.til, coalesce(e->>'ip', '') as ip, coalesce((e->>'antall')::bigint, 0) as antall,
           e->>'dkim' = 'pass' as dkim, e->>'spf' = 'pass' as spf, nullif(e->>'header_from', '') as header_from
      from r cross join lateral jsonb_array_elements(r.rader) e
  ),
  k as (
    select ip, sum(antall) as antall,
           coalesce(sum(antall) filter (where dkim or spf), 0) as bestatt,
           coalesce(sum(antall) filter (where dkim), 0) as dkim,
           coalesce(sum(antall) filter (where spf), 0) as spf,
           (array_agg(distinct rapportor order by rapportor))[1:10] as rapportorer,
           coalesce((array_agg(distinct header_from order by header_from) filter (where header_from is not null))[1:10], '{}') as avsendere,
           max(til) as siste
      from x group by ip
  ),
  d as (
    select domene, count(*) as rapporter, sum(antall) as antall, sum(bestatt) as bestatt, min(fra) as fra, max(til) as til,
           count(distinct (til at time zone 'UTC')::date) as dager_med_rapporter,
           (array_agg(regel order by til desc, id))[1] as regel
      from r group by domene
  )
  select jsonb_build_object(
           'dager', _d,
           'rapporter', (select count(*) from r),
           'antall', (select coalesce(sum(antall), 0) from r),
           'bestatt', (select coalesce(sum(bestatt), 0) from r),
           'rapportorer', coalesce(to_jsonb((select (array_agg(distinct rapportor order by rapportor))[1:50] from r)), '[]'),
           'siste_feil', (select max(til) from r where bestatt < antall),
           'domener', coalesce((select jsonb_agg(jsonb_build_object(
                          'domene', domene, 'regel', regel, 'rapporter', rapporter, 'antall', antall, 'bestatt', bestatt,
                          'fra', fra, 'til', til, 'dager_med_rapporter', dager_med_rapporter) order by domene)
                        from (select * from d order by domene limit 50) d), '[]'),
           'kilder', coalesce((select jsonb_agg(jsonb_build_object(
                          'ip', ip, 'antall', antall, 'bestatt', bestatt, 'dkim', dkim, 'spf', spf,
                          'rapportorer', to_jsonb(rapportorer), 'avsendere', to_jsonb(avsendere), 'siste', siste)
                          order by antall - bestatt desc, antall desc, ip)
                        from (select * from k order by antall - bestatt desc, antall desc, ip limit 50) k), '[]'),
           'siste', coalesce((select jsonb_agg(jsonb_build_object(
                          'id', id, 'epost_id', epost_id, 'rapportor', rapportor, 'rapportor_epost', rapportor_epost,
                          'rapport_id', rapport_id, 'domene', domene, 'fra', fra, 'til', til, 'antall', antall, 'bestatt', bestatt)
                          order by til desc, rapportor, id)
                        from (select * from r order by til desc, rapportor, id limit 30) s), '[]'))
    into _svar;
  return _svar;
end $$;

revoke all on function faktura.lagre_dmarc_rapport(uuid, jsonb), faktura.slett_gamle_dmarc_rapporter(),
  faktura.admin_dmarc(int) from public;
grant execute on function faktura.lagre_dmarc_rapport(uuid, jsonb), faktura.slett_gamle_dmarc_rapporter() to faktura_system;
grant execute on function faktura.admin_dmarc(int) to faktura_app;
