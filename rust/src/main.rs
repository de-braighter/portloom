use std::collections::HashMap;
use std::env;
use std::io::{self, Write};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::Request;
use tokio::net::TcpListener;
use tokio::sync::watch;

use orders_rust::errors::ProblemError;
use orders_rust::httpserver::auth::SecurityConfig;
use orders_rust::httpserver::{build_router, wrap_cors, ServerConfig};
use orders_rust::orders::generated::{register_hooks, Hooks};
use orders_rust::orders::hooks::{
    DefaultMoneyWireConverter, DefaultOrderApprovalDecider, DefaultOrderNotEmptyGuard,
};
use orders_rust::orders::{
    demo_router_with_config, seed_demo_orders, DemoConfig, DemoHttpBindingInvoker,
};
use orders_rust::runtime::dispatchers::{SubscriptionDispatcher, TimerDispatcher};
use orders_rust::runtime::hooks::HookRegistry;
use orders_rust::runtime::http_binding::{ReqwestHttpBindingInvoker, UpstreamClientConfig};
use orders_rust::runtime::ports::{
    Clock, HttpBindingInvoker, InboxStore, MutableControlClock, OutboxStore, PersistencePort,
    RealClock, TimerStore, UnitOfWork,
};
use orders_rust::runtime::Engine;
use orders_rust::spec::parse_file;
use orders_rust::sqlstore::memory::MemoryStore;
use orders_rust::sqlstore::postgres::{
    PgConnection, PgInboxStore, PgOutboxStore, PgPersistenceAdapter, PgTimerStore, PgUnitOfWork,
};
use orders_rust::testcontrol::{build_test_control_router, ResetFn};
use orders_rust::validator::validate;

struct CliConfig {
    spec_path: String,
    addr: String,
    db_driver: String,
    db_dsn: String,
    test_control: bool,
    test_control_host: String,
    test_control_port: u16,
    security: bool,
    demo_auth: bool,
    background_worker: bool,
    jwks_url: String,
    hmac_secret: String,
    customer_url: String,
    scoring_url: String,
    cors_origin: String,
}

impl CliConfig {
    fn from_args_and_env() -> Result<Self, String> {
        let mut background_worker_override: Option<bool> = env::var("BACKGROUND_WORKER_ENABLED")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|s| parse_bool(&s));

