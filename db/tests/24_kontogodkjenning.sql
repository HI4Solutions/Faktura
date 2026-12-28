-- Kontogodkjenning (0043_kontogodkjenning.sql): nye brukere venter til plattformadministratoren
-- godkjenner dem, forespørselen meldes én gang (når navnet er skrevet inn), bare betrodde kall
-- godkjenner eller avviser, og den som tar imot en invitasjon til e-postadressen sin, godkjennes.
-- Invitasjonen er godkjenningen (0146_invitasjon_godkjenner.sql): mens den venter, meldes kontoen ikke
-- og står ikke blant dem som venter, og den inviterte tar imot uten lenken.

\set QUIET on
\set ON_ERROR_STOP on

create schema test;
grant usage on schema test to public;
create function test.er(_faktisk anycompatible, _forventet anycompatible, _hva text) returns void language plpgsql as $$
begin
  if _faktisk is distinct from _forventet then
    raise exception 'FEIL %: fikk %, forventet %', _hva, _faktisk, _forventet;
  end if;
end $$;
create function test.feiler(_sql text, _kode text) returns void language plpgsql as $$
begin
  begin
    execute _sql;
  exception when others then
    if sqlstate = _kode then return; end if;
    raise exception 'Forventet % men fikk % (%) fra: %', _kode, sqlstate, sqlerrm, _sql;
  end;
  raise exception 'Forventet feil % fra: %', _kode, _sql;
end $$;
grant execute on all functions in schema test to public;

\c :api
-- En ny bruker venter.
select id as u from faktura.registrer_bruker('uid-godkj-ny', 'ny-godkj@test.no') \gset
select set_config('app.bruker_id', :'u', false);
select test.er((select status from faktura.brukere where id = :'u'), 'venter', 'ny bruker venter');
-- Uten navn og moduler (0044) meldes den ikke; med begge én gang.
select faktura.velg_moduler(array['faktura']);
select test.er(faktura.meld_konto(), false, 'ikke meldt uten navn');
update faktura.brukere set navn = 'Nina Ny' where id = :'u';
select test.er(faktura.meld_konto(), true, 'meldt når navnet er skrevet inn');
select test.er(faktura.meld_konto(), false, 'bare én gang');
-- Den kan ikke godkjenne seg selv.
select test.feiler($$update faktura.brukere set status = 'godkjent' where id = faktura.bruker_id()$$, '42501');
select test.feiler($$select faktura.behandle_konto(faktura.bruker_id(), true)$$, 'FA403');
select test.feiler($$select * from faktura.admin_kontoer_venter()$$, 'FA403');

-- Plattformadministratoren ser den og godkjenner.
select set_config('app.betrodd', 'on', false);
select test.er((select count(*) from faktura.admin_kontoer_venter() where id = :'u'), 1::bigint, 'står blant dem som venter');
select test.er((select status from faktura.admin_brukere() where id = :'u'), 'venter', 'med status i brukerlista');
select test.er((faktura.behandle_konto(:'u', true)).status, 'godkjent', 'godkjent');
select test.er((select count(*) from faktura.admin_kontoer_venter() where id = :'u'), 0::bigint, 'venter ikke lenger');
select test.er((select behandlet_at is not null from faktura.brukere where id = :'u'), true, 'med tidspunkt');
-- En annen avvises med grunn.
select id as u2 from faktura.registrer_bruker('uid-godkj-avvist', 'avvist-godkj@test.no') \gset
select test.er((faktura.behandle_konto(:'u2', false, '  Ukjent person  ')).avvist_grunn, 'Ukjent person', 'avvist med grunn');
select test.feiler($$select faktura.behandle_konto(gen_random_uuid(), true)$$, 'FA404');
select set_config('app.betrodd', '', false);

