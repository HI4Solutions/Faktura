-- Innboksen for plattformen (0132_innboks.sql, 0140_innboks_arkiv_svar.sql, 0142_innboks_flere.sql,
-- 0143_innboks_videresend.sql): webhooken i API-et lagrer e-posten Resend melder, workeren varsler én
-- gang og lagrer innholdet og vedleggene, og plattformadministratoren (betrodd) leser, merker,
-- arkiverer, svarer, videresender og sletter, én og én eller flere på én gang. DMARC-rapportene som
-- kommer i innboksen (0147_dmarc_rapporter.sql), lagrer workeren for seg, og plattformadministratoren
-- ser dem under Drift. Tabellene er stengt; alt går gjennom funksjonene.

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
select id as u from faktura.registrer_bruker('uid-innboks-admin', 'Admin-Innboks@test.no', 'Innboks Admin', true) \gset
select id as ubekreftet from faktura.registrer_bruker('uid-innboks-ubekreftet', 'ubekreftet-innboks@test.no', null, false) \gset

-- Webhooken (API-et): e-posten lagres, og den samme e-posten igjen gir den samme raden.
select faktura.motta_innboks_epost('re_innboks_1', now() - interval '1 hour', 'Kari Kunde <kari@example.com>',
  array['post@adminkonsoll.no'], null, 'Spørsmål om faktura', '<abc@example.com>') as r \gset
select (:'r'::jsonb)->>'id' as e1 \gset
select test.er((:'r'::jsonb)->>'ny', 'true', 'ny e-post');
select test.er((:'r'::jsonb)->>'hentet', 'false', 'ikke hentet ennå');
select test.er(faktura.motta_innboks_epost('re_innboks_1', now(), 'x', null, null, 'annet', null)->>'id', :'e1', 'den samme raden');
select test.er(faktura.motta_innboks_epost('re_innboks_1', now(), 'x', null, null, 'annet', null)->>'ny', 'false', 'ikke ny');
select test.feiler($$select faktura.motta_innboks_epost(' ', now(), 'x', null, null, null, null)$$, 'FA400');
select faktura.motta_innboks_epost('re_innboks_2', now() - interval '13 months', '', null, null, null, null)->>'id' as gammel \gset

-- API-et kommer ikke til tabellene eller workerens funksjoner.
select test.feiler($$select * from faktura.innboks$$, '42501');
select test.feiler($$select * from faktura.innboks_vedlegg$$, '42501');
select test.feiler($$select * from faktura.innboks_svar$$, '42501');
select test.feiler(format('select faktura.ta_innboks_til_henting(%L)', :'e1'), '42501');
select test.feiler(format('select faktura.lagre_innboks_innhold(%L, null, null, null, null, null)', :'e1'), '42501');
select test.feiler($$select faktura.brukere_med_epost(array['admin-innboks@test.no'])$$, '42501');
select test.feiler($$select faktura.slett_gammel_innboks()$$, '42501');

-- Uten «betrodd» (plattformadministratoren, sjekket av API-et): ingen tilgang.
select set_config('app.bruker_id', :'u', false);
select test.feiler($$select faktura.admin_innboks()$$, 'FA403');
select test.feiler($$select faktura.innboks_uleste()$$, 'FA403');
select test.feiler(format('select faktura.admin_innboks_epost(%L)', :'e1'), 'FA403');
select test.feiler(format('select faktura.marker_innboks(%L, true)', :'e1'), 'FA403');
select test.feiler(format('select faktura.slett_innboks(%L)', :'e1'), 'FA403');
select test.feiler(format('select faktura.bestill_innboks_henting(%L)', :'e1'), 'FA403');
select test.feiler($$select faktura.admin_innboks(true)$$, 'FA403');
select test.feiler(format('select faktura.arkiver_innboks(%L, true)', :'e1'), 'FA403');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, array['x@example.com'], null, 'Re', 'x', null)$$, :'e1'), 'FA403');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', '', null, null)$$, :'e1'), 'FA403');
select test.feiler(format($$select faktura.behandle_innboks(array[%L]::uuid[], 'slett')$$, :'e1'), 'FA403');

