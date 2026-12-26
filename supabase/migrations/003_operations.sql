-- INICIO DEL ARCHIVO COMPLETO — SWP TPV — 003_operations.sql
-- Ejecutar ENTERO como postgres, después de 001 y 002. Instalación única.
-- Conserva las 27 tablas y las 26 políticas. Añade versión a equipos y cajas.
-- Permite saldos netos negativos en arqueos de tarjeta/Bizum por devoluciones.
-- No crea negocio, usuarios ni ventas de ejemplo: se inicializarán con seed.sql.
-- Todos los cambios pasan por tpv_execute. No abrir escrituras directas por RLS.
-- Dinero en CÉNTIMOS enteros; cantidades positivas con hasta 3 decimales.
-- Documentos: SOLO PRUEBAS, marcados SIN VALIDEZ FISCAL. Sin conexión AEAT,
-- registros fiscales reglamentarios ni declaración responsable del productor.
-- No cambiar este aviso por un supuesto modo producción: falta el módulo fiscal.
-- Generación visual/PDF y cola offline del navegador se añadirán en JavaScript.
-- El stock se descuenta al cobrar; no se reserva al añadir la comanda.
-- Tras el primer cobro se congela la composición/descuento de esa comanda.
-- Las devoluciones no reabren cantidades ya cobradas de la comanda original.
-- Los importes de pagos divididos deben sumar exactamente el total calculado.

begin;
set local lock_timeout = '10s';
set local statement_timeout = '120s';

do $tpv_precheck$
begin
  if current_user <> 'postgres' then raise exception 'Selecciona el rol postgres en SQL Editor.'; end if;
  if to_regclass('public.tpv_schema_migrations') is null then raise exception 'Primero ejecuta 001 y 002.'; end if;
  if not exists (select 1 from public.tpv_schema_migrations where version = '002') then
    raise exception 'Primero debes completar la migración 002.';
  end if;
  if exists (select 1 from public.tpv_schema_migrations where version = '003') then
    raise exception 'La migración 003 ya está aplicada; no la repitas.';
  end if;
end;
$tpv_precheck$;

alter table public.tpv_devices
  add column version bigint not null default 1 check (version > 0),
  add column updated_at timestamptz not null default now();
alter table public.tpv_cash_registers
  add column version bigint not null default 1 check (version > 0),
  add column updated_at timestamptz not null default now();
-- Un reembolso de una venta anterior puede dar un neto electrónico negativo.
-- El efectivo contado mantiene su restricción >= 0. No se elimina ningún dato.
alter table public.tpv_cash_sessions
  drop constraint tpv_cash_sessions_counted_card_cents_check,
  drop constraint tpv_cash_sessions_counted_bizum_cents_check;
create trigger tpv_set_version before update on public.tpv_devices
  for each row execute function public.tpv_touch_version();
create trigger tpv_set_version before update on public.tpv_cash_registers
  for each row execute function public.tpv_touch_version();

-- Auxiliares privados: permisos, tipos y control de concurrencia optimista.
create function tpv_private.require_permission(p_business uuid, p_permission text)
returns void language plpgsql set search_path = '' as $fn$
begin
  if auth.uid() is null or not tpv_private.has_permission(p_business, p_permission) then
    raise exception using errcode = '42501', message = 'No tienes permiso para esta operación.';
  end if;
end;
$fn$;

create function tpv_private.check_keys(p_data jsonb, p_keys text[])
returns void language plpgsql set search_path = '' as $fn$
declare v_key text;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception using errcode = '22023', message = 'Se esperaba un objeto JSON.';
  end if;
  for v_key in select jsonb_object_keys(p_data) loop
    if not (v_key = any(p_keys)) then
      raise exception using errcode = '22023', message = 'Campo no admitido: ' || v_key;
    end if;
  end loop;
end;
$fn$;

create function tpv_private.cents(p_value text, p_signed boolean default false)
returns bigint language plpgsql immutable set search_path = '' as $fn$
declare v numeric;
begin
  if p_value is null or p_value !~ '^-?[0-9]{1,12}$' then
    raise exception using errcode = '22023', message = 'El importe debe ser un entero en céntimos (máximo 12 cifras).';
  end if;
  v := p_value::numeric;
  if (not p_signed and v < 0) or abs(v) > 999999999999 then
    raise exception using errcode = '22023', message = 'Importe fuera de rango.';
  end if;
  return v::bigint;
end;
$fn$;

create function tpv_private.quantity(p_value text)
returns numeric language plpgsql immutable set search_path = '' as $fn$
declare v numeric;
begin
  if p_value is null or p_value !~ '^[0-9]{1,7}(\.[0-9]{1,3})?$' then
    raise exception using errcode = '22023', message = 'Cantidad inválida: usa hasta tres decimales.';
  end if;
  v := p_value::numeric;
  if v <= 0 or v > 1000000 then raise exception using errcode = '22023', message = 'Cantidad fuera de rango.'; end if;
  return v;
end;
$fn$;

create function tpv_private.check_version(p_actual bigint, p_expected text)
returns void language plpgsql set search_path = '' as $fn$
begin
  if p_expected is null or p_expected !~ '^[0-9]{1,18}$' then
    raise exception using errcode = '22023', message = 'Debes enviar expected_version.';
  end if;
  if p_actual is distinct from p_expected::bigint then
    raise exception using errcode = '40001', message = 'CONFLICTO_VERSION: otro equipo modificó estos datos. Recarga antes de reintentar.';
  end if;
end;
$fn$;

create function tpv_private.ensure_admin(p_business uuid)
returns void language plpgsql set search_path = '' as $fn$
begin
  if not exists (
    select 1 from public.tpv_members m join public.tpv_roles r
      on r.business_id = m.business_id and r.id = m.role_id
    where m.business_id = p_business and m.active and r.active
      and not exists (
        select 1 from unnest(array['settings.manage','users.manage','roles.manage']) as needed(code)
        where not exists (select 1 from public.tpv_role_permissions rp
          where rp.business_id = m.business_id and rp.role_id = m.role_id and rp.permission_code = needed.code)
      )
  ) then raise exception using errcode = '22023', message = 'Debe quedar al menos un administrador activo con gestión de ajustes, usuarios y roles.';
  end if;
end;
$fn$;

