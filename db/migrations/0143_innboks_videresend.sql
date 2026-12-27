-- 0143_innboks_videresend.sql
-- Innboksen for plattformen (0132_innboks.sql, 0140_innboks_arkiv_svar.sql, server/src/innboks.ts):
-- plattformadministratoren kan videresende e-posten til en annen adresse, med sin egen tekst over.
--
-- Videresendingen sendes fra Admin Konsoll gjennom Resend som svarene, med e-posten (avsender, dato,
-- emne, mottakere og teksten) under teksten og vedleggene som er lagret og valgt. Den lagres i samme
-- tabell som svarene (type 'videresending'), med navnene på vedleggene som ble med, så
-- plattformadministratorene ser hva som er videresendt, til hvem, av hvem og når. Den slettes med
-- e-posten som svarene. Teksten kan være tom i en videresending (bare e-posten sendes videre), men
-- ikke i et svar.

alter table faktura.innboks_svar
  add column type text not null default 'svar' check (type in ('svar', 'videresending')),
  add column vedlegg text[] not null default '{}' check (cardinality(vedlegg) <= 50);
alter table faktura.innboks_svar drop constraint innboks_svar_tekst_check;
alter table faktura.innboks_svar add constraint innboks_svar_tekst_check
  check (length(tekst) <= 100000 and (type = 'videresending' or length(tekst) >= 1));

-- Videresendingen er sendt (API-et sender den gjennom Resend først). Den samme igjen (samme id) er den
-- samme videresendingen: false.
create function faktura.lagre_innboks_videresending(_id uuid, _epost_id uuid, _til text[], _kopi text[], _emne text,
                                                    _tekst text, _vedlegg text[], _resend_id text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  if not exists (select 1 from faktura.innboks where id = _epost_id) then
    raise exception 'Fant ikke e-posten' using errcode = 'FA404';
  end if;
  insert into faktura.innboks_svar (id, epost_id, sendt_av, type, til, kopi, emne, tekst, vedlegg, resend_id)
  values (_id, _epost_id, faktura.bruker_id(), 'videresending', _til, coalesce(_kopi, '{}'), coalesce(_emne, ''),
          coalesce(_tekst, ''), coalesce(_vedlegg, '{}'), nullif(btrim(_resend_id), ''))
  on conflict (id) do nothing;
  return found;
end $$;

revoke all on function faktura.lagre_innboks_videresending(uuid, uuid, text[], text[], text, text, text[], text) from public;
grant execute on function faktura.lagre_innboks_videresending(uuid, uuid, text[], text[], text, text, text[], text) to faktura_app;

-- Lista: «besvart» er bare svarene, og «videresendt» er videresendingene (ellers som i 0140).
create or replace function faktura.admin_innboks(_arkiv boolean default false) returns jsonb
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
               'besvart', exists (select 1 from faktura.innboks_svar s where s.epost_id = e.id and s.type = 'svar'),
               'videresendt', exists (select 1 from faktura.innboks_svar s where s.epost_id = e.id and s.type = 'videresending'),
               'vedlegg', (select count(*) from faktura.innboks_vedlegg v where v.epost_id = e.id and not v.innebygd),
               'hentet', e.innhold_hentet is not null,
               'hentefeil', e.hentefeil)
             order by e.mottatt desc, e.id)
      from (select * from faktura.innboks where (arkivert is not null) = _arkiv order by mottatt desc, id limit 300) e), '[]'::jsonb));
end $$;

-- E-posten: svarene og videresendingene står sammen (det eldste først), med typen og vedleggene som
-- ble med (ellers som i 0140).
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
                      'id', s.id, 'type', s.type, 'sendt', s.sendt, 'sendt_av', sb.navn, 'til', s.til, 'kopi', s.kopi,
                      'emne', s.emne, 'tekst', s.tekst, 'vedlegg', s.vedlegg)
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
