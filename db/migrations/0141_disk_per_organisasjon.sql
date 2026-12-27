-- 0141_disk_per_organisasjon.sql
-- Google Disk per organisasjon. En bruker kan koble flere Google-kontoer (privat og jobb), og hver
-- organisasjon kopieres til sin egen konto og sin egen mappe:
--
-- - disk_koblinger er én Google-konto (egen id); samme konto kobles ikke to ganger. rotmappe er
--   «Admin Konsoll» øverst i kontoen, standardmappen (tom: finnes eller lages ved neste kopiering).
-- - disk_organisasjoner sier hvilken konto organisasjonen kopieres til (kobling_id, samme bruker),
--   og mappen: den brukeren har valgt (valgt_mappe, fakturaene rett i den), eller standard
--   «Admin Konsoll/<organisasjon>/<år>». Virker ikke mappen, står feilen på organisasjonen (feil),
--   og bare den venter, ikke de andre organisasjonene på kontoen.
--
-- De som har koblet til fra før, får samme oppsett som i dag: alle organisasjonene på den ene
-- kontoen, og mappen de valgte for koblingen (undermapper = false) blir mappen til hver organisasjon.

alter table faktura.disk_koblinger add column id uuid not null default gen_random_uuid();
alter table faktura.disk_organisasjoner drop constraint disk_organisasjoner_bruker_id_fkey;
alter table faktura.disk_koblinger drop constraint disk_koblinger_pkey;
alter table faktura.disk_koblinger add primary key (id);
alter table faktura.disk_koblinger add constraint disk_koblinger_id_bruker unique (id, bruker_id);
create index disk_koblinger_bruker_idx on faktura.disk_koblinger (bruker_id);
-- Kobles samme Google-konto til på nytt, oppdateres koblingen.
create unique index disk_koblinger_konto on faktura.disk_koblinger (bruker_id, lower(google_epost)) where google_epost is not null;

alter table faktura.disk_organisasjoner
  add column kobling_id uuid,
  add column valgt_mappe text,       -- mappen brukeren valgte (Google Picker); null: standard
  add column valgt_mappe_navn text,
  add column feil text;              -- mappen virker ikke: venter til mappen eller kontoen byttes

update faktura.disk_organisasjoner d set kobling_id = k.id from faktura.disk_koblinger k where k.bruker_id = d.bruker_id;
update faktura.disk_organisasjoner d set valgt_mappe = k.rotmappe, valgt_mappe_navn = k.rotmappe_navn
  from faktura.disk_koblinger k where k.id = d.kobling_id and not k.undermapper and k.rotmappe is not null;
update faktura.disk_koblinger set rotmappe = null where not undermapper;
alter table faktura.disk_koblinger drop column undermapper, drop column rotmappe_navn;

alter table faktura.disk_organisasjoner
  alter column kobling_id set not null,
  add constraint disk_organisasjoner_kobling foreign key (kobling_id, bruker_id)
    references faktura.disk_koblinger (id, bruker_id) on delete cascade,
  add constraint disk_organisasjoner_bruker foreign key (bruker_id) references faktura.brukere (id) on delete cascade;
create index disk_organisasjoner_kobling_idx on faktura.disk_organisasjoner (kobling_id);

grant select (id) on faktura.disk_koblinger to faktura_app;
grant update (kobling_id, valgt_mappe, valgt_mappe_navn, feil) on faktura.disk_organisasjoner to faktura_app;

