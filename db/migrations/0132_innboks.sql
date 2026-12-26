-- 0132_innboks.sql
-- Innboksen for plattformen (server/src/innboks.ts, docs/domene.md «E-post til domenet»): e-post
-- til adminkonsoll.no (post@adminkonsoll.no) tas imot av Resend, som sier fra med hendelsen
-- email.received. Webhooken lagrer det Resend melder (avsender, mottakere, emne), og workeren
-- varsler plattformadministratorene og henter innholdet og vedleggene fra Resend. De leser
-- e-posten under Plattform → Innboks.
--
-- Henvendelsene tas vare på i inntil 12 måneder (personvernerklæringen, «Svare på henvendelser»):
-- den daglige jobben sletter e-post som kom for mer enn 12 måneder siden. Tabellene er stengt:
-- alt går gjennom funksjonene under, for webhooken i API-et, workeren og plattformadministratorene
-- (er_betrodd).

create table faktura.innboks (
  id uuid primary key default gen_random_uuid(),
  resend_id text not null unique,       -- e-posten i Resend
  mottatt timestamptz not null,
  fra text not null,
  til text[] not null default '{}',
  kopi text[] not null default '{}',
  svar_til text[] not null default '{}',
  emne text not null default '',
  meldings_id text,                     -- Message-ID fra avsenderen
  tekst text check (tekst is null or length(tekst) <= 1048576),
  html text check (html is null or length(html) <= 8388608),
  innhold_hentet timestamptz,           -- når teksten, html-en og vedleggene ble hentet fra Resend
  hentefeil text,                       -- hvorfor innholdet ikke kunne hentes
  varslet timestamptz,                  -- plattformadministratorene er varslet (bare én gang)
  lest timestamptz,
  lest_av uuid references faktura.brukere (id) on delete set null,
  opprettet timestamptz not null default now()
);
create index innboks_mottatt_idx on faktura.innboks (mottatt desc);

create table faktura.innboks_vedlegg (
  id uuid primary key default gen_random_uuid(),
  epost_id uuid not null references faktura.innboks (id) on delete cascade,
  resend_id text not null,              -- vedlegget i Resend
  filnavn text,
  type text not null default 'application/octet-stream',
  storrelse bigint not null default 0,
  innebygd boolean not null default false, -- bilde i selve e-posten (det står alt i html-en)
  data bytea check (data is null or octet_length(data) <= 10485760), -- null: ikke lagret (for stort)
  unique (epost_id, resend_id)
);

alter table faktura.innboks enable row level security;
alter table faktura.innboks_vedlegg enable row level security;
revoke all on faktura.innboks, faktura.innboks_vedlegg from public, faktura_app, faktura_system;

-- ---------------------------------------------------------------------------
-- Webhooken (API-et, etter at signaturen fra Resend er sjekket)
-- ---------------------------------------------------------------------------

