use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio_postgres::{Client, NoTls, SimpleQueryMessage, SimpleQueryRow};
use uuid::Uuid;

use crate::core::{
    format_decimal, EventEnvelope, OutboxMessage, ScheduledTimer, SearchRequest, SearchResponse,
    Versioned,
};
use crate::errors::ProblemError;
use crate::runtime::mapper::value_to_display_string;
use crate::runtime::ports::{
    BoxFuture, Clock, InboxStore, OutboxStore, PersistencePort, TimerStore, TxHandle, UnitOfWork,
};
use crate::spec::{
    format_iso_duration, parse_iso_duration, Document, RelationalBinding,
    RelationalChildTable, Slice,
};
use crate::sqlstore::ddl::{
    infrastructure_ddl, require_safe_identifier, resolve_column_name, resolve_schema, slice_ddl,
    to_snake_case,
};
use crate::sqlstore::filter::compile_filters;
use crate::sqlstore::{
    format_sql_timestamp, parse_sql_bool, parse_sql_timestamp, quote_sql_opt_text, quote_sql_text,
    sql_literal_from_json,
};
use crate::validator::resolve_projection_fields;

/// Shared PostgreSQL wire-protocol client using simple queries (zero named prepared-statement
/// caching) so it runs identically against both PostgreSQL and H2 `PgServer`.
#[derive(Clone)]
pub struct PgConnection {
    client: Arc<Mutex<Client>>,
}

struct PgTxHandle {
    guard: Mutex<Option<OwnedMutexGuard<Client>>>,
}

impl TxHandle for PgTxHandle {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

impl PgConnection {
    pub async fn connect(dsn: &str) -> Result<Self, String> {
        let (client, connection) = tokio_postgres::connect(dsn, NoTls).await.map_err(|e| {
            eprintln!("postgres connect error: {e}");
            "failed to connect to postgres database".to_string()
        })?;
        tokio::spawn(async move {
            if let Err(err) = connection.await {
                eprintln!("postgres connection error: {err}");
            }
        });
        let _ = client
            .simple_query("SET standard_conforming_strings = on")
            .await;
        Ok(Self {
            client: Arc::new(Mutex::new(client)),
        })
    }

    async fn exec_simple_raw(
        &self,
        tx: Option<&dyn TxHandle>,
        sql: &str,
    ) -> Result<Result<u64, tokio_postgres::Error>, ProblemError> {
        let result = if let Some(tx_handle) = tx {
            let pg_tx = tx_handle
                .as_any()
                .downcast_ref::<PgTxHandle>()
                .ok_or_else(|| ProblemError::internal("invalid tx handle type"))?;
            let mut opt_guard = pg_tx.guard.lock().await;
            let client = opt_guard
                .as_mut()
                .ok_or_else(|| ProblemError::internal("transaction already finished"))?;
            client.simple_query(sql).await
        } else {
            let client = self.client.lock().await;
            client.simple_query(sql).await
        };
        Ok(result.map(|messages| {
            let mut affected = 0u64;
            for msg in messages {
                if let SimpleQueryMessage::CommandComplete(n) = msg {
                    affected = n;
                }
            }
            affected
        }))
    }

    async fn exec_simple(&self, tx: Option<&dyn TxHandle>, sql: &str) -> Result<u64, ProblemError> {
        match self.exec_simple_raw(tx, sql).await? {
            Ok(affected) => Ok(affected),
            Err(e) => {
                eprintln!("postgres exec error: {e}");
                Err(ProblemError::internal("database execution error"))
            }
        }
    }

    async fn query_simple(
        &self,
        tx: Option<&dyn TxHandle>,
        sql: &str,
    ) -> Result<Vec<SimpleQueryRow>, ProblemError> {
        let messages = if let Some(tx_handle) = tx {
            let pg_tx = tx_handle
                .as_any()
                .downcast_ref::<PgTxHandle>()
                .ok_or_else(|| ProblemError::internal("invalid tx handle type"))?;
            let mut opt_guard = pg_tx.guard.lock().await;
            let client = opt_guard
                .as_mut()
                .ok_or_else(|| ProblemError::internal("transaction already finished"))?;
            client.simple_query(sql).await.map_err(|e| {
                eprintln!("postgres query error: {e}");
                ProblemError::internal("database query error")
            })?
        } else {
            let client = self.client.lock().await;
            client.simple_query(sql).await.map_err(|e| {
                eprintln!("postgres query error: {e}");
                ProblemError::internal("database query error")
            })?
        };
        let mut rows = Vec::new();
        for msg in messages {
            if let SimpleQueryMessage::Row(row) = msg {
                rows.push(row);
            }
        }
        Ok(rows)
    }

    pub async fn ensure_schema(&self, doc: &Document) -> Result<(), ProblemError> {
        for ddl in infrastructure_ddl() {
            self.exec_simple(None, &ddl).await?;
        }
        for sl in doc.extension.slices.values() {
            if sl.relational.is_none() {
                continue;
            }
            for ddl in slice_ddl(doc, sl)? {
                self.exec_simple(None, &ddl).await?;
            }
        }
        Ok(())
    }

