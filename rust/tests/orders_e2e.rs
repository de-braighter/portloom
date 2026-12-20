use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::Router;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

use orders_rust::httpserver::auth::SecurityConfig;
use orders_rust::httpserver::{build_router, json_response, wrap_cors, ServerConfig};
use orders_rust::orders::generated::{register_hooks, Hooks};
use orders_rust::orders::hooks::{
    DefaultMoneyWireConverter, DefaultOrderApprovalDecider, DefaultOrderNotEmptyGuard,
};
use orders_rust::orders::{
    demo_router_with_config, DemoConfig, CUST_ACME, ORDER_DRAFT, PROD_VALVE,
};
use orders_rust::runtime::hooks::HookRegistry;
use orders_rust::runtime::http_binding::{ReqwestHttpBindingInvoker, UpstreamClientConfig};
use orders_rust::runtime::ports::MutableControlClock;
use orders_rust::runtime::Engine;
use orders_rust::spec::parse_file;
use orders_rust::sqlstore::memory::MemoryStore;
use orders_rust::testcontrol::build_test_control_router;
use orders_rust::validator::validate;

type HmacSha256 = Hmac<Sha256>;

fn sign_hs256_claims(secret: &str, payload: Value) -> String {
    let header = json!({ "alg": "HS256", "typ": "JWT" });
    let h = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
    let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap());
    let unsigned = format!("{h}.{p}");
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(unsigned.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{unsigned}.{sig}")
}

fn sign_hs256(secret: &str, tenant_id: &str, scopes: &[&str]) -> String {
    sign_hs256_claims(
        secret,
        json!({
            "sub": "99999999-9999-4999-8999-999999999901",
            "userId": "99999999-9999-4999-8999-999999999901",
            "tenantId": tenant_id,
            "roles": ["MANAGER"],
            "scopes": scopes,
            "exp": Utc::now().timestamp() + 3600
        }),
    )
}

#[derive(Clone, Default)]
struct StubCounters {
    cust_calls: Arc<AtomicUsize>,
    scoring_calls: Arc<AtomicUsize>,
    scoring_idemp_key: Arc<Mutex<String>>,
}

