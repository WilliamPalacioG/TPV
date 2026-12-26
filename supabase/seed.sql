-- INICIO DEL ARCHIVO COMPLETO — SWP TPV — seed.sql
-- Antes de ejecutar: Authentication > Users > Add user > Create new user.
-- Crea TU usuario con correo y contraseña, activa Auto Confirm User y copia su UID.
-- Pega ese UID en v_admin_uid_text, dentro de las comillas. No pegues contraseñas.
-- Ejecutar TODO en SQL Editor con rol postgres, después de 001, 002, 003 y 004.
-- Este archivo NO escribe en auth.users, auth.identities ni sus contraseñas.
-- Crea SWP, 3 roles, 1 administrador, 1 caja y 4 categorías SIN productos.
-- No presupone IVA, mesas, existencias ni ventas. Tampoco abre una jornada.
-- Repetible con el mismo UID: no duplica ni restaura ajustes/permisos modificados.
-- Si hay datos TPV previos sin registro de este seed, se detiene para revisarlos.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';

do $tpv_seed$
declare
  -- ÚNICO DATO OBLIGATORIO QUE DEBES CAMBIAR:
  v_admin_uid_text text := '03ac5fdb-ef5c-418e-80ea-a754cbf68cde';

  -- Opcional: etiqueta del administrador dentro del TPV. Editable después.
  v_admin_name text := 'Administrador';

  v_user_id uuid;
  v_auth record;
  v_business_id uuid;
  v_admin_role_id uuid;
  v_metadata jsonb;
  v_description text;
  v_version text;
begin
  if current_user <> 'postgres' then raise exception 'Selecciona el rol postgres en SQL Editor.'; end if;
  if to_regclass('public.tpv_schema_migrations') is null then
    raise exception 'Primero debes ejecutar las migraciones 001, 002, 003 y 004.';
  end if;
  foreach v_version in array array['001','002','003','004'] loop
    if not exists(select 1 from public.tpv_schema_migrations where version=v_version) then
      raise exception 'Falta la migración %. Complétala antes de inicializar SWP.',v_version;
    end if;
  end loop;
  if v_admin_uid_text is null or btrim(v_admin_uid_text) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Sustituye PEGA_AQUI_EL_UID_DEL_ADMINISTRADOR por el UID real de tu usuario en Authentication > Users.';
  end if;
  v_user_id := btrim(v_admin_uid_text)::uuid;
  if coalesce(length(btrim(v_admin_name)),0)=0 then raise exception 'El nombre del administrador no puede estar vacío.'; end if;

  -- Leer únicamente datos de validación; nunca devolver el hash de contraseña.
  select id,email,email_confirmed_at,banned_until,deleted_at,is_anonymous,
    (nullif(encrypted_password,'') is not null) as has_password
  into v_auth from auth.users where id=v_user_id;
  if not found then
    raise exception 'El UID no corresponde a un usuario de ESTE proyecto. Créalo primero en Authentication > Users.';
  end if;
  if v_auth.email is null or v_auth.email_confirmed_at is null then
    raise exception 'El usuario necesita correo confirmado. En Create new user activa Auto Confirm User, o confirma su correo antes de continuar.';
  end if;
  if v_auth.deleted_at is not null or coalesce(v_auth.is_anonymous,false)
    or (v_auth.banned_until is not null and v_auth.banned_until>clock_timestamp()) then
    raise exception 'El usuario elegido está eliminado, bloqueado o es anónimo. Selecciona tu cuenta de administrador activa.';
  end if;
  if not v_auth.has_password then
    raise exception 'El acceso inicial usará correo y contraseña. Configura la contraseña desde Supabase Auth antes de continuar.';
  end if;

  -- Serializa la inicialización sin bloquear las tablas operativas del negocio.
  lock table public.tpv_schema_migrations in share row exclusive mode;
  select description into v_description from public.tpv_schema_migrations where version='seed_swp_v1';
  if found then
    begin
      v_metadata := v_description::jsonb;
      v_business_id := (v_metadata->>'business_id')::uuid;
    exception when invalid_text_representation then
      raise exception 'El registro seed_swp_v1 no tiene el formato esperado. Revísalo; no se ha restaurado ni modificado ningún dato.';
    end;
    if v_metadata->>'seed' is distinct from 'swp_initial_v1' or v_business_id is null then
      raise exception 'El registro de inicialización no corresponde a este archivo. Revisa antes de continuar.';
    end if;
    if v_metadata->>'initial_admin_uid' is distinct from v_user_id::text then
      raise exception 'SWP ya fue inicializado con otro administrador. Este archivo no cambia al propietario ni añade usuarios. Usa el módulo de usuarios.';
    end if;
    if not exists(select 1 from public.tpv_businesses where id=v_business_id)
      or not exists(select 1 from public.tpv_members where business_id=v_business_id and user_id=v_user_id) then
      raise exception 'La inicialización registrada no coincide con los datos actuales. Revisa la vinculación; no se ha recreado nada.';
    end if;
    raise notice 'SWP ya estaba inicializado: se conservan negocio, perfiles, permisos, categorías y caja sin cambios.';
    return;
  end if;

  -- No elegir negocios existentes por nombre: el nombre es editable y ambiguo.
  if exists(select 1 from public.tpv_businesses) then
    raise exception 'Ya existe un negocio TPV sin registro de este seed. No se creará ni vinculará otro automáticamente. Revisa los datos existentes.';
  end if;

  insert into public.tpv_businesses(display_name,country_code,currency,timezone,locale,
    default_document_type,prices_include_tax,allow_negative_stock,theme)
  values('SWP','ES','EUR','Europe/Madrid','es-ES','simplified',true,false,'system')
  returning id into v_business_id;

  perform tpv_private.initialize_roles(v_business_id);
  select id into v_admin_role_id from public.tpv_roles where business_id=v_business_id and code='admin' and active;
  if v_admin_role_id is null then raise exception 'No se pudo crear el rol administrador.'; end if;

  insert into public.tpv_members(business_id,user_id,role_id,display_name,active)
    values(v_business_id,v_user_id,v_admin_role_id,btrim(v_admin_name),true);
  perform tpv_private.ensure_admin(v_business_id);

  insert into public.tpv_cash_registers(business_id,name) values(v_business_id,'Caja principal');
  insert into public.tpv_categories(business_id,name,sort_order,color) values
    (v_business_id,'Bebidas',10,'#0f766e'),
    (v_business_id,'Tapas',20,'#b45309'),
    (v_business_id,'Raciones',30,'#c2410c'),
    (v_business_id,'Combinados',40,'#6d28d9');

  v_metadata := jsonb_build_object('seed','swp_initial_v1','business_id',v_business_id,
    'initial_admin_uid',v_user_id,'initial_admin_role_id',v_admin_role_id);
  -- El ejecutor real es el rol de base de datos postgres, no una sesión del TPV.
  insert into public.tpv_audit_events(business_id,actor_id,action,entity_type,entity_id,after_data,reason)
  values(v_business_id,null,'bootstrap.initialize','business',v_business_id,
    v_metadata || jsonb_build_object('executed_by_db_role',current_user),
    'Inicialización del negocio y vinculación del primer administrador mediante SQL Editor');
  insert into public.tpv_schema_migrations(version,description)
    values('seed_swp_v1',v_metadata::text);