-- Den som tar imot en invitasjon til e-postadressen sin, godkjennes.
select id as eier from faktura.registrer_bruker('uid-godkj-eier', 'eier-godkj@test.no') \gset
select set_config('app.bruker_id', :'eier', false);
select id as org from faktura.opprett_organisasjon('Godkjenning AS', '917654123') \gset
select faktura.inviter_medlem(:'org', 'invitert-godkj@test.no', 'fakturerer') as token \gset
select faktura.inviter_medlem(:'org', 'avvist-godkj@test.no', 'les') as token2 \gset
select id as u3 from faktura.registrer_bruker('uid-godkj-invitert', 'invitert-godkj@test.no') \gset
select set_config('app.bruker_id', :'u3', false);
select test.er((select status from faktura.brukere where id = :'u3'), 'venter', 'den inviterte venter først');
select faktura.aksepter_invitasjon(:'token');
select test.er((select status from faktura.brukere where id = :'u3'), 'godkjent', 'godkjent av invitasjonen');
-- En avvist konto blir ikke godkjent av en invitasjon.
select set_config('app.bruker_id', :'u2', false);
select test.feiler($$select faktura.aksepter_invitasjon('$$ || :'token2' || $$')$$, 'FA403');
select test.er((select status from faktura.brukere where id = :'u2'), 'avvist', 'den avviste er fortsatt avvist');