        let mut cfg = Self {
            spec_path: env_or(
                "SPEC_PATH",
                "../portloom-example-orders/src/main/resources/orders.openapi.yaml",
            ),
            addr: env_or("LISTEN_ADDR", "127.0.0.1:8080"),
            db_driver: env_or("DB_DRIVER", "memory"),
            db_dsn: env_or("DB_DSN", ":memory:"),
            test_control: env_bool("TEST_CONTROL_ENABLED", false),
            test_control_host: env_or("TEST_CONTROL_HOST", "127.0.0.1"),
            test_control_port: env_u16("TEST_CONTROL_PORT", 0),
            security: env_bool("SECURITY_ENABLED", false),
            demo_auth: env_bool("DEMO_AUTH_ENABLED", false),
            background_worker: true,
            jwks_url: env_or("JWKS_URL", ""),
            hmac_secret: env_or("HMAC_SECRET", ""),
            customer_url: env_or("UPSTREAM_CUSTOMER_SERVICE_URL", ""),
            scoring_url: env_or("UPSTREAM_SCORING_PARTNER_URL", ""),
            cors_origin: env_or("CORS_ORIGIN", "http://localhost:4200"),
        };
        let mut addr_visited = false;
        let args: Vec<String> = env::args().skip(1).collect();
        let mut i = 0;
        while i < args.len() {
            let raw = &args[i];
            let stripped = raw
                .strip_prefix("--")
                .or_else(|| raw.strip_prefix('-'))
                .unwrap_or(raw);
            let (flag, inline_val) = match stripped.split_once('=') {
                Some((k, v)) => (k, Some(v.to_string())),
                None => (stripped, None),
            };
            let take_value = |idx: &mut usize| -> Result<String, String> {
                if let Some(v) = &inline_val {
                    return Ok(v.clone());
                }
                *idx += 1;
                args.get(*idx)
                    .cloned()
                    .ok_or_else(|| format!("missing value for flag '-{flag}'"))
            };
            let take_bool = |idx: &mut usize| -> bool {
                if let Some(v) = &inline_val {
                    return parse_bool(v);
                }
                if let Some(next) = args.get(*idx + 1) {
                    let low = next.trim().to_ascii_lowercase();
                    if matches!(low.as_str(), "true" | "false" | "1" | "0" | "yes" | "no") {
                        *idx += 1;
                        return parse_bool(&low);
                    }
                }
                true
            };
            match flag {
                "spec" => cfg.spec_path = take_value(&mut i)?,
                "addr" => {
                    cfg.addr = take_value(&mut i)?;
                    addr_visited = true;
                }
                "db-driver" => cfg.db_driver = take_value(&mut i)?,
                "db-dsn" => cfg.db_dsn = take_value(&mut i)?,
                "test-control" => cfg.test_control = take_bool(&mut i),
                "test-control-host" => cfg.test_control_host = take_value(&mut i)?,
                "test-control-port" => {
                    let v = take_value(&mut i)?;
                    cfg.test_control_port = v
                        .parse::<u16>()
                        .map_err(|_| format!("invalid port '{v}'"))?;
                }
                "security" => cfg.security = take_bool(&mut i),
                "demo-auth" => cfg.demo_auth = take_bool(&mut i),
                "background-worker" => background_worker_override = Some(take_bool(&mut i)),
                "jwks-url" => cfg.jwks_url = take_value(&mut i)?,
                "hmac-secret" => cfg.hmac_secret = take_value(&mut i)?,
                "customer-url" => cfg.customer_url = take_value(&mut i)?,
                "scoring-url" => cfg.scoring_url = take_value(&mut i)?,
                "cors-origin" => cfg.cors_origin = take_value(&mut i)?,
                other => return Err(format!("unknown flag '{other}'")),
            }
            i += 1;
        }
        cfg.background_worker = background_worker_override.unwrap_or(!cfg.test_control);
        if !addr_visited && env::var("LISTEN_ADDR").ok().filter(|s| !s.trim().is_empty()).is_none()
        {
            if let Ok(port_env) = env::var("PORT") {
                let p = port_env.trim().trim_start_matches(':');
                if !p.is_empty() {
                    cfg.addr = format!("127.0.0.1:{p}");
                }
            }
        }
        if cfg.addr.starts_with(':') {
            cfg.addr = format!("0.0.0.0{}", cfg.addr);
        }
        Ok(cfg)
    }
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("orders-rust fatal error: {err}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let cfg = CliConfig::from_args_and_env()?;

    let doc = parse_file(&cfg.spec_path)?;
    let report = validate(&doc);
    if !report.is_valid() {
        return Err(format!("spec validation failed:\n{}", report.format()));
    }

    let mut hooks = HookRegistry::new();
    register_hooks(
        &mut hooks,
        Hooks {
            money_wire_converter: DefaultMoneyWireConverter,
            order_not_empty_guard: DefaultOrderNotEmptyGuard,
            order_approval_decider: DefaultOrderApprovalDecider,
        },
    );
    hooks.validate_against(&doc)?;
    let hooks = Arc::new(hooks);

    let mutable_clock = MutableControlClock::new();
    let clock: Arc<dyn Clock> = if cfg.test_control {
        Arc::new(mutable_clock.clone())
    } else {
        Arc::new(RealClock)
    };

    let mut persistence: HashMap<String, Arc<dyn PersistencePort>> = HashMap::new();
    let uow: Option<Arc<dyn UnitOfWork>>;
    let outbox: Option<Arc<dyn OutboxStore>>;
    let inbox: Option<Arc<dyn InboxStore>>;
    let timers: Option<Arc<dyn TimerStore>>;
    let reset_fn: ResetFn;

    let driver = cfg.db_driver.trim().to_ascii_lowercase();
    if matches!(driver.as_str(), "postgres" | "postgresql" | "pgx") {
        let conn = PgConnection::connect(&cfg.db_dsn).await?;
        conn.ensure_schema(&doc).await.map_err(|e| e.to_string())?;
        for (name, sl) in &doc.extension.slices {
            if sl.relational.is_some() {
                let adapter = PgPersistenceAdapter::new(conn.clone(), &doc, sl)
                    .map_err(|e| e.to_string())?;
                persistence.insert(name.clone(), Arc::new(adapter));
            }
        }
        uow = Some(Arc::new(PgUnitOfWork::new(conn.clone())));
        outbox = Some(Arc::new(PgOutboxStore::new(conn.clone())));
        inbox = Some(Arc::new(PgInboxStore::new(conn.clone(), Arc::clone(&clock))));
        timers = Some(Arc::new(PgTimerStore::new(conn.clone())));
        let doc_for_reset = doc.clone();
        reset_fn = Arc::new(move || {
            let c = conn.clone();
            let d = doc_for_reset.clone();
            Box::pin(async move { c.reset_tables(&d).await.map_err(|e| e.to_string()) })
        });
    } else {
        let mem = MemoryStore::new();
        for (name, sl) in &doc.extension.slices {
            if sl.relational.is_some() {
                persistence.insert(name.clone(), mem.persistence(name, &sl.key));
            }
        }
        uow = None;
        outbox = Some(Arc::new(mem.clone()));
        inbox = Some(Arc::new(mem.clone()));
        timers = Some(Arc::new(mem.clone()));
        reset_fn = Arc::new(move || {
            let m = mem.clone();
            Box::pin(async move {
                m.reset();
                Ok(())
            })
        });
    }

    let http_invoker: Arc<dyn HttpBindingInvoker> =
        if !cfg.customer_url.is_empty() || !cfg.scoring_url.is_empty() {
            let mut upstreams = HashMap::new();
            upstreams.insert(
                "customerService".to_string(),
                UpstreamClientConfig {
                    base_url: cfg.customer_url.clone(),
                    ..Default::default()
                },
            );
            upstreams.insert(
                "scoringPartner".to_string(),
                UpstreamClientConfig {
                    base_url: cfg.scoring_url.clone(),
                    ..Default::default()
                },
            );
            Arc::new(ReqwestHttpBindingInvoker::new(doc.clone(), upstreams))
        } else {
            Arc::new(DemoHttpBindingInvoker::new())
        };

    let engine = Arc::new(Engine::new(
        doc,
        hooks,
        clock,
        uow,
        outbox,
        inbox,
        timers,
        http_invoker,
        persistence,
    ));

    if !cfg.test_control {
        seed_demo_orders(&engine).await.map_err(|e| e.to_string())?;
    }

    let sec_cfg = SecurityConfig {
        enabled: cfg.security,
        jwks_url: cfg.jwks_url.clone(),
        hmac_secret: cfg.hmac_secret.clone(),
    };
    let api_router = build_router(
        Arc::clone(&engine),
        ServerConfig {
            openapi_path: "/openapi.json".to_string(),
            cors_origin: cfg.cors_origin.clone(),
            security: sec_cfg.clone(),
        },
    )?;
    let demo = demo_router_with_config(DemoConfig {
        security: sec_cfg,
        demo_auth: cfg.demo_auth,
    });
    let app = wrap_cors(
        api_router.merge(demo).fallback(|req: Request| async move {
            ProblemError::not_found(
                "Route",
                format!("{} {}", req.method(), req.uri().path()),
            )
            .into_problem_response()
        }),
        cfg.cors_origin.clone(),
    );

    if !cfg.security {
        eprintln!(
            "PORTLOOM WARNING: security disabled (insecure demo mode) - all operations are anonymous and tenant isolation is off. Do not expose this process."
        );
    }

    if cfg.test_control {
        let ctrl_addr = format!("{}:{}", cfg.test_control_host, cfg.test_control_port);
        let ctrl_ln = TcpListener::bind(&ctrl_addr)
            .await
            .map_err(|e| format!("bind test-control {ctrl_addr}: {e}"))?;
        let ctrl_local = ctrl_ln
            .local_addr()
            .map_err(|e| format!("test-control local_addr: {e}"))?;
        let ctrl_router =
            build_test_control_router(Arc::clone(&engine), mutable_clock, reset_fn);
        tokio::spawn(async move {
            if let Err(err) = axum::serve(ctrl_ln, ctrl_router).await {
                eprintln!("test-control server error: {err}");
            }
        });
        println!("PORTLOOM_CONTROL_URL=http://{ctrl_local}");
        io::stdout().flush().map_err(|e| e.to_string())?;
    }

    let (stop_tx, stop_rx) = watch::channel(false);
    let worker_handle = if cfg.background_worker && !cfg.test_control {
        Some(spawn_background_worker(Arc::clone(&engine), stop_rx))
    } else {
        None
    };

    let http_ln = TcpListener::bind(&cfg.addr)
        .await
        .map_err(|e| format!("bind http {}: {e}", cfg.addr))?;
    let http_local = http_ln
        .local_addr()
        .map_err(|e| format!("http local_addr: {e}"))?;
    println!("PORTLOOM_HTTP_URL=http://{http_local}");
    io::stdout().flush().map_err(|e| e.to_string())?;

    eprintln!(
        "orders-rust listening on {http_local} (driver={driver}, security={}, testControl={})",
        cfg.security, cfg.test_control
    );

    let serve_res = axum::serve(http_ln, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("http serve error: {e}"));

    let _ = stop_tx.send(true);
    if let Some(handle) = worker_handle {
        let _ = handle.await;
    }

    serve_res?;
    Ok(())
}

