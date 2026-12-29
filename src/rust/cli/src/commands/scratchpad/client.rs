//! Qdrant HTTP client and tenant resolution helpers

use anyhow::Result;

pub(super) use crate::commands::qdrant_helpers::{
    build_qdrant_http_client as build_qdrant_client, qdrant_base_url as qdrant_url,
};

pub(super) fn resolve_tenant_id(project: Option<&str>) -> Result<String> {
    match project {
        None => Ok(wqm_common::constants::TENANT_GLOBAL.to_string()),
        Some(p) => {
            let path = std::path::Path::new(p);
            if path.exists() {
                Ok(wqm_common::project_id::calculate_tenant_id(path))
            } else {
                // Assume it's a project ID directly
                Ok(p.to_string())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_tenant_id_default() {
        assert_eq!(resolve_tenant_id(None).unwrap(), "global");
    }

    #[test]
    fn test_resolve_tenant_id_direct_id() {
        assert_eq!(
            resolve_tenant_id(Some("proj_abc123")).unwrap(),
            "proj_abc123"
        );
    }
}
