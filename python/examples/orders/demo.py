"""Standalone demo invoker, seed data, and demo/composer routes matching go/examples/orders."""

from __future__ import annotations

import copy
import threading
import uuid
from typing import Any

from portloom_py import core, errors, spec
from portloom_py.httpserver import PortloomHttpServer
from portloom_py.runtime import Engine

CUST_ACME = "11111111-1111-4111-8111-111111111101"
CUST_NORDIC = "11111111-1111-4111-8111-111111111102"
CUST_HELVETIA = "11111111-1111-4111-8111-111111111103"

ORDER_DRAFT = "22222222-2222-4222-8222-222222222201"
ORDER_SUBMITTED = "22222222-2222-4222-8222-222222222202"
ORDER_REVIEW = "22222222-2222-4222-8222-222222222203"
ORDER_APPROVED = "22222222-2222-4222-8222-222222222204"

PROD_VALVE = "33333333-3333-4333-8333-333333333301"
PROD_SENSOR = "33333333-3333-4333-8333-333333333302"
PROD_PUMP = "33333333-3333-4333-8333-333333333303"

DEMO_TENANT = "88888888-8888-4888-8888-888888888801"

DEMO_CUSTOMERS: dict[str, dict[str, Any]] = {
    CUST_ACME: {
        "id": CUST_ACME,
        "customerNumber": "CUST-1001",
        "name": "Acme Industrial GmbH",
        "blocked": False,
        "autoApproveLimit": "5000.00",
    },
    CUST_NORDIC: {
        "id": CUST_NORDIC,
        "customerNumber": "CUST-1002",
        "name": "Nordic Robotics AB",
        "blocked": False,
        "autoApproveLimit": "12500.00",
    },
    CUST_HELVETIA: {
        "id": CUST_HELVETIA,
        "customerNumber": "CUST-1003",
        "name": "Helvetia Precision AG",
        "blocked": True,
        "autoApproveLimit": "0.00",
    },
}

DEMO_PRODUCTS: list[dict[str, Any]] = [
    {"id": PROD_VALVE, "sku": "VLV-100", "name": "Hydraulic Valve", "unitPrice": "290.45", "currency": "EUR"},
    {"id": PROD_SENSOR, "sku": "SNS-200", "name": "Optical Sensor", "unitPrice": "164.10", "currency": "EUR"},
    {"id": PROD_PUMP, "sku": "PMP-300", "name": "Axial Pump", "unitPrice": "6400.00", "currency": "EUR"},
]


class DemoHttpBindingInvoker:
    """In-memory customer and scoring responses for standalone UI demo mode."""

    def invoke(
        self,
        slice_name: str,
        flow_name: str,
        binding: spec.HttpBinding,
        op: spec.HttpOp,
        key: str,
        request_payload: Any,
        idempotency_key: str,
        exec_ctx: core.ExecutionContext,
    ) -> tuple[Any, bool]:
        if slice_name == "customer" and flow_name == "read":
            customer = DEMO_CUSTOMERS.get(key)
            return (copy.deepcopy(customer), True) if customer is not None else (None, False)
        if slice_name == "customer" and flow_name == "search":
            req = request_payload if isinstance(request_payload, core.SearchRequest) else core.SearchRequest()
            matched = [
                core.Versioned(value=copy.deepcopy(c))
                for c in sorted(DEMO_CUSTOMERS.values(), key=lambda x: x["customerNumber"])
                if _matches_customer(c, req.filters)
            ]
            size = req.size if req.size > 0 else 20
            start = min(req.page * size, len(matched))
            end = min(start + size, len(matched))
            return core.SearchResponse(items=matched[start:end], page=req.page, size=size, total_elements=len(matched)), True
        if slice_name == "scoring" and flow_name == "creditCheck":
            return {"solvent": True}, True
        return None, False


def _matches_customer(customer: dict[str, Any], filters: list[core.FilterComparison]) -> bool:
    for f in filters:
        if f.field == "name":
            if str(f.value).lower() not in str(customer["name"]).lower():
                return False
        elif f.field == "blocked":
            want = str(f.value).lower() == "true" if not isinstance(f.value, bool) else f.value
            if bool(customer["blocked"]) != want:
                return False
        elif f.field == "customerNumber":
            if str(customer["customerNumber"]) != str(f.value):
                return False
    return True