-- Workeren: varsler bare første gang, og lagrer innholdet og vedleggene.
\c :worker
select test.er(faktura.ta_innboks_til_henting(:'e1')->>'varsle', 'true', 'første gang: varsle');
select test.er(faktura.ta_innboks_til_henting(:'e1')->>'varsle', 'false', 'så ikke igjen');
select test.er(faktura.ta_innboks_til_henting(:'e1')->>'resend_id', 're_innboks_1', 'id-en i Resend');
select test.er(faktura.ta_innboks_til_henting(gen_random_uuid()), null::jsonb, 'slettet: ingenting å hente');
-- Bare bekreftede adresser, uansett store og små bokstaver.
select test.er((select array_agg(x) from faktura.brukere_med_epost(array['ADMIN-innboks@test.no ', 'ubekreftet-innboks@test.no', 'ingen@test.no']) x),
  array[:'u'::uuid], 'plattformadministratorene');
select test.er((select count(*) from faktura.brukere_med_epost('{}')), 0::bigint, 'ingen adresser: ingen');
-- En feil først (innholdet står), så innholdet.
select faktura.lagre_innboks_innhold(:'e1', 'ignoreres', null, null, null, 'Resend-nøkkelen kan bare sende');
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er(faktura.admin_innboks_epost(:'e1')->>'hentefeil', 'Resend-nøkkelen kan bare sende', 'feilen');
select test.er(faktura.admin_innboks_epost(:'e1')->>'tekst', null, 'ingen tekst ved feil');
select test.er(faktura.motta_innboks_epost('re_innboks_1', now(), 'x', null, null, null, null)->>'hentet', 'true', 'gitt opp: ikke i køen igjen');
\c :worker
select faktura.lagre_innboks_innhold(:'e1', E'Hei!\n\nKan dere   sende fakturaen på nytt?', '<p>Hei!</p>',
  array['kopi@example.com'], array['svar@example.com'], null);
select faktura.lagre_innboks_vedlegg(:'e1', 'att_1', 'faktura.pdf', 'application/pdf', 4, false, '\x25504446');
select faktura.lagre_innboks_vedlegg(:'e1', 'att_2', 'logo.png', 'image/png', 3, true, null);
select faktura.lagre_innboks_vedlegg(:'e1', 'att_3', 'stor.zip', '', 20000000, false, null);
-- Den samme igjen uten data: dataene som er lagret, står.
select faktura.lagre_innboks_vedlegg(:'e1', 'att_1', 'faktura.pdf', 'application/pdf', 4, false, null);
select test.feiler(format($$select faktura.lagre_innboks_vedlegg(%L, 'att_4', 'x', 'x', 1, false, decode(repeat('00', 10485761), 'hex'))$$, :'e1'), '23514');

-- Plattformadministratoren.
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er((faktura.admin_innboks()->>'totalt')::int, 2, 'to e-poster');
select test.er(faktura.innboks_uleste(), 2, 'to uleste');
select test.er(faktura.admin_innboks()->'eposter'->0->>'id', :'e1', 'den nyeste først');
select test.er(faktura.admin_innboks()->'eposter'->0->>'utdrag', 'Hei! Kan dere sende fakturaen på nytt?', 'utdraget');
select test.er((faktura.admin_innboks()->'eposter'->0->>'vedlegg')::int, 2, 'vedleggene (ikke bildet i e-posten)');
select test.er(faktura.admin_innboks()->'eposter'->1->>'fra', '(ukjent avsender)', 'uten avsender');
select faktura.admin_innboks_epost(:'e1') as e \gset
select test.er((:'e'::jsonb)->>'html', '<p>Hei!</p>', 'html-en');
select test.er((:'e'::jsonb)->>'hentefeil', null, 'feilen er borte');
select test.er((:'e'::jsonb)->'kopi', '["kopi@example.com"]'::jsonb, 'kopi');
select test.er((:'e'::jsonb)->'svar_til', '["svar@example.com"]'::jsonb, 'svar til');
select test.er(jsonb_array_length((:'e'::jsonb)->'vedlegg'), 3, 'tre vedlegg');
select test.er((:'e'::jsonb)->'vedlegg'->0->>'filnavn', 'faktura.pdf', 'vedleggene først, så bildene');
select test.er((:'e'::jsonb)->'vedlegg'->1->>'type', 'application/octet-stream', 'ukjent type');
select test.er((:'e'::jsonb)->'vedlegg'->1->>'lagret', 'false', 'for stort til å lagres');
select (:'e'::jsonb)->'vedlegg'->0->>'id' as v1 \gset
select (:'e'::jsonb)->'vedlegg'->1->>'id' as v3 \gset
select test.er((select data from faktura.admin_innboks_vedlegg(:'e1', :'v1')), '\x25504446'::bytea, 'vedlegget');
select test.feiler(format('select * from faktura.admin_innboks_vedlegg(%L, %L)', :'e1', :'v3'), 'FA404');
select test.feiler(format('select * from faktura.admin_innboks_vedlegg(%L, %L)', :'gammel', :'v1'), 'FA404');