    pub async fn reset_tables(&self, doc: &Document) -> Result<(), ProblemError> {
        for sl in doc.extension.slices.values() {
            let Some(rel) = &sl.relational else {
                continue;
            };
            for child in rel.children.values() {
                let table = require_safe_identifier(&child.table, "childTable")?;
                self.exec_simple(None, &format!("DELETE FROM {table}"))
                    .await?;
            }
            let table = require_safe_identifier(&rel.table, "table")?;
            self.exec_simple(None, &format!("DELETE FROM {table}"))
                .await?;
        }
        for tbl in ["portloom_timers", "portloom_inbox", "portloom_outbox"] {
            self.exec_simple(None, &format!("DELETE FROM {tbl}"))
                .await?;
        }
        Ok(())
    }
}

pub struct PgUnitOfWork {
    conn: PgConnection,
}

impl PgUnitOfWork {
    pub fn new(conn: PgConnection) -> Self {
        Self { conn }
    }
}

impl UnitOfWork for PgUnitOfWork {
    fn begin<'a>(&'a self) -> BoxFuture<'a, Result<Box<dyn TxHandle>, ProblemError>> {
        Box::pin(async move {
            let guard = self.conn.client.clone().lock_owned().await;
            guard
                .simple_query("BEGIN")
                .await
                .map_err(|e| ProblemError::internal(format!("sql BEGIN failed: {e}")))?;
            Ok(Box::new(PgTxHandle {
                guard: Mutex::new(Some(guard)),
            }) as Box<dyn TxHandle>)
        })
    }

    fn commit<'a>(&'a self, tx: Box<dyn TxHandle>) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            if let Some(pg_tx) = tx.as_any().downcast_ref::<PgTxHandle>() {
                let mut opt_guard = pg_tx.guard.lock().await;
                if let Some(guard) = opt_guard.take() {
                    guard
                        .simple_query("COMMIT")
                        .await
                        .map_err(|e| ProblemError::internal(format!("sql COMMIT failed: {e}")))?;
                }
            }
            Ok(())
        })
    }

    fn rollback<'a>(&'a self, tx: Box<dyn TxHandle>) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            if let Some(pg_tx) = tx.as_any().downcast_ref::<PgTxHandle>() {
                let mut opt_guard = pg_tx.guard.lock().await;
                if let Some(guard) = opt_guard.take() {
                    let _ = guard.simple_query("ROLLBACK").await;
                }
            }
            Ok(())
        })
    }
}

#[derive(Clone)]
struct FieldColMapping {
    field_name: String,
    sub_name: String,
    col_name: String,
    schema_type: String,
    format: String,
    scale: usize,
    vo_subs: Vec<FieldColMapping>,
}

#[derive(Clone)]
struct ChildColMapping {
    field_name: String,
    col_name: String,
    schema_type: String,
    format: String,
}

#[derive(Clone)]
struct ChildMeta {
    spec: RelationalChildTable,
    columns: Vec<ChildColMapping>,
}

/// Relational `PersistencePort` compiled directly from the OpenAPI + `x-portloom` AST.
pub struct PgPersistenceAdapter {
    conn: PgConnection,
    slice_name: String,
    rel: RelationalBinding,
    pk_column: String,
    root_fields: Vec<FieldColMapping>,
    children: Vec<ChildMeta>,
    child_column_whitelists: HashMap<String, HashMap<String, String>>,
    sort_whitelist: HashMap<String, String>,
}

