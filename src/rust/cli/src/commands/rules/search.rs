//! Search rules subcommand
//!
//! Semantic search over rules collection via EmbeddingService + Qdrant HTTP.

use anyhow::{Context, Result};

use crate::commands::qdrant_helpers::search_dense;
use crate::grpc::ensure_daemon_available;
use crate::grpc::proto::EmbedTextRequest;
use crate::output;

use super::helpers::{
    build_qdrant_client, build_scope_filter, format_title_with_project, load_project_names,
    payload_str, qdrant_url, RuleRow,
};
use wqm_common::schema::qdrant::rules as rules_schema;

/// Search rules using semantic similarity via daemon embedding + Qdrant.
pub async fn search_rules(query: &str, scope: Option<String>, limit: usize) -> Result<()> {
    // Generate embedding for the query via daemon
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

    let found = search_dense(
        &build_qdrant_client()?,
        &qdrant_url(),
        wqm_common::constants::COLLECTION_RULES,
        &embed_response.embedding,
        scope.as_deref().map(build_scope_filter),
        limit,
    )
    .await?;
    let Some(points) = found else {
        output::info("Rules collection does not exist yet. No rules stored.");
        return Ok(());
    };

    if points.is_empty() {
        output::info("No matching rules found.");
        return Ok(());
    }

    output::section("Search Results");
    output::kv("Query", query);
    if let Some(s) = &scope {
        output::kv("Scope", s);
    }
    output::separator();

    let project_names = load_project_names();
    let rows: Vec<RuleRow> = points
        .iter()
        .filter_map(|p| p.get("payload"))
        .map(|payload| RuleRow {
            label: payload_str(payload, rules_schema::LABEL.name),
            title: format_title_with_project(payload, &project_names, false),
            scope: payload_str(payload, rules_schema::SCOPE.name),
            created_at: wqm_common::timestamp_fmt::format_local(&payload_str(
                payload,
                rules_schema::CREATED_AT.name,
            )),
        })
        .collect();

    let count = rows.len();
    output::print_table_auto(&rows);
    output::summary(output::summary_line(count, count, "matching rules"));

    Ok(())
}
