use serde_json::{Map, Value};

use crate::spec::Document;

pub const EXTENSION_KEY: &str = "x-portloom";

/// Strips all `"x-portloom"` keys recursively from the parsed OpenAPI document
/// so internal persistence, upstream, and hook details never leak externally.
pub fn sanitize(doc: &Document) -> Value {
    strip_value(&doc.raw)
}

/// Encodes the sanitized OpenAPI 3.1 contract as pretty-printed JSON bytes.
pub fn sanitized_json(doc: &Document) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec_pretty(&sanitize(doc))
}

fn strip_value(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, val) in map {
                if k == EXTENSION_KEY {
                    continue;
                }
                out.insert(k.clone(), strip_value(val));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(strip_value).collect()),
        other => other.clone(),
    }
}