impl PgPersistenceAdapter {
    pub fn new(conn: PgConnection, doc: &Document, sl: &Slice) -> Result<Self, ProblemError> {
        let rel = sl
            .relational
            .clone()
            .ok_or_else(|| ProblemError::internal(format!("slice '{}' has no relational binding", sl.name)))?;
        let pk_column = resolve_column_name(&rel.columns, &rel.primary_key)?;
        let fields = resolve_projection_fields(doc, &sl.model);
        let mut root_fields = Vec::new();
        let mut children = Vec::new();
        let mut child_column_whitelists: HashMap<String, HashMap<String, String>> = HashMap::new();
        let mut sort_whitelist = HashMap::new();

        for (name, fs) in &fields {
            let resolved = resolve_schema(doc, fs);
            if let Some(child_spec) = rel.children.get(name) {
                let mut cols = Vec::new();
                let mut allowed_child_cols = HashMap::new();
                if let Some(rs) = resolved {
                    if let Some(items_raw) = rs.items.as_deref() {
                        if let Some(item_schema) = resolve_schema(doc, items_raw) {
                            for (prop_name, prop_schema) in &item_schema.properties {
                                let c_name =
                                    require_safe_identifier(&to_snake_case(prop_name), "childColumn")?;
                                let ps = resolve_schema(doc, prop_schema);
                                allowed_child_cols.insert(prop_name.clone(), c_name.clone());
                                allowed_child_cols.insert(c_name.clone(), c_name.clone());
                                cols.push(ChildColMapping {
                                    field_name: prop_name.clone(),
                                    col_name: c_name,
                                    schema_type: ps
                                        .map(|p| p.effective_type().to_string())
                                        .unwrap_or_default(),
                                    format: ps.map(|p| p.format.clone()).unwrap_or_default(),
                                });
                            }
                        }
                    }
                }
                child_column_whitelists.insert(name.clone(), allowed_child_cols);
                children.push(ChildMeta {
                    spec: child_spec.clone(),
                    columns: cols,
                });
                continue;
            }

            if let Some(rs) = resolved {
                if rs.effective_type() == "object" && !rs.properties.is_empty() {
                    let mut subs = Vec::new();
                    for (sub_name, sub_raw) in &rs.properties {
                        let path = format!("{name}.{sub_name}");
                        let col_name = resolve_column_name(&rel.columns, &path)?;
                        let sub_schema = resolve_schema(doc, sub_raw);
                        let scale = rel
                            .columns
                            .get(&path)
                            .and_then(|r| r.scale)
                            .unwrap_or(2)
                            .max(0) as usize;
                        subs.push(FieldColMapping {
                            field_name: name.clone(),
                            sub_name: sub_name.clone(),
                            col_name: col_name.clone(),
                            schema_type: sub_schema
                                .map(|s| s.effective_type().to_string())
                                .unwrap_or_default(),
                            format: sub_schema.map(|s| s.format.clone()).unwrap_or_default(),
                            scale,
                            vo_subs: Vec::new(),
                        });
                        sort_whitelist.insert(path, col_name.clone());
                        sort_whitelist.insert(col_name.clone(), col_name.clone());
                        sort_whitelist.insert(sub_name.clone(), col_name);
                    }
                    root_fields.push(FieldColMapping {
                        field_name: name.clone(),
                        sub_name: String::new(),
                        col_name: String::new(),
                        schema_type: "object".to_string(),
                        format: String::new(),
                        scale: 2,
                        vo_subs: subs,
                    });
                    continue;
                }
            }

            let col_name = resolve_column_name(&rel.columns, name)?;
            let scale = rel
                .columns
                .get(name)
                .and_then(|r| r.scale)
                .unwrap_or(2)
                .max(0) as usize;
            root_fields.push(FieldColMapping {
                field_name: name.clone(),
                sub_name: String::new(),
                col_name: col_name.clone(),
                schema_type: resolved
                    .map(|s| s.effective_type().to_string())
                    .unwrap_or_default(),
                format: resolved.map(|s| s.format.clone()).unwrap_or_default(),
                scale,
                vo_subs: Vec::new(),
            });
            sort_whitelist.insert(name.clone(), col_name.clone());
            sort_whitelist.insert(col_name.clone(), col_name);
        }

        if rel.optimistic_lock_enabled {
            let lock_col = require_safe_identifier(&rel.optimistic_lock_column, "optimisticLock")?;
            sort_whitelist.insert(lock_col.clone(), lock_col);
        }

        Ok(Self {
            conn,
            slice_name: sl.name.clone(),
            rel,
            pk_column,
            root_fields,
            children,
            child_column_whitelists,
            sort_whitelist,
        })
    }

    fn root_select_columns(&self) -> Vec<String> {
        let mut cols = Vec::new();
        for f in &self.root_fields {
            if !f.vo_subs.is_empty() {
                for sub in &f.vo_subs {
                    cols.push(sub.col_name.clone());
                }
            } else {
                cols.push(f.col_name.clone());
            }
        }
        if self.rel.optimistic_lock_enabled {
            cols.push(self.rel.optimistic_lock_column.clone());
        }
        cols
    }

    fn flatten_root(&self, entity: &Map<String, Value>) -> Result<(Vec<String>, Vec<String>), ProblemError> {
        let mut cols = Vec::new();
        let mut vals = Vec::new();
        for f in &self.root_fields {
            if !f.vo_subs.is_empty() {
                let vo = entity.get(&f.field_name).and_then(|v| v.as_object());
                for sub in &f.vo_subs {
                    cols.push(sub.col_name.clone());
                    let raw = vo.and_then(|m| m.get(&sub.sub_name)).unwrap_or(&Value::Null);
                    vals.push(sql_literal_from_schema(raw, &sub.schema_type)?);
                }
            } else {
                cols.push(f.col_name.clone());
                let raw = entity.get(&f.field_name).unwrap_or(&Value::Null);
                vals.push(sql_literal_from_schema(raw, &f.schema_type)?);
            }
        }
        Ok((cols, vals))
    }

