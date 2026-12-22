-- 0013: la base impide que un mismo staff tenga dos citas solapadas.
--
-- Problema: el agente de WhatsApp, la app y el panel revisan el cupo y luego
-- insertan (dos pasos). Si dos clientes confirman a la vez, ambos ven el cupo
-- libre y ambos insertan: doble reserva. Revisar antes nunca basta; la unica
-- garantia es una restriccion en la base, que Postgres evalua de forma atomica.
--
-- Una cita ocupa [starts_at, starts_at + duration_minutes). Las citas
-- 'cancelled' no ocupan horario (igual que la consulta de disponibilidad del
-- agente). Dos citas pegadas (una termina cuando empieza la otra) son validas.
--
-- El rango se calcula en segundos desde epoch (int8range) y no con
-- timestamptz + interval: esa suma depende de la zona horaria y Postgres no la
-- acepta dentro de una restriccion. Pasar por 'UTC' hace la conversion exacta
-- e inmutable, asi que la marca IMMUTABLE de la funcion es verdadera.

create extension if not exists btree_gist;

create or replace function appointment_range(starts_at timestamptz, duration_minutes integer)
returns int8range
language sql immutable parallel safe
as $$
  select int8range(
    extract(epoch from (starts_at at time zone 'UTC'))::bigint,
    extract(epoch from (starts_at at time zone 'UTC'))::bigint + duration_minutes * 60
  )
$$;

-- No se aplica si ya hay citas solapadas: hay que resolverlas a mano antes,
-- porque no podemos decidir cual de las dos se cancela.
do $$
declare
  pares int;
  detalle text;
begin
  select count(*), string_agg(a.id || ' / ' || b.id, E'\n' order by a.starts_at)
    into pares, detalle
    from appointments a
    join appointments b
      on a.staff_id = b.staff_id
     and a.id < b.id
     and a.status <> 'cancelled'
     and b.status <> 'cancelled'
     and appointment_range(a.starts_at, a.duration_minutes)
      && appointment_range(b.starts_at, b.duration_minutes);

  if pares > 0 then
    raise exception E'Hay % pares de citas solapadas del mismo staff. Cancela o mueve una de cada par y vuelve a correr la migracion:\n%',
      pares, detalle;
  end if;
end $$;

alter table appointments
  add constraint appointments_duration_positive check (duration_minutes > 0);

alter table appointments
  add constraint appointments_no_overlap
  exclude using gist (
    staff_id with =,
    appointment_range(starts_at, duration_minutes) with &&
  )
  where (status <> 'cancelled');