-- Innsyn (0135): alle Google-kontoene, med organisasjonene og mappene.
create or replace function faktura.mine_opplysninger() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  _b faktura.brukere;
begin
  select * into _b from faktura.brukere where id = faktura.bruker_id() and status <> 'slettet';
  if not found then raise exception 'Ikke innlogget' using errcode = 'FA403'; end if;
  return jsonb_build_object(
    'om', 'Opplysningene Admin Konsoll (MedInnova AS) har lagret om kontoen din. Det organisasjonene har '
          || 'registrert om deg, for eksempel ansattkortet, timene og lønnen, hører til dem: be organisasjonen om '
          || 'innsyn i det. Henvendelser du har sendt til post@adminkonsoll.no, får du ved å skrive dit. Passordet '
          || 'ligger bare som hash i innloggingstjenesten og er ikke med.',
    'laget', now(),
    'konto', jsonb_build_object(
      'epost', _b.epost, 'navn', _b.navn, 'opprettet', _b.opprettet, 'oppdatert', _b.oppdatert,
      'status', _b.status, 'behandlet', _b.behandlet_at, 'avvist_grunn', _b.avvist_grunn,
      'epost_bekreftet', _b.epost_bekreftet, 'epost_bekreftet_at', _b.epost_bekreftet_at,
      'registrert_som', _b.registrert_som, 'oppgitt_orgnr', _b.oppgitt_orgnr, 'oppgitt_orgnavn', _b.oppgitt_orgnavn),
    'moduler', coalesce((select jsonb_agg(m.modul order by m.modul) from faktura.bruker_moduler m where m.bruker_id = _b.id), '[]'::jsonb),
    'organisasjoner', coalesce((
      select jsonb_agg(jsonb_build_object('navn', o.navn, 'orgnr', o.orgnr, 'rolle', m.rolle, 'medlem_fra', m.opprettet) order by o.navn)
        from faktura.medlemmer m join faktura.organisasjoner o on o.id = m.org_id
       where m.bruker_id = _b.id), '[]'::jsonb),
    'avtaler_godtatt', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'bruksvilkar', g.vilkar_versjon,
                                          'databehandleravtale', g.databehandleravtale_versjon, 'godtatt', g.godtatt_at)
                       order by g.godtatt_at)
        from faktura.avtalegodkjenninger g join faktura.organisasjoner o on o.id = g.org_id
       where g.godtatt_av = _b.id), '[]'::jsonb),
    'passkeys', coalesce((
      select jsonb_agg(jsonb_build_object('navn', p.navn, 'enhetstype', p.enhetstype, 'sikkerhetskopiert', p.sikkerhetskopiert,
                                          'domene', p.rp_id, 'opprettet', p.opprettet, 'sist_brukt', p.sist_brukt)
                       order by p.opprettet)
        from faktura.passkeys p where p.bruker_id = _b.id), '[]'::jsonb),
    'push_varsler', jsonb_build_object(
      'enheter', coalesce((
        select jsonb_agg(jsonb_build_object('enhet', a.enhet, 'opprettet', a.opprettet, 'sist_sendt', a.sist_sendt) order by a.opprettet)
          from faktura.push_abonnementer a where a.bruker_id = _b.id), '[]'::jsonb),
      'valg', (select v.valg from faktura.push_valg v where v.bruker_id = _b.id)),
    -- Google-kontoene, og organisasjonene som kopieres til hver av dem (mappenavnene, ikke id-ene).
    'google_disk', coalesce((
      select jsonb_agg(jsonb_build_object(
               'google_epost', k.google_epost, 'status', k.status, 'opprettet', k.opprettet, 'oppdatert', k.oppdatert,
               'organisasjoner', coalesce((
                 select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'kopierer', d.aktiv,
                                                     'mappe', coalesce(d.valgt_mappe_navn, 'Admin Konsoll'),
                                                     'rett_i_mappen', d.valgt_mappe is not null, 'sist_kopiert', d.sist_kopiert)
                                  order by o.navn)
                   from faktura.disk_organisasjoner d join faktura.organisasjoner o on o.id = d.org_id
                  where d.kobling_id = k.id), '[]'::jsonb))
             order by k.opprettet)
        from faktura.disk_koblinger k where k.bruker_id = _b.id), '[]'::jsonb),
    'invitasjoner', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'rolle', i.rolle, 'sendt', i.opprettet,
                                          'utloper', i.utloper, 'tatt_imot', i.akseptert_at)
                       order by i.opprettet)
        from faktura.invitasjoner i join faktura.organisasjoner o on o.id = i.org_id
       where i.akseptert_av = _b.id or (i.akseptert_at is null and lower(i.epost) = lower(_b.epost))), '[]'::jsonb),
    'epostbekreftelser', coalesce((
      select jsonb_agg(jsonb_build_object('til', e.til, 'status', e.status, 'sendt', e.opprettet, 'siste_hendelse', e.siste_hendelse_at)
                       order by e.opprettet)
        from faktura.epostbekreftelser e where e.bruker_id = _b.id), '[]'::jsonb),
    'beskjeder_lest', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'lest', l.lest) order by o.navn)
        from faktura.beskjed_lest l join faktura.organisasjoner o on o.id = l.org_id
       where l.bruker_id = _b.id), '[]'::jsonb),
    'ansattkort', coalesce((
      select jsonb_agg(jsonb_build_object('organisasjon', o.navn, 'orgnr', o.orgnr) order by o.navn)
        from faktura.ansatte a join faktura.organisasjoner o on o.id = a.org_id
       where a.bruker_id = _b.id), '[]'::jsonb)
  );
end $$;