end;
$tpv_seed$;

commit;

-- Resumen de comprobación. El UID y el correo son de tu usuario de Supabase Auth.
-- Primera ejecución: SWP | EUR | admin | true | 30 permisos | 3 roles |
-- 1 usuario | 1 caja | 4 categorías | 0 impuestos | 0 productos | 0 mesas | 0 ventas.
-- En repeticiones se muestran los datos ACTUALES, sin restablecer los iniciales.
with seed_info as (
  select description::jsonb as metadata from public.tpv_schema_migrations where version='seed_swp_v1'
), initial_business as (
  select (metadata->>'business_id')::uuid as business_id,
    (metadata->>'initial_admin_uid')::uuid as admin_uid from seed_info
)
select b.display_name as negocio,b.currency as moneda,b.id as business_id,
  u.email as administrador_email,u.id as administrador_uid,r.code as rol,
  (b.active and m.active and r.active) as acceso_activo,
  (select count(*) from public.tpv_role_permissions where business_id=b.id and role_id=r.id) as permisos,
  (select count(*) from public.tpv_roles where business_id=b.id) as roles,
  (select count(*) from public.tpv_members where business_id=b.id) as usuarios,
  (select count(*) from public.tpv_cash_registers where business_id=b.id) as cajas,
  (select count(*) from public.tpv_categories where business_id=b.id) as categorias,
  (select count(*) from public.tpv_tax_rates where business_id=b.id) as impuestos,
  (select count(*) from public.tpv_products where business_id=b.id) as productos,
  (select count(*) from public.tpv_tables where business_id=b.id) as mesas,
  (select count(*) from public.tpv_sales where business_id=b.id) as ventas
from initial_business s
join public.tpv_businesses b on b.id=s.business_id
join public.tpv_members m on m.business_id=b.id and m.user_id=s.admin_uid
join public.tpv_roles r on r.business_id=m.business_id and r.id=m.role_id
join auth.users u on u.id=m.user_id;

-- FIN DEL ARCHIVO COMPLETO — SWP TPV — seed.sql