    fn decode_root_row(&self, row: &SimpleQueryRow) -> Versioned {
        let mut entity = Map::new();
        let mut idx = 0usize;
        for f in &self.root_fields {
            if !f.vo_subs.is_empty() {
                let mut vo = Map::new();
                for sub in &f.vo_subs {
                    vo.insert(
                        sub.sub_name.clone(),
                        decode_sql_cell(row.get(idx), &sub.schema_type, &sub.format, sub.scale),
                    );
                    idx += 1;
                }
                entity.insert(f.field_name.clone(), Value::Object(vo));
            } else {
                entity.insert(
                    f.field_name.clone(),
                    decode_sql_cell(row.get(idx), &f.schema_type, &f.format, f.scale),
                );
                idx += 1;
            }
        }
        let version = if self.rel.optimistic_lock_enabled {
            row.get(idx)
                .and_then(|s| s.trim().parse::<i64>().ok())
                .unwrap_or(0)
        } else {
            0
        };
        Versioned {
            value: entity,
            version,
        }
    }

    async fn insert_children(
        &self,
        tx: Option<&dyn TxHandle>,
        parent_id: &str,
        entity: &Map<String, Value>,
    ) -> Result<(), ProblemError> {
        for cm in &self.children {
            let Some(Value::Array(items)) = entity.get(&cm.spec.field_name) else {
                continue;
            };
            let table = require_safe_identifier(&cm.spec.table, "childTable")?;
            let fk = require_safe_identifier(&cm.spec.foreign_key, "foreignKey")?;
            for item in items {
                let Some(item_map) = item.as_object() else {
                    continue;
                };
                let mut cols = vec![fk.clone()];
                let mut vals = vec![quote_sql_text(parent_id)?];
                for c in &cm.columns {
                    cols.push(c.col_name.clone());
                    let raw = item_map.get(&c.field_name).unwrap_or(&Value::Null);
                    vals.push(sql_literal_from_schema(raw, &c.schema_type)?);
                }
                let sql = format!(
                    "INSERT INTO {table} ({}) VALUES ({})",
                    cols.join(", "),
                    vals.join(", ")
                );
                self.conn.exec_simple(tx, &sql).await?;
            }
        }
        Ok(())
    }

    async fn delete_children(
        &self,
        tx: Option<&dyn TxHandle>,
        parent_id: &str,
    ) -> Result<(), ProblemError> {
        for cm in &self.children {
            let table = require_safe_identifier(&cm.spec.table, "childTable")?;
            let fk = require_safe_identifier(&cm.spec.foreign_key, "foreignKey")?;
            let sql = format!("DELETE FROM {table} WHERE {fk} = {}", quote_sql_text(parent_id)?);
            self.conn.exec_simple(tx, &sql).await?;
        }
        Ok(())
    }

    async fn populate_children(
        &self,
        tx: Option<&dyn TxHandle>,
        parent_id: &str,
        entity: &mut Map<String, Value>,
    ) -> Result<(), ProblemError> {
        for cm in &self.children {
            let table = require_safe_identifier(&cm.spec.table, "childTable")?;
            let fk = require_safe_identifier(&cm.spec.foreign_key, "foreignKey")?;
            let col_names: Vec<String> = cm.columns.iter().map(|c| c.col_name.clone()).collect();
            let mut sql = format!(
                "SELECT {} FROM {table} WHERE {fk} = {}",
                col_names.join(", "),
                quote_sql_text(parent_id)?
            );
            if !cm.spec.order_by.is_empty() {
                let ord = require_safe_identifier(&to_snake_case(&cm.spec.order_by), "orderBy")?;
                sql.push_str(&format!(" ORDER BY {ord} ASC"));
            }
            let rows = self.conn.query_simple(tx, &sql).await?;
            let mut items = Vec::with_capacity(rows.len());
            for row in rows {
                let mut item = Map::new();
                for (i, c) in cm.columns.iter().enumerate() {
                    item.insert(
                        c.field_name.clone(),
                        decode_sql_cell(row.get(i), &c.schema_type, &c.format, 2),
                    );
                }
                items.push(Value::Object(item));
            }
            entity.insert(cm.spec.field_name.clone(), Value::Array(items));
        }
        Ok(())
    }
}

impl PersistencePort for PgPersistenceAdapter {
    fn insert<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>> {
        Box::pin(async move {
            let (mut cols, mut vals) = self.flatten_root(entity)?;
            if self.rel.optimistic_lock_enabled {
                cols.push(self.rel.optimistic_lock_column.clone());
                vals.push("0".to_string());
            }
            let table = require_safe_identifier(&self.rel.table, "table")?;
            let sql = format!(
                "INSERT INTO {table} ({}) VALUES ({})",
                cols.join(", "),
                vals.join(", ")
            );
            self.conn.exec_simple(tx, &sql).await?;
            let id = entity
                .get(&self.rel.primary_key)
                .map(value_to_display_string)
                .unwrap_or_default();
            self.insert_children(tx, &id, entity).await?;
            Ok(Versioned {
                value: entity.clone(),
                version: 0,
            })
        })
    }

