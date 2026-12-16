//! Point operations
//!
//! Insert, delete, update, count, and existence check operations on Qdrant
//! points. Scroll operations are in the sibling `scroll` module.
//!
//! # Module structure
//!
//! - [`upsert`]: Single and batch point insertion
//! - [`delete`]: Delete by filter, tenant, IDs, document ID, or payload field
//! - [`update`]: Sparse vector updates and payload field updates
//! - [`branch_array`]: The `branch` array a content generation's points share
//! - [`count`]: Point counting and existence checks

mod branch_array;
mod count;
mod delete;
mod update;
mod upsert;
