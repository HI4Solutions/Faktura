-- Organisasjonen lages når kontoen godkjennes. Den som registrerer seg som organisasjon, oppgir
-- organisasjonsnummeret ved «Opprett konto» (0126_registrering.sql), og plattformadministratoren går
-- god for det når kontoen godkjennes (0128_en_godkjenning.sql). Til nå måtte brukeren likevel lage
-- organisasjonen etterpå, med det samme nummeret (NyOrganisasjon.tsx). Nå lager API-et den for
-- brukeren i samme transaksjon som godkjenningen (kontoer.ts), med navnet og adressen fra
-- Enhetsregisteret, verifisert med en gang (metoden «kontogodkjenning»). Brukeren er eier, og
-- godtar bruksvilkårene og databehandleravtalen første gang appen åpnes (0122_avtaler.sql).
-- Skjemaet med nummeret fylt inn er der fortsatt når organisasjonen ikke kunne lages her.

-- Som i 0044: en ny organisasjon får funksjonene i modulene til den den lages for (opprettet_av),
-- ikke den som er innlogget. Det er den samme når brukeren lager organisasjonen selv
-- (opprett_organisasjon); her er den innloggede plattformadministratoren.
create or replace function faktura.organisasjon_funksjoner() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  _moduler text[] := faktura.bruker_modulliste(coalesce(new.opprettet_av, faktura.bruker_id()));
begin
  insert into faktura.org_funksjoner (org_id, kode, aktiv)
  select new.id, f.kode, f.standard and (cardinality(_moduler) = 0 or f.modul = any (_moduler))
    from faktura.funksjoner f
  on conflict do nothing;
  if cardinality(_moduler) > 0 and exists (select 1 from faktura.org_funksjoner where org_id = new.id and kode = 'ansatte' and aktiv) then
    insert into faktura.lonn_oppsett (org_id, aktiv) values (new.id, true) on conflict do nothing;
  end if;
  return null;
end $$;

-- Lager organisasjonen med organisasjonsnummeret plattformadministratoren gikk god for
-- (brukere.godkjent_orgnr), med brukeren som eier, og verifiserer den. Kalles av API-et rett etter
-- behandle_konto, i samme transaksjon. _enhet er oppslaget i Enhetsregisteret (navn, adresse,
-- postnr, poststed, mva_registrert og foretaksregisteret); uten det (registeret svarte ikke) brukes
-- navnet fra registreringen, og adressen legges inn senere. Gir organisasjonen (ny: laget nå), eller
-- grunnen til at ingen ble laget:
--   ikke_godkjent  kontoen er ikke godkjent med et organisasjonsnummer
--   finnes         nummeret er alt verifisert hos en annen organisasjon (navn er den);
--                  brukeren må inviteres av den
--   uten_navn      verken registeret eller registreringen har navnet
-- Har brukeren alt en organisasjon med nummeret (godkjent på nytt), er det den, uten ny.
create function faktura.opprett_godkjent_organisasjon(_bruker uuid, _enhet jsonb default null,
  out org_id uuid, out navn text, out orgnr text, out verifisering text, out ny boolean, out grunn text)
language plpgsql security definer set search_path = '' as $$
declare
  b faktura.brukere;
  o faktura.organisasjoner;
  _fra_registeret boolean;
  _navn text;
  _postnr text;
begin
  if not faktura.er_betrodd() then raise exception 'Ingen tilgang' using errcode = 'FA403'; end if;
  ny := false;
  select * into b from faktura.brukere where id = _bruker and status = 'godkjent';
  if b.godkjent_orgnr is null then
    grunn := 'ikke_godkjent';
    return;
  end if;
  orgnr := b.godkjent_orgnr;

  select a.* into o
    from faktura.organisasjoner a
    join faktura.medlemmer m on m.org_id = a.id and m.bruker_id = _bruker
   where a.orgnr = b.godkjent_orgnr and a.slettet_at is null
   order by a.opprettet
   limit 1;
  if o.id is null then
    select a.* into o
      from faktura.organisasjoner a
     where a.orgnr = b.godkjent_orgnr and a.verifisering = 'verifisert' and a.slettet_at is null;
    if o.id is not null then
      navn := o.navn;
      grunn := 'finnes';
      return;
    end if;

    _fra_registeret := _enhet is not null and _enhet ->> 'orgnr' = b.godkjent_orgnr;
    _navn := left(nullif(btrim(coalesce(case when _fra_registeret then _enhet ->> 'navn' end, b.oppgitt_orgnavn, '')), ''), 200);
    if _navn is null then
      grunn := 'uten_navn';
      return;
    end if;
    _postnr := case when _fra_registeret and _enhet ->> 'postnr' ~ '^\d{4}$' then _enhet ->> 'postnr' end;

    insert into faktura.organisasjoner (navn, orgnr, type, opprettet_av, adresse, postnr, poststed, mva_registrert, foretaksregisteret)
    values (_navn, b.godkjent_orgnr, 'foretak', _bruker,
            case when _fra_registeret then nullif(btrim(_enhet ->> 'adresse'), '') end,
            _postnr,
            case when _postnr is not null then nullif(btrim(_enhet ->> 'poststed'), '') end,
            _fra_registeret and coalesce((_enhet ->> 'mva_registrert')::boolean, false),
            _fra_registeret and coalesce((_enhet ->> 'foretaksregisteret')::boolean, false))
    returning * into o;
    insert into faktura.nummerserier (org_id) values (o.id);
    insert into faktura.medlemmer (org_id, bruker_id, rolle) values (o.id, _bruker, 'eier');
    ny := true;
  end if;

  perform faktura.verifiser_godkjent_orgnr(_bruker, o.id);
  select * into o from faktura.organisasjoner where id = o.id;
  org_id := o.id;
  navn := o.navn;
  verifisering := o.verifisering;
end $$;

revoke all on function faktura.opprett_godkjent_organisasjon(uuid, jsonb) from public;
grant execute on function faktura.opprett_godkjent_organisasjon(uuid, jsonb) to faktura_app;
