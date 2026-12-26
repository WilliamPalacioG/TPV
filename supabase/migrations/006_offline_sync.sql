-- SWP TPV · 006 · Sincronización atómica de comandas locales.
-- Ejecutar TODO una sola vez en SQL Editor como postgres, después de 005.
-- Conserva las 27 tablas, RLS, historial y contratos existentes. Documentos DEMO.
begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';
do $check$
begin
  if current_user <> 'postgres' then raise exception 'Ejecuta como postgres.'; end if;
  if not exists(select 1 from public.tpv_schema_migrations where version='005') then raise exception 'Falta la migración 005.'; end if;
  if exists(select 1 from public.tpv_schema_migrations where version='006') then raise exception '006 ya está aplicada. No la repitas.'; end if;
end;
$check$;

create function tpv_private.offline_access(p_business uuid,p_device uuid)
returns void language plpgsql set search_path='' as $fn$
begin
  perform tpv_private.require_permission(p_business,'business.read');
  perform tpv_private.require_permission(p_business,'orders.read');
  perform tpv_private.require_permission(p_business,'orders.write');
  perform tpv_private.require_permission(p_business,'catalog.read');
  if not exists(select 1 from public.tpv_devices where business_id=p_business and id=p_device and active) then
    raise exception using errcode='42501',message='Equipo no registrado o desactivado.';
  end if;
end;
$fn$;
revoke all on function tpv_private.offline_access(uuid,uuid) from public,anon,authenticated;

create function public.tpv_get_offline_snapshot(p_business_id uuid,p_device_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $fn$
declare v_business public.tpv_businesses%rowtype; v_products jsonb; v_tables jsonb; v_orders jsonb; v_cash jsonb;
begin
  perform tpv_private.offline_access(p_business_id,p_device_id);
  select * into v_business from public.tpv_businesses where id=p_business_id and active;
  if not found or v_business.currency<>'EUR' then raise exception 'Este módulo necesita un negocio activo en euros.'; end if;
  if (select count(*) from public.tpv_products where business_id=p_business_id and active)>5000
    or (select count(*) from public.tpv_orders where business_id=p_business_id and status in('open','bill_requested'))>200 then
    raise exception 'La copia supera 5000 productos o 200 comandas. Reduce el servicio activo antes de preparar este equipo.';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'category',c.name,
    'unit_price_cents',p.unit_price_cents,'tax_rate',t.rate,'station',p.preparation_station,
    'prices_include_tax',v_business.prices_include_tax,'stock_quantity',p.stock_quantity,'track_stock',p.track_stock)
    order by c.sort_order,c.name,p.sort_order,p.name,p.id),'[]'::jsonb) into v_products
    from public.tpv_products p join public.tpv_categories c on c.business_id=p.business_id and c.id=p.category_id and c.active
    join public.tpv_tax_rates t on t.business_id=p.business_id and t.id=p.tax_rate_id and t.active
    where p.business_id=p_business_id and p.active;
  if tpv_private.has_permission(p_business_id,'layout.read') then
    select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'name',z.name||' · '||t.name) order by z.sort_order,t.sort_order,t.name),'[]'::jsonb)
      into v_tables from public.tpv_tables t join public.tpv_zones z on z.business_id=t.business_id and z.id=t.zone_id
      where t.business_id=p_business_id and t.active and z.active;
  else v_tables:='[]'::jsonb; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',o.id,'version',o.version::text,'table_id',o.table_id,'label',o.label,
    'eligible',o.discount_kind='none' and not exists(select 1 from public.tpv_sales s where s.business_id=o.business_id and s.order_id=o.id),
    'quote',tpv_private.order_quote(p_business_id,o.id)) order by o.created_at,o.id),'[]'::jsonb)
    into v_orders from public.tpv_orders o where o.business_id=p_business_id and o.status in('open','bill_requested');
  if tpv_private.has_permission(p_business_id,'cash.read') then
    select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',r.name||' · '||s.business_date::text) order by s.opened_at),'[]'::jsonb)
      into v_cash from public.tpv_cash_sessions s join public.tpv_cash_registers r on r.business_id=s.business_id and r.id=s.register_id and r.active
      where s.business_id=p_business_id and s.closed_at is null;
  else v_cash:='[]'::jsonb; end if;
  return jsonb_build_object('api_version',1,'actor_id',auth.uid(),'business_id',p_business_id,'device_id',p_device_id,
    'business_name',v_business.display_name,'prices_include_tax',v_business.prices_include_tax,
    'payment_methods',to_jsonb(v_business.enabled_payment_methods),'can_collect',
      tpv_private.has_permission(p_business_id,'cash.read') and tpv_private.has_permission(p_business_id,'payments.collect') and tpv_private.has_permission(p_business_id,'documents.issue'),
    'products',v_products,'tables',v_tables,'orders',v_orders,'cash_sessions',v_cash,'captured_at',clock_timestamp());