-- CRUD de configuración con listas cerradas de tablas y columnas.
-- El cliente nunca puede elegir una tabla SQL ni modificar stock/version/autor.
-- Contrato: {id?, expected_version? (obligatorio al editar), data:{...}}.
create function tpv_private.save_entity(p_business uuid, p_command text, p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare
  v_table text; v_allowed text[]; v_data jsonb := p_payload->'data';
  v_id uuid := coalesce((p_payload->>'id')::uuid, gen_random_uuid());
  v_old jsonb; v_new jsonb; v_cols text; v_vals text; v_sets text;
begin
  perform tpv_private.check_keys(p_payload, array['id','expected_version','data']);
  case p_command
    when 'category.save' then v_table := 'tpv_categories'; v_allowed := array['name','sort_order','color','active'];
    when 'tax.save' then v_table := 'tpv_tax_rates'; v_allowed := array['name','rate','active'];
    when 'product.save' then v_table := 'tpv_products'; v_allowed := array['category_id','tax_rate_id','parent_product_id','sku','barcode','name','description','unit_price_cents','unit','preparation_station','track_stock','minimum_stock','image_path','sort_order','active'];
    when 'zone.save' then v_table := 'tpv_zones'; v_allowed := array['name','sort_order','active'];
    when 'table.save' then v_table := 'tpv_tables'; v_allowed := array['zone_id','name','kind','seats','sort_order','active'];
    when 'register.save' then v_table := 'tpv_cash_registers'; v_allowed := array['name','active'];
    when 'device.save' then v_table := 'tpv_devices'; v_allowed := array['name','active'];
    when 'role.save' then v_table := 'tpv_roles'; v_allowed := array['code','name','active'];
    else raise exception 'Comando de configuración desconocido.';
  end case;
  perform tpv_private.check_keys(v_data, v_allowed);
  if v_data = '{}'::jsonb then raise exception 'No hay cambios que guardar.'; end if;
  if v_data ? 'unit_price_cents' then perform tpv_private.cents(v_data->>'unit_price_cents'); end if;
  if v_data ? 'minimum_stock' and ((v_data->>'minimum_stock')::numeric < 0
      or (v_data->>'minimum_stock')::text !~ '^[0-9]+(\.[0-9]{1,3})?$') then raise exception 'Stock mínimo inválido.'; end if;
  execute format('select to_jsonb(t) from public.%I t where business_id=$1 and id=$2', v_table)
    into v_old using p_business, v_id;
  if v_old is null and p_payload ? 'expected_version' then raise exception 'El registro ya no existe.'; end if;
  if v_old is not null then perform tpv_private.check_version((v_old->>'version')::bigint, p_payload->>'expected_version'); end if;
  if v_table = 'tpv_cash_registers' and v_data->>'active' = 'false' and exists (
    select 1 from public.tpv_cash_sessions where business_id=p_business and register_id=v_id and closed_at is null
  ) then raise exception 'Cierra la jornada antes de desactivar la caja.'; end if;
  if v_table = 'tpv_tables' and v_data->>'active' = 'false' and exists (
    select 1 from public.tpv_orders where business_id=p_business and table_id=v_id and status in ('open','bill_requested')
  ) then raise exception 'La mesa tiene una comanda abierta.'; end if;

  select string_agg(format('%I', k), ',' order by k), string_agg(format('x.%I', k), ',' order by k),
         string_agg(format('%I=x.%I', k, k), ',' order by k)
  into v_cols, v_vals, v_sets from jsonb_object_keys(v_data) as keys(k);
  if v_old is null then
    execute format('insert into public.%1$I (business_id,id,%2$s) select $1,$2,%3$s from jsonb_populate_record(null::public.%1$I,$3) x returning to_jsonb(%1$I)',v_table,v_cols,v_vals)
      into v_new using p_business,v_id,v_data;
  else
    execute format('update public.%1$I t set %2$s from jsonb_populate_record(null::public.%1$I,$3) x where t.business_id=$1 and t.id=$2 returning to_jsonb(t)',v_table,v_sets)
      into v_new using p_business,v_id,v_data;
  end if;
  if v_table = 'tpv_roles' then perform tpv_private.ensure_admin(p_business); end if;
  return jsonb_build_object('id',v_id,'before',v_old,'after',v_new);
end;
$fn$;

-- Cotización determinista. Descuento repartido por diferencia de acumulados.
-- IVA y base de cada línea se redondean en el servidor, con numeric exacto.
create function tpv_private.order_quote(p_business uuid, p_order uuid)
returns jsonb language plpgsql stable set search_path = '' as $fn$
declare v_order public.tpv_orders%rowtype; v_total numeric; v_discount bigint; v_lines jsonb;
begin
  select * into v_order from public.tpv_orders where business_id=p_business and id=p_order;
  if not found then raise exception 'Comanda no encontrada.'; end if;
  select coalesce(sum(round(quantity*unit_price_cents)),0) into v_total
    from public.tpv_order_items where business_id=p_business and order_id=p_order and preparation_status<>'cancelled';
  if v_total > 999999999999 then raise exception 'La comanda supera el importe máximo admitido.'; end if;
  v_discount := case v_order.discount_kind when 'percent' then round(v_total*v_order.discount_value/100)
    when 'fixed' then v_order.discount_value else 0 end;
  if v_discount > v_total then raise exception 'El descuento supera el importe de la comanda.'; end if;
  with raw as (
    select i.*, round(i.quantity*i.unit_price_cents)::bigint as basis,
      sum(round(i.quantity*i.unit_price_cents)) over(order by i.id) as running
    from public.tpv_order_items i where i.business_id=p_business and i.order_id=p_order and i.preparation_status<>'cancelled'
  ), discounted as (
    select raw.*, case when v_total=0 then 0 else
      round(v_discount*running/v_total)-round(v_discount*(running-basis)/v_total) end::bigint as discount
    from raw
  ), netted as (
    select discounted.*, case when prices_include_tax then round((basis-discount)/(1+tax_rate/100))
      else basis-discount end::bigint as net from discounted
  ), amounts as (
    select netted.*, case when prices_include_tax then basis-discount-net
      else round(net*tax_rate/100) end::bigint as tax from netted
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',i.id,'product_id',i.product_id,'product_name',i.product_name,'quantity',i.quantity,
    'unit_price_cents',i.unit_price_cents,'tax_rate',i.tax_rate,'prices_include_tax',i.prices_include_tax,
    'notes',i.notes,'version',i.version,'station',i.station,'preparation_status',i.preparation_status,
    'net_cents',i.net,'tax_cents',i.tax,'total_cents',i.net+i.tax,'discount_cents',i.discount,
    'paid_quantity',coalesce(p.qty,0),'paid_net_cents',coalesce(p.net,0),
    'paid_tax_cents',coalesce(p.tax,0),'paid_discount_cents',coalesce(p.discount,0),
    'remaining_quantity',i.quantity-coalesce(p.qty,0)
  ) order by i.id),'[]'::jsonb) into v_lines
  from amounts i left join lateral (
    select sum(si.quantity) as qty,sum(si.net_cents) as net,sum(si.tax_cents) as tax,sum(si.discount_cents) as discount
    from public.tpv_sale_items si join public.tpv_sales s on s.business_id=si.business_id and s.id=si.sale_id
    where si.business_id=p_business and si.order_item_id=i.id and s.kind='sale'
  ) p on true;
  return jsonb_build_object('order',to_jsonb(v_order),'items',v_lines,
    'net_cents',(select coalesce(sum((x->>'net_cents')::bigint),0) from jsonb_array_elements(v_lines) x),
    'tax_cents',(select coalesce(sum((x->>'tax_cents')::bigint),0) from jsonb_array_elements(v_lines) x),
    'total_cents',(select coalesce(sum((x->>'total_cents')::bigint),0) from jsonb_array_elements(v_lines) x),
    'remaining_cents',(select coalesce(sum((x->>'net_cents')::bigint+(x->>'tax_cents')::bigint-
      (x->>'paid_net_cents')::bigint-(x->>'paid_tax_cents')::bigint),0) from jsonb_array_elements(v_lines) x));
end;
$fn$;

