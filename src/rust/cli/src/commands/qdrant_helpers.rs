//! Shared Qdrant HTTP helpers for orphan detection and tenant introspection.
//!
//! Used by admin, library, project, collections, rules and scratchpad commands.

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result};
use wqm_common::constants::COLLECTION_LIBRARIES;

/// Get Qdrant REST base URL. Priority: `QDRANT_URL` env > active cli-config
/// profile > workspace default (`http://localhost:6333`).
///
/// Docker deployments configure the daemon with Qdrant's gRPC port (`6334`),
/// which is correct for the Rust storage client. This module only issues REST
/// calls, so normalize the standard gRPC port to Qdrant's REST port (`6333`).
pub fn qdrant_base_url() -> String {
    qdrant_rest_url(&crate::config::resolve_qdrant_url())
}

/// Convert a Qdrant daemon URL to the REST endpoint used by HTTP helpers.
pub(crate) fn qdrant_rest_url(url: &str) -> String {
    url.replace(":6334", ":6333")
}

/// Build an HTTP client for Qdrant REST API with optional API key.
pub fn build_qdrant_http_client() -> Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(30));

    if let Some(api_key) = crate::config::resolve_qdrant_api_key() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            "api-key",
            reqwest::header::HeaderValue::from_str(&api_key)
                .context("Invalid QDRANT_API_KEY header value")?,
        );
        builder = builder.default_headers(headers);
    }

    builder.build().context("Failed to build HTTP client")
}

/// Get the Qdrant payload field name used as tenant key for a collection.
pub fn tenant_field_for_collection(collection: &str) -> &'static str {
    if collection == COLLECTION_LIBRARIES {
        "library_name"
    } else {
        "tenant_id"
    }
}

/// Get known tenant_ids (or library_names) from SQLite for a specific collection.
pub fn get_known_tenants_for_collection(
    conn: &rusqlite::Connection,
    collection: &str,
) -> Result<HashSet<String>> {
    let mut known = HashSet::new();

    // From watch_folders
    let mut stmt = conn
        .prepare("SELECT DISTINCT tenant_id FROM watch_folders WHERE collection = ?1")
        .context("Failed to query watch_folders")?;

    let rows: Vec<String> = stmt
        .query_map(rusqlite::params![collection], |row| row.get::<_, String>(0))
        .context("Failed to read watch_folders rows")?
        .collect::<Result<Vec<_>, _>>()
        .context("Failed to parse watch_folders rows")?;
    known.extend(rows);

    // From tracked_files
    match conn.prepare("SELECT DISTINCT tenant_id FROM tracked_files WHERE collection = ?1") {
        Ok(mut stmt2) => {
            let rows2: Vec<String> = stmt2
                .query_map(rusqlite::params![collection], |row| row.get::<_, String>(0))
                .context("Failed to read tracked_files rows")?
                .collect::<Result<Vec<_>, _>>()
                .context("Failed to parse tracked_files rows")?;
            known.extend(rows2);
        }
        Err(_) => {} // Table may not exist yet
    }

    Ok(known)
}

/// Scroll a Qdrant collection and collect unique values of a payload field.
pub async fn scroll_unique_field_values(
    client: &reqwest::Client,
    base_url: &str,
    collection: &str,
    field: &str,
) -> Result<HashSet<String>> {
    let scroll_url = format!("{}/collections/{}/points/scroll", base_url, collection);
    let mut all_values = HashSet::new();
    let mut offset: Option<serde_json::Value> = None;
    let batch_size = 100;

    loop {
        let mut body = serde_json::json!({
            "limit": batch_size,
            "with_payload": {
                "include": [field]
            },
            "with_vector": false
        });

        if let Some(ref off) = offset {
            body["offset"] = off.clone();
        }

        let resp = client
            .post(&scroll_url)
            .json(&body)
            .send()
            .await
            .context(format!("Failed to scroll Qdrant {} collection", collection))?;

        if !resp.status().is_success() {
            let status = resp.status();
            if status.as_u16() == 404 {
                return Ok(all_values);
            }
            let text = resp.text().await.unwrap_or_default();
            anyhow::bail!(
                "Qdrant scroll failed for {} ({}): {}",
                collection,
                status,
                text
            );
        }

        let resp_json: serde_json::Value = resp
            .json()
            .await
            .context("Failed to parse Qdrant scroll response")?;

        let points = resp_json["result"]["points"]
            .as_array()
            .unwrap_or(&Vec::new())
            .clone();

        if points.is_empty() {
            break;
        }

        for point in &points {
            if let Some(val) = point["payload"][field].as_str() {
                all_values.insert(val.to_string());
            }
        }

        let next_offset = &resp_json["result"]["next_page_offset"];
        if next_offset.is_null() {
            break;
        }
        offset = Some(next_offset.clone());
    }

    Ok(all_values)
}

