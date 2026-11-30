"""Enforce tenant and principal scope at the PostgreSQL row boundary.

Revision ID: 0047_tenant_rls
Revises: 0046_temp_password_expiry
"""
from alembic import op

revision = "0047_tenant_rls"
down_revision = "0046_temp_password_expiry"
branch_labels = None
depends_on = None

# Frozen to the schema at this revision. Future tenant tables need an explicit policy.
ORGANIZATION_TABLES = """
adjustment_approvals audit_logs backorders commission_plans contact_attempts customer_requests
customers cutover_checks delivery_attempt_lines delivery_attempts delivery_evidence
delivery_evidence_events delivery_evidence_notes dispositions domain_events driver_documents
driver_invites driver_profiles driver_ratings driver_request_documents driver_requests
driver_return_lines driver_returns driver_shifts driver_time_off inbound_entries inbound_receipt_lines
inbound_receipts inventories label_prints locations notification_receipts notifications
operation_exception_events operation_exceptions order_checkpoints order_handovers order_items
order_status_history orders organization_requests outbound_messages package_items packages partners
pick_lines pick_lists plan_changes product_prices product_suppliers product_uoms products
purchase_request_events purchase_request_lines purchase_requests putaway_tasks quality_inspection_results
quality_inspections replenishment_rules role_permissions saved_views shipments stock_balances
stock_documents stock_movement_lines stock_movements stock_reservations stocktake_lines stocktakes
support_access_grants task_failures tenant_exports ticket_messages tickets transfer_order_lines
transfer_orders users vehicles warehouses
""".split()

ORGANIZATION = "NULLIF(current_setting('pasineh.organization_id', true), '')::integer"
PRINCIPAL = "NULLIF(current_setting('pasineh.principal_id', true), '')::integer"
SYSTEM = "current_setting('pasineh.system_scope', true) = 'on'"
KIND = "current_setting('pasineh.lookup_kind', true)"
VALUE = "NULLIF(current_setting('pasineh.lookup_value', true), '')"
ALTERNATE = "NULLIF(current_setting('pasineh.lookup_alternate', true), '')"


def _lookup(kind: str, predicate: str) -> str:
    return f"({KIND} = '{kind}' AND ({predicate}))"


def _scope(table: str, predicate: str) -> None:
    access = f"({SYSTEM} OR ({predicate}))"
    op.execute(f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY")
    op.execute(f"CREATE POLICY tenant_scope ON public.{table} USING {access} WITH CHECK {access}")


def _read(table: str, predicate: str) -> None:
    op.execute(f"CREATE POLICY scoped_lookup ON public.{table} FOR SELECT USING ({predicate})")


def _read_and_insert(table: str, read: str, insert: str) -> None:
    _read(table, read)
    op.execute(f"CREATE POLICY scoped_insert ON public.{table} FOR INSERT WITH CHECK ({insert})")


def upgrade() -> None:
    for table in ORGANIZATION_TABLES:
        predicate = f"organization_id = {ORGANIZATION}"
        if table == "users":
            predicate += f" OR (organization_id IS NULL AND {ORGANIZATION} IS NULL AND id = {PRINCIPAL})"
        if table == "audit_logs":
            predicate += (f" OR (organization_id IS NULL AND {ORGANIZATION} IS NULL AND "
                          f"(actor_id = {PRINCIPAL} OR (target_type = 'user' AND target_id = {PRINCIPAL})))")
        _scope(table, predicate)
    _scope("organizations", f"id = {ORGANIZATION}")
    for table in ("auth_sessions", "password_resets"):
        _scope(table, f"user_id = {PRINCIPAL}")

    _read("users", " OR ".join((
        f"({ORGANIZATION} IS NULL AND id = {PRINCIPAL})",
        _lookup("username", f"username = {VALUE}"),
        _lookup("user_conflict", f"username = {VALUE} OR email = {ALTERNATE}"),
        _lookup("password_reset", f"username = {VALUE} OR lower(email) = lower({VALUE}) OR mobile = {ALTERNATE}"),
    )))
    _read("auth_sessions", _lookup("session_token", f"token_hash = {VALUE}"))
    _read("orders", f"{_lookup('order_tracking', f'tracking_code = {VALUE}')} OR {_lookup('order_rating', f'rating_token = {VALUE}')}")
    _read("tickets", f"{_lookup('ticket_token', f'access_token = {VALUE}')} OR {_lookup('ticket_code', f'code = {VALUE}')}")
    _read("organizations", _lookup("organization_national_id", f"national_id = {VALUE}"))
    for table in ("driver_invites", "dispositions", "inbound_receipts", "pick_lists", "putaway_tasks", "quality_inspections",
                  "shipments", "stock_documents", "stocktakes", "transfer_orders"):
        _read(table, _lookup(f"{table}_code", f"code = {VALUE}"))

    request_code = _lookup("organization_request", f"tracking_code = {VALUE}")
    pending_request = _lookup("pending_organization_request", f"national_id = {VALUE} AND status = 'pending'")
    _read_and_insert("organization_requests", f"{request_code} OR {pending_request}",
                     f"{request_code} AND organization_id IS NULL AND status = 'pending'")

    new_request_message = _lookup("organization_request", f"dedupe_key IN ("
                                  f"'request:' || {VALUE} || ':received:sms', 'request:' || {VALUE} || ':received:email')")
    reset_message = (f"EXISTS (SELECT 1 FROM public.password_resets WHERE id = outbound_messages.password_reset_id "
                     f"AND user_id = {PRINCIPAL})")
    public_message = f"organization_id IS NULL AND ({new_request_message} OR {reset_message})"
    _read_and_insert("outbound_messages", f"({public_message}) OR {_lookup('outbound_ref', f'provider_ref::text = {VALUE}')}", public_message)


def downgrade() -> None:
    for table in (*ORGANIZATION_TABLES, "organizations", "auth_sessions", "password_resets"):
        for policy in ("scoped_insert", "scoped_lookup", "tenant_scope"):
            op.execute(f"DROP POLICY IF EXISTS {policy} ON public.{table}")
        op.execute(f"ALTER TABLE public.{table} DISABLE ROW LEVEL SECURITY")