-- Lest, ulest og lest igjen: den første som leste, står.
select faktura.marker_innboks(:'e1', true);
select test.er(faktura.innboks_uleste(), 1, 'én ulest');
select test.er(faktura.admin_innboks_epost(:'e1')->>'lest_av', 'Innboks Admin', 'lest av');
select faktura.marker_innboks(:'e1', false);
select test.er(faktura.admin_innboks_epost(:'e1')->>'lest', null, 'ulest igjen');
select test.er(faktura.admin_innboks_epost(:'e1')->>'lest_av', null, 'ingen har lest');
select faktura.marker_innboks(:'e1', true);
select test.feiler(format('select faktura.marker_innboks(%L, true)', gen_random_uuid()), 'FA404');
select faktura.bestill_innboks_henting(:'e1');

-- Arkivert: ute av innboksen og tallet i menyen, og lest; ligger under «Arkiv». Så tilbake igjen.
select test.er(faktura.innboks_uleste(), 1, 'én ulest før arkiveringen');
select faktura.arkiver_innboks(:'gammel', true);
select test.er(faktura.innboks_uleste(), 0, 'arkivert: ikke i tallet i menyen');
select test.er((faktura.admin_innboks()->>'totalt')::int, 1, 'én i innboksen');
select test.er(faktura.admin_innboks()->'eposter'->0->>'id', :'e1', 'den arkiverte er ikke i innboksen');
select test.er(jsonb_array_length(faktura.admin_innboks()->'eposter'), 1, 'bare den ene');
select test.er(faktura.admin_innboks()->'antall', '{"innboks": 1, "uleste": 0, "arkiv": 1}'::jsonb, 'tallene for fanene');
select test.er((faktura.admin_innboks(true)->>'totalt')::int, 1, 'én i arkivet');
select test.er(faktura.admin_innboks(true)->'eposter'->0->>'id', :'gammel', 'den arkiverte');
select test.er(faktura.admin_innboks(true)->'eposter'->0->>'arkivert', 'true', 'merket arkivert');
select test.er(faktura.admin_innboks_epost(:'gammel')->>'lest_av', 'Innboks Admin', 'arkivert er lest');
select test.er(faktura.admin_innboks_epost(:'gammel')->>'arkivert' is not null, true, 'når den ble arkivert');
-- Ulest i arkivet telles ikke i menyen, men står som ulest der.
select faktura.marker_innboks(:'gammel', false);
select test.er(faktura.innboks_uleste(), 0, 'ulest i arkivet telles ikke');
select test.er((faktura.admin_innboks(true)->>'uleste')::int, 1, 'ulest i arkivet');
select faktura.arkiver_innboks(:'gammel', false);
select test.er(faktura.innboks_uleste(), 1, 'tilbake i innboksen: ulest');
select test.er(faktura.admin_innboks_epost(:'gammel')->>'arkivert', null, 'ikke arkivert');
select test.er((faktura.admin_innboks()->>'totalt')::int, 2, 'to i innboksen igjen');
select test.er((faktura.admin_innboks(true)->>'totalt')::int, 0, 'arkivet er tomt');
select test.feiler(format('select faktura.arkiver_innboks(%L, true)', gen_random_uuid()), 'FA404');

-- Svaret (sendt gjennom Resend av API-et): lagres én gang, og står på e-posten og i lista.
select gen_random_uuid() as s1 \gset
select test.er(faktura.lagre_innboks_svar(:'s1', :'e1', array['svar@example.com'], null, 'Re: Spørsmål om faktura',
  'Hei! Den kommer i dag.', 're_svar_1'), true, 'svaret er lagret');
select test.er(faktura.lagre_innboks_svar(:'s1', :'e1', array['svar@example.com'], null, 'Re: Spørsmål om faktura',
  'Hei! Den kommer i dag.', 're_svar_1'), false, 'det samme svaret igjen');
