-- 0135_mine_opplysninger.sql
-- Brukeren laster ned opplysningene om kontoen sin (Innstillinger → Min konto, GET /api/meg/opplysninger):
-- innsyn og dataportabilitet etter personvernforordningen art. 15 og 20, for det vi er
-- behandlingsansvarlig for (personvernerklæringen, «Opprette og bruke en konto»). Det samme som
-- slett_min_konto (0123) sletter eller anonymiserer: kontoen, modulene, medlemskapene,
-- godkjenningene av avtalene, passkeys, push-varslene, Google Disk-koblingen, invitasjonene,
-- e-postbekreftelsene og de leste beskjedene.
--
-- Det organisasjonene har registrert om personen (ansattkortet, timene, lønnen), hører til dem: der
-- er vi databehandler, og personen ber organisasjonen om innsyn. Fila sier hvilke organisasjoner som
-- har et ansattkort koblet til kontoen. Hemmeligheter er ikke med: ikke nøklene til push-varslene
-- eller Google Disk, ikke den offentlige nøkkelen til passkeys og ikke lenkene i invitasjonene.
-- Passordet ligger bare som hash i Identity Platform.

create function faktura.mine_opplysninger() returns jsonb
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
    'google_disk', (
      select jsonb_build_object('google_epost', d.google_epost, 'status', d.status, 'mappe', d.rotmappe_navn,
                                'undermapper', d.undermapper, 'opprettet', d.opprettet, 'oppdatert', d.oppdatert)
        from faktura.disk_koblinger d where d.bruker_id = _b.id),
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

revoke all on function faktura.mine_opplysninger() from public;
grant execute on function faktura.mine_opplysninger() to faktura_app;