    fn read_versioned<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        id: &'a str,
    ) -> BoxFuture<'a, Result<Option<Versioned>, ProblemError>> {
        Box::pin(async move {
            let table = require_safe_identifier(&self.rel.table, "table")?;
            let cols = self.root_select_columns();
            let sql = format!(
                "SELECT {} FROM {table} WHERE {} = {}",
                cols.join(", "),
                self.pk_column,
                quote_sql_text(id)?
            );
            let rows = self.conn.query_simple(tx, &sql).await?;
            let Some(row) = rows.into_iter().next() else {
                return Ok(None);
            };
            let mut ver = self.decode_root_row(&row);
            let resolved_id = ver
                .value
                .get(&self.rel.primary_key)
                .map(value_to_display_string)
                .unwrap_or_else(|| id.to_string());
            self.populate_children(tx, &resolved_id, &mut ver.value)
                .await?;
            Ok(Some(ver))
        })
    }

    fn update_versioned<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
        expected_version: i64,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>> {
        Box::pin(async move {
            let id = entity
                .get(&self.rel.primary_key)
                .map(value_to_display_string)
                .unwrap_or_default();
            let (cols, vals) = self.flatten_root(entity)?;
            let mut sets = Vec::new();
            for (c, v) in cols.into_iter().zip(vals.into_iter()) {
                if c == self.pk_column {
                    continue;
                }
                sets.push(format!("{c} = {v}"));
            }
            let table = require_safe_identifier(&self.rel.table, "table")?;
            let id_lit = quote_sql_text(&id)?;
            let sql = if self.rel.optimistic_lock_enabled {
                let lock = &self.rel.optimistic_lock_column;
                sets.push(format!("{lock} = {lock} + 1"));
                format!(
                    "UPDATE {table} SET {} WHERE {} = {id_lit} AND {lock} = {expected_version}",
                    sets.join(", "),
                    self.pk_column
                )
            } else {
                format!(
                    "UPDATE {table} SET {} WHERE {} = {id_lit}",
                    sets.join(", "),
                    self.pk_column
                )
            };
            let affected = self.conn.exec_simple(tx, &sql).await?;
            if affected == 0 {
                let actual = self
                    .read_versioned(tx, &id)
                    .await
                    .ok()
                    .flatten()
                    .map(|v| v.version)
                    .unwrap_or(-1);
                return Err(ProblemError::optimistic_lock(
                    &self.slice_name,
                    &id,
                    expected_version,
                    actual,
                ));
            }
            self.delete_children(tx, &id).await?;
            self.insert_children(tx, &id, entity).await?;
            Ok(Versioned {
                value: entity.clone(),
                version: expected_version + 1,
            })
        })
    }

    fn upsert<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        entity: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<Versioned, ProblemError>> {
        Box::pin(async move {
            let id = entity
                .get(&self.rel.primary_key)
                .map(value_to_display_string)
                .unwrap_or_default();
            if let Some(existing) = self.read_versioned(tx, &id).await? {
                self.update_versioned(tx, entity, existing.version).await
            } else {
                self.insert(tx, entity).await
            }
        })
    }

    fn delete<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        id: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            self.delete_children(tx, id).await?;
            let table = require_safe_identifier(&self.rel.table, "table")?;
            let sql = format!(
                "DELETE FROM {table} WHERE {} = {}",
                self.pk_column,
                quote_sql_text(id)?
            );
            self.conn.exec_simple(tx, &sql).await?;
            Ok(())
        })
    }

    fn search<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        req: &'a SearchRequest,
    ) -> BoxFuture<'a, Result<SearchResponse, ProblemError>> {
        Box::pin(async move {
            let where_clause =
                compile_filters(&self.rel, &self.child_column_whitelists, "r", &req.filters)?;
            let table = require_safe_identifier(&self.rel.table, "table")?;
            let count_sql = format!("SELECT COUNT(*) FROM {table} r{where_clause}");
            let count_rows = self.conn.query_simple(tx, &count_sql).await?;
            let total: i64 = count_rows
                .first()
                .and_then(|r| r.get(0))
                .and_then(|s| s.trim().parse::<i64>().ok())
                .unwrap_or(0);

            let cols: Vec<String> = self
                .root_select_columns()
                .into_iter()
                .map(|c| format!("r.{c}"))
                .collect();
            let mut sql = format!(
                "SELECT {} FROM {table} r{where_clause}",
                cols.join(", ")
            );
            if !req.sort.is_empty() {
                let mut order_parts = Vec::with_capacity(req.sort.len());
                for sc in &req.sort {
                    let safe_col = self.sort_whitelist.get(&sc.field).ok_or_else(|| {
                        ProblemError::field_validation(
                            &self.slice_name,
                            "sortField",
                            format!("is not an allowed sort field: {}", sc.field),
                        )
                    })?;
                    let dir = if sc.direction.eq_ignore_ascii_case("DESC") {
                        "DESC"
                    } else {
                        "ASC"
                    };
                    order_parts.push(format!("r.{safe_col} {dir}"));
                }
                sql.push_str(&format!(" ORDER BY {}", order_parts.join(", ")));
            }
            let offset = req.page.saturating_mul(req.size);
            sql.push_str(&format!(" LIMIT {} OFFSET {offset}", req.size));

            let rows = self.conn.query_simple(tx, &sql).await?;
            let mut items = Vec::with_capacity(rows.len());
            for row in rows {
                let mut ver = self.decode_root_row(&row);
                let id = ver
                    .value
                    .get(&self.rel.primary_key)
                    .map(value_to_display_string)
                    .unwrap_or_default();
                self.populate_children(tx, &id, &mut ver.value).await?;
                items.push(ver);
            }
            Ok(SearchResponse {
                items,
                page: req.page,
                size: req.size,
                total_elements: total,
            })
        })
    }
}