-- E-posten slik Resend meldte den (hendelsen email.received). Kommer den samme e-posten igjen
-- (Resend sender hendelsen på nytt når den ikke fikk svar), er det den samme raden. «hentet»: om
-- workeren alt har hentet innholdet (eller gitt opp); ellers legger webhooken hentingen i køen igjen.
create function faktura.motta_innboks_epost(_resend_id text, _mottatt timestamptz, _fra text, _til text[], _kopi text[],
                                            _emne text, _meldings_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  _id uuid;
  _ny boolean := true;
begin
  if coalesce(btrim(_resend_id), '') = '' then raise exception 'E-posten mangler id' using errcode = 'FA400'; end if;
  insert into faktura.innboks (resend_id, mottatt, fra, til, kopi, emne, meldings_id)
  values (_resend_id, coalesce(_mottatt, now()), coalesce(nullif(btrim(_fra), ''), '(ukjent avsender)'),
          coalesce(_til, '{}'), coalesce(_kopi, '{}'), coalesce(_emne, ''), nullif(btrim(_meldings_id), ''))
  on conflict (resend_id) do nothing
  returning id into _id;
  if _id is null then
    _ny := false;
    select i.id into _id from faktura.innboks i where i.resend_id = _resend_id;
  end if;
  return jsonb_build_object('id', _id, 'ny', _ny,
    'hentet', (select i.innhold_hentet is not null or i.hentefeil is not null from faktura.innboks i where i.id = _id));
end $$;

-- ---------------------------------------------------------------------------
-- Workeren
-- ---------------------------------------------------------------------------

-- E-posten som skal hentes fra Resend (null: slettet i mellomtiden). «varsle» er sann bare første
-- gang, så plattformadministratorene ikke varsles to ganger når hentingen prøves igjen.
create function faktura.ta_innboks_til_henting(_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  _r record;
begin
  select i.resend_id, i.fra, i.emne, i.varslet is null as varsle into _r from faktura.innboks i where i.id = _id for update;
  if not found then return null; end if;
  if _r.varsle then update faktura.innboks set varslet = now() where id = _id; end if;
  return jsonb_build_object('resend_id', _r.resend_id, 'fra', _r.fra, 'emne', _r.emne, 'varsle', _r.varsle);
end $$;

-- Innholdet fra Resend, eller hvorfor det ikke kunne hentes (_feil).
create function faktura.lagre_innboks_innhold(_id uuid, _tekst text, _html text, _kopi text[], _svar_til text[], _feil text)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  update faktura.innboks i
     set tekst = case when _feil is null then _tekst else i.tekst end,
         html = case when _feil is null then _html else i.html end,
         kopi = case when coalesce(cardinality(_kopi), 0) > 0 then _kopi else i.kopi end,
         svar_til = coalesce(_svar_til, i.svar_til),
         innhold_hentet = case when _feil is null then now() else i.innhold_hentet end,
         hentefeil = _feil
   where i.id = _id;
end $$;

create function faktura.lagre_innboks_vedlegg(_epost_id uuid, _resend_id text, _filnavn text, _type text, _storrelse bigint,
                                              _innebygd boolean, _data bytea) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into faktura.innboks_vedlegg (epost_id, resend_id, filnavn, type, storrelse, innebygd, data)
  values (_epost_id, _resend_id, nullif(btrim(_filnavn), ''), coalesce(nullif(btrim(_type), ''), 'application/octet-stream'),
          greatest(coalesce(_storrelse, 0), 0), coalesce(_innebygd, false), _data)
  on conflict (epost_id, resend_id) do update
     set filnavn = excluded.filnavn, type = excluded.type, storrelse = excluded.storrelse,
         innebygd = excluded.innebygd, data = coalesce(excluded.data, faktura.innboks_vedlegg.data);
end $$;

-- Brukerne med disse adressene, bekreftet (plattformadministratorene i ADMIN_EPOSTER), for varslene.
create function faktura.brukere_med_epost(_eposter text[]) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select b.id from faktura.brukere b
   where b.epost_bekreftet and lower(b.epost) = any (select lower(btrim(e)) from unnest(_eposter) e);
$$;

-- Den daglige jobben: e-post som kom for mer enn 12 måneder siden, slettes (med vedleggene).
create function faktura.slett_gammel_innboks() returns int
language plpgsql security definer set search_path = '' as $$
declare
  _antall int;
begin
  delete from faktura.innboks where mottatt < now() - interval '12 months';
  get diagnostics _antall = row_count;
  return _antall;
end $$;

-- ---------------------------------------------------------------------------
-- Plattformadministratoren (betrodd)
-- ---------------------------------------------------------------------------

create function faktura.innboks_uleste() returns int
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return (select count(*) from faktura.innboks where lest is null)::int;
end $$;

-- Lista: de nyeste 300 e-postene, med et utdrag av teksten.
create function faktura.admin_innboks() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return jsonb_build_object(
    'totalt', (select count(*) from faktura.innboks),
    'uleste', (select count(*) from faktura.innboks where lest is null),
    'eposter', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', e.id, 'mottatt', e.mottatt, 'fra', e.fra, 'til', e.til, 'emne', e.emne,
               'utdrag', left(btrim(regexp_replace(coalesce(e.tekst, ''), '\s+', ' ', 'g')), 160),
               'lest', e.lest is not null,
               'vedlegg', (select count(*) from faktura.innboks_vedlegg v where v.epost_id = e.id and not v.innebygd),
               'hentet', e.innhold_hentet is not null,
               'hentefeil', e.hentefeil)
             order by e.mottatt desc, e.id)
      from (select * from faktura.innboks order by mottatt desc, id limit 300) e), '[]'::jsonb));