#[tokio::test]
async fn orders_end_to_end_rust_stack() {
    let spec_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("portloom-example-orders")
        .join("src")
        .join("main")
        .join("resources")
        .join("orders.openapi.yaml");

    let doc = parse_file(&spec_path).expect("parse orders.openapi.yaml");
    let report = validate(&doc);
    assert!(report.is_valid(), "spec validation failed:\n{}", report.format());

    // Upstream stub server: customerService returns 2x 503 then 200; scoringPartner captures Idempotency-Key.
    let counters = StubCounters::default();
    let stub_app = Router::new()
        .route(
            "/customers/{id}",
            get(|State(c): State<StubCounters>| async move {
                let n = c.cust_calls.fetch_add(1, Ordering::SeqCst) + 1;
                if n < 3 {
                    return json_response(StatusCode::SERVICE_UNAVAILABLE, json!({}), None);
                }
                json_response(
                    StatusCode::OK,
                    json!({
                        "id": CUST_ACME,
                        "customerNumber": "CUST-1001",
                        "name": "Acme",
                        "blocked": false,
                        "autoApproveLimit": "500.00"
                    }),
                    None,
                )
            }),
        )
        .route(
            "/v2/credit-checks",
            post(|State(c): State<StubCounters>, headers: http::HeaderMap| async move {
                c.scoring_calls.fetch_add(1, Ordering::SeqCst);
                let key = headers
                    .get("idempotency-key")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                *c.scoring_idemp_key.lock().await = key;
                json_response(StatusCode::OK, json!({ "solvent": true }), None)
            }),
        )
        .with_state(counters.clone());

    let stub_ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stub_url = format!("http://{}", stub_ln.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(stub_ln, stub_app).await;
    });

    let mut hooks = HookRegistry::new();
    register_hooks(
        &mut hooks,
        Hooks {
            money_wire_converter: DefaultMoneyWireConverter,
            order_not_empty_guard: DefaultOrderNotEmptyGuard,
            order_approval_decider: DefaultOrderApprovalDecider,
        },
    );
    hooks.validate_against(&doc).expect("hooks valid");

    let mem = MemoryStore::new();
    let clock = MutableControlClock::new();
    let mut persistence = HashMap::new();
    persistence.insert("order".to_string(), mem.persistence("order", "id"));

    let mut upstreams = HashMap::new();
    upstreams.insert(
        "customerService".to_string(),
        UpstreamClientConfig {
            base_url: stub_url.clone(),
            ..Default::default()
        },
    );
    upstreams.insert(
        "scoringPartner".to_string(),
        UpstreamClientConfig {
            base_url: stub_url,
            ..Default::default()
        },
    );
    let invoker = Arc::new(ReqwestHttpBindingInvoker::new(doc.clone(), upstreams));
    let engine = Arc::new(Engine::new(
        doc,
        Arc::new(hooks),
        Arc::new(clock.clone()),
        None,
        Some(Arc::new(mem.clone())),
        Some(Arc::new(mem.clone())),
        Some(Arc::new(mem.clone())),
        invoker,
        persistence,
    ));

    let secret = "test-rust-hs256-secret";
    let sec_cfg = SecurityConfig {
        enabled: true,
        jwks_url: String::new(),
        hmac_secret: secret.to_string(),
    };
    let api_router = build_router(
        Arc::clone(&engine),
        ServerConfig {
            openapi_path: "/openapi.json".to_string(),
            cors_origin: "http://localhost:4200".to_string(),
            security: sec_cfg.clone(),
        },
    )
    .unwrap()
    .merge(wrap_cors(
        demo_router_with_config(DemoConfig {
            security: sec_cfg,
            demo_auth: false,
        }),
        "http://localhost:4200".to_string(),
    ));

    let api_ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_url = format!("http://{}", api_ln.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(api_ln, api_router).await;
    });

    let mem_reset = mem.clone();
    let ctrl_router = build_test_control_router(
        Arc::clone(&engine),
        clock,
        Arc::new(move || {
            let m = mem_reset.clone();
            Box::pin(async move {
                m.reset();
                Ok(())
            })
        }),
    );
    let ctrl_ln = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ctrl_url = format!("http://{}", ctrl_ln.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(ctrl_ln, ctrl_router).await;
    });

    let client = reqwest::Client::new();
    let tenant_a = "11111111-1111-4111-8111-111111111111";
    let tenant_b = "22222222-2222-4222-8222-222222222222";
    let all_scopes = ["orders:read", "orders:write", "orders:approve", "customers:read"];
    let token_a = sign_hs256(secret, tenant_a, &all_scopes);
    let token_b = sign_hs256(secret, tenant_b, &all_scopes);

    // 0. Sanitized OpenAPI hides x-portloom.
    let oas_text = client
        .get(format!("{api_url}/openapi.json"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!oas_text.contains("x-portloom"), "openapi.json leaked x-portloom");

    // 1. Missing JWT -> 401 AUTHENTICATION_REQUIRED.
    let resp = client
        .get(format!("{api_url}/api/orders/{ORDER_DRAFT}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 401);
    let prob: Value = resp.json().await.unwrap();
    assert_eq!(prob["errorCode"], "AUTHENTICATION_REQUIRED");

    // 2. Empty lines fails schema minItems -> 400 DOMAIN_VALIDATION_FAILED.
    let resp = client
        .post(format!("{api_url}/api/orders"))
        .bearer_auth(&token_a)
        .json(&json!({
            "customerId": CUST_ACME,
            "amount": "1490.00",
            "currency": "EUR",
            "lines": []
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 400);
    let prob: Value = resp.json().await.unwrap();
    assert_eq!(prob["errorCode"], "DOMAIN_VALIDATION_FAILED");

    // 3. Create valid draft order -> 201, ETag "0", tenantId hidden, _allowedFlows populated.
    let resp = client
        .post(format!("{api_url}/api/orders"))
        .bearer_auth(&token_a)
        .json(&json!({
            "customerId": CUST_ACME,
            "amount": "1490.00",
            "currency": "EUR",
            "lines": [{ "position": 1, "productId": PROD_VALVE, "quantity": 2 }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 201);
    assert_eq!(resp.headers().get("etag").unwrap(), "\"0\"");
    let created: Value = resp.json().await.unwrap();
    assert!(created.get("tenantId").is_none(), "wire response leaked tenantId");
    assert!(created.get("_allowedFlows").is_some());
    let order_id = created["id"].as_str().unwrap().to_string();

    // 4. Cross-tenant isolation -> 404.
    let resp = client
        .get(format!("{api_url}/api/orders/{order_id}"))
        .bearer_auth(&token_b)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 404);

    // Reject malformed versions before changing state and reject invalid pagination.
    let resp = client.post(format!("{api_url}/api/orders/{order_id}/submit"))
        .bearer_auth(&token_a).header("If-Match", "garbage").send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 400);
    let prob: Value = resp.json().await.unwrap();
    assert_eq!(prob["errorCode"], "DOMAIN_VALIDATION_FAILED");
    let resp = client.get(format!("{api_url}/api/orders/{order_id}"))
        .bearer_auth(&token_a).send().await.unwrap();
    assert_eq!(resp.headers().get("etag").unwrap(), "\"0\"");
    let unchanged: Value = resp.json().await.unwrap();
    assert_eq!(unchanged["status"], "DRAFT");
    for query in ["page=-1", "size=0", "size=abc"] {
        let resp = client.post(format!("{api_url}/api/orders/search?{query}"))
            .bearer_auth(&token_a).json(&json!({})).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 400, "{query}");
        let prob: Value = resp.json().await.unwrap();
        assert_eq!(prob["errorCode"], "DOMAIN_VALIDATION_FAILED");
    }
    let resp = client.post(format!("{api_url}/api/orders/search?size=101"))
        .bearer_auth(&token_a).json(&json!({})).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let clamped: Value = resp.json().await.unwrap();
    assert_eq!(clamped["size"], 100);

    // 5. Submit with stale If-Match -> 409 OPTIMISTIC_LOCK_CONFLICT.
    let resp = client
        .post(format!("{api_url}/api/orders/{order_id}/submit"))
        .bearer_auth(&token_a)
        .header("If-Match", "\"999\"")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 409);
    let prob: Value = resp.json().await.unwrap();
    assert_eq!(prob["errorCode"], "OPTIMISTIC_LOCK_CONFLICT");

    // 6. Submit with matching ETag -> 200 SUBMITTED, drain relays to UNDER_REVIEW with retry & Idempotency-Key.
    let resp = client
        .post(format!("{api_url}/api/orders/{order_id}/submit"))
        .bearer_auth(&token_a)
        .header("If-Match", "\"0\"")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    let submitted: Value = resp.json().await.unwrap();
    assert_eq!(submitted["status"], "SUBMITTED");

    let drained: Value = client
        .post(format!("{ctrl_url}/__portloom/channels/drain"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(drained["messages"].as_array().unwrap().len(), 2);
    assert_eq!(counters.cust_calls.load(Ordering::SeqCst), 3);
    assert_eq!(counters.scoring_calls.load(Ordering::SeqCst), 1);
    assert_eq!(*counters.scoring_idemp_key.lock().await, order_id);

    // 7. Advance clock PT24H -> reminder timer fires (commit:none keeps ETag "2").
    let adv_resp = client
        .post(format!("{ctrl_url}/__portloom/clock/advance"))
        .json(&json!({ "duration": "PT24H" }))
        .send()
        .await
        .unwrap();
    assert_eq!(adv_resp.status().as_u16(), 200);

    let after_rem_resp = client
        .get(format!("{api_url}/api/orders/{order_id}"))
        .bearer_auth(&token_a)
        .send()
        .await
        .unwrap();
    assert_eq!(after_rem_resp.headers().get("etag").unwrap(), "\"2\"");
    let after_rem: Value = after_rem_resp.json().await.unwrap();
    assert_eq!(after_rem["status"], "UNDER_REVIEW");

    // 8. Cancel stops SLA expiry timer -> advance PT48H leaves order CANCELLED with 0 events.
    let cancel_resp: Value = client
        .post(format!("{api_url}/api/orders/{order_id}/cancel"))
        .bearer_auth(&token_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cancel_resp["status"], "CANCELLED");

    let _ = client
        .post(format!("{ctrl_url}/__portloom/channels/drain"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    let _ = client
        .post(format!("{ctrl_url}/__portloom/clock/advance"))
        .json(&json!({ "duration": "PT48H" }))
        .send()
        .await
        .unwrap();
    let drained_after: Value = client
        .post(format!("{ctrl_url}/__portloom/channels/drain"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(drained_after["messages"].as_array().unwrap().len(), 0);

    // 9. CORS exposes ETag header for localhost:4200 / 4201 / 4202.
    for origin in ["http://localhost:4200", "http://localhost:4201", "http://localhost:4202"] {
        let opt = client
            .request(http::Method::OPTIONS, format!("{api_url}/api/orders"))
            .header("Origin", origin)
            .header("Access-Control-Request-Method", "POST")
            .send()
            .await
            .unwrap();
        assert_eq!(opt.status().as_u16(), 204);
        assert_eq!(
            opt.headers()
                .get("access-control-expose-headers")
                .unwrap()
                .to_str()
                .unwrap(),
            "ETag"
        );
        assert_eq!(
            opt.headers()
                .get("access-control-allow-origin")
                .unwrap()
                .to_str()
                .unwrap(),
            origin
        );
        assert_eq!(
            opt.headers().get("vary").unwrap().to_str().unwrap(),
            "Origin"
        );
    }

    // 10. Demo products endpoint works.
    let prods: Value = client
        .get(format!("{api_url}/api/products"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prods.as_array().unwrap().len(), 3);

    // 11. Demo auth login endpoints return 404 problem+json when security=true and demo_auth=false.
    for login_path in ["/api/auth/login", "/api/demo/auth/login"] {
        let resp = client
            .post(format!("{api_url}{login_path}"))
            .json(&json!({ "email": "dev@portloom.dev", "password": "secret" }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 404);
        assert_eq!(
            resp.headers().get("content-type").unwrap().to_str().unwrap(),
            "application/problem+json"
        );
        let prob: Value = resp.json().await.unwrap();
        assert_eq!(prob["errorCode"], "RESOURCE_NOT_FOUND");
    }

    // 12. Composer routes enforce Bearer JWT + contract scopes.
    let unauth_cs = client
        .post(format!("{api_url}/api/composer/change-sets/search"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_cs.status().as_u16(), 401);
    let unauth_cs_prob: Value = unauth_cs.json().await.unwrap();
    assert_eq!(unauth_cs_prob["errorCode"], "AUTHENTICATION_REQUIRED");

    let ro_token = sign_hs256(secret, tenant_a, &["orders:read"]);
    let ok_cs = client
        .post(format!("{api_url}/api/composer/change-sets/search"))
        .bearer_auth(&ro_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_cs.status().as_u16(), 200);
    let cs_page: Value = ok_cs.json().await.unwrap();
    assert_eq!(cs_page["totalElements"], 4);

    let forbidden_promote = client
        .post(format!("{api_url}/api/composer/change-sets/lead-statement/promote"))
        .bearer_auth(&ro_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden_promote.status().as_u16(), 403);
    let forb_prob: Value = forbidden_promote.json().await.unwrap();
    assert_eq!(forb_prob["errorCode"], "INSUFFICIENT_SCOPE");

    // 13. P1 Mass-assignment / tenant spoofing blocked on create & transition.
    let chosen_id = "77777777-7777-4777-8777-777777777777";
    let spoof_resp = client
        .post(format!("{api_url}/api/orders"))
        .bearer_auth(&token_a)
        .json(&json!({
            "id": chosen_id,
            "tenantId": tenant_b,
            "status": "APPROVED",
            "version": 99,
            "customerId": CUST_ACME,
            "amount": "200.00",
            "currency": "EUR",
            "lines": [{ "position": 1, "productId": PROD_VALVE, "quantity": 1 }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(spoof_resp.status().as_u16(), 201);
    let spoof_created: Value = spoof_resp.json().await.unwrap();
    let spoof_order_id = spoof_created["id"].as_str().unwrap();
    assert_ne!(spoof_order_id, chosen_id);
    assert_eq!(spoof_created["status"], "DRAFT");

    let b_chosen = client
        .get(format!("{api_url}/api/orders/{chosen_id}"))
        .bearer_auth(&token_b)
        .send()
        .await
        .unwrap();
    assert_eq!(b_chosen.status().as_u16(), 404);
    let b_spoof = client
        .get(format!("{api_url}/api/orders/{spoof_order_id}"))
        .bearer_auth(&token_b)
        .send()
        .await
        .unwrap();
    assert_eq!(b_spoof.status().as_u16(), 404);
    let a_spoof = client
        .get(format!("{api_url}/api/orders/{spoof_order_id}"))
        .bearer_auth(&token_a)
        .send()
        .await
        .unwrap();
    assert_eq!(a_spoof.status().as_u16(), 200);

    // 14. P2 Missing tenantId claim rejected with 403 TENANT_CLAIM_REQUIRED when security=true.
    let no_tenant_token = sign_hs256_claims(
        secret,
        json!({
            "sub": "99999999-9999-4999-8999-999999999909",
            "scopes": ["orders:read", "orders:write"],
            "exp": Utc::now().timestamp() + 3600
        }),
    );
    let no_tenant_resp = client
        .post(format!("{api_url}/api/orders/search"))
        .bearer_auth(&no_tenant_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_tenant_resp.status().as_u16(), 403);
    let no_tenant_prob: Value = no_tenant_resp.json().await.unwrap();
    assert_eq!(no_tenant_prob["errorCode"], "TENANT_CLAIM_REQUIRED");
    assert_eq!(
        no_tenant_prob["type"],
        "https://portloom.dev/problems/tenant-claim-required"
    );
    assert_eq!(no_tenant_prob["title"], "Tenant Claim Required");

    // 15. JWT hardening: missing exp -> 401; wildcard '*' and roles do not grant scopes -> 403.
    let no_exp_token = sign_hs256_claims(
        secret,
        json!({
            "sub": "99999999-9999-4999-8999-999999999901",
            "tenantId": tenant_a,
            "scopes": ["orders:read"]
        }),
    );
    let no_exp_resp = client
        .post(format!("{api_url}/api/orders/search"))
        .bearer_auth(&no_exp_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(no_exp_resp.status().as_u16(), 401);

    let wildcard_token = sign_hs256_claims(
        secret,
        json!({
            "sub": "99999999-9999-4999-8999-999999999901",
            "tenantId": tenant_a,
            "roles": ["orders:read"],
            "scopes": ["*"],
            "exp": Utc::now().timestamp() + 3600
        }),
    );
    let wildcard_resp = client
        .post(format!("{api_url}/api/orders/search"))
        .bearer_auth(&wildcard_token)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(wildcard_resp.status().as_u16(), 403);
}