def seed_demo_orders(engine: Engine) -> None:
    """Seed the 4 demo orders outside test-control mode."""
    port = engine.persistence.get("order")
    if port is None or port.read_versioned(ORDER_DRAFT) is not None:
        return
    seeds = [
        {
            "id": ORDER_DRAFT,
            "customerId": CUST_ACME,
            "status": "DRAFT",
            "tenantId": DEMO_TENANT,
            "total": {"amount": "1490.00", "currency": "EUR"},
            "lines": [
                {"position": 1, "productId": PROD_VALVE, "quantity": 4},
                {"position": 2, "productId": PROD_SENSOR, "quantity": 2},
            ],
        },
        {
            "id": ORDER_SUBMITTED,
            "customerId": CUST_NORDIC,
            "status": "SUBMITTED",
            "tenantId": DEMO_TENANT,
            "total": {"amount": "6400.00", "currency": "EUR"},
            "lines": [{"position": 1, "productId": PROD_PUMP, "quantity": 1}],
        },
        {
            "id": ORDER_REVIEW,
            "customerId": CUST_HELVETIA,
            "status": "UNDER_REVIEW",
            "tenantId": DEMO_TENANT,
            "total": {"amount": "18200.00", "currency": "CHF"},
            "lines": [{"position": 1, "productId": PROD_PUMP, "quantity": 3}],
        },
        {
            "id": ORDER_APPROVED,
            "customerId": CUST_ACME,
            "status": "APPROVED",
            "tenantId": DEMO_TENANT,
            "total": {"amount": "820.50", "currency": "EUR"},
            "lines": [{"position": 1, "productId": PROD_SENSOR, "quantity": 5}],
        },
    ]
    for seed in seeds:
        port.insert(seed)


def register_demo_routes(server: PortloomHttpServer, *, demo_auth: bool = False) -> None:
    """Mount demo auth (when allowed), status, support, catalog, and secured composer endpoints."""
    lock = threading.Lock()
    state = {"pending_mfa_email": ""}

    server.register_route(
        "GET",
        "/api/public/system-status",
        lambda _pv, _h, _b: (
            200,
            {},
            {"maintenanceActive": False, "bannerMessage": "Connected to Portloom Python backend."},
        ),
    )

    server.register_route(
        "GET",
        "/api/products",
        lambda _pv, _h, _b: (200, {}, copy.deepcopy(DEMO_PRODUCTS)),
    )

    server.register_route(
        "GET",
        "/api/customers",
        lambda _pv, _h, _b: (
            200,
            {},
            [copy.deepcopy(c) for c in sorted(DEMO_CUSTOMERS.values(), key=lambda x: x["customerNumber"])],
        ),
    )

    def handle_login(_pv: dict[str, str], _h: dict[str, str], body: Any) -> tuple[int, dict[str, str], Any]:
        req = body if isinstance(body, dict) else {}
        email = str(req.get("email") or "").strip().lower()
        password = str(req.get("password") or "")
        if not email or len(password) < 4:
            return (
                401,
                {},
                {
                    "type": "https://portloom.dev/problems/invalid-credentials",
                    "title": "Invalid Credentials",
                    "status": 401,
                    "detail": "Please check your email and password.",
                    "errorCode": "INVALID_CREDENTIALS",
                },
            )
        if email == "mfa@portloom.dev":
            with lock:
                state["pending_mfa_email"] = email
            return 200, {}, {"step": "MFA_REQUIRED", "mfaChallengeId": "challenge-demo-001"}
        return (
            200,
            {},
            {
                "step": "AUTHENTICATED",
                "token": "demo-jwt-direct",
                "actor": {
                    "userId": "99999999-9999-4999-8999-999999999901",
                    "tenantId": DEMO_TENANT,
                    "email": email,
                    "displayName": "Alex Mercer",
                    "roles": ["MANAGER"],
                    "scopes": ["orders:read", "orders:write", "orders:approve", "customers:read"],
                },
            },
        )

    def handle_mfa(_pv: dict[str, str], _h: dict[str, str], body: Any) -> tuple[int, dict[str, str], Any]:
        req = body if isinstance(body, dict) else {}
        if str(req.get("code") or "") != "123456":
            status, payload = errors.to_problem_dict(
                errors.field_validation_error("auth", "code", "Verification code must be 123456 in demo mode.")
            )
            return status, {}, payload
        with lock:
            email = state["pending_mfa_email"] or "mfa@portloom.dev"
        return (
            200,
            {},
            {
                "token": "demo-jwt-mfa",
                "actor": {
                    "userId": "99999999-9999-4999-8999-999999999902",
                    "tenantId": DEMO_TENANT,
                    "email": email,
                    "displayName": "Jordan Vance (MFA)",
                    "roles": ["MANAGER"],
                    "scopes": ["orders:read", "orders:write", "orders:approve", "customers:read"],
                },
            },
        )

    if not server.security_enabled or demo_auth:
        server.register_route("POST", "/api/auth/login", handle_login)
        server.register_route("POST", "/api/demo/auth/login", handle_login)
        server.register_route("POST", "/api/auth/mfa/verify", handle_mfa)
        server.register_route("POST", "/api/demo/auth/mfa/verify", handle_mfa)

    server.register_route(
        "POST",
        "/api/public/support-questions",
        lambda _pv, _h, _b: (
            201,
            {},
            {
                "ticketId": f"SUP-{str(uuid.uuid4())[:4].upper()}",
                "receivedAt": core.format_rfc3339(core.utc_now()),
            },
        ),
    )

    _register_composer_routes(server)