-- Selección parcial por cantidades. Redondear base e IVA independientemente
-- evita céntimos de impuesto negativos al fraccionar una línea muchas veces.
create function tpv_private.sale_plan(p_quote jsonb, p_selection jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_line jsonb; v_sel jsonb; v_qty numeric; v_full numeric; v_paid numeric;
  v_net bigint; v_tax bigint; v_discount bigint; v_items jsonb := '[]'::jsonb; v_count integer := 0;
begin
  if p_selection is not null then
    if jsonb_typeof(p_selection)<>'array' or jsonb_array_length(p_selection)=0 then raise exception 'Selecciona al menos una línea.'; end if;
    for v_sel in select value from jsonb_array_elements(p_selection) loop
      perform tpv_private.check_keys(v_sel,array['order_item_id','quantity']);
      if (v_sel->>'order_item_id') is null then raise exception 'Falta order_item_id.'; end if;
      perform tpv_private.quantity(v_sel->>'quantity');
    end loop;
    if (select count(*)<>count(distinct (value->>'order_item_id')::uuid) from jsonb_array_elements(p_selection)) then
      raise exception 'Hay líneas repetidas en la selección.';
    end if;
  end if;
  for v_line in select value from jsonb_array_elements(p_quote->'items') loop
    v_full := (v_line->>'quantity')::numeric; v_paid := (v_line->>'paid_quantity')::numeric;
    if p_selection is null then v_qty := v_full-v_paid;
    else
      select value into v_sel from jsonb_array_elements(p_selection) where (value->>'order_item_id')::uuid=(v_line->>'id')::uuid;
      if v_sel is null then continue; end if;
      v_qty := tpv_private.quantity(v_sel->>'quantity'); v_count := v_count+1;
    end if;
    if v_qty=0 then continue; end if;
    if v_qty<0 or v_paid+v_qty>v_full then raise exception 'Cantidad ya cobrada o superior a la pendiente.'; end if;
    v_net := round((v_line->>'net_cents')::numeric*(v_paid+v_qty)/v_full)-(v_line->>'paid_net_cents')::bigint;
    v_tax := round((v_line->>'tax_cents')::numeric*(v_paid+v_qty)/v_full)-(v_line->>'paid_tax_cents')::bigint;
    v_discount := round((v_line->>'discount_cents')::numeric*(v_paid+v_qty)/v_full)-(v_line->>'paid_discount_cents')::bigint;
    v_items := v_items || jsonb_build_array(v_line || jsonb_build_object('quantity',v_qty,
      'net_cents',v_net,'tax_cents',v_tax,'total_cents',v_net+v_tax,'discount_cents',v_discount));
  end loop;
  if p_selection is not null and v_count<>jsonb_array_length(p_selection) then raise exception 'Alguna línea no pertenece a esta comanda.'; end if;
  if jsonb_array_length(v_items)=0 then raise exception 'No quedan cantidades pendientes de cobrar.'; end if;
  return jsonb_build_object('items',v_items,
    'net_cents',(select sum((x->>'net_cents')::bigint) from jsonb_array_elements(v_items) x),
    'tax_cents',(select sum((x->>'tax_cents')::bigint) from jsonb_array_elements(v_items) x),
    'discount_cents',(select sum((x->>'discount_cents')::bigint) from jsonb_array_elements(v_items) x),
    'total_cents',(select sum((x->>'total_cents')::bigint) from jsonb_array_elements(v_items) x));
end;
$fn$;

create function tpv_private.cash_totals(p_business uuid,p_session uuid)
returns jsonb language plpgsql stable set search_path = '' as $fn$
declare v_session public.tpv_cash_sessions%rowtype; v_cash bigint; v_card bigint; v_bizum bigint; v_movements bigint;
begin
  select * into v_session from public.tpv_cash_sessions where business_id=p_business and id=p_session;
  if not found then raise exception 'Jornada no encontrada.'; end if;
  select coalesce(sum((case when p.kind='refund' then -1 else 1 end)*(p.amount_cents+p.tip_cents)) filter(where p.method='cash'),0),
    coalesce(sum((case when p.kind='refund' then -1 else 1 end)*(p.amount_cents+p.tip_cents)) filter(where p.method='card'),0),
    coalesce(sum((case when p.kind='refund' then -1 else 1 end)*(p.amount_cents+p.tip_cents)) filter(where p.method='bizum'),0)
  into v_cash,v_card,v_bizum from public.tpv_payments p join public.tpv_sales s on s.business_id=p.business_id and s.id=p.sale_id
    where s.business_id=p_business and s.cash_session_id=p_session;
  select coalesce(sum(case when kind='in' then amount_cents else -amount_cents end),0) into v_movements
    from public.tpv_cash_movements where business_id=p_business and cash_session_id=p_session;
  return jsonb_build_object('session',to_jsonb(v_session),'expected_cash_cents',v_session.opening_cash_cents+v_cash+v_movements,
    'expected_card_cents',v_card,'expected_bizum_cents',v_bizum);
end;
$fn$;

create function tpv_private.record_payments(p_business uuid,p_sale uuid,p_actor uuid,p_payments jsonb,p_total bigint,p_refund boolean)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v jsonb; v_amount bigint; v_tip bigint; v_tendered bigint; v_sum numeric := 0;
  v_enabled text[]; v_rows jsonb := '[]'::jsonb; v_payment public.tpv_payments%rowtype;
begin
  if p_payments is null or jsonb_typeof(p_payments)<>'array' or jsonb_array_length(p_payments)>20 then
    raise exception 'payments debe ser una lista de hasta 20 pagos.';
  end if;
  select enabled_payment_methods into v_enabled from public.tpv_businesses where id=p_business;
  for v in select value from jsonb_array_elements(p_payments) loop
    perform tpv_private.check_keys(v,array['method','amount_cents','tip_cents','tendered_cents','external_reference']);
    if v->>'method' is null or not (v->>'method'=any(v_enabled)) then raise exception 'Medio de pago no habilitado.'; end if;
    v_amount := tpv_private.cents(v->>'amount_cents'); v_tip := tpv_private.cents(coalesce(v->>'tip_cents','0'));
    if v_amount=0 or (p_refund and v_tip<>0) then raise exception 'Importe de pago o propina no válido.'; end if;
    if v->>'method'='cash' and not p_refund then
      v_tendered := tpv_private.cents(coalesce(v->>'tendered_cents',(v_amount+v_tip)::text));
      if v_tendered<v_amount+v_tip then raise exception 'Efectivo entregado insuficiente.'; end if;
    else
      if v->>'tendered_cents' is not null then raise exception 'tendered_cents solo se usa en cobros en efectivo.'; end if;
      v_tendered := null;
    end if;
    insert into public.tpv_payments(business_id,sale_id,actor_id,method,kind,amount_cents,tip_cents,tendered_cents,change_cents,external_reference)
    values(p_business,p_sale,p_actor,v->>'method',case when p_refund then 'refund' else 'collection' end,
      v_amount,v_tip,v_tendered,coalesce(v_tendered-v_amount-v_tip,0),v->>'external_reference') returning * into v_payment;
    v_rows := v_rows || jsonb_build_array(to_jsonb(v_payment)); v_sum := v_sum+v_amount;
  end loop;
  if v_sum<>p_total then raise exception using errcode='22023',message='Los pagos no coinciden con el total calculado por el servidor.'; end if;
  return v_rows;
end;
$fn$;

-- Emisión técnica exclusivamente DEMO. No hay un interruptor de producción.
create function tpv_private.issue_test_document(p_business uuid,p_sale uuid,p_type text)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_business public.tpv_businesses%rowtype; v_sale public.tpv_sales%rowtype;
  v_series public.tpv_document_series%rowtype; v_document public.tpv_documents%rowtype;
  v_code text; v_year integer; v_original uuid; v_content jsonb;
begin
  select * into v_business from public.tpv_businesses where id=p_business;
  select * into v_sale from public.tpv_sales where business_id=p_business and id=p_sale;
  if not found then raise exception 'Venta no encontrada.'; end if;
  select * into v_document from public.tpv_documents where business_id=p_business and sale_id=p_sale;
  if found then return to_jsonb(v_document); end if;
  if v_sale.kind='refund' then
    p_type := 'rectifying';
    select id into v_original from public.tpv_documents where business_id=p_business and sale_id=v_sale.original_sale_id;
    if v_original is null then raise exception 'La venta original no tiene documento de prueba.'; end if;
  elsif p_type is null or p_type not in ('simplified','invoice') then raise exception 'Tipo de documento no válido.'; end if;
  v_code := case p_type when 'invoice' then 'DEMO-F' when 'rectifying' then 'DEMO-R' else 'DEMO-T' end;
  v_year := extract(year from clock_timestamp() at time zone v_business.timezone)::integer;
  insert into public.tpv_document_series(business_id,code,document_type,fiscal_year)
    values(p_business,v_code,p_type,v_year) on conflict (business_id,code,fiscal_year) do nothing;
  select * into v_series from public.tpv_document_series
    where business_id=p_business and code=v_code and fiscal_year=v_year for update;
  if not v_series.active or v_series.document_type<>p_type then raise exception 'Serie de pruebas no disponible.'; end if;
  v_content := jsonb_build_object('environment','test','notice','DOCUMENTO DE PRUEBA — SIN VALIDEZ FISCAL',
    'sale',to_jsonb(v_sale),'footer',v_business.ticket_footer,
    'items',(select coalesce(jsonb_agg(to_jsonb(si) order by si.id),'[]'::jsonb) from public.tpv_sale_items si where business_id=p_business and sale_id=p_sale),
    'taxes',(select coalesce(jsonb_agg(to_jsonb(st) order by st.tax_rate),'[]'::jsonb) from public.tpv_sale_taxes st where business_id=p_business and sale_id=p_sale),
    'payments',(select coalesce(jsonb_agg(to_jsonb(p) order by p.created_at,p.id),'[]'::jsonb) from public.tpv_payments p where business_id=p_business and sale_id=p_sale));
  insert into public.tpv_documents(business_id,sale_id,series_id,number,document_type,original_document_id,issuer_snapshot,customer_snapshot,content_snapshot)
  values(p_business,p_sale,v_series.id,v_series.next_number,p_type,v_original,
    jsonb_build_object('display_name',v_business.display_name,'legal_name',v_business.legal_name,'tax_id',v_business.tax_id,
      'address',v_business.address,'country_code',v_business.country_code,'currency',v_business.currency,'logo_path',v_business.logo_path),
    v_sale.customer_snapshot,v_content) returning * into v_document;
  update public.tpv_document_series set next_number=next_number+1 where id=v_series.id;
  return to_jsonb(v_document);
end;
$fn$;

create function tpv_private.manage_access(p_business uuid,p_command text,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_member public.tpv_members%rowtype; v_id uuid; v_new jsonb; v_old jsonb; v_permissions jsonb;
begin
  if p_command='member.assign' then
    perform tpv_private.check_keys(p_payload,array['user_id','role_id','display_name','active','expected_version']);
    v_id := (p_payload->>'user_id')::uuid;
    select * into v_member from public.tpv_members where business_id=p_business and user_id=v_id;
    v_old := case when found then to_jsonb(v_member) else null end;
    if v_old is not null then perform tpv_private.check_version(v_member.version,p_payload->>'expected_version');
    elsif p_payload ? 'expected_version' then raise exception 'El miembro no existe.'; end if;
    -- El usuario debe existir previamente en Supabase Auth. Nunca se crean contraseñas aquí.
    if not exists(select 1 from public.tpv_roles where business_id=p_business and id=(p_payload->>'role_id')::uuid and active) then
      raise exception 'Rol inexistente, de otro negocio o inactivo.';
    end if;
    insert into public.tpv_members(business_id,user_id,role_id,display_name,active)
    values(p_business,v_id,(p_payload->>'role_id')::uuid,p_payload->>'display_name',coalesce((p_payload->>'active')::boolean,true))
    on conflict(business_id,user_id) do update set role_id=excluded.role_id,display_name=excluded.display_name,active=excluded.active
    returning to_jsonb(tpv_members) into v_new;
  elsif p_command='role.permissions' then
    perform tpv_private.check_keys(p_payload,array['role_id','expected_version','permissions']);
    v_id := (p_payload->>'role_id')::uuid; v_permissions := p_payload->'permissions';
    select to_jsonb(r) into v_old from public.tpv_roles r where business_id=p_business and id=v_id;
    if v_old is null then raise exception 'Rol no encontrado.'; end if;
    perform tpv_private.check_version((v_old->>'version')::bigint,p_payload->>'expected_version');
    if v_permissions is null or jsonb_typeof(v_permissions)<>'array' then raise exception 'permissions debe ser una lista.'; end if;
    if exists(select 1 from jsonb_array_elements(v_permissions) x where jsonb_typeof(x)<>'string') then raise exception 'Cada permiso debe ser texto.'; end if;
    if (select count(*)<>count(distinct value) from jsonb_array_elements_text(v_permissions)) then raise exception 'Hay permisos repetidos.'; end if;
    if exists(select 1 from jsonb_array_elements_text(v_permissions) x(code) where not exists(select 1 from public.tpv_permissions p where p.code=x.code)) then
      raise exception 'Hay permisos desconocidos.';
    end if;
    v_old := v_old || jsonb_build_object('permissions',(select coalesce(jsonb_agg(permission_code order by permission_code),'[]'::jsonb) from public.tpv_role_permissions where business_id=p_business and role_id=v_id));
    delete from public.tpv_role_permissions where business_id=p_business and role_id=v_id;
    insert into public.tpv_role_permissions(business_id,role_id,permission_code)
      select p_business,v_id,value from jsonb_array_elements_text(v_permissions);
    update public.tpv_roles set name=name where business_id=p_business and id=v_id returning to_jsonb(tpv_roles) into v_new;
    v_new := v_new || jsonb_build_object('permissions',v_permissions);
  else raise exception 'Comando de acceso desconocido.'; end if;
  perform tpv_private.ensure_admin(p_business);
  return jsonb_build_object('id',v_id,'before',v_old,'after',v_new);
end;
$fn$;

create function tpv_private.update_settings(p_business uuid,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_old jsonb; v_new jsonb; v_data jsonb := p_payload->'data'; v_sets text;
begin
  perform tpv_private.check_keys(p_payload,array['expected_version','data']);
  perform tpv_private.check_keys(v_data,array['display_name','legal_name','tax_id','address','timezone','locale','logo_path','theme',
    'default_document_type','prices_include_tax','allow_negative_stock','enabled_payment_methods','features','ticket_footer']);
  if v_data='{}'::jsonb then raise exception 'No hay ajustes que guardar.'; end if;
  select to_jsonb(b) into v_old from public.tpv_businesses b where id=p_business;
  perform tpv_private.check_version((v_old->>'version')::bigint,p_payload->>'expected_version');
  if v_data ? 'timezone' and not exists(select 1 from pg_catalog.pg_timezone_names where name=v_data->>'timezone') then raise exception 'Zona horaria no válida.'; end if;
  if v_data ? 'prices_include_tax' and v_data->'prices_include_tax' is distinct from v_old->'prices_include_tax'
    and exists(select 1 from public.tpv_orders where business_id=p_business and status in ('open','bill_requested')) then
    raise exception 'Cierra las comandas antes de cambiar el modo de precios con/sin IVA.';
  end if;
  select string_agg(format('%I=x.%I',k,k),',' order by k) into v_sets from jsonb_object_keys(v_data) as keys(k);
  execute format('update public.tpv_businesses b set %s from jsonb_populate_record(null::public.tpv_businesses,$2) x where b.id=$1 returning to_jsonb(b)',v_sets)
    into v_new using p_business,v_data;
  return jsonb_build_object('id',p_business,'before',v_old,'after',v_new);
end;
$fn$;

-- Todas estas rutinas privadas se ejecutan dentro de tpv_execute y su bloqueo.
create function tpv_private.order_command(p_business uuid,p_actor uuid,p_device uuid,p_command text,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_order public.tpv_orders%rowtype; v_target public.tpv_orders%rowtype;
  v_item public.tpv_order_items%rowtype; v_product public.tpv_products%rowtype;
  v_id uuid; v_order_id uuid; v_table uuid; v_tax numeric; v_include boolean; v_old jsonb;
  v_kind text; v_value numeric; v_status text; v_selection jsonb; v_count integer := 0;
begin
  if p_command='order.open' then
    perform tpv_private.check_keys(p_payload,array['id','table_id','label','guests','notes']);
    v_table := (p_payload->>'table_id')::uuid;
    if v_table is not null and not exists(select 1 from public.tpv_tables t join public.tpv_zones z on z.business_id=t.business_id and z.id=t.zone_id
      where t.business_id=p_business and t.id=v_table and t.active and z.active) then raise exception 'Mesa o zona no disponible.'; end if;
    insert into public.tpv_orders(id,business_id,table_id,device_id,opened_by,label,guests,notes)
    values(coalesce((p_payload->>'id')::uuid,gen_random_uuid()),p_business,v_table,p_device,p_actor,p_payload->>'label',
      coalesce((p_payload->>'guests')::integer,1),coalesce(p_payload->>'notes','')) returning * into v_order;
    return jsonb_build_object('id',v_order.id,'order',to_jsonb(v_order));
  end if;

  -- Preparación puede continuar aunque se haya cobrado; nunca sobre anuladas.
  if p_command='preparation.set' then
    perform tpv_private.check_keys(p_payload,array['item_id','expected_version','status']);
    select * into v_item from public.tpv_order_items where business_id=p_business and id=(p_payload->>'item_id')::uuid;
    if not found then raise exception 'Línea no encontrada.'; end if;
    perform tpv_private.check_version(v_item.version,p_payload->>'expected_version');
    v_status := p_payload->>'status';
    if v_item.sent_at is null or v_item.preparation_status in ('cancelled','served') or not exists(
      select 1 from public.tpv_orders where business_id=p_business and id=v_item.order_id and status<>'cancelled'
    ) then raise exception 'La línea no está disponible para preparación.'; end if;
    if v_status is null or not (
      (v_item.preparation_status='pending' and v_status in ('preparing','ready','served')) or
      (v_item.preparation_status='preparing' and v_status in ('ready','served')) or
      (v_item.preparation_status='ready' and v_status='served')
    ) then raise exception 'Transición de preparación no válida.'; end if;
    insert into public.tpv_preparation_events(business_id,order_item_id,actor_id,previous_status,new_status)
      values(p_business,v_item.id,p_actor,v_item.preparation_status,v_status);
    update public.tpv_order_items set preparation_status=v_status where id=v_item.id returning * into v_item;
    return jsonb_build_object('id',v_item.id,'item',to_jsonb(v_item));
  end if;

  v_order_id := coalesce((p_payload->>'order_id')::uuid,(p_payload->>'id')::uuid,(p_payload->>'source_id')::uuid);
  select * into v_order from public.tpv_orders where business_id=p_business and id=v_order_id;
  if not found or v_order.status not in ('open','bill_requested') then raise exception 'Comanda inexistente o cerrada.'; end if;
  perform tpv_private.check_version(v_order.version,p_payload->>'expected_version');
  v_old := to_jsonb(v_order);
  if p_command in ('item.add','item.update','item.cancel','order.discount','order.cancel','order.merge') and exists(
    select 1 from public.tpv_sales where business_id=p_business and order_id=v_order.id and kind='sale'
  ) then raise exception 'La composición queda fijada tras el primer cobro. Completa o devuelve los cobros existentes.'; end if;

  case p_command
    when 'order.update' then
      perform tpv_private.check_keys(p_payload,array['id','expected_version','label','guests','notes']);
      update public.tpv_orders set label=case when p_payload?'label' then p_payload->>'label' else label end,
        guests=case when p_payload?'guests' then (p_payload->>'guests')::integer else guests end,
        notes=case when p_payload?'notes' then p_payload->>'notes' else notes end where id=v_order.id returning * into v_order;
    when 'order.bill' then
      perform tpv_private.check_keys(p_payload,array['id','expected_version','requested']);
      if jsonb_typeof(p_payload->'requested') is distinct from 'boolean' then raise exception 'requested debe ser booleano.'; end if;
      update public.tpv_orders set status=case when (p_payload->>'requested')::boolean then 'bill_requested' else 'open' end
        where id=v_order.id returning * into v_order;
    when 'order.move' then
      perform tpv_private.check_keys(p_payload,array['id','expected_version','table_id']);
      v_table := (p_payload->>'table_id')::uuid;
      if v_table is not null and not exists(select 1 from public.tpv_tables t join public.tpv_zones z on z.business_id=t.business_id and z.id=t.zone_id
        where t.business_id=p_business and t.id=v_table and t.active and z.active) then raise exception 'Mesa no disponible.'; end if;
      update public.tpv_orders set table_id=v_table where id=v_order.id returning * into v_order;
    when 'order.discount' then
      perform tpv_private.check_keys(p_payload,array['id','expected_version','kind','value','reason']);
      v_kind := p_payload->>'kind';
      if v_kind is null or v_kind not in ('none','percent','fixed') then raise exception 'Descuento no válido.'; end if;
      if v_kind='fixed' then v_value := tpv_private.cents(p_payload->>'value');
      elsif v_kind='percent' then
        if p_payload->>'value' is null or p_payload->>'value' !~ '^[0-9]{1,3}(\.[0-9]{1,4})?$' then raise exception 'Porcentaje inválido.'; end if;
        v_value := (p_payload->>'value')::numeric;
        if v_value>100 then raise exception 'El porcentaje supera 100.'; end if;
      else v_value := 0; end if;
      if v_value>0 and coalesce(length(btrim(p_payload->>'reason')),0)=0 then raise exception 'Indica el motivo del descuento.'; end if;
      update public.tpv_orders set discount_kind=v_kind,discount_value=v_value,discount_reason=p_payload->>'reason',
        discount_authorized_by=case when v_value>0 then p_actor else null end where id=v_order.id returning * into v_order;
      perform tpv_private.order_quote(p_business,v_order.id);
    when 'item.add' then
      perform tpv_private.check_keys(p_payload,array['order_id','expected_version','item_id','product_id','quantity','notes']);
      if (select count(*) from public.tpv_order_items where business_id=p_business and order_id=v_order.id)>=500 then raise exception 'Máximo 500 líneas por comanda.'; end if;
      select * into v_product from public.tpv_products where business_id=p_business and id=(p_payload->>'product_id')::uuid and active;
      if not found then raise exception 'Producto no disponible.'; end if;
      if not exists(select 1 from public.tpv_categories where business_id=p_business and id=v_product.category_id and active) then raise exception 'Categoría no disponible.'; end if;
      select rate into v_tax from public.tpv_tax_rates where business_id=p_business and id=v_product.tax_rate_id and active;
      if not found then raise exception 'Impuesto no disponible.'; end if;
      select prices_include_tax into v_include from public.tpv_businesses where id=p_business;
      insert into public.tpv_order_items(id,business_id,order_id,product_id,product_name,quantity,unit_price_cents,tax_rate,prices_include_tax,notes,station)
      values(coalesce((p_payload->>'item_id')::uuid,gen_random_uuid()),p_business,v_order.id,v_product.id,v_product.name,
        tpv_private.quantity(p_payload->>'quantity'),v_product.unit_price_cents,v_tax,v_include,coalesce(p_payload->>'notes',''),v_product.preparation_station)
      returning * into v_item;
    when 'item.update', 'item.cancel' then
      if p_command='item.update' then
        perform tpv_private.check_keys(p_payload,array['order_id','expected_version','item_id','item_version','quantity','notes']);
      else
        perform tpv_private.check_keys(p_payload,array['order_id','expected_version','item_id','item_version','reason']);
      end if;
      select * into v_item from public.tpv_order_items where business_id=p_business and order_id=v_order.id and id=(p_payload->>'item_id')::uuid;
      if not found or v_item.preparation_status='cancelled' then raise exception 'Línea no disponible.'; end if;
      perform tpv_private.check_version(v_item.version,p_payload->>'item_version');
      if p_command='item.update' then
        if v_item.sent_at is not null and p_payload?'quantity' then raise exception 'Línea enviada: anúlala con autorización y añade otra para cambiar cantidad.'; end if;
        update public.tpv_order_items set quantity=case when p_payload?'quantity' then tpv_private.quantity(p_payload->>'quantity') else quantity end,
          notes=case when p_payload?'notes' then p_payload->>'notes' else notes end where id=v_item.id returning * into v_item;
      else
        if coalesce(length(btrim(p_payload->>'reason')),0)=0 then raise exception 'Indica el motivo de la anulación.'; end if;
        insert into public.tpv_preparation_events(business_id,order_item_id,actor_id,previous_status,new_status)
          values(p_business,v_item.id,p_actor,v_item.preparation_status,'cancelled');
        update public.tpv_order_items set preparation_status='cancelled',cancelled_by=p_actor,cancellation_reason=p_payload->>'reason'
          where id=v_item.id returning * into v_item;
      end if;
    when 'order.send' then
      perform tpv_private.check_keys(p_payload,array['id','expected_version','item_ids']);
      v_selection := p_payload->'item_ids';
      if v_selection is not null and (jsonb_typeof(v_selection)<>'array' or jsonb_array_length(v_selection)=0) then raise exception 'item_ids debe ser una lista no vacía.'; end if;
      if v_selection is not null and exists(select 1 from jsonb_array_elements_text(v_selection) x(id)
        where not exists(select 1 from public.tpv_order_items where business_id=p_business and order_id=v_order.id and id=x.id::uuid)) then raise exception 'Línea de otra comanda.'; end if;
      for v_item in select * from public.tpv_order_items where business_id=p_business and order_id=v_order.id
        and preparation_status<>'cancelled' and sent_at is null and
        (v_selection is null or id in(select value::uuid from jsonb_array_elements_text(v_selection))) order by id
      loop
        v_status := case when v_item.station='none' then 'served' else 'pending' end;
        insert into public.tpv_preparation_events(business_id,order_item_id,actor_id,previous_status,new_status)
          values(p_business,v_item.id,p_actor,v_item.preparation_status,v_status);
        update public.tpv_order_items set sent_at=clock_timestamp(),preparation_status=v_status where id=v_item.id;
        v_count := v_count+1;
      end loop;
      v_item := null;
    when 'order.cancel' then
      perform tpv_private.check_keys(p_payload,array['id','expected_version','reason']);
      if coalesce(length(btrim(p_payload->>'reason')),0)=0 then raise exception 'Indica el motivo de la anulación.'; end if;
      for v_item in select * from public.tpv_order_items where business_id=p_business and order_id=v_order.id and preparation_status<>'cancelled' loop
        insert into public.tpv_preparation_events(business_id,order_item_id,actor_id,previous_status,new_status)
          values(p_business,v_item.id,p_actor,v_item.preparation_status,'cancelled');
        update public.tpv_order_items set preparation_status='cancelled',cancelled_by=p_actor,cancellation_reason=p_payload->>'reason' where id=v_item.id;
      end loop;
      update public.tpv_orders set status='cancelled',closed_at=clock_timestamp(),notes=notes || E'\nAnulación: ' || (p_payload->>'reason')
        where id=v_order.id returning * into v_order;
      v_item := null;
    when 'order.merge' then
      perform tpv_private.check_keys(p_payload,array['source_id','expected_version','target_id','target_version']);
      select * into v_target from public.tpv_orders where business_id=p_business and id=(p_payload->>'target_id')::uuid;
      if not found or v_target.id=v_order.id or v_target.status not in ('open','bill_requested') then raise exception 'Comanda destino no válida.'; end if;
      perform tpv_private.check_version(v_target.version,p_payload->>'target_version');
      if v_order.discount_value<>0 or v_target.discount_value<>0 or exists(select 1 from public.tpv_sales where business_id=p_business and order_id=v_target.id) then
        raise exception 'Une comandas antes de aplicar descuentos o realizar cobros.';
      end if;
      if (select count(*) from public.tpv_order_items where business_id=p_business and order_id in(v_order.id,v_target.id))>500 then raise exception 'La unión supera 500 líneas.'; end if;
      if (select count(distinct prices_include_tax) from public.tpv_order_items where business_id=p_business and order_id in(v_order.id,v_target.id) and preparation_status<>'cancelled')>1 then raise exception 'Las comandas usan distintos modos de IVA.'; end if;
      update public.tpv_order_items set order_id=v_target.id where business_id=p_business and order_id=v_order.id;
      update public.tpv_orders set guests=guests+v_order.guests where id=v_target.id returning * into v_target;
      update public.tpv_orders set status='closed',closed_at=clock_timestamp(),notes=notes || E'\nUnida a: ' || v_target.id::text
        where id=v_order.id returning * into v_order;
      return jsonb_build_object('id',v_target.id,'source',to_jsonb(v_order),'order',to_jsonb(v_target));
    else raise exception 'Comando de comanda desconocido.';
  end case;
  if p_command in('item.add','item.update','item.cancel','order.send') then
    update public.tpv_orders set notes=notes where id=v_order.id returning * into v_order;
    perform tpv_private.order_quote(p_business,v_order.id);
  end if;
  return jsonb_build_object('id',v_order.id,'before',v_old,'order',to_jsonb(v_order),
    'item',case when v_item.id is not null then to_jsonb(v_item) else null end,'sent_count',v_count);
end;
$fn$;

create function tpv_private.checkout(p_business uuid,p_actor uuid,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_order public.tpv_orders%rowtype; v_business public.tpv_businesses%rowtype;
  v_session public.tpv_cash_sessions%rowtype; v_sale public.tpv_sales%rowtype;
  v_item public.tpv_sale_items%rowtype; v_product public.tpv_products%rowtype;
  v_quote jsonb; v_plan jsonb; v jsonb; v_payments jsonb; v_document jsonb; v_customer jsonb;
  v_type text; v_stock numeric;
begin
  perform tpv_private.check_keys(p_payload,array['order_id','expected_version','cash_session_id','items','payments','customer','document_type']);
  perform tpv_private.require_permission(p_business,'documents.issue');
  select * into v_order from public.tpv_orders where business_id=p_business and id=(p_payload->>'order_id')::uuid;
  if not found or v_order.status not in('open','bill_requested') then raise exception 'La comanda no está abierta.'; end if;
  perform tpv_private.check_version(v_order.version,p_payload->>'expected_version');
  select * into v_business from public.tpv_businesses where id=p_business;
  select * into v_session from public.tpv_cash_sessions where business_id=p_business and id=(p_payload->>'cash_session_id')::uuid and closed_at is null;
  if not found or not exists(select 1 from public.tpv_cash_registers where business_id=p_business and id=v_session.register_id and active) then raise exception 'Selecciona una jornada de caja abierta.'; end if;
  v_customer := coalesce(p_payload->'customer','{}'::jsonb);
  perform tpv_private.check_keys(v_customer,array['name','tax_id','address','email']);
  v_type := coalesce(p_payload->>'document_type',v_business.default_document_type);
  if v_type='invoice' and (coalesce(length(btrim(v_customer->>'name')),0)=0 or
    coalesce(length(btrim(v_customer->>'tax_id')),0)=0 or coalesce(length(btrim(v_customer->>'address')),0)=0) then
    raise exception 'Para probar una factura completa indica nombre, NIF y dirección del cliente.';
  end if;
  v_quote := tpv_private.order_quote(p_business,v_order.id);
  v_plan := tpv_private.sale_plan(v_quote,p_payload->'items');
  insert into public.tpv_sales(business_id,order_id,cash_session_id,actor_id,currency,net_cents,tax_cents,total_cents,discount_cents,customer_snapshot)
  values(p_business,v_order.id,v_session.id,p_actor,v_business.currency,(v_plan->>'net_cents')::bigint,
    (v_plan->>'tax_cents')::bigint,(v_plan->>'total_cents')::bigint,(v_plan->>'discount_cents')::bigint,v_customer) returning * into v_sale;
  for v in select value from jsonb_array_elements(v_plan->'items') loop
    insert into public.tpv_sale_items(business_id,sale_id,order_id,order_item_id,product_id,product_name,quantity,
      unit_price_cents,prices_include_tax,tax_rate,discount_cents,net_cents,tax_cents,total_cents,notes)
    values(p_business,v_sale.id,v_order.id,(v->>'id')::uuid,(v->>'product_id')::uuid,v->>'product_name',
      (v->>'quantity')::numeric,(v->>'unit_price_cents')::bigint,(v->>'prices_include_tax')::boolean,(v->>'tax_rate')::numeric,
      (v->>'discount_cents')::bigint,(v->>'net_cents')::bigint,(v->>'tax_cents')::bigint,(v->>'total_cents')::bigint,v->>'notes') returning * into v_item;
    select * into v_product from public.tpv_products where business_id=p_business and id=v_item.product_id for update;
    if v_product.track_stock then
      v_stock := v_product.stock_quantity-v_item.quantity;
      if v_stock<0 and not v_business.allow_negative_stock then raise exception 'Stock insuficiente para %.',v_product.name; end if;
      update public.tpv_products set stock_quantity=v_stock where id=v_product.id;
      insert into public.tpv_inventory_movements(business_id,product_id,sale_item_id,actor_id,kind,quantity_delta,reason)
        values(p_business,v_product.id,v_item.id,p_actor,'sale',-v_item.quantity,'Venta ' || v_sale.id::text);
    end if;
  end loop;
  insert into public.tpv_sale_taxes(business_id,sale_id,tax_rate,net_cents,tax_cents)
    select p_business,v_sale.id,tax_rate,sum(net_cents),sum(tax_cents) from public.tpv_sale_items
    where business_id=p_business and sale_id=v_sale.id group by tax_rate;
  v_payments := tpv_private.record_payments(p_business,v_sale.id,p_actor,p_payload->'payments',v_sale.total_cents,false);
  v_document := tpv_private.issue_test_document(p_business,v_sale.id,v_type);
  update public.tpv_cash_sessions set closing_notes=closing_notes where id=v_session.id;
  v_quote := tpv_private.order_quote(p_business,v_order.id);
  if not exists(select 1 from jsonb_array_elements(v_quote->'items') x where (x->>'remaining_quantity')::numeric>0) then
    update public.tpv_orders set status='closed',closed_at=clock_timestamp() where id=v_order.id returning * into v_order;
  else update public.tpv_orders set status='bill_requested' where id=v_order.id returning * into v_order; end if;
  return jsonb_build_object('id',v_sale.id,'sale',to_jsonb(v_sale),'payments',v_payments,'document',v_document,'order',to_jsonb(v_order));
end;
$fn$;

create function tpv_private.refund(p_business uuid,p_actor uuid,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_original public.tpv_sales%rowtype; v_sale public.tpv_sales%rowtype;
  v_item public.tpv_sale_items%rowtype; v_new_item public.tpv_sale_items%rowtype;
  v_session public.tpv_cash_sessions%rowtype; v_business public.tpv_businesses%rowtype;
  v_sel jsonb; v_selection jsonb := p_payload->'items'; v_plan jsonb := '[]'::jsonb; v jsonb;
  v_refunded record; v_qty numeric; v_net bigint; v_tax bigint; v_discount bigint;
  v_count integer := 0; v_restock boolean := coalesce((p_payload->>'restock')::boolean,false);
  v_payments jsonb; v_document jsonb;
begin
  perform tpv_private.check_keys(p_payload,array['sale_id','cash_session_id','items','payments','reason','restock']);
  perform tpv_private.require_permission(p_business,'documents.issue');
  if coalesce(length(btrim(p_payload->>'reason')),0)=0 then raise exception 'Indica el motivo de la devolución.'; end if;
  select * into v_original from public.tpv_sales where business_id=p_business and id=(p_payload->>'sale_id')::uuid and kind='sale';
  if not found then raise exception 'Venta original no encontrada.'; end if;
  select * into v_session from public.tpv_cash_sessions where business_id=p_business and id=(p_payload->>'cash_session_id')::uuid and closed_at is null;
  if not found or not exists(select 1 from public.tpv_cash_registers where business_id=p_business and id=v_session.register_id and active) then raise exception 'Selecciona una jornada abierta para la devolución.'; end if;
  select * into v_business from public.tpv_businesses where id=p_business;
  if v_selection is not null then
    if jsonb_typeof(v_selection)<>'array' or jsonb_array_length(v_selection)=0 then raise exception 'Selecciona líneas para devolver.'; end if;
    for v_sel in select value from jsonb_array_elements(v_selection) loop
      perform tpv_private.check_keys(v_sel,array['sale_item_id','quantity']);
      if v_sel->>'sale_item_id' is null then raise exception 'Falta sale_item_id.'; end if;
      perform tpv_private.quantity(v_sel->>'quantity');
    end loop;
    if (select count(*)<>count(distinct (value->>'sale_item_id')::uuid) from jsonb_array_elements(v_selection)) then raise exception 'Líneas repetidas.'; end if;
  end if;
  for v_item in select * from public.tpv_sale_items where business_id=p_business and sale_id=v_original.id order by id loop
    select coalesce(sum(quantity),0) as qty,coalesce(sum(net_cents),0) as net,coalesce(sum(tax_cents),0) as tax,
      coalesce(sum(discount_cents),0) as discount into v_refunded from public.tpv_sale_items
      where business_id=p_business and original_sale_item_id=v_item.id;
    if v_selection is null then v_qty := v_item.quantity-v_refunded.qty;
    else
      select value into v_sel from jsonb_array_elements(v_selection) where (value->>'sale_item_id')::uuid=v_item.id;
      if v_sel is null then continue; end if;
      v_qty := tpv_private.quantity(v_sel->>'quantity'); v_count := v_count+1;
    end if;
    if v_qty=0 then continue; end if;
    if v_qty<0 or v_refunded.qty+v_qty>v_item.quantity then raise exception 'La cantidad ya fue devuelta o supera la vendida.'; end if;
    v_net := round(v_item.net_cents::numeric*(v_refunded.qty+v_qty)/v_item.quantity)-v_refunded.net;
    v_tax := round(v_item.tax_cents::numeric*(v_refunded.qty+v_qty)/v_item.quantity)-v_refunded.tax;
    v_discount := round(v_item.discount_cents::numeric*(v_refunded.qty+v_qty)/v_item.quantity)-v_refunded.discount;
    v_plan := v_plan || jsonb_build_array(to_jsonb(v_item) || jsonb_build_object('quantity',v_qty,'net_cents',v_net,
      'tax_cents',v_tax,'total_cents',v_net+v_tax,'discount_cents',v_discount));
  end loop;
  if v_selection is not null and v_count<>jsonb_array_length(v_selection) then raise exception 'Línea de otra venta.'; end if;
  if jsonb_array_length(v_plan)=0 then raise exception 'La venta ya está devuelta por completo.'; end if;
  insert into public.tpv_sales(business_id,cash_session_id,actor_id,kind,original_sale_id,reason,currency,net_cents,tax_cents,total_cents,discount_cents,customer_snapshot)
  select p_business,v_session.id,p_actor,'refund',v_original.id,p_payload->>'reason',v_original.currency,
    sum((x->>'net_cents')::bigint),sum((x->>'tax_cents')::bigint),sum((x->>'total_cents')::bigint),sum((x->>'discount_cents')::bigint),v_original.customer_snapshot
    from jsonb_array_elements(v_plan) x returning * into v_sale;
  for v in select value from jsonb_array_elements(v_plan) loop
    insert into public.tpv_sale_items(business_id,sale_id,product_id,original_sale_item_id,product_name,quantity,unit_price_cents,
      prices_include_tax,tax_rate,discount_cents,net_cents,tax_cents,total_cents,notes)
    values(p_business,v_sale.id,(v->>'product_id')::uuid,(v->>'id')::uuid,v->>'product_name',(v->>'quantity')::numeric,
      (v->>'unit_price_cents')::bigint,(v->>'prices_include_tax')::boolean,(v->>'tax_rate')::numeric,
      (v->>'discount_cents')::bigint,(v->>'net_cents')::bigint,(v->>'tax_cents')::bigint,(v->>'total_cents')::bigint,p_payload->>'reason') returning * into v_new_item;
    if v_restock and exists(select 1 from public.tpv_inventory_movements where business_id=p_business and sale_item_id=(v->>'id')::uuid and kind='sale') then
      update public.tpv_products set stock_quantity=stock_quantity+v_new_item.quantity where business_id=p_business and id=v_new_item.product_id;
      insert into public.tpv_inventory_movements(business_id,product_id,sale_item_id,actor_id,kind,quantity_delta,reason)
        values(p_business,v_new_item.product_id,v_new_item.id,p_actor,'return',v_new_item.quantity,p_payload->>'reason');
    end if;
  end loop;
  insert into public.tpv_sale_taxes(business_id,sale_id,tax_rate,net_cents,tax_cents)
    select p_business,v_sale.id,tax_rate,sum(net_cents),sum(tax_cents) from public.tpv_sale_items
    where business_id=p_business and sale_id=v_sale.id group by tax_rate;
  v_payments := tpv_private.record_payments(p_business,v_sale.id,p_actor,p_payload->'payments',v_sale.total_cents,true);
  if (tpv_private.cash_totals(p_business,v_session.id)->>'expected_cash_cents')::bigint<0 then raise exception 'Efectivo insuficiente en caja para esta devolución.'; end if;
  v_document := tpv_private.issue_test_document(p_business,v_sale.id,'rectifying');
  update public.tpv_cash_sessions set closing_notes=closing_notes where id=v_session.id;
  return jsonb_build_object('id',v_sale.id,'sale',to_jsonb(v_sale),'payments',v_payments,'document',v_document);
end;
$fn$;

create function tpv_private.cash_command(p_business uuid,p_actor uuid,p_command text,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_session public.tpv_cash_sessions%rowtype; v_id uuid; v_amount bigint;
  v_expected jsonb; v_cash bigint; v_card bigint; v_bizum bigint; v_zone text; v_movement jsonb;
begin
  if p_command='cash.open' then
    perform tpv_private.check_keys(p_payload,array['id','register_id','business_date','opening_cash_cents']);
    if not exists(select 1 from public.tpv_cash_registers where business_id=p_business and id=(p_payload->>'register_id')::uuid and active) then raise exception 'Caja no disponible.'; end if;
    select timezone into v_zone from public.tpv_businesses where id=p_business;
    insert into public.tpv_cash_sessions(id,business_id,register_id,business_date,opened_by,opening_cash_cents)
    values(coalesce((p_payload->>'id')::uuid,gen_random_uuid()),p_business,(p_payload->>'register_id')::uuid,
      coalesce((p_payload->>'business_date')::date,(clock_timestamp() at time zone v_zone)::date),p_actor,
      tpv_private.cents(p_payload->>'opening_cash_cents')) returning * into v_session;
    return jsonb_build_object('id',v_session.id,'session',to_jsonb(v_session));
  end if;
  select * into v_session from public.tpv_cash_sessions where business_id=p_business and id=(p_payload->>'session_id')::uuid;
  if not found or v_session.closed_at is not null then raise exception 'Jornada no disponible o cerrada.'; end if;
  perform tpv_private.check_version(v_session.version,p_payload->>'expected_version');
  if p_command='cash.move' then
    perform tpv_private.check_keys(p_payload,array['session_id','expected_version','kind','amount_cents','reason']);
    if coalesce(length(btrim(p_payload->>'reason')),0)=0 then raise exception 'Indica el motivo del movimiento.'; end if;
    v_amount := tpv_private.cents(p_payload->>'amount_cents');
    insert into public.tpv_cash_movements(business_id,cash_session_id,actor_id,kind,amount_cents,reason)
      values(p_business,v_session.id,p_actor,p_payload->>'kind',v_amount,p_payload->>'reason') returning to_jsonb(tpv_cash_movements) into v_movement;
    if (tpv_private.cash_totals(p_business,v_session.id)->>'expected_cash_cents')::bigint<0 then raise exception 'El movimiento dejaría la caja sin efectivo suficiente.'; end if;
    update public.tpv_cash_sessions set closing_notes=closing_notes where id=v_session.id returning * into v_session;
    return jsonb_build_object('id',v_session.id,'session',to_jsonb(v_session),'movement',v_movement);
  elsif p_command='cash.close' then
    perform tpv_private.check_keys(p_payload,array['session_id','expected_version','counted_cash_cents','counted_card_cents','counted_bizum_cents','notes']);
    v_expected := tpv_private.cash_totals(p_business,v_session.id);
    v_cash := tpv_private.cents(p_payload->>'counted_cash_cents');
    v_card := tpv_private.cents(p_payload->>'counted_card_cents',true);
    v_bizum := tpv_private.cents(p_payload->>'counted_bizum_cents',true);
    if (v_cash<>(v_expected->>'expected_cash_cents')::bigint or v_card<>(v_expected->>'expected_card_cents')::bigint or
      v_bizum<>(v_expected->>'expected_bizum_cents')::bigint) and coalesce(length(btrim(p_payload->>'notes')),0)=0 then raise exception 'Explica las diferencias de arqueo.'; end if;
    update public.tpv_cash_sessions set closed_by=p_actor,closed_at=clock_timestamp(),
      expected_cash_cents=(v_expected->>'expected_cash_cents')::bigint,counted_cash_cents=v_cash,
      expected_card_cents=(v_expected->>'expected_card_cents')::bigint,counted_card_cents=v_card,
      expected_bizum_cents=(v_expected->>'expected_bizum_cents')::bigint,counted_bizum_cents=v_bizum,
      closing_notes=coalesce(p_payload->>'notes','') where id=v_session.id returning * into v_session;
    return jsonb_build_object('id',v_session.id,'session',to_jsonb(v_session),
      'card_difference_cents',v_card-v_session.expected_card_cents,'bizum_difference_cents',v_bizum-v_session.expected_bizum_cents);
  else raise exception 'Comando de caja desconocido.'; end if;
end;
$fn$;

create function tpv_private.adjust_inventory(p_business uuid,p_actor uuid,p_payload jsonb)
returns jsonb language plpgsql set search_path = '' as $fn$
declare v_product public.tpv_products%rowtype; v_delta numeric; v_negative boolean; v_movement jsonb;
begin
  perform tpv_private.check_keys(p_payload,array['product_id','expected_version','kind','quantity_delta','reason']);
  select * into v_product from public.tpv_products where business_id=p_business and id=(p_payload->>'product_id')::uuid;
  if not found or not v_product.track_stock then raise exception 'Producto no encontrado o sin control de stock.'; end if;
  perform tpv_private.check_version(v_product.version,p_payload->>'expected_version');
  if p_payload->>'quantity_delta' is null or p_payload->>'quantity_delta' !~ '^-?[0-9]{1,7}(\.[0-9]{1,3})?$' then raise exception 'Variación de stock inválida.'; end if;
  v_delta := (p_payload->>'quantity_delta')::numeric;
  if abs(v_delta)>1000000 or v_delta=0 then raise exception 'Variación de stock fuera de rango.'; end if;
  if p_payload->>'kind' is null or p_payload->>'kind' not in('opening','purchase','waste','adjustment') then raise exception 'Tipo de movimiento de stock inválido.'; end if;
  if coalesce(length(btrim(p_payload->>'reason')),0)=0 then raise exception 'Indica el motivo del ajuste.'; end if;
  select allow_negative_stock into v_negative from public.tpv_businesses where id=p_business;
  if v_product.stock_quantity+v_delta<0 and not v_negative then raise exception 'El ajuste dejaría stock negativo.'; end if;
  insert into public.tpv_inventory_movements(business_id,product_id,actor_id,kind,quantity_delta,reason)
    values(p_business,v_product.id,p_actor,p_payload->>'kind',v_delta,p_payload->>'reason') returning to_jsonb(tpv_inventory_movements) into v_movement;
  update public.tpv_products set stock_quantity=stock_quantity+v_delta where id=v_product.id returning * into v_product;
  return jsonb_build_object('id',v_product.id,'product',to_jsonb(v_product),'movement',v_movement);
end;
$fn$;

-- Punto único de escritura. Sin SQL arbitrario ni parámetros de identidad.
-- La misma operation_id y el mismo contenido devuelven el resultado anterior.
-- Una operation_id reutilizada con distinto contenido se rechaza.
-- Bloqueo breve por negocio: serializa comandos de los 10 equipos sin I/O externo.
create function public.tpv_execute(
  p_operation_id uuid,p_business_id uuid,p_device_id uuid,p_command text,
  p_payload jsonb,p_client_created_at timestamptz default null
)
returns jsonb language plpgsql security definer set search_path = '' as $fn$
declare v_actor uuid := auth.uid(); v_permission text; v_existing public.tpv_sync_operations%rowtype;
  v_result jsonb; v_response jsonb; v_business uuid;
begin
  if v_actor is null or p_operation_id is null or p_business_id is null or p_device_id is null then
    raise exception using errcode='42501',message='Inicia sesión y proporciona negocio, equipo y operación.';
  end if;
  v_permission := case p_command
    when 'settings.update' then 'settings.manage' when 'tax.save' then 'settings.manage'
    when 'category.save' then 'catalog.manage' when 'product.save' then 'catalog.manage'
    when 'zone.save' then 'layout.manage' when 'table.save' then 'layout.manage'
    when 'register.save' then 'cash.manage' when 'device.save' then 'devices.manage'
    when 'role.save' then 'roles.manage' when 'role.permissions' then 'roles.manage'
    when 'member.assign' then 'users.manage' when 'inventory.adjust' then 'inventory.manage'
    when 'order.open' then 'orders.write' when 'order.update' then 'orders.write'
    when 'order.bill' then 'orders.write' when 'order.move' then 'orders.write'
    when 'order.merge' then 'orders.write' when 'order.send' then 'orders.write'
    when 'item.add' then 'orders.write' when 'item.update' then 'orders.write'
    when 'item.cancel' then 'orders.cancel' when 'order.cancel' then 'orders.cancel'
    when 'order.discount' then 'orders.discount' when 'preparation.set' then 'preparation.update'
    when 'checkout' then 'payments.collect' when 'refund' then 'payments.refund'
    when 'cash.open' then 'cash.operate' when 'cash.move' then 'cash.operate' when 'cash.close' then 'cash.operate'
    else null end;
  if v_permission is null then raise exception using errcode='22023',message='Comando TPV desconocido.'; end if;
  perform tpv_private.require_permission(p_business_id,v_permission);
  if p_payload is null or jsonb_typeof(p_payload)<>'object' or octet_length(p_payload::text)>262144 then
    raise exception using errcode='22023',message='Payload inválido o superior a 256 KiB.';
  end if;
  select id into v_business from public.tpv_businesses where id=p_business_id and active for update;
  if not found then raise exception using errcode='42501',message='Negocio no disponible.'; end if;
  perform tpv_private.require_permission(p_business_id,v_permission);
  select * into v_existing from public.tpv_sync_operations where id=p_operation_id;
  if found then
    if v_existing.business_id is distinct from p_business_id or v_existing.actor_id is distinct from v_actor
      or v_existing.device_id is distinct from p_device_id or v_existing.operation_type is distinct from p_command
      or v_existing.request_payload is distinct from p_payload then
      raise exception using errcode='22023',message='OPERATION_ID_REUTILIZADA: genera otra para una operación distinta.';
    end if;
    return v_existing.result;
  end if;
  if not exists(select 1 from public.tpv_devices where business_id=p_business_id and id=p_device_id and active)
    and not (p_command='device.save' and (p_payload->>'id')::uuid=p_device_id) then
    raise exception using errcode='42501',message='Equipo no registrado o desactivado.';
  end if;
  case
    when p_command='settings.update' then v_result := tpv_private.update_settings(p_business_id,p_payload);
    when p_command in('category.save','tax.save','product.save','zone.save','table.save','register.save','device.save','role.save') then
      v_result := tpv_private.save_entity(p_business_id,p_command,p_payload);
    when p_command in('member.assign','role.permissions') then v_result := tpv_private.manage_access(p_business_id,p_command,p_payload);
    when p_command='inventory.adjust' then v_result := tpv_private.adjust_inventory(p_business_id,v_actor,p_payload);
    when p_command='checkout' then v_result := tpv_private.checkout(p_business_id,v_actor,p_payload);
    when p_command='refund' then v_result := tpv_private.refund(p_business_id,v_actor,p_payload);
    when p_command in('cash.open','cash.move','cash.close') then v_result := tpv_private.cash_command(p_business_id,v_actor,p_command,p_payload);
    else v_result := tpv_private.order_command(p_business_id,v_actor,p_device_id,p_command,p_payload);
  end case;
  v_response := jsonb_build_object('operation_id',p_operation_id,'command',p_command,'data',v_result,'server_time',clock_timestamp());
  insert into public.tpv_sync_operations(id,business_id,device_id,actor_id,operation_type,entity_id,expected_version,request_payload,result,client_created_at)
  values(p_operation_id,p_business_id,p_device_id,v_actor,p_command,(v_result->>'id')::uuid,
    (p_payload->>'expected_version')::bigint,p_payload,v_response,coalesce(p_client_created_at,clock_timestamp()));
  insert into public.tpv_audit_events(business_id,actor_id,device_id,operation_id,action,entity_type,entity_id,before_data,after_data,reason)
  values(p_business_id,v_actor,p_device_id,p_operation_id,p_command,split_part(p_command,'.',1),
    (v_result->>'id')::uuid,v_result->'before',coalesce(v_result->'after',v_result),p_payload->>'reason');
  return v_response;
end;
$fn$;
revoke all on function public.tpv_execute(uuid,uuid,uuid,text,jsonb,timestamptz) from public,anon,authenticated;
grant execute on function public.tpv_execute(uuid,uuid,uuid,text,jsonb,timestamptz) to authenticated;

create function public.tpv_get_order_quote(p_business_id uuid,p_order_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $fn$
begin
  perform tpv_private.require_permission(p_business_id,'orders.read');
  return tpv_private.order_quote(p_business_id,p_order_id);
end;
$fn$;
revoke all on function public.tpv_get_order_quote(uuid,uuid) from public,anon,authenticated;
grant execute on function public.tpv_get_order_quote(uuid,uuid) to authenticated;

create function public.tpv_get_cash_totals(p_business_id uuid,p_session_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $fn$
begin
  perform tpv_private.require_permission(p_business_id,'cash.read');
  return tpv_private.cash_totals(p_business_id,p_session_id);
end;
$fn$;
revoke all on function public.tpv_get_cash_totals(uuid,uuid) from public,anon,authenticated;
grant execute on function public.tpv_get_cash_totals(uuid,uuid) to authenticated;

-- Históricos sin UPDATE/DELETE. Las correcciones son nuevas operaciones.
create function tpv_private.frozen_history()
returns trigger language plpgsql set search_path = '' as $fn$
begin
  raise exception using errcode='55000',message='Histórico protegido: registra una operación compensatoria.';
end;
$fn$;
do $tpv_history_triggers$
declare v_table text;
begin
  foreach v_table in array array['tpv_sales','tpv_sale_items','tpv_sale_taxes','tpv_payments',
    'tpv_inventory_movements','tpv_cash_movements','tpv_documents','tpv_sync_operations','tpv_audit_events','tpv_preparation_events'] loop
    execute format('create trigger tpv_frozen_history before update or delete on public.%I for each row execute function tpv_private.frozen_history()',v_table);
  end loop;
end;
$tpv_history_triggers$;

create function tpv_private.lock_closed_session()
returns trigger language plpgsql set search_path = '' as $fn$
begin
  if tg_op='DELETE' or old.closed_at is not null then
    raise exception using errcode='55000',message='No se pueden borrar jornadas ni alterar una jornada cerrada.';
  end if;
  return new;
end;
$fn$;
create trigger tpv_closed_session before update or delete on public.tpv_cash_sessions
  for each row execute function tpv_private.lock_closed_session();

-- Solo las tres RPC públicas anteriores son invocables por el navegador.
-- Se preservan las funciones de lectura de 002 usadas por las políticas RLS.
do $tpv_private_acl$
declare v_function regprocedure;
begin
  for v_function in select p.oid::regprocedure from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='tpv_private' and p.proname=any(array[
      'require_permission','check_keys','cents','quantity','check_version','ensure_admin',
      'save_entity','order_quote','sale_plan','cash_totals','record_payments','issue_test_document',
      'manage_access','update_settings','order_command','checkout','refund','cash_command',
      'adjust_inventory','frozen_history','lock_closed_session'
    ])
  loop execute format('revoke all on function %s from public,anon,authenticated',v_function); end loop;
end;
$tpv_private_acl$;

comment on function public.tpv_execute(uuid,uuid,uuid,text,jsonb,timestamptz) is
  'Comandos atómicos e idempotentes. operation_id persiste en la cola offline. Documentos DEMO sin validez fiscal.';
comment on function public.tpv_get_order_quote(uuid,uuid) is
  'Importes calculados por servidor; versión necesaria para cobrar. No bloquea ni reserva stock.';
comment on function public.tpv_get_cash_totals(uuid,uuid) is
  'Arqueo teórico actual. Efectivo incluye fondo, movimientos y propinas. Comparar versión antes de cerrar.';

do $tpv_verify$
begin
  if exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and left(c.relname,4)='tpv_' and
      (not c.relrowsecurity or has_table_privilege('authenticated',c.oid,'INSERT')
        or has_table_privilege('authenticated',c.oid,'UPDATE') or has_table_privilege('authenticated',c.oid,'DELETE')
        or has_table_privilege('anon',c.oid,'SELECT'))) then raise exception 'Se detectaron permisos directos incompatibles con 002.'; end if;
end;
$tpv_verify$;

insert into public.tpv_schema_migrations(version,description)
values('003','Operaciones atómicas, control de versiones, reintentos, caja, stock y documentos exclusivamente DEMO');
commit;

-- Resultado esperado: 003 | 27 | 27 | 26 | 3 | SOLO PRUEBAS
select
  (select version from public.tpv_schema_migrations where version='003') as migracion,
  count(*) as tablas_tpv,count(*) filter(where c.relrowsecurity) as tablas_con_rls,
  (select count(*) from pg_catalog.pg_policies where schemaname='public' and left(tablename,4)='tpv_') as politicas_lectura,
  (select count(*) from pg_catalog.pg_proc p join pg_catalog.pg_namespace ns on ns.oid=p.pronamespace
    where ns.nspname='public' and p.proname in('tpv_execute','tpv_get_order_quote','tpv_get_cash_totals')) as funciones_nuevas,
  'SOLO PRUEBAS'::text as documentos
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relkind='r' and left(c.relname,4)='tpv_';

-- FIN DEL ARCHIVO COMPLETO — SWP TPV — 003_operations.sql