/// Scroll a Qdrant collection and count points per unique tenant value.
pub async fn scroll_tenant_point_counts(
    client: &reqwest::Client,
    base_url: &str,
    collection: &str,
    field: &str,
) -> Result<HashMap<String, usize>> {
    let scroll_url = format!("{}/collections/{}/points/scroll", base_url, collection);
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut offset: Option<serde_json::Value> = None;
    let batch_size = 100;

    loop {
        let mut body = serde_json::json!({
            "limit": batch_size,
            "with_payload": {
                "include": [field]
            },
            "with_vector": false
        });

        if let Some(ref off) = offset {
            body["offset"] = off.clone();
        }

        let resp = client
            .post(&scroll_url)
            .json(&body)
            .send()
            .await
            .context(format!("Failed to scroll Qdrant {} collection", collection))?;

        if !resp.status().is_success() {
            let status = resp.status();
            if status.as_u16() == 404 {
                return Ok(counts);
            }
            let text = resp.text().await.unwrap_or_default();
            anyhow::bail!(
                "Qdrant scroll failed for {} ({}): {}",
                collection,
                status,
                text
            );
        }

        let resp_json: serde_json::Value = resp
            .json()
            .await
            .context("Failed to parse Qdrant scroll response")?;

        let points = resp_json["result"]["points"]
            .as_array()
            .unwrap_or(&Vec::new())
            .clone();

        if points.is_empty() {
            break;
        }

        for point in &points {
            if let Some(val) = point["payload"][field].as_str() {
                *counts.entry(val.to_string()).or_insert(0) += 1;
            }
        }

        let next_offset = &resp_json["result"]["next_page_offset"];
        if next_offset.is_null() {
            break;
        }
        offset = Some(next_offset.clone());
    }

    Ok(counts)
}

/// Get total point count for a collection via Qdrant collection info API.
pub async fn get_collection_point_count(
    client: &reqwest::Client,
    base_url: &str,
    collection: &str,
) -> Result<Option<u64>> {
    let url = format!("{}/collections/{}", base_url, collection);
    let resp = client.get(&url).send().await;

    match resp {
        Ok(r) if r.status().is_success() => {
            let json: serde_json::Value = r.json().await.context("Failed to parse response")?;
            Ok(json["result"]["points_count"].as_u64())
        }
        Ok(r) if r.status().as_u16() == 404 => Ok(None),
        Ok(r) => {
            let text = r.text().await.unwrap_or_default();
            anyhow::bail!("Failed to get collection info for {}: {}", collection, text);
        }
        Err(e) => anyhow::bail!("Failed to connect to Qdrant: {}", e),
    }
}

/// The dense vector of the canonical collections, as the daemon creates them.
const DENSE_VECTOR_NAME: &str = "dense";

/// The points of `collection` closest in meaning to `embedding`, best first, or
/// `None` when the collection does not exist yet.
///
/// The canonical collections hold only named vectors, so Qdrant answers 400 to a
/// search that does not say which one it means.
pub async fn search_dense(
    client: &reqwest::Client,
    base_url: &str,
    collection: &str,
    embedding: &[f32],
    filter: Option<serde_json::Value>,
    limit: usize,
) -> Result<Option<Vec<serde_json::Value>>> {
    let url = format!("{}/collections/{}/points/query", base_url, collection);
    let mut body = serde_json::json!({
        "query": embedding,
        "using": DENSE_VECTOR_NAME,
        "limit": limit,
        "with_payload": true,
    });
    if let Some(filter) = filter {
        body["filter"] = filter;
    }

    let response = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .context("Failed to search Qdrant")?;

    let status = response.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        anyhow::bail!("Qdrant search failed ({}): {}", status, text);
    }

    let json: serde_json::Value = response
        .json()
        .await
        .context("Failed to parse Qdrant search response")?;
    let points = json["result"]["points"].as_array().cloned();
    Ok(Some(points.unwrap_or_default()))
}