def _register_composer_routes(server: PortloomHttpServer) -> None:
    lock = threading.Lock()
    change_sets = _seed_change_sets()
    order = ["panel-chips", "lead-statement", "jacquard-base", "chip-shadow"]
    versions = {cid: 1 for cid in order}

    def ok_etag(cid: str, cs: dict[str, Any]) -> tuple[int, dict[str, str], dict[str, Any]]:
        return 200, {"ETag": f'"{versions[cid]}"'}, _decorate_change_set(cs)

    def search(_pv: dict[str, str], h: dict[str, str], _b: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("searchChangeSets", ["orders:read"], h)
        with lock:
            items = [_decorate_change_set(change_sets[cid]) for cid in order]
        return 200, {}, {"items": items, "page": 0, "size": 20, "totalElements": len(items), "totalPages": 1, "hasNext": False}

    def get_cs(pv: dict[str, str], h: dict[str, str], _b: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("getChangeSet", ["orders:read"], h)
        cid = pv["id"]
        with lock:
            cs = change_sets.get(cid)
            if cs is None:
                st, payload = errors.to_problem_dict(errors.not_found_error("ChangeSet", cid))
                return st, {}, payload
            return ok_etag(cid, cs)

    def resolve_conflict(pv: dict[str, str], h: dict[str, str], body: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("resolveChangeSetConflict", ["orders:write"], h)
        cid = pv["id"]
        req = body if isinstance(body, dict) else {}
        node_id = str(req.get("nodeId") or "")
        resolution = str(req.get("resolution") or "MERGE_IN_TEST")
        with lock:
            cs = change_sets.get(cid)
            if cs is None:
                st, payload = errors.to_problem_dict(errors.not_found_error("ChangeSet", cid))
                return st, {}, payload
            any_unresolved = False
            for node in cs.get("nodes", []):
                if node.get("nodeId") == node_id:
                    node["resolution"] = resolution
                    node["productionStatus"] = f"resolved ({resolution.lower().replace('_', ' ')})"
                if node.get("conflicted") and (node.get("resolution") or "UNRESOLVED") == "UNRESOLVED":
                    any_unresolved = True
            cs["status"] = "CONFLICT" if any_unresolved else "OPEN"
            versions[cid] += 1
            return ok_etag(cid, cs)

    def judge(pv: dict[str, str], h: dict[str, str], _b: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("judgeChangeSet", ["orders:write"], h)
        cid = pv["id"]
        with lock:
            cs = change_sets.get(cid)
            if cs is None:
                st, payload = errors.to_problem_dict(errors.not_found_error("ChangeSet", cid))
                return st, {}, payload
            if _has_unresolved_conflict(cs):
                return 400, {}, {
                    "type": f"{errors.PROBLEM_BASE_URI}domain-validation-failed",
                    "title": "Domain Validation Failed",
                    "status": 400,
                    "detail": "Resolve all 3-way node conflicts before judging the gate.",
                    "errorCode": "DOMAIN_VALIDATION_FAILED",
                }
            for check in cs.get("gateChecks", []):
                if check.get("id") == "dry-run":
                    check["verdict"] = "PASS"
                    check["detail"] = "clean merge against production verified"
            cs["status"] = "READY"
            versions[cid] += 1
            return ok_etag(cid, cs)

    def promote(pv: dict[str, str], h: dict[str, str], _b: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("promoteChangeSet", ["orders:approve"], h)
        cid = pv["id"]
        with lock:
            cs = change_sets.get(cid)
            if cs is None:
                st, payload = errors.to_problem_dict(errors.not_found_error("ChangeSet", cid))
                return st, {}, payload
            if cs.get("status") != "READY":
                return 409, {}, {
                    "type": f"{errors.PROBLEM_BASE_URI}invalid-state-transition",
                    "title": "Invalid State Transition",
                    "status": 409,
                    "detail": "Promote waits for a green gate",
                    "errorCode": "INVALID_STATE_TRANSITION",
                }
            next_prod = int(cs["productiveRevision"]) + 1
            cs["productiveRevision"] = next_prod
            cs["productiveTarget"] = f"concept-map@{next_prod}"
            cs["metaLine"] = f"{len(cs.get('nodes', []))} nodes · into {next_prod}"
            cs["status"] = "PROMOTED"
            versions[cid] += 1
            return ok_etag(cid, cs)

    def revert(pv: dict[str, str], h: dict[str, str], _b: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("revertChangeSet", ["orders:write"], h)
        cid = pv["id"]
        with lock:
            cs = change_sets.get(cid)
            if cs is None:
                st, payload = errors.to_problem_dict(errors.not_found_error("ChangeSet", cid))
                return st, {}, payload
            cs["status"] = "DROPPED"
            versions[cid] += 1
            return ok_etag(cid, cs)

    def pull_productive(_pv: dict[str, str], h: dict[str, str], _b: Any) -> tuple[int, dict[str, str], Any]:
        server.authenticate_scopes("pullFromProductive", ["orders:write"], h)
        with lock:
            synced = sum(1 for cs in change_sets.values() if cs.get("status") in {"OPEN", "CONFLICT"})
        return 200, {}, {"productiveRevision": 134, "syncedCount": synced}

    server.register_route("POST", "/api/composer/change-sets/search", search)
    server.register_route("GET", "/api/composer/change-sets/{id}", get_cs)
    server.register_route("POST", "/api/composer/change-sets/{id}/resolve-conflict", resolve_conflict)
    server.register_route("POST", "/api/composer/change-sets/{id}/judge", judge)
    server.register_route("POST", "/api/composer/change-sets/{id}/promote", promote)
    server.register_route("POST", "/api/composer/change-sets/{id}/revert", revert)
    server.register_route("POST", "/api/composer/pull-productive", pull_productive)


def _decorate_change_set(raw: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(raw)
    status = str(raw.get("status") or "")
    allowed: list[str] = []
    blocked: dict[str, str] = {}
    if status not in {"PROMOTED", "DROPPED"}:
        if _has_unresolved_conflict(raw):
            blocked["judgeChangeSet"] = "Resolve all 3-way node conflicts before judging the gate."
        else:
            allowed.append("judgeChangeSet")
        if status == "READY":
            allowed.append("promoteChangeSet")
        else:
            blocked["promoteChangeSet"] = "Promote waits for a green gate"
        allowed.append("revertChangeSet")
    out["_allowedFlows"] = allowed
    out["_blockedFlows"] = blocked
    return out


def _has_unresolved_conflict(cs: dict[str, Any]) -> bool:
    return any(
        node.get("conflicted") and (node.get("resolution") or "UNRESOLVED") == "UNRESOLVED"
        for node in cs.get("nodes", [])
    )


def _seed_change_sets() -> dict[str, dict[str, Any]]:
    return {
        "panel-chips": {
            "id": "panel-chips",
            "status": "CONFLICT",
            "subtitle": "Chips in tone · sdlc:D-212",
            "metaLine": "3 nodes · fork 128",
            "reason": 'Reason sdlc:D-212 "Chips show their tone"',
            "testTarget": "concept-map-test@57",
            "productiveTarget": "concept-map@134",
            "forkRevision": 128,
            "testRevision": 57,
            "productiveRevision": 134,
            "writeSummary": "3 nodes, values of test 57",
            "unchangedNodes": "skin:jacquard, markup:node-fields, app:explore",
            "promotionKey": "promote.panel-chips.57",
            "nodes": [
                {
                    "nodeId": "skin:jacquard",
                    "nodeKind": "token role",
                    "removedLine": "--j-ok: step(green,6)",
                    "addedLine": "--j-ok: step(green,5)",
                    "testSummary": "1 token updated",
                    "productionStatus": "equal to fork",
                    "conflicted": False,
                },
                {
                    "nodeId": "markup:node-fields",
                    "nodeKind": "component",
                    "addedLine": "class: tone-{item.tone} on chip",
                    "testSummary": "+1 row · 0 removed",
                    "productionStatus": "equal to fork",
                    "conflicted": False,
                },
                {
                    "nodeId": "app:explore",
                    "nodeKind": "page",
                    "addedLine": "uses markup:node-fields for #panel",
                    "testSummary": "slot binding updated",
                    "productionStatus": "changed at 133 by stibos",
                    "conflicted": True,
                    "resolution": "UNRESOLVED",
                    "forkValue": "#panel → node-fields-v5",
                    "testValue": "#panel → node-fields",
                    "productionValue": "#panel → node-fields-v5\n#head → node-head",
                },
            ],
            "gateChecks": [
                {"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "vocabulary explore, context long-titles"},
                {"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "cascade, contrast 4.8:1, apps 0.10.0"},
                {"id": "dry-run", "label": "Dry run on production", "verdict": "REFUSED", "detail": "unchanged app:explore moved at 133"},
            ],
        },
        "lead-statement": {
            "id": "lead-statement",
            "status": "OPEN",
            "subtitle": "Statement as lead · sdlc:I-88",
            "metaLine": "1 node · fork 131",
            "reason": 'Reason sdlc:I-88 "Promote lead summary typography"',
            "testTarget": "concept-map-test@58",
            "productiveTarget": "concept-map@134",
            "forkRevision": 131,
            "testRevision": 58,
            "productiveRevision": 134,
            "writeSummary": "1 node, values of test 58",
            "unchangedNodes": "markup:lead-statement",
            "promotionKey": "promote.lead-statement.58",
            "nodes": [
                {
                    "nodeId": "markup:lead-statement",
                    "nodeKind": "component",
                    "addedLine": "font-size: var(--j-lead-lg)",
                    "testSummary": "+1 row · 0 removed",
                    "productionStatus": "equal to fork",
                    "conflicted": False,
                }
            ],
            "gateChecks": [
                {"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "all suites passing"},
                {"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "contrast 5.2:1"},
                {"id": "dry-run", "label": "Dry run on production", "verdict": "PENDING", "detail": "press Ctrl+J (Judge) to verify"},
            ],
        },
        "jacquard-base": {
            "id": "jacquard-base",
            "status": "PROMOTED",
            "subtitle": "One shared skin · sdlc:D-205",
            "metaLine": "2 nodes · into 127",
            "reason": 'Reason sdlc:D-205 "Unify jacquard base tokens"',
            "testTarget": "concept-map-test@51",
            "productiveTarget": "concept-map@127",
            "forkRevision": 125,
            "testRevision": 51,
            "productiveRevision": 127,
            "writeSummary": "2 nodes promoted into 127",
            "unchangedNodes": "skin:jacquard, skin:tokens",
            "promotionKey": "promote.jacquard-base.51",
            "nodes": [
                {
                    "nodeId": "skin:jacquard",
                    "nodeKind": "token role",
                    "addedLine": "--j-surface: slate-950",
                    "testSummary": "promoted at 127",
                    "productionStatus": "promoted",
                    "conflicted": False,
                }
            ],
            "gateChecks": [
                {"id": "scenarios", "label": "Scenarios 14 of 14 green", "verdict": "PASS", "detail": "verified at 127"},
                {"id": "rules", "label": "Rules 0 violations", "verdict": "PASS", "detail": "clean"},
                {"id": "dry-run", "label": "Dry run on production", "verdict": "PASS", "detail": "committed as 127"},
            ],
        },
        "chip-shadow": {
            "id": "chip-shadow",
            "status": "DROPPED",
            "subtitle": "Literal shadow refused",
            "metaLine": "1 node",
            "reason": "Dropped experiment: literal box-shadow violated token rule",
            "testTarget": "concept-map-test@49",
            "productiveTarget": "concept-map@134",
            "forkRevision": 124,
            "testRevision": 49,
            "productiveRevision": 134,
            "writeSummary": "dropped (0 writes)",
            "unchangedNodes": "skin:chip-shadow",
            "promotionKey": "promote.chip-shadow.49",
            "nodes": [],
            "gateChecks": [
                {"id": "rules", "label": "Rules 1 violation", "verdict": "REFUSED", "detail": "literal shadow token prohibited"},
            ],
        },
    }