fn spawn_background_worker(
    engine: Arc<Engine>,
    mut stop_rx: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    let sub_dispatcher = SubscriptionDispatcher::new(Arc::clone(&engine));
    let timer_dispatcher = TimerDispatcher::new(Arc::clone(&engine));
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(250));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    if *stop_rx.borrow() {
                        break;
                    }
                    drain_outbox_once(&engine, &sub_dispatcher).await;
                    let now = engine.clock.now();
                    match timer_dispatcher.fire_due_timers(now).await {
                        Ok(fired) if !fired.is_empty() => {
                            drain_outbox_once(&engine, &sub_dispatcher).await;
                        }
                        Ok(_) => {}
                        Err(err) => {
                            eprintln!("background timer worker error: {err}");
                        }
                    }
                }
            }
        }
    })
}

async fn drain_outbox_once(engine: &Engine, sub_dispatcher: &SubscriptionDispatcher) {
    let Some(outbox) = &engine.outbox else {
        return;
    };
    for _ in 0..64 {
        let pending = match outbox.pending().await {
            Ok(p) => p,
            Err(err) => {
                eprintln!("background outbox poll error: {err}");
                return;
            }
        };
        if pending.is_empty() {
            return;
        }
        for msg in pending {
            if let Err(err) = outbox.mark_published(&msg.envelope.event_id).await {
                eprintln!("background outbox mark_published error: {err}");
                return;
            }
            if let Err(err) = sub_dispatcher.dispatch(&msg.envelope).await {
                eprintln!("background outbox dispatch error: {err}");
            }
        }
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

fn env_or(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn env_bool(key: &str, default: bool) -> bool {
    env::var(key)
        .ok()
        .map(|s| parse_bool(s.trim()))
        .unwrap_or(default)
}

fn env_u16(key: &str, default: u16) -> u16 {
    env::var(key)
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(default)
}

fn parse_bool(raw: &str) -> bool {
    matches!(raw.to_ascii_lowercase().as_str(), "true" | "1" | "yes" | "on")
}