/// Scroll a Qdrant collection and return all points with full payloads.
///
/// Used by recover-state to reconstruct SQLite from Qdrant data.
pub async fn scroll_all_points(
    client: &reqwest::Client,
    base_url: &str,
    collection: &str,
) -> Result<Vec<serde_json::Value>> {
    let scroll_url = format!("{}/collections/{}/points/scroll", base_url, collection);
    let mut all_points = Vec::new();
    let mut offset: Option<serde_json::Value> = None;
    let batch_size = 100;

    loop {
        let mut body = serde_json::json!({
            "limit": batch_size,
            "with_payload": true,
            "with_vector": false
        });

        if let Some(ref off) = offset {
            body["offset"] = off.clone();
        }

        let resp = client
            .post(&scroll_url)
            .json(&body)
            .send()
            .await
            .context(format!("Failed to scroll Qdrant {} collection", collection))?;

        if !resp.status().is_success() {
            let status = resp.status();
            if status.as_u16() == 404 {
                // Collection doesn't exist — return empty
                return Ok(all_points);
            }
            let text = resp.text().await.unwrap_or_default();
            anyhow::bail!(
                "Qdrant scroll failed for {} ({}): {}",
                collection,
                status,
                text
            );
        }

        let resp_json: serde_json::Value = resp
            .json()
            .await
            .context("Failed to parse Qdrant scroll response")?;

        let points = resp_json["result"]["points"]
            .as_array()
            .unwrap_or(&Vec::new())
            .clone();

        if points.is_empty() {
            break;
        }

        all_points.extend(points);

        let next_offset = &resp_json["result"]["next_page_offset"];
        if next_offset.is_null() {
            break;
        }
        offset = Some(next_offset.clone());
    }

    Ok(all_points)
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    use super::*;

    /// Answers one request the way Qdrant does for a collection of named vectors
    /// and hands back what was asked: the request line and the body.
    fn qdrant_once(
        missing_collection: bool,
    ) -> (String, std::thread::JoinHandle<(String, serde_json::Value)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request_line = String::new();
            reader.read_line(&mut request_line).unwrap();
            let mut length = 0;
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header.trim().is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut raw = vec![0; length];
            reader.read_exact(&mut raw).unwrap();
            let asked: serde_json::Value = serde_json::from_slice(&raw).unwrap();

            let (status, body) = if missing_collection {
                (
                    "404 Not Found",
                    r#"{"status":{"error":"Not found: Collection `rules` doesn't exist!"}}"#,
                )
            } else if asked["using"] == "dense" {
                (
                    "200 OK",
                    r#"{"result":{"points":[{"id":1,"score":0.9,"payload":{"label":"prefer-uv"}}]}}"#,
                )
            } else {
                (
                    "400 Bad Request",
                    r#"{"status":{"error":"Wrong input: Not existing vector name error: "}}"#,
                )
            };
            write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\n\
                 content-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            (request_line, asked)
        });
        (url, server)
    }

    #[tokio::test]
    async fn search_dense_names_the_vector_and_returns_the_points() {
        let (url, server) = qdrant_once(false);
        let filter = serde_json::json!({ "must": [] });
        let points = search_dense(
            &reqwest::Client::new(),
            &url,
            "rules",
            &[0.5, 0.25],
            Some(filter.clone()),
            3,
        )
        .await
        .expect("a search that names its vector is not refused")
        .expect("the collection exists");
        assert_eq!(points.len(), 1);
        assert_eq!(points[0]["payload"]["label"], "prefer-uv");

        let (request_line, asked) = server.join().unwrap();
        assert_eq!(
            request_line.trim(),
            "POST /collections/rules/points/query HTTP/1.1"
        );
        assert_eq!(asked["query"], serde_json::json!([0.5, 0.25]));
        assert_eq!(asked["filter"], filter);
        assert_eq!(asked["limit"], 3);
        assert_eq!(asked["with_payload"], true);
    }

    #[tokio::test]
    async fn search_dense_tells_a_missing_collection_from_an_empty_result() {
        let (url, server) = qdrant_once(true);
        let found = search_dense(&reqwest::Client::new(), &url, "rules", &[0.5], None, 3)
            .await
            .unwrap();
        assert!(found.is_none());
        let (_, asked) = server.join().unwrap();
        assert!(asked.get("filter").is_none());
    }

    #[test]
    fn test_tenant_field_for_collection() {
        assert_eq!(tenant_field_for_collection("libraries"), "library_name");
        assert_eq!(tenant_field_for_collection("projects"), "tenant_id");
        assert_eq!(tenant_field_for_collection("rules"), "tenant_id");
        assert_eq!(tenant_field_for_collection("scratchpad"), "tenant_id");
    }

    #[test]
    fn test_qdrant_base_url_default() {
        std::env::remove_var("QDRANT_URL");
        let url = qdrant_base_url();
        assert!(url.starts_with("http"));
        assert!(url.contains("6333"));
    }
    #[test]
    fn qdrant_rest_url_maps_standard_grpc_port_to_rest() {
        assert_eq!(qdrant_rest_url("http://qdrant:6334"), "http://qdrant:6333");
        assert_eq!(
            qdrant_rest_url("http://host.docker.internal:6334"),
            "http://host.docker.internal:6333"
        );
    }

    #[test]
    fn qdrant_rest_url_leaves_rest_and_custom_ports_unchanged() {
        assert_eq!(qdrant_rest_url("http://qdrant:6333"), "http://qdrant:6333");
        assert_eq!(
            qdrant_rest_url("https://example:7443"),
            "https://example:7443"
        );
    }
}