select faktura.admin_innboks_epost(:'e1')->'svar' as svar \gset
select test.er(jsonb_array_length(:'svar'::jsonb), 1, 'ett svar');
select test.er((:'svar'::jsonb)->0->>'id', :'s1', 'svaret');
select test.er((:'svar'::jsonb)->0->>'sendt_av', 'Innboks Admin', 'sendt av');
select test.er((:'svar'::jsonb)->0->'til', '["svar@example.com"]'::jsonb, 'til');
select test.er((:'svar'::jsonb)->0->'kopi', '[]'::jsonb, 'uten kopi');
select test.er((:'svar'::jsonb)->0->>'tekst', 'Hei! Den kommer i dag.', 'teksten');
select test.er(faktura.admin_innboks()->'eposter'->0->>'besvart', 'true', 'besvart i lista');
select test.er(faktura.admin_innboks()->'eposter'->1->>'besvart', 'false', 'den andre er ikke besvart');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, array['x@example.com'], null, 'Re', 'x', null)$$, gen_random_uuid()), 'FA404');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, '{}', null, 'Re', 'x', null)$$, :'e1'), '23514');
select test.feiler(format($$select faktura.lagre_innboks_svar(gen_random_uuid(), %L, array['x@example.com'], null, 'Re', '', null)$$, :'e1'), '23514');

-- Videresendingen (sendt gjennom Resend av API-et): lagres én gang, sammen med svarene, med
-- vedleggene som ble med. Teksten kan være tom (bare e-posten sendes videre).
select gen_random_uuid() as v1 \gset
select test.er(faktura.lagre_innboks_videresending(:'v1', :'e1', array['kollega@example.com'], array['leder@example.com'],
  'Fwd: Spørsmål om faktura', '', array['faktura.pdf'], 're_videre_1'), true, 'videresendingen er lagret');
select test.er(faktura.lagre_innboks_videresending(:'v1', :'e1', array['kollega@example.com'], null,
  'Fwd: Spørsmål om faktura', '', null, 're_videre_1'), false, 'den samme videresendingen igjen');
select faktura.admin_innboks_epost(:'e1')->'svar' as svar \gset
select test.er(jsonb_array_length(:'svar'::jsonb), 2, 'svaret og videresendingen');
select test.er((:'svar'::jsonb)->0->>'type', 'svar', 'først svaret');
select test.er((:'svar'::jsonb)->0->'vedlegg', '[]'::jsonb, 'svaret uten vedlegg');
select test.er((:'svar'::jsonb)->1->>'id', :'v1', 'så videresendingen');
select test.er((:'svar'::jsonb)->1->>'type', 'videresending', 'typen');
select test.er((:'svar'::jsonb)->1->'til', '["kollega@example.com"]'::jsonb, 'til');
select test.er((:'svar'::jsonb)->1->'kopi', '["leder@example.com"]'::jsonb, 'kopi');
select test.er((:'svar'::jsonb)->1->>'tekst', '', 'uten egen tekst');
select test.er((:'svar'::jsonb)->1->'vedlegg', '["faktura.pdf"]'::jsonb, 'vedlegget som ble med');
select test.er((:'svar'::jsonb)->1->>'sendt_av', 'Innboks Admin', 'videresendt av');
select test.er(faktura.admin_innboks()->'eposter'->0->>'videresendt', 'true', 'videresendt i lista');
select test.er(faktura.admin_innboks()->'eposter'->0->>'besvart', 'true', 'fortsatt besvart');
select test.er(faktura.admin_innboks()->'eposter'->1->>'videresendt', 'false', 'den andre er ikke videresendt');
-- Bare videresendt er ikke besvart.
select test.er(faktura.lagre_innboks_videresending(gen_random_uuid(), :'gammel', array['kollega@example.com'], null, 'Fwd',
  'Se under.', null, null), true, 'den andre er videresendt');
select test.er(faktura.admin_innboks()->'eposter'->1->>'videresendt', 'true', 'videresendt');
select test.er(faktura.admin_innboks()->'eposter'->1->>'besvart', 'false', 'men ikke besvart');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', '', null, null)$$, gen_random_uuid()), 'FA404');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, '{}', null, 'Fwd', '', null, null)$$, :'e1'), '23514');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', repeat('x', 100001), null, null)$$, :'e1'), '23514');
select test.feiler(format($$select faktura.lagre_innboks_videresending(gen_random_uuid(), %L, array['x@example.com'], null, 'Fwd', '', array_fill('a.pdf'::text, array[51]), null)$$, :'e1'), '23514');

