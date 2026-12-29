//! Search library content
//!
//! Semantic search over the libraries collection via EmbeddingService + Qdrant HTTP.

use anyhow::{Context, Result};
use tabled::Tabled;

use crate::commands::qdrant_helpers::{build_qdrant_http_client, qdrant_base_url, search_dense};
use crate::grpc::ensure_daemon_available;
use crate::grpc::proto::EmbedTextRequest;
use crate::output::{self, ColumnHints};

/// Library search result row
#[derive(Tabled)]
struct LibrarySearchRow {
    #[tabled(rename = "Library")]
    library: String,
    #[tabled(rename = "Title")]
    title: String,
    #[tabled(rename = "Content")]
    content: String,
}

impl ColumnHints for LibrarySearchRow {
    fn content_columns() -> &'static [usize] {
        &[2] // Content column
    }
}

fn build_search_row(payload: &serde_json::Value) -> LibrarySearchRow {
    let content = payload
        .get("content")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    LibrarySearchRow {
        library: payload
            .get("library_name")
            .and_then(|v| v.as_str())
            .unwrap_or("-")
            .to_string(),
        title: payload
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("-")
            .to_string(),
        content: output::truncate(content, 120),
    }
}

/// Semantic search over libraries collection.
pub async fn search_library(query: &str, library: Option<String>, limit: usize) -> Result<()> {
    let mut daemon = ensure_daemon_available().await?;

    let embed_response = daemon
        .embedding()
        .embed_text(EmbedTextRequest {
            text: query.to_string(),
            model: None,
        })
        .await
        .context("Failed to generate query embedding")?
        .into_inner();

    if !embed_response.success {
        anyhow::bail!(
            "Embedding generation failed: {}",
            embed_response.error_message
        );
    }

    let filter = library.as_ref().map(|library_name| {
        serde_json::json!({
            "must": [{ "key": "library_name", "match": { "value": library_name } }]
        })
    });
    let found = search_dense(
        &build_qdrant_http_client()?,
        &qdrant_base_url(),
        wqm_common::constants::COLLECTION_LIBRARIES,
        &embed_response.embedding,
        filter,
        limit,
    )
    .await?;
    let Some(points) = found else {
        output::info("Libraries collection does not exist yet.");
        return Ok(());
    };

    if points.is_empty() {
        output::info("No matching library content found.");
        return Ok(());
    }

    output::section("Library Search Results");
    output::kv("Query", query);
    if let Some(lib) = &library {
        output::kv("Library", lib);
    }
    output::separator();

    let rows: Vec<LibrarySearchRow> = points
        .iter()
        .filter_map(|p| p.get("payload"))
        .map(build_search_row)
        .collect();

    let count = rows.len();
    output::print_table_auto(&rows);
    output::summary(output::summary_line(count, count, "results"));

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_survives_a_cut_inside_a_letter() {
        // Byte 117 falls in the middle of the "ç".
        let content = format!("{}ção do pedido", "a".repeat(116));
        let row = build_search_row(&serde_json::json!({ "content": content }));
        assert_eq!(row.content, format!("{}...", "a".repeat(116)));
    }
}