pub struct PgOutboxStore {
    conn: PgConnection,
}

impl PgOutboxStore {
    pub fn new(conn: PgConnection) -> Self {
        Self { conn }
    }

    async fn insert_row(
        &self,
        tx: Option<&dyn TxHandle>,
        row_id: &str,
        env: &EventEnvelope,
        dead_letter: bool,
        reason: &str,
    ) -> Result<(), ProblemError> {
        let payload_json = serde_json::to_string(&env.payload)
            .map_err(|e| ProblemError::internal(format!("marshal outbox payload: {e}")))?;
        let dlq_reason = if reason.is_empty() {
            None
        } else {
            let truncated: String = reason.chars().take(1024).collect();
            Some(truncated)
        };
        let sql = format!(
            "INSERT INTO portloom_outbox (event_id, channel, event_type, ordering_key, correlation_id, traceparent, occurred_at, payload_type, payload_json, published, attempts, dead_letter, dead_letter_reason) VALUES ({}, {}, {}, {}, {}, {}, {}, NULL, {}, FALSE, 0, {}, {})",
            quote_sql_text(row_id)?,
            quote_sql_text(&env.channel)?,
            quote_sql_text(&env.event_type)?,
            quote_sql_opt_text(&env.ordering_key)?,
            quote_sql_opt_text(&env.correlation_id)?,
            quote_sql_opt_text(&env.traceparent)?,
            quote_sql_text(&format_sql_timestamp(env.occurred_at))?,
            quote_sql_text(&payload_json)?,
            if dead_letter { "TRUE" } else { "FALSE" },
            match dlq_reason {
                Some(ref r) => quote_sql_text(r)?,
                None => "NULL".to_string(),
            }
        );
        self.conn.exec_simple(tx, &sql).await?;
        Ok(())
    }

    async fn query_envelopes(&self, sql: &str) -> Result<Vec<EventEnvelope>, ProblemError> {
        let rows = self.conn.query_simple(None, sql).await?;
        Ok(rows.into_iter().map(|r| scan_outbox_row(&r).0).collect())
    }
}

impl OutboxStore for PgOutboxStore {
    fn append<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        env: &'a EventEnvelope,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move { self.insert_row(tx, &env.event_id, env, false, "").await })
    }

    fn append_dead_letter<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        dlq_channel: &'a str,
        env: &'a EventEnvelope,
        reason: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let mut dlq_env = env.clone();
            dlq_env.event_id = format!("{}:dlq:{}", env.event_id, Uuid::new_v4());
            dlq_env.channel = dlq_channel.to_string();
            self.insert_row(tx, &dlq_env.event_id, &dlq_env, true, reason)
                .await
        })
    }

    fn pending<'a>(&'a self) -> BoxFuture<'a, Result<Vec<OutboxMessage>, ProblemError>> {
        Box::pin(async move {
            let sql = "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, occurred_at, payload_json, published, attempts FROM portloom_outbox WHERE dead_letter = FALSE AND published = FALSE ORDER BY occurred_at ASC, event_id ASC";
            let rows = self.conn.query_simple(None, sql).await?;
            Ok(rows
                .into_iter()
                .map(|r| {
                    let (envelope, published, attempts) = scan_outbox_row(&r);
                    OutboxMessage {
                        envelope,
                        published,
                        attempts,
                    }
                })
                .collect())
        })
    }

    fn mark_published<'a>(
        &'a self,
        event_id: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let sql = format!(
                "UPDATE portloom_outbox SET published = TRUE, attempts = attempts + 1 WHERE event_id = {}",
                quote_sql_text(event_id)?
            );
            self.conn.exec_simple(None, &sql).await?;
            Ok(())
        })
    }

    fn all_events<'a>(&'a self) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>> {
        Box::pin(async move {
            let sql = "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, occurred_at, payload_json, published, attempts FROM portloom_outbox WHERE dead_letter = FALSE ORDER BY occurred_at ASC, event_id ASC";
            self.query_envelopes(sql).await
        })
    }

    fn events_on_channel<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, occurred_at, payload_json, published, attempts FROM portloom_outbox WHERE dead_letter = FALSE AND channel = {} ORDER BY occurred_at ASC, event_id ASC",
                quote_sql_text(channel)?
            );
            self.query_envelopes(&sql).await
        })
    }

    fn dead_letters<'a>(
        &'a self,
        channel: &'a str,
    ) -> BoxFuture<'a, Result<Vec<EventEnvelope>, ProblemError>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT event_id, channel, event_type, ordering_key, correlation_id, traceparent, occurred_at, payload_json, published, attempts FROM portloom_outbox WHERE dead_letter = TRUE AND channel = {} ORDER BY occurred_at ASC, event_id ASC",
                quote_sql_text(channel)?
            );
            self.query_envelopes(&sql).await
        })
    }
}