-- Den daglige jobben sletter det som er eldre enn 12 måneder, med vedleggene.
\c :worker
select test.er(faktura.slett_gammel_innboks(), 1, 'den gamle');
select test.er(faktura.slett_gammel_innboks(), 0, 'ikke flere');
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select test.er((faktura.admin_innboks()->>'totalt')::int, 1, 'én igjen');
select faktura.slett_innboks(:'e1');
select test.er((faktura.admin_innboks()->>'totalt')::int, 0, 'slettet');
select test.feiler(format('select faktura.slett_innboks(%L)', :'e1'), 'FA404');

-- Flere på én gang (avkrysset i lista): lest, ulest, arkiver, tilbake og slett. Svaret er hvor mange
-- som ble endret; e-post som er borte, hoppes over.
select faktura.motta_innboks_epost('re_innboks_3', now() - interval '3 minutes', 'a@example.com', null, null, 'Én', null)->>'id' as f1 \gset
select faktura.motta_innboks_epost('re_innboks_4', now() - interval '2 minutes', 'b@example.com', null, null, 'To', null)->>'id' as f2 \gset
select faktura.motta_innboks_epost('re_innboks_5', now() - interval '1 minute', 'c@example.com', null, null, 'Tre', null)->>'id' as f3 \gset
select test.er(faktura.innboks_uleste(), 3, 'tre nye, uleste');
select test.er(faktura.behandle_innboks(array[:'f1', :'f2']::uuid[], 'lest'), 2, 'to merket som lest');
select test.er(faktura.innboks_uleste(), 1, 'én ulest igjen');
select test.er(faktura.admin_innboks_epost(:'f1')->>'lest_av', 'Innboks Admin', 'lest av');
select faktura.admin_innboks_epost(:'f1')->>'lest' as f1_lest \gset
select test.er(faktura.behandle_innboks(array[:'f1', :'f3']::uuid[], 'lest'), 2, 'lest igjen, og en ny');
select test.er(faktura.admin_innboks_epost(:'f1')->>'lest', :'f1_lest', 'den første lesingen står');
select test.er(faktura.innboks_uleste(), 0, 'alle lest');
select test.er(faktura.behandle_innboks(array[:'f1', :'f2', :'f3']::uuid[], 'ulest'), 3, 'tre merket som ulest');
select test.er(faktura.innboks_uleste(), 3, 'tre uleste igjen');
select test.er(faktura.admin_innboks_epost(:'f1')->>'lest_av', null, 'ingen har lest');
-- Arkivert er også lest; de andre står.
select test.er(faktura.behandle_innboks(array[:'f2', :'f3']::uuid[], 'arkiver'), 2, 'to arkivert');
select test.er(faktura.admin_innboks()->'antall', '{"innboks": 1, "uleste": 1, "arkiv": 2}'::jsonb, 'tallene for fanene etter arkiveringen');
select test.er((faktura.admin_innboks(true)->>'uleste')::int, 0, 'de arkiverte er lest');
select test.er(faktura.admin_innboks_epost(:'f2')->>'lest_av', 'Innboks Admin', 'arkivert er lest av');
select test.er(faktura.admin_innboks_epost(:'f1')->>'arkivert', null, 'den som ikke var valgt, står i innboksen');
select test.er(faktura.behandle_innboks(array[:'f2']::uuid[], 'tilbake'), 1, 'én tilbake til innboksen');
select test.er(faktura.admin_innboks()->'antall', '{"innboks": 2, "uleste": 1, "arkiv": 1}'::jsonb, 'tallene for fanene etter flyttingen');
select test.er(faktura.admin_innboks_epost(:'f2')->>'lest' is not null, true, 'tilbake: fortsatt lest');
-- Slett: en som er borte, og en som står to ganger, telles ikke.
select test.er(faktura.behandle_innboks(array[:'f1', :'f3', :'f3', gen_random_uuid()::text]::uuid[], 'slett'), 2, 'to slettet');
select test.er((faktura.admin_innboks()->>'totalt')::int, 1, 'én igjen i innboksen');
select test.er(faktura.admin_innboks()->'eposter'->0->>'id', :'f2', 'den som ikke var valgt');
select test.er((faktura.admin_innboks(true)->>'totalt')::int, 0, 'den arkiverte er slettet');
select test.er(faktura.behandle_innboks(array[:'f1']::uuid[], 'lest'), 0, 'borte: ingenting å endre');
select test.er(faktura.behandle_innboks('{}', 'ulest'), 0, 'ingen valgt');
select test.feiler(format($$select faktura.behandle_innboks(array[%L]::uuid[], 'flytt')$$, :'f2'), 'FA400');
select test.feiler(format($$select faktura.behandle_innboks(array[%L]::uuid[], null)$$, :'f2'), 'FA400');
select test.feiler($$select faktura.behandle_innboks(array_fill(gen_random_uuid(), array[501]), 'lest')$$, 'FA400');
select test.er(faktura.behandle_innboks(array_fill(:'f2'::uuid, array[500]), 'slett'), 1, '500 er lov');
select test.er((faktura.admin_innboks()->>'totalt')::int, 0, 'tomt igjen');

