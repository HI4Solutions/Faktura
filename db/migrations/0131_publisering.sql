-- 0131_publisering.sql
-- Publisering til produksjon fra Plattform → Drift (server/src/publisering.ts, docs/miljoer.md).
-- En sammenslått pull request rulles ut til testflaten av seg selv, og produksjonsjobben venter på
-- godkjenning i GitHub. Plattformadministratoren publiserer med ett trykk: workeren godkjenner
-- jobben med en GitHub-nøkkel fra kontoen som godkjenner produksjon.
--
-- Én rad for plattformen: nøkkelen, statusen workeren sist hentet fra GitHub, og den siste
-- publiseringen. API-et krypterer nøkkelen (Cloud KMS) og kan ikke lese den igjen; bare workeren
-- henter og dekrypterer den. Tabellen er stengt: alt går gjennom funksjonene under, for
-- plattformadministratorene (er_betrodd) og workeren.

create table faktura.publisering (
  id boolean primary key default true check (id),
  nokkel_kryptert bytea,                -- GitHub-nøkkelen, kryptert med Cloud KMS
  github_bruker text,                   -- kontoen nøkkelen tilhører
  utloper timestamptz,                  -- når GitHub slutter å godta nøkkelen
  lagt_inn timestamptz,
  lagt_inn_av uuid references faktura.brukere (id) on delete set null,
  status jsonb,                         -- det workeren sist hentet fra GitHub
  status_tid timestamptz,
  status_feil text,
  bestilt timestamptz,                  -- når API-et sist ba workeren om ny status
  handling jsonb,                       -- den siste publiseringen: startet, pågår, godkjent eller feilet
  constraint publisering_nokkel check ((nokkel_kryptert is null) = (lagt_inn is null))
);
alter table faktura.publisering enable row level security;
revoke all on faktura.publisering from public, faktura_app, faktura_system;
insert into faktura.publisering default values;

-- Plattformadministratoren: alt unntatt nøkkelen.
create function faktura.admin_publisering() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return (
    select jsonb_build_object(
      'nokkel', case when p.lagt_inn is null then null else jsonb_build_object(
        'github_bruker', p.github_bruker, 'utloper', p.utloper, 'lagt_inn', p.lagt_inn, 'lagt_inn_av', b.navn) end,
      'status', p.status,
      'status_tid', p.status_tid,
      'status_feil', p.status_feil,
      'handling', p.handling)
    from faktura.publisering p
    left join faktura.brukere b on b.id = p.lagt_inn_av);
end $$;

-- API-et lagrer nøkkelen (kryptert) når GitHub har godtatt den. Statusen fra den forrige nøkkelen
-- gjelder ikke lenger.
create function faktura.sett_publisering_nokkel(_kryptert bytea, _github_bruker text, _utloper timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if _kryptert is null then raise exception 'Nøkkelen mangler' using errcode = 'FA400'; end if;
  update faktura.publisering
     set nokkel_kryptert = _kryptert, github_bruker = _github_bruker, utloper = _utloper,
         lagt_inn = now(), lagt_inn_av = faktura.bruker_id(),
         status = null, status_tid = null, status_feil = null, bestilt = null;
end $$;

create function faktura.fjern_publisering_nokkel() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.publisering
     set nokkel_kryptert = null, github_bruker = null, utloper = null, lagt_inn = null, lagt_inn_av = null,
         status = null, status_tid = null, status_feil = null, bestilt = null;
end $$;

-- Ny status fra GitHub høyst hvert _sekunder sekund: true når API-et skal be workeren om den.
create function faktura.bestill_publiseringsstatus(_sekunder int) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.publisering
     set bestilt = now()
   where lagt_inn is not null
     and (bestilt is null or bestilt < now() - make_interval(secs => _sekunder));
  return found;
end $$;

-- En publisering starter (_utrulling og _infrastruktur: kjøringene i GitHub som skal godkjennes).
-- Nei (false) når en annen pågår. En som workeren ikke har tatt fatt på etter 2 minutter (oppgaven
-- kom ikke fram), eller som har stått i over 30 minutter, regnes som avbrutt.
create function faktura.start_publisering(_id uuid, _utrulling bigint, _infrastruktur bigint) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if _utrulling is null and _infrastruktur is null then raise exception 'Ingenting å publisere' using errcode = 'FA400'; end if;
  if not exists (select 1 from faktura.publisering where lagt_inn is not null) then
    raise exception 'Legg inn GitHub-nøkkelen først' using errcode = 'FA400';
  end if;
  update faktura.publisering p
     set handling = jsonb_build_object(
           'id', _id,
           'status', 'startet',
           'startet', now(),
           'bruker_id', faktura.bruker_id(),
           'navn', (select b.navn from faktura.brukere b where b.id = faktura.bruker_id()),
           'utrulling', case when _utrulling is null then null else jsonb_build_object('kjoring', _utrulling) end,
           'infrastruktur', case when _infrastruktur is null then null else jsonb_build_object('kjoring', _infrastruktur) end,
           'melding', null,
           'ferdig', null)
   where p.handling is null
      or p.handling->>'status' not in ('startet', 'pagar')
      or (p.handling->>'status' = 'startet' and (p.handling->>'startet')::timestamptz < now() - interval '2 minutes')
      or (p.handling->>'startet')::timestamptz < now() - interval '30 minutes';
  return found;
end $$;

-- Workeren: nøkkelen og den siste publiseringen.
create function faktura.publisering_for_worker(out nokkel_kryptert bytea, out handling jsonb)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  select p.nokkel_kryptert, p.handling into nokkel_kryptert, handling from faktura.publisering p;
end $$;

-- Workeren: statusen fra GitHub, eller feilen (da står den forrige statusen, med tidspunktet sitt).
create function faktura.lagre_publiseringsstatus(_status jsonb, _feil text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.publisering
     set status = coalesce(_status, status), status_feil = _feil,
         status_tid = case when _status is null then status_tid else now() end
   where lagt_inn is not null;
end $$;

-- Workeren: hvordan publiseringen går. Bare den med _id endres, så en eldre (som er erstattet av en
-- ny) ikke skriver over den nye.
create function faktura.endre_publisering(_id uuid, _endring jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_system() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.publisering set handling = handling || _endring where handling->>'id' = _id::text;
end $$;

revoke all on function faktura.admin_publisering(), faktura.sett_publisering_nokkel(bytea, text, timestamptz),
  faktura.fjern_publisering_nokkel(), faktura.bestill_publiseringsstatus(int), faktura.start_publisering(uuid, bigint, bigint),
  faktura.publisering_for_worker(), faktura.lagre_publiseringsstatus(jsonb, text), faktura.endre_publisering(uuid, jsonb) from public;
grant execute on function faktura.admin_publisering(), faktura.sett_publisering_nokkel(bytea, text, timestamptz),
  faktura.fjern_publisering_nokkel(), faktura.bestill_publiseringsstatus(int), faktura.start_publisering(uuid, bigint, bigint)
  to faktura_app;
grant execute on function faktura.publisering_for_worker(), faktura.lagre_publiseringsstatus(jsonb, text),
  faktura.endre_publisering(uuid, jsonb) to faktura_system;