end;
$fn$;
revoke all on function public.tpv_get_offline_snapshot(uuid,uuid) from public,anon,authenticated;
grant execute on function public.tpv_get_offline_snapshot(uuid,uuid) to authenticated;

create function public.tpv_sync_offline_draft(p_operation_id uuid,p_business_id uuid,p_device_id uuid,p_payload jsonb,p_client_created_at timestamptz)
returns jsonb language plpgsql security definer set search_path='' as $fn$
declare v_actor uuid:=auth.uid(); v_existing public.tpv_sync_operations%rowtype;
  v_business public.tpv_businesses%rowtype; v_order public.tpv_orders%rowtype;
  v_product public.tpv_products%rowtype; v_line jsonb; v_rate numeric; v_response jsonb;
  v_result jsonb; v_quote jsonb; v_payment jsonb; v_new boolean; v_ids jsonb:='[]'::jsonb;
begin
  if p_operation_id is null or p_client_created_at is null then raise exception using errcode='22023',message='Falta identificador o fecha local.'; end if;
  perform tpv_private.offline_access(p_business_id,p_device_id);
  select * into v_business from public.tpv_businesses where id=p_business_id and active for update;
  if not found then raise exception using errcode='42501',message='Negocio no disponible.'; end if;
  perform tpv_private.offline_access(p_business_id,p_device_id);
  -- Recibo antes de comprobar precios/versiones: una respuesta perdida se recupera EXACTAMENTE.
  select * into v_existing from public.tpv_sync_operations where id=p_operation_id;
  if found then
    if v_existing.business_id is distinct from p_business_id or v_existing.actor_id is distinct from v_actor
      or v_existing.device_id is distinct from p_device_id or v_existing.operation_type<>'offline.bundle'
      or v_existing.request_payload is distinct from p_payload then
      raise exception using errcode='22023',message='Identificador reutilizado con otra operación.';
    end if;
    return v_existing.result;
  end if;
  if p_payload is null or jsonb_typeof(p_payload)<>'object' or octet_length(p_payload::text)>262144 then
    raise exception using errcode='22023',message='Borrador no válido o mayor de 256 KiB.';
  end if;
  perform tpv_private.check_keys(p_payload,array['order_id','expected_version','table_id','label','guests','notes','lines','send','prices_include_tax','expected_total_cents','payment']);
  if jsonb_typeof(p_payload->'lines') is distinct from 'array' or jsonb_array_length(p_payload->'lines')>100
    or jsonb_typeof(p_payload->'send') is distinct from 'boolean'
    or jsonb_typeof(p_payload->'prices_include_tax') is distinct from 'boolean' then
    raise exception using errcode='22023',message='Líneas o configuración no válidas.';
  end if;
  if v_business.currency<>'EUR' or v_business.prices_include_tax is distinct from (p_payload->>'prices_include_tax')::boolean then
    raise exception using errcode='40001',message='Ha cambiado la moneda o el modo de IVA. Revisa el borrador.';
  end if;
  v_new:=not(p_payload?'expected_version');
  if v_new then
    if jsonb_array_length(p_payload->'lines')=0 then raise exception using errcode='22023',message='Añade al menos una línea.'; end if;
    if (p_payload->>'table_id') is not null then perform tpv_private.require_permission(p_business_id,'layout.read'); end if;
    v_result:=public.tpv_execute(gen_random_uuid(),p_business_id,p_device_id,'order.open',
      jsonb_build_object('id',(p_payload->>'order_id')::uuid,'table_id',p_payload->'table_id','label',p_payload->>'label',
        'guests',(p_payload->>'guests')::integer,'notes',p_payload->>'notes'),p_client_created_at);
  else
    select * into v_order from public.tpv_orders where business_id=p_business_id and id=(p_payload->>'order_id')::uuid;
    if not found or v_order.status not in('open','bill_requested') then raise exception using errcode='40001',message='La comanda se ha cerrado o ya no existe.'; end if;
    perform tpv_private.check_version(v_order.version,p_payload->>'expected_version');
    if v_order.discount_kind<>'none' or exists(select 1 from public.tpv_sales where business_id=p_business_id and order_id=v_order.id) then
      raise exception using errcode='40001',message='La comanda tiene descuentos o cobros. Revísala en línea.';
    end if;
    if jsonb_array_length(p_payload->'lines')=0 and coalesce(p_payload->'payment','null'::jsonb)='null'::jsonb then
      raise exception using errcode='22023',message='No hay cambios que sincronizar.';
    end if;
  end if;
  select * into v_order from public.tpv_orders where business_id=p_business_id and id=(p_payload->>'order_id')::uuid;
  for v_line in select value from jsonb_array_elements(p_payload->'lines') loop
    perform tpv_private.check_keys(v_line,array['id','product_id','quantity','notes','name','unit_price_cents','tax_rate','station']);
    select * into v_product from public.tpv_products where business_id=p_business_id and id=(v_line->>'product_id')::uuid and active;
    if not found then raise exception using errcode='40001',message='Un producto ya no está disponible.'; end if;
    select rate into v_rate from public.tpv_tax_rates where business_id=p_business_id and id=v_product.tax_rate_id and active;
    if not found or not exists(select 1 from public.tpv_categories where business_id=p_business_id and id=v_product.category_id and active)
      or v_product.unit_price_cents is distinct from (v_line->>'unit_price_cents')::bigint
      or v_product.name is distinct from (v_line->>'name') or v_rate is distinct from (v_line->>'tax_rate')::numeric
      or v_product.preparation_station is distinct from (v_line->>'station') then
      raise exception using errcode='40001',message='Han cambiado precios, IVA o producto. No se ha aplicado el borrador.';
    end if;
    v_result:=public.tpv_execute(gen_random_uuid(),p_business_id,p_device_id,'item.add',
      jsonb_build_object('order_id',v_order.id,'expected_version',v_order.version::text,'item_id',(v_line->>'id')::uuid,
        'product_id',v_product.id,'quantity',v_line->>'quantity','notes',v_line->>'notes'),p_client_created_at);
    v_ids:=v_ids||jsonb_build_array(v_line->>'id');
    select * into v_order from public.tpv_orders where id=v_order.id;
  end loop;
  if (p_payload->>'send')::boolean and jsonb_array_length(v_ids)>0 then
    v_result:=public.tpv_execute(gen_random_uuid(),p_business_id,p_device_id,'order.send',
      jsonb_build_object('id',v_order.id,'expected_version',v_order.version::text,'item_ids',v_ids),p_client_created_at);
    select * into v_order from public.tpv_orders where id=v_order.id;
  end if;
  v_quote:=tpv_private.order_quote(p_business_id,v_order.id);
  if (v_quote->>'total_cents')::bigint is distinct from tpv_private.cents(p_payload->>'expected_total_cents') then
    raise exception using errcode='40001',message='El total no coincide con el revisado. No se ha aplicado nada.';
  end if;
  v_payment:=p_payload->'payment';
  if v_payment is not null and v_payment<>'null'::jsonb then
    perform tpv_private.require_permission(p_business_id,'cash.read');
    perform tpv_private.require_permission(p_business_id,'payments.collect');
    perform tpv_private.require_permission(p_business_id,'documents.issue');
    perform tpv_private.check_keys(v_payment,array['cash_session_id','method','amount_cents','external_reference']);
    v_result:=public.tpv_execute(gen_random_uuid(),p_business_id,p_device_id,'checkout',jsonb_build_object(
      'order_id',v_order.id,'expected_version',v_order.version::text,'cash_session_id',(v_payment->>'cash_session_id')::uuid,
      'document_type','simplified','payments',jsonb_build_array(jsonb_build_object('method',v_payment->>'method',
        'amount_cents',tpv_private.cents(v_payment->>'amount_cents'),'external_reference',v_payment->>'external_reference'))),p_client_created_at);
  else v_result:=jsonb_build_object('data',jsonb_build_object('id',v_order.id,'order',to_jsonb(v_order))); end if;
  v_response:=jsonb_build_object('operation_id',p_operation_id,'command','offline.bundle','order_id',v_order.id,'data',v_result->'data','server_time',clock_timestamp());
  insert into public.tpv_sync_operations(id,business_id,device_id,actor_id,operation_type,entity_id,request_payload,result,client_created_at)
    values(p_operation_id,p_business_id,p_device_id,v_actor,'offline.bundle',v_order.id,p_payload,v_response,p_client_created_at);
  insert into public.tpv_audit_events(business_id,actor_id,device_id,operation_id,action,entity_type,entity_id,after_data)
    values(p_business_id,v_actor,p_device_id,p_operation_id,'offline.bundle','tpv_orders',v_order.id,v_response);
  return v_response;
end;
$fn$;
revoke all on function public.tpv_sync_offline_draft(uuid,uuid,uuid,jsonb,timestamptz) from public,anon,authenticated;
grant execute on function public.tpv_sync_offline_draft(uuid,uuid,uuid,jsonb,timestamptz) to authenticated;
insert into public.tpv_schema_migrations(version,description) values('006','Trabajo local y sincronización atómica, idempotente y con revisión de conflictos');
commit;
select version,description,applied_at from public.tpv_schema_migrations where version='006';