-- DMARC-rapportene (0147_dmarc_rapporter.sql). E-postene kommer i innboksen som all annen e-post.
select faktura.motta_innboks_epost('re_dmarc_1', now(), 'noreply-dmarc-support@google.com', array['post@adminkonsoll.no'], null,
  'Report domain: adminkonsoll.no Submitter: google.com Report-ID: 111', null)->>'id' as d1 \gset
select faktura.motta_innboks_epost('re_dmarc_2', now(), 'dmarcreport@microsoft.com', array['post@adminkonsoll.no'], null,
  'Report Domain: adminkonsoll.no Submitter: enterprise.protection.outlook.com Report-ID: 222', null)->>'id' as d2 \gset
select faktura.motta_innboks_epost('re_dmarc_3', now(), 'noreply-dmarc-support@google.com', array['post@adminkonsoll.no'], null,
  'Report domain: adminkonsoll.no Submitter: google.com Report-ID: 111', null)->>'id' as d3 \gset
select faktura.motta_innboks_epost('re_dmarc_4', now(), 'noreply-dmarc-support@google.com', array['post@adminkonsoll.no'], null,
  'Report domain: adminkonsoll.no Submitter: google.com Report-ID: 333', null)->>'id' as d4 \gset
-- API-et kommer ikke til tabellen eller workerens funksjoner, og uten «betrodd» heller ikke til lista.
select test.feiler($$select * from faktura.dmarc_rapporter$$, '42501');
select test.feiler(format($$select faktura.lagre_dmarc_rapport(%L, '{}')$$, :'d1'), '42501');
select test.feiler($$select faktura.slett_gamle_dmarc_rapporter()$$, '42501');
select set_config('app.betrodd', '', false);
select test.feiler($$select faktura.admin_dmarc()$$, 'FA403');

