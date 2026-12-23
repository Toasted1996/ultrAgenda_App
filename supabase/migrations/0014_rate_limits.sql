-- 0014: limite de mensajes que no se evapora.
--
-- El agente contaba los mensajes en la memoria del proceso. En un servidor
-- sin estado (Vercel) cada instancia o reinicio parte de cero, asi que el
-- limite casi nunca se aplicaba. Aqui el conteo vive en la base y se
-- incrementa de forma atomica con un solo upsert.
--
-- Ventana fija de un minuto por cubo (p. ej. 'user:5691...' o 'negocio:<id>').
-- Solo el servidor (service_role) puede usarlo; la API publica no.

create table rate_limits (
  bucket       text        not null,
  window_start timestamptz not null,
  hits         integer     not null default 0,
  primary key (bucket, window_start)
);

create index rate_limits_window_idx on rate_limits (window_start);

alter table rate_limits enable row level security;  -- sin politicas: nadie por la API
revoke all on rate_limits from public, anon, authenticated;

-- Cuenta un mensaje y dice si cabe en el limite. p_now existe para poder
-- probar el cambio de minuto; en produccion se usa el valor por defecto.
create function rate_limit_hit(p_bucket text, p_max integer, p_now timestamptz default now())
returns boolean
language plpgsql
as $$
declare
  v_hits integer;
begin
  -- ventanas de hace mas de 10 minutos ya no sirven: la tabla no crece
  delete from rate_limits where window_start < date_trunc('minute', p_now) - interval '10 minutes';

  insert into rate_limits (bucket, window_start, hits)
  values (p_bucket, date_trunc('minute', p_now), 1)
  on conflict (bucket, window_start) do update set hits = rate_limits.hits + 1
  returning hits into v_hits;

  return v_hits <= p_max;
end;
$$;

revoke all on function rate_limit_hit(text, integer, timestamptz) from public, anon, authenticated;
grant execute on function rate_limit_hit(text, integer, timestamptz) to service_role;