pub struct PgInboxStore {
    conn: PgConnection,
    clock: Arc<dyn Clock>,
}

impl PgInboxStore {
    pub fn new(conn: PgConnection, clock: Arc<dyn Clock>) -> Self {
        Self { conn, clock }
    }
}

impl InboxStore for PgInboxStore {
    fn mark_if_absent<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        subscription_id: &'a str,
        idempotency_key: &'a str,
    ) -> BoxFuture<'a, Result<bool, ProblemError>> {
        Box::pin(async move {
            let sub_lit = quote_sql_text(subscription_id)?;
            let key_lit = quote_sql_text(idempotency_key)?;
            let ts_lit = quote_sql_text(&format_sql_timestamp(self.clock.now()))?;
            let sql = format!(
                "INSERT INTO portloom_inbox (subscription_id, idempotency_key, processed_at) SELECT {sub_lit}, {key_lit}, {ts_lit} WHERE NOT EXISTS (SELECT 1 FROM portloom_inbox WHERE subscription_id = {sub_lit} AND idempotency_key = {key_lit})"
            );
            match self.conn.exec_simple_raw(tx, &sql).await? {
                Ok(n) => Ok(n > 0),
                Err(err) => {
                    let msg = err.to_string().to_lowercase();
                    if msg.contains("duplicate")
                        || msg.contains("unique")
                        || msg.contains("primary key")
                    {
                        Ok(false)
                    } else {
                        eprintln!("postgres inbox error: {err}");
                        Err(ProblemError::internal("database inbox error"))
                    }
                }
            }
        })
    }
}

pub struct PgTimerStore {
    conn: PgConnection,
}

impl PgTimerStore {
    pub fn new(conn: PgConnection) -> Self {
        Self { conn }
    }

    async fn query_timers(
        &self,
        tx: Option<&dyn TxHandle>,
        sql: &str,
    ) -> Result<Vec<ScheduledTimer>, ProblemError> {
        let rows = self.conn.query_simple(tx, sql).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let in_states_raw = row.get(5).unwrap_or("");
            let in_states = if in_states_raw.trim().is_empty() {
                Vec::new()
            } else {
                in_states_raw
                    .split(',')
                    .map(|s| s.to_string())
                    .collect()
            };
            let due_at = parse_sql_timestamp(row.get(6).unwrap_or(""));
            let repeat_raw = row.get(7).unwrap_or("").trim();
            let (has_repeat, repeat_every) = if !repeat_raw.is_empty() {
                match parse_iso_duration(repeat_raw) {
                    Ok(d) => (true, d),
                    Err(_) => (false, std::time::Duration::ZERO),
                }
            } else {
                (false, std::time::Duration::ZERO)
            };
            let max_occurrences = row.get(8).and_then(|s| s.trim().parse::<i32>().ok());
            let occurrences_fired = row
                .get(9)
                .and_then(|s| s.trim().parse::<i32>().ok())
                .unwrap_or(0);
            let cancelled = parse_sql_bool(row.get(10));
            let completed = parse_sql_bool(row.get(11));
            out.push(ScheduledTimer {
                timer_id: row.get(0).unwrap_or("").to_string(),
                slice_name: row.get(1).unwrap_or("").to_string(),
                aggregate_id: row.get(2).unwrap_or("").to_string(),
                timer_name: row.get(3).unwrap_or("").to_string(),
                flow_name: row.get(4).unwrap_or("").to_string(),
                in_states,
                due_at,
                repeat_every,
                has_repeat,
                max_occurrences,
                occurrences_fired,
                cancelled,
                completed,
            });
        }
        Ok(out)
    }
}