-- Workeren lagrer rapporten. Alt besto (SPF eller DKIM for hver rad): e-posten arkiveres og er lest.
\c :worker
select faktura.lagre_dmarc_rapport(:'d1', jsonb_build_object(
  'rapportor', ' google.com ', 'rapportor_epost', 'noreply-dmarc-support@google.com', 'rapport_id', '111', 'domene', 'AdminKonsoll.no',
  'fra', extract(epoch from now() - interval '1 day')::bigint, 'til', extract(epoch from now())::bigint - 1,
  'regel', '{"p": "none", "adkim": "r", "aspf": "r", "pct": 100}'::jsonb,
  'rader', '[{"ip": "192.0.2.10", "antall": 5, "dkim": "pass", "spf": "pass"},
             {"ip": "192.0.2.11", "antall": 2, "dkim": "fail", "spf": "pass"}]'::jsonb)) as r \gset
select test.er((:'r'::jsonb)->>'ny', 'true', 'ny rapport');
select test.er((:'r'::jsonb)->>'antall', '7', 'sju e-poster');
select test.er((:'r'::jsonb)->>'bestatt', '7', 'alle besto');
select test.er((:'r'::jsonb)->>'arkivert', 'true', 'alt besto: arkivert');
-- Noe besto ikke: e-posten blir liggende i innboksen, ulest.
\set outlook '{"rapportor": "Enterprise Outlook", "rapport_id": "222", "domene": "adminkonsoll.no", "rader": [{"ip": "198.51.100.7", "antall": 3, "dkim": "fail", "spf": "fail"}, {"ip": "192.0.2.10", "antall": 4, "dkim": "pass", "spf": "fail"}]}'
select faktura.lagre_dmarc_rapport(:'d2', :'outlook'::jsonb || jsonb_build_object(
  'fra', extract(epoch from now() - interval '3 days')::bigint, 'til', extract(epoch from now() - interval '2 days')::bigint)) as r \gset
select test.er((:'r'::jsonb)->>'ny', 'true', 'ny rapport med feil');
select test.er((:'r'::jsonb)->>'antall', '7', 'sju e-poster her også');
select test.er((:'r'::jsonb)->>'bestatt', '4', 'fire besto');
select test.er((:'r'::jsonb)->>'arkivert', 'false', 'noe besto ikke: ikke arkivert');
-- Den samme e-posten igjen (workeren prøvde på nytt): ingenting endres, og den er ikke ny.
select faktura.lagre_dmarc_rapport(:'d2', :'outlook'::jsonb || '{"fra": 1, "til": 2}') as r \gset
select test.er((:'r'::jsonb)->>'ny', 'false', 'den samme e-posten igjen: ikke ny');
select test.er((:'r'::jsonb)->>'arkivert', 'false', 'og ikke arkivert');
select test.er((:'r'::jsonb)->>'bestatt', '4', 'tallene fra første gang');
-- Den samme rapporten i en ny e-post: lagres ikke på nytt, og e-posten arkiveres.
select faktura.lagre_dmarc_rapport(:'d3', '{"rapportor": "google.com", "rapport_id": "111", "domene": "adminkonsoll.no", "fra": 1, "til": 2,
  "rader": [{"ip": "203.0.113.1", "antall": 9, "dkim": "fail", "spf": "fail"}]}') as r \gset
select test.er((:'r'::jsonb)->>'ny', 'false', 'den samme rapporten: ikke ny');
select test.er((:'r'::jsonb)->>'arkivert', 'true', 'den samme rapporten: arkivert');
select test.er((:'r'::jsonb)->>'antall', '7', 'rapporten som står');
-- En gammel rapport, og en uten rader (ingenting besto ikke).
select test.er(faktura.lagre_dmarc_rapport(:'d4', jsonb_build_object('rapportor', 'google.com', 'rapport_id', '333', 'domene', 'adminkonsoll.no',
  'fra', extract(epoch from now() - interval '13 months')::bigint, 'til', extract(epoch from now() - interval '13 months' + interval '1 day')::bigint,
  'rader', '[]'::jsonb))->>'arkivert', 'true', 'uten rader: arkivert');
-- Slettet e-post: ingenting å lagre. Feil i rapporten: ingenting lagres.
select test.er(faktura.lagre_dmarc_rapport(gen_random_uuid(), '{}'), null::jsonb, 'slettet e-post');
select test.feiler(format($$select faktura.lagre_dmarc_rapport(%L, '{"rapportor": "x", "rapport_id": "y", "domene": "a.no", "fra": 1, "til": 2, "rader": {}}')$$, :'d2'), 'FA400');
select test.feiler(format($$select faktura.lagre_dmarc_rapport(%L, '{"rapport_id": "y", "domene": "a.no", "fra": 1, "til": 2}')$$, :'d2'), '23502');
select test.feiler(format($$select faktura.lagre_dmarc_rapport(%L, '{"rapportor": "x", "rapport_id": "y", "domene": "a.no", "fra": 3, "til": 2}')$$, :'d2'), '23514');
select test.feiler(format($$select faktura.lagre_dmarc_rapport(%L, '{"rapportor": " ", "rapport_id": "y", "domene": "a.no", "fra": 1, "til": 2}')$$, :'d2'), '23514');
select test.feiler(format($$select faktura.lagre_dmarc_rapport(%L, '{"rapportor": "x", "rapport_id": "y", "domene": "a.no", "fra": 1, "til": 2, "rader": [{"antall": -1}]}')$$, :'d2'), '23514');

-- Plattformadministratoren: summene for perioden som er valgt (1 til 400 dager), regnet ut i databasen.
\c :api
select set_config('app.bruker_id', :'u', false);
select set_config('app.betrodd', 'on', false);
select faktura.admin_dmarc() as a \gset
select test.er((:'a'::jsonb)->>'dager', '30', 'uten valg: 30 dager');
select test.er((:'a'::jsonb)->>'rapporter', '2', 'to rapporter de siste 30 dagene');
select test.er((:'a'::jsonb)->>'antall', '14', 'fjorten e-poster');
select test.er((:'a'::jsonb)->>'bestatt', '11', 'elleve besto');
select test.er((:'a'::jsonb)->'rapportorer', '["Enterprise Outlook", "google.com"]'::jsonb, 'rapportørene (uten mellomrom)');
select test.er((:'a'::jsonb)->>'siste_feil' is not null, true, 'den siste med feil');
select test.er(jsonb_array_length((:'a'::jsonb)->'domener'), 1, 'ett domene (med små bokstaver)');
select test.er((:'a'::jsonb)->'domener'->0->>'domene', 'adminkonsoll.no', 'domenet');
select test.er((:'a'::jsonb)->'domener'->0->'regel'->>'p', 'none', 'regelen i den nyeste rapporten');
select test.er((:'a'::jsonb)->'domener'->0->>'rapporter', '2', 'rapportene for domenet');
select test.er((:'a'::jsonb)->'domener'->0->>'dager_med_rapporter', '2', 'to døgn med rapporter');
-- Avsenderne: de der flest ikke besto, først; 192.0.2.10 er med i begge rapportene.
select test.er(jsonb_path_query_array((:'a'::jsonb)->'kilder', '$[*].ip'), '["198.51.100.7", "192.0.2.10", "192.0.2.11"]'::jsonb, 'avsenderne');
select test.er(((:'a'::jsonb)->'kilder'->0) - 'siste',
  '{"ip": "198.51.100.7", "antall": 3, "bestatt": 0, "dkim": 0, "spf": 0, "rapportorer": ["Enterprise Outlook"], "avsendere": []}'::jsonb, 'den som ikke besto');
select test.er(((:'a'::jsonb)->'kilder'->1) - 'siste',
  '{"ip": "192.0.2.10", "antall": 9, "bestatt": 9, "dkim": 9, "spf": 5, "rapportorer": ["Enterprise Outlook", "google.com"], "avsendere": []}'::jsonb, 'summene for begge');
-- De siste rapportene, uten radene.
select test.er(jsonb_array_length((:'a'::jsonb)->'siste'), 2, 'de siste rapportene');
select test.er((:'a'::jsonb)->'siste'->0->>'rapportor', 'google.com', 'den nyeste først');
select test.er((:'a'::jsonb)->'siste'->0->>'epost_id', :'d1', 'e-posten den kom med');
select test.er((:'a'::jsonb)->'siste'->0 ? 'rader', false, 'uten radene');
select test.er((:'a'::jsonb)->'siste'->1->>'rapportor_epost', null, 'uten adresse');
select test.er(((:'a'::jsonb)->'siste'->1->>'bestatt')::int, 4, 'tallene');
select test.er(faktura.admin_dmarc(1)->>'rapporter', '1', 'det siste døgnet');
select test.er(faktura.admin_dmarc(0)->>'dager', '1', 'minst ett døgn');
select test.er(faktura.admin_dmarc(null)->>'rapporter', '2', 'null: 30 dager');
select test.er(faktura.admin_dmarc(1000)->>'dager', '400', 'høyst 400 dager');
select test.er(faktura.admin_dmarc(1000)->>'rapporter', '3', 'med den gamle');
-- E-postene: alt besto og den samme rapporten er arkivert og lest; den med feil står ulest i innboksen.
select test.er(faktura.admin_innboks_epost(:'d1')->>'arkivert' is not null, true, 'alt besto: i arkivet');
select test.er(faktura.admin_innboks_epost(:'d1')->>'lest' is not null, true, 'alt besto: lest');
select test.er(faktura.admin_innboks_epost(:'d3')->>'arkivert' is not null, true, 'den samme rapporten: i arkivet');
select test.er(faktura.admin_innboks_epost(:'d2')->>'arkivert', null, 'med feil: i innboksen');
select test.er(faktura.admin_innboks_epost(:'d2')->>'lest', null, 'med feil: ulest');
-- Rapporten står når e-posten slettes.
select faktura.slett_innboks(:'d1');
select test.er(faktura.admin_dmarc()->'siste'->0->>'epost_id', null, 'e-posten er slettet, rapporten står');
-- Den daglige jobben sletter rapportene for perioder som sluttet for mer enn 12 måneder siden.
\c :worker
select test.er(faktura.slett_gamle_dmarc_rapporter(), 1, 'den gamle rapporten');
select test.er(faktura.slett_gamle_dmarc_rapporter(), 0, 'ikke flere');

\c :migrator
select test.er((select count(*) from faktura.innboks_vedlegg where epost_id = :'e1'), 0::bigint, 'vedleggene er borte med e-posten');
select test.er((select count(*) from faktura.innboks_svar where epost_id = :'e1'), 0::bigint, 'svarene er borte med e-posten');
drop schema test cascade;
\echo '  ok'
