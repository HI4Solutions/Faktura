-- 0140_innboks_arkiv_svar.sql
-- Innboksen for plattformen (0132_innboks.sql, server/src/innboks.ts): e-posten kan arkiveres, og
-- plattformadministratoren kan svare rett fra den.
--
-- Arkivert e-post ligger under «Arkiv» i stedet for i innboksen, og telles ikke blant de uleste i
-- menyen. Den slettes etter 12 måneder som den andre e-posten. Å arkivere er også å lese.
--
-- Svaret sendes fra Admin Konsoll (post@adminkonsoll.no) gjennom Resend, med svaradressen til
-- innboksen, så svaret på svaret kommer hit igjen. Det lagres her, så plattformadministratorene ser
-- hva som er svart, av hvem og når. Svarene slettes med e-posten de svarer på (inntil 12 måneder,
-- personvernerklæringen, «Svare på henvendelser»). Tabellen er stengt som de andre: alt går
-- gjennom funksjonene.

alter table faktura.innboks add column arkivert timestamptz;

create table faktura.innboks_svar (
  id uuid primary key,                  -- fra appen: det samme svaret sendt to ganger (nytt forsøk) er ett svar
  epost_id uuid not null references faktura.innboks (id) on delete cascade,
  sendt timestamptz not null default now(),
  sendt_av uuid references faktura.brukere (id) on delete set null,
  til text[] not null check (cardinality(til) between 1 and 20),
  kopi text[] not null default '{}' check (cardinality(kopi) <= 20),
  emne text not null check (length(emne) <= 998),
  tekst text not null check (length(tekst) between 1 and 100000), -- det plattformadministratoren skrev (uten sitatet)
  resend_id text                        -- e-posten i Resend
);
create index innboks_svar_epost_idx on faktura.innboks_svar (epost_id, sendt);

alter table faktura.innboks_svar enable row level security;
revoke all on faktura.innboks_svar from public, faktura_app, faktura_system;

-- ---------------------------------------------------------------------------
-- Plattformadministratoren (betrodd)
-- ---------------------------------------------------------------------------

-- Tallet i menyen: uleste i innboksen (ikke i arkivet).
create or replace function faktura.innboks_uleste() returns int
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return (select count(*) from faktura.innboks where lest is null and arkivert is null)::int;
end $$;

-- Lista: de nyeste 300 i innboksen, eller i arkivet (_arkiv). «totalt» og «uleste» gjelder lista;
-- «antall» har tallene for fanene.
drop function faktura.admin_innboks();
create function faktura.admin_innboks(_arkiv boolean default false) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return jsonb_build_object(
    'totalt', (select count(*) from faktura.innboks where (arkivert is not null) = _arkiv),
    'uleste', (select count(*) from faktura.innboks where (arkivert is not null) = _arkiv and lest is null),
    'antall', (select jsonb_build_object(
                 'innboks', count(*) filter (where arkivert is null),
                 'uleste', count(*) filter (where arkivert is null and lest is null),
                 'arkiv', count(*) filter (where arkivert is not null))
               from faktura.innboks),
    'eposter', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', e.id, 'mottatt', e.mottatt, 'fra', e.fra, 'til', e.til, 'emne', e.emne,
               'utdrag', left(btrim(regexp_replace(coalesce(e.tekst, ''), '\s+', ' ', 'g')), 160),
               'lest', e.lest is not null,
               'arkivert', e.arkivert is not null,
               'besvart', exists (select 1 from faktura.innboks_svar s where s.epost_id = e.id),
               'vedlegg', (select count(*) from faktura.innboks_vedlegg v where v.epost_id = e.id and not v.innebygd),
               'hentet', e.innhold_hentet is not null,
               'hentefeil', e.hentefeil)
             order by e.mottatt desc, e.id)
      from (select * from faktura.innboks where (arkivert is not null) = _arkiv order by mottatt desc, id limit 300) e), '[]'::jsonb));
end $$;

-- E-posten, med når den ble arkivert og svarene som er sendt (det eldste først).
create or replace function faktura.admin_innboks_epost(_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _svar jsonb;
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  select jsonb_build_object(
           'id', e.id, 'mottatt', e.mottatt, 'fra', e.fra, 'til', e.til, 'kopi', e.kopi, 'svar_til', e.svar_til,
           'emne', e.emne, 'meldings_id', e.meldings_id, 'tekst', e.tekst, 'html', e.html,
           'hentet', e.innhold_hentet, 'hentefeil', e.hentefeil,
           'lest', e.lest, 'lest_av', b.navn, 'arkivert', e.arkivert,
           'vedlegg', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'id', v.id, 'filnavn', v.filnavn, 'type', v.type, 'storrelse', v.storrelse,
                      'innebygd', v.innebygd, 'lagret', v.data is not null)
                    order by v.innebygd, v.filnavn, v.id)
             from faktura.innboks_vedlegg v where v.epost_id = e.id), '[]'::jsonb),
           'svar', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'id', s.id, 'sendt', s.sendt, 'sendt_av', sb.navn, 'til', s.til, 'kopi', s.kopi,
                      'emne', s.emne, 'tekst', s.tekst)
                    order by s.sendt, s.id)
             from faktura.innboks_svar s
             left join faktura.brukere sb on sb.id = s.sendt_av
            where s.epost_id = e.id), '[]'::jsonb))
    into _svar
    from faktura.innboks e
    left join faktura.brukere b on b.id = e.lest_av
   where e.id = _id;
  if _svar is null then raise exception 'Fant ikke e-posten' using errcode = 'FA404'; end if;
  return _svar;
end $$;

-- Arkiver (og les), eller flytt tilbake til innboksen.
create function faktura.arkiver_innboks(_id uuid, _arkivert boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.innboks
     set arkivert = case when _arkivert then coalesce(arkivert, now()) end,
         lest = case when _arkivert then coalesce(lest, now()) else lest end,
         lest_av = case when _arkivert and lest is null then faktura.bruker_id() else lest_av end
   where id = _id;
  if not found then raise exception 'Fant ikke e-posten' using errcode = 'FA404'; end if;
end $$;

-- Svaret er sendt (API-et sender det gjennom Resend først). Det samme svaret igjen (samme id) er det
-- samme svaret: false.
create function faktura.lagre_innboks_svar(_id uuid, _epost_id uuid, _til text[], _kopi text[], _emne text, _tekst text,
                                           _resend_id text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if not exists (select 1 from faktura.innboks where id = _epost_id) then
    raise exception 'Fant ikke e-posten' using errcode = 'FA404';
  end if;
  insert into faktura.innboks_svar (id, epost_id, sendt_av, til, kopi, emne, tekst, resend_id)
  values (_id, _epost_id, faktura.bruker_id(), _til, coalesce(_kopi, '{}'), coalesce(_emne, ''), _tekst, nullif(btrim(_resend_id), ''))
  on conflict (id) do nothing;
  return found;
end $$;

revoke all on function faktura.admin_innboks(boolean), faktura.arkiver_innboks(uuid, boolean),
  faktura.lagre_innboks_svar(uuid, uuid, text[], text[], text, text, text) from public;
grant execute on function faktura.admin_innboks(boolean), faktura.arkiver_innboks(uuid, boolean),
  faktura.lagre_innboks_svar(uuid, uuid, text[], text[], text, text, text) to faktura_app;