impl TimerStore for PgTimerStore {
    fn arm<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        timer: &'a ScheduledTimer,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let id_type = if Uuid::parse_str(&timer.aggregate_id).is_ok() {
                "java.util.UUID"
            } else {
                "java.lang.String"
            };
            let repeat_lit = if timer.has_repeat {
                quote_sql_text(&format_iso_duration(timer.repeat_every))?
            } else {
                "NULL".to_string()
            };
            let max_occ_lit = timer
                .max_occurrences
                .map(|n| n.to_string())
                .unwrap_or_else(|| "NULL".to_string());
            let sql = format!(
                "INSERT INTO portloom_timers (timer_id, slice_name, aggregate_id, aggregate_id_type, timer_name, flow_name, in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed) VALUES ({}, {}, {}, {}, {}, {}, {}, {}, {repeat_lit}, {max_occ_lit}, {}, {}, {})",
                quote_sql_text(&timer.timer_id)?,
                quote_sql_text(&timer.slice_name)?,
                quote_sql_text(&timer.aggregate_id)?,
                quote_sql_text(id_type)?,
                quote_sql_text(&timer.timer_name)?,
                quote_sql_text(&timer.flow_name)?,
                quote_sql_text(&timer.in_states.join(","))?,
                quote_sql_text(&format_sql_timestamp(timer.due_at))?,
                timer.occurrences_fired,
                if timer.cancelled { "TRUE" } else { "FALSE" },
                if timer.completed { "TRUE" } else { "FALSE" },
            );
            self.conn.exec_simple(tx, &sql).await?;
            Ok(())
        })
    }

    fn cancel_timers_leaving_state<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        slice_name: &'a str,
        aggregate_id: &'a str,
        new_state: &'a str,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name, in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed FROM portloom_timers WHERE cancelled = FALSE AND completed = FALSE AND slice_name = {} AND aggregate_id = {} ORDER BY due_at ASC, timer_id ASC",
                quote_sql_text(slice_name)?,
                quote_sql_text(aggregate_id)?
            );
            let active = self.query_timers(tx, &sql).await?;
            for t in active {
                if !t.in_states.iter().any(|st| st == new_state) {
                    self.update(tx, &t.cancel()).await?;
                }
            }
            Ok(())
        })
    }

    fn find_due<'a>(
        &'a self,
        now: DateTime<Utc>,
    ) -> BoxFuture<'a, Result<Vec<ScheduledTimer>, ProblemError>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT timer_id, slice_name, aggregate_id, timer_name, flow_name, in_states, due_at, repeat_every, max_occurrences, occurrences_fired, cancelled, completed FROM portloom_timers WHERE cancelled = FALSE AND completed = FALSE AND due_at <= {} ORDER BY due_at ASC, timer_id ASC",
                quote_sql_text(&format_sql_timestamp(now))?
            );
            self.query_timers(None, &sql).await
        })
    }

    fn update<'a>(
        &'a self,
        tx: Option<&'a dyn TxHandle>,
        timer: &'a ScheduledTimer,
    ) -> BoxFuture<'a, Result<(), ProblemError>> {
        Box::pin(async move {
            let sql = format!(
                "UPDATE portloom_timers SET due_at = {}, occurrences_fired = {}, cancelled = {}, completed = {} WHERE timer_id = {}",
                quote_sql_text(&format_sql_timestamp(timer.due_at))?,
                timer.occurrences_fired,
                if timer.cancelled { "TRUE" } else { "FALSE" },
                if timer.completed { "TRUE" } else { "FALSE" },
                quote_sql_text(&timer.timer_id)?
            );
            self.conn.exec_simple(tx, &sql).await?;
            Ok(())
        })
    }
}

fn scan_outbox_row(row: &SimpleQueryRow) -> (EventEnvelope, bool, i32) {
    let event_id = row.get(0).unwrap_or("").to_string();
    let channel = row.get(1).unwrap_or("").to_string();
    let event_type = row.get(2).unwrap_or("").to_string();
    let ordering_key = row.get(3).unwrap_or("").to_string();
    let correlation_id = row.get(4).unwrap_or("").to_string();
    let traceparent = row.get(5).unwrap_or("").to_string();
    let occurred_at = parse_sql_timestamp(row.get(6).unwrap_or(""));
    let payload_raw = row.get(7).unwrap_or("null");
    let payload = serde_json::from_str::<Value>(payload_raw)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let published = parse_sql_bool(row.get(8));
    let attempts = row
        .get(9)
        .and_then(|s| s.trim().parse::<i32>().ok())
        .unwrap_or(0);
    (
        EventEnvelope {
            event_id,
            event_type,
            channel,
            ordering_key,
            correlation_id,
            traceparent,
            occurred_at,
            payload,
        },
        published,
        attempts,
    )
}

fn sql_literal_from_schema(val: &Value, schema_type: &str) -> Result<String, ProblemError> {
    if val.is_null() {
        return Ok("NULL".to_string());
    }
    if schema_type == "boolean" {
        if let Some(b) = val.as_bool() {
            return Ok(if b {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            });
        }
    }
    sql_literal_from_json(val)
}

fn decode_sql_cell(raw: Option<&str>, schema_type: &str, format: &str, scale: usize) -> Value {
    let Some(s) = raw else {
        return Value::Null;
    };
    match schema_type {
        "integer" => Value::from(s.trim().parse::<i64>().unwrap_or(0)),
        "boolean" => Value::Bool(parse_sql_bool(Some(s))),
        "number" => s
            .trim()
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        "string" => {
            if format == "decimal" {
                if let Ok(formatted) = format_decimal(s, scale) {
                    return Value::String(formatted);
                }
            }
            Value::String(s.to_string())
        }
        _ => Value::String(s.to_string()),
    }
}