-- Invitasjonen er godkjenningen (0146_invitasjon_godkjenner.sql). Kari lager kontoen etter at hun er
-- invitert, før hun har tatt imot: hun meldes ikke til plattformadministratorene og står ikke blant
-- dem som venter.
select set_config('app.bruker_id', :'eier', false);
select faktura.inviter_medlem(:'org', ' Kari-Invitert@test.no ', 'regnskap') as t4 \gset
select id as u4 from faktura.registrer_bruker('uid-godkj-kari', 'kari-invitert@test.no', 'Kari Nordmann', false) \gset
select set_config('app.bruker_id', :'u4', false);
select faktura.velg_moduler(array['faktura']);
select test.er(faktura.meld_konto(), false, 'invitert: ikke meldt');
select set_config('app.betrodd', 'on', false);
select test.er((select count(*) from faktura.admin_kontoer_venter() where id = :'u4'), 0::bigint, 'invitert: ikke blant dem som venter');
select test.er((select status from faktura.admin_brukere() where id = :'u4'), 'venter', 'men i brukerlista');
select set_config('app.betrodd', '', false);
-- Uten bekreftet adresse ser hun ingen invitasjoner og kan ikke ta imot noen.
select test.er(faktura.mine_invitasjoner(), '[]'::jsonb, 'ubekreftet: ingen invitasjoner');
\c :migrator
select id as i4 from faktura.invitasjoner where epost = 'kari-invitert@test.no' \gset
select id as i2 from faktura.invitasjoner where epost = 'avvist-godkj@test.no' \gset
\c :api
select set_config('app.bruker_id', :'u4', false);
select test.feiler(format('select faktura.aksepter_min_invitasjon(%L)', :'i4'), 'FA403');
-- Bekreftet: invitasjonen, med organisasjonen, rollen og hvem som inviterte (uten navn: adressen).
select faktura.registrer_bruker('uid-godkj-kari', 'kari-invitert@test.no', null, true);
select faktura.mine_invitasjoner() as inv \gset
select test.er(jsonb_array_length(:'inv'::jsonb), 1, 'én invitasjon');
select test.er((:'inv'::jsonb)->0->>'id', :'i4', 'invitasjonen');
select test.er((:'inv'::jsonb)->0->>'org', 'Godkjenning AS', 'organisasjonen');
select test.er((:'inv'::jsonb)->0->>'rolle', 'regnskap', 'rollen');
select test.er((:'inv'::jsonb)->0->>'tilgangsrolle', null, 'ingen egen rolle');
select test.er((:'inv'::jsonb)->0->>'invitert_av', 'eier-godkj@test.no', 'invitert av');
select test.er(faktura.meld_konto(), false, 'bekreftet og invitert: fortsatt ikke meldt');
-- To invitasjoner fra samme organisasjon: den nyeste vises.
select set_config('app.bruker_id', :'eier', false);
select faktura.inviter_medlem(:'org', 'kari-invitert@test.no', 'les') as t5 \gset
select set_config('app.bruker_id', :'u4', false);
select test.er(jsonb_array_length(faktura.mine_invitasjoner()), 1, 'én per organisasjon');
select test.er(faktura.mine_invitasjoner()->0->>'rolle', 'les', 'den nyeste');
-- En annen bekreftet bruker ser den ikke og kan ikke ta imot den.
select id as u5 from faktura.registrer_bruker('uid-godkj-annen', 'annen-godkj@test.no', 'Ola Annen', true) \gset
select set_config('app.bruker_id', :'u5', false);
select test.er(faktura.mine_invitasjoner(), '[]'::jsonb, 'en annen adresse: ingen invitasjoner');
select test.feiler(format('select faktura.aksepter_min_invitasjon(%L)', :'i4'), 'FA404');
-- En avvist konto blir ikke godkjent av en invitasjon her heller.
select faktura.registrer_bruker('uid-godkj-avvist', 'avvist-godkj@test.no', null, true);
select set_config('app.bruker_id', :'u2', false);
select test.feiler(format('select faktura.aksepter_min_invitasjon(%L)', :'i2'), 'FA403');
-- Kari tar imot uten lenken: medlem med rollen, og godkjent.
select set_config('app.bruker_id', :'u4', false);
select test.er(faktura.aksepter_min_invitasjon(:'i4'), :'org'::uuid, 'tatt imot uten lenken');
select test.er((select status from faktura.brukere where id = :'u4'), 'godkjent', 'godkjent av invitasjonen');
select test.er(faktura.mine_invitasjoner(), '[]'::jsonb, 'med i organisasjonen: ingen invitasjoner');
-- Tatt imot igjen (i en annen fane, med id-en eller lenken): organisasjonen, og ingenting endres.
select test.er(faktura.aksepter_min_invitasjon(:'i4'), :'org'::uuid, 'tatt imot igjen med id-en');
select test.er(faktura.aksepter_invitasjon(:'t4'), :'org'::uuid, 'tatt imot igjen med lenken');
select test.feiler(format('select faktura.aksepter_min_invitasjon(%L)', gen_random_uuid()), 'FA404');
-- Utløper invitasjonen før den er tatt imot, er kontoen som andre nye kontoer: den meldes og venter.
select set_config('app.bruker_id', :'eier', false);
select faktura.inviter_medlem(:'org', 'utlopt-godkj@test.no', 'les') as t6 \gset
select id as u6 from faktura.registrer_bruker('uid-godkj-utlopt', 'utlopt-godkj@test.no', 'Per Utløpt', true) \gset
select set_config('app.bruker_id', :'u6', false);
select faktura.velg_moduler(array['faktura']);
select test.er(faktura.meld_konto(), false, 'invitert: ikke meldt ennå');
\c :migrator
update faktura.invitasjoner set utloper = now() - interval '1 minute' where epost = 'utlopt-godkj@test.no';
\c :api
select set_config('app.bruker_id', :'u6', false);
select test.er(faktura.mine_invitasjoner(), '[]'::jsonb, 'utløpt: ingen invitasjoner');
select test.feiler(format('select faktura.aksepter_invitasjon(%L)', :'t6'), 'FA404');
select test.er(faktura.meld_konto(), true, 'utløpt: meldt');
select set_config('app.betrodd', 'on', false);
select test.er((select count(*) from faktura.admin_kontoer_venter() where id = :'u6'), 1::bigint, 'utløpt: blant dem som venter');
select set_config('app.betrodd', '', false);

\c :migrator
select test.er((select rolle from faktura.medlemmer where org_id = :'org' and bruker_id = :'u4'), 'regnskap', 'rollen fra invitasjonen');
select test.er((select akseptert_av from faktura.invitasjoner where id = :'i4'), :'u4'::uuid, 'invitasjonen er tatt imot');
select test.er((select akseptert_at from faktura.invitasjoner where token_hash = sha256(convert_to(:'t5', 'UTF8'))), null::timestamptz,
  'den andre invitasjonen står');
-- Tatt ut av organisasjonen etterpå: invitasjonen gjelder ikke lenger.
delete from faktura.medlemmer where org_id = :'org' and bruker_id = :'u4';
\c :api
select set_config('app.bruker_id', :'u4', false);
select test.feiler(format('select faktura.aksepter_min_invitasjon(%L)', :'i4'), 'FA404');
select test.feiler(format('select faktura.aksepter_invitasjon(%L)', :'t4'), 'FA404');
\c :migrator
drop schema test cascade;
\echo '  ok'