end $$;

create function faktura.admin_innboks_epost(_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _svar jsonb;
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  select jsonb_build_object(
           'id', e.id, 'mottatt', e.mottatt, 'fra', e.fra, 'til', e.til, 'kopi', e.kopi, 'svar_til', e.svar_til,
           'emne', e.emne, 'meldings_id', e.meldings_id, 'tekst', e.tekst, 'html', e.html,
           'hentet', e.innhold_hentet, 'hentefeil', e.hentefeil,
           'lest', e.lest, 'lest_av', b.navn,
           'vedlegg', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'id', v.id, 'filnavn', v.filnavn, 'type', v.type, 'storrelse', v.storrelse,
                      'innebygd', v.innebygd, 'lagret', v.data is not null)
                    order by v.innebygd, v.filnavn, v.id)
             from faktura.innboks_vedlegg v where v.epost_id = e.id), '[]'::jsonb))
    into _svar
    from faktura.innboks e
    left join faktura.brukere b on b.id = e.lest_av
   where e.id = _id;
  if _svar is null then raise exception 'Fant ikke e-posten' using errcode = 'FA404'; end if;
  return _svar;
end $$;

create function faktura.admin_innboks_vedlegg(_epost_id uuid, _id uuid)
returns table (filnavn text, type text, data bytea)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  return query
    select v.filnavn, v.type, v.data from faktura.innboks_vedlegg v
     where v.epost_id = _epost_id and v.id = _id and v.data is not null;
  if not found then raise exception 'Fant ikke vedlegget' using errcode = 'FA404'; end if;
end $$;

create function faktura.marker_innboks(_id uuid, _lest boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.innboks
     set lest = case when _lest then coalesce(lest, now()) end,
         lest_av = case when _lest then coalesce(lest_av, faktura.bruker_id()) end
   where id = _id;
  if not found then raise exception 'Fant ikke e-posten' using errcode = 'FA404'; end if;
end $$;

-- «Hent på nytt»: API-et legger hentingen i køen igjen (feilen fra forrige forsøk er glemt).
create function faktura.bestill_innboks_henting(_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  update faktura.innboks set hentefeil = null where id = _id;
  if not found then raise exception 'Fant ikke e-posten' using errcode = 'FA404'; end if;
end $$;

create function faktura.slett_innboks(_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  delete from faktura.innboks where id = _id;
  if not found then raise exception 'Fant ikke e-posten' using errcode = 'FA404'; end if;
end $$;

revoke all on function faktura.motta_innboks_epost(text, timestamptz, text, text[], text[], text, text),
  faktura.ta_innboks_til_henting(uuid), faktura.lagre_innboks_innhold(uuid, text, text, text[], text[], text),
  faktura.lagre_innboks_vedlegg(uuid, text, text, text, bigint, boolean, bytea),
  faktura.brukere_med_epost(text[]), faktura.slett_gammel_innboks(),
  faktura.innboks_uleste(), faktura.admin_innboks(), faktura.admin_innboks_epost(uuid),
  faktura.admin_innboks_vedlegg(uuid, uuid), faktura.marker_innboks(uuid, boolean),
  faktura.bestill_innboks_henting(uuid), faktura.slett_innboks(uuid) from public;
-- Webhooken kjører i API-et (som oppdater_epoststatus).
grant execute on function faktura.motta_innboks_epost(text, timestamptz, text, text[], text[], text, text) to faktura_app;
grant execute on function faktura.innboks_uleste(), faktura.admin_innboks(), faktura.admin_innboks_epost(uuid),
  faktura.admin_innboks_vedlegg(uuid, uuid), faktura.marker_innboks(uuid, boolean),
  faktura.bestill_innboks_henting(uuid), faktura.slett_innboks(uuid) to faktura_app;
grant execute on function faktura.ta_innboks_til_henting(uuid), faktura.lagre_innboks_innhold(uuid, text, text, text[], text[], text),
  faktura.lagre_innboks_vedlegg(uuid, text, text, text, bigint, boolean, bytea),
  faktura.brukere_med_epost(text[]), faktura.slett_gammel_innboks() to faktura_system;
