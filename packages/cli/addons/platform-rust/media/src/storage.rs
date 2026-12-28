//! Local folder or any S3-compatible bucket, under keys that the service chooses itself.

use std::collections::HashMap;
use std::sync::Arc;

use object_store::aws::AmazonS3Builder;
use object_store::local::LocalFileSystem;
use object_store::{ObjectStore, ObjectStoreExt, path::Path};

use crate::kit::env;

#[derive(Clone)]
pub struct Disks {
    /// The disk new uploads go to (MEDIA_DISK).
    pub current: String,
    all: Arc<HashMap<String, Arc<dyn ObjectStore>>>,
}

impl Disks {
    /// Every configured disk is built, so files stay readable after MEDIA_DISK is changed.
    pub fn load() -> anyhow::Result<Self> {
        let root = env("MEDIA_ROOT", "storage/app/private");
        std::fs::create_dir_all(&root)?;
        let mut all: HashMap<String, Arc<dyn ObjectStore>> = HashMap::new();
        all.insert("local".to_string(), Arc::new(LocalFileSystem::new_with_prefix(&root)?));
        let bucket = env("AWS_BUCKET", "");
        if !bucket.is_empty() {
            let path_style = env("AWS_USE_PATH_STYLE_ENDPOINT", "false") == "true";
            let mut s3 = AmazonS3Builder::new()
                .with_bucket_name(bucket)
                .with_region(env("AWS_DEFAULT_REGION", "us-east-1"))
                .with_access_key_id(env("AWS_ACCESS_KEY_ID", ""))
                .with_secret_access_key(env("AWS_SECRET_ACCESS_KEY", ""))
                .with_virtual_hosted_style_request(!path_style);
            let endpoint = env("AWS_ENDPOINT", "");
            if !endpoint.is_empty() {
                s3 = s3.with_allow_http(endpoint.starts_with("http://")).with_endpoint(endpoint);
            }
            all.insert("s3".to_string(), Arc::new(s3.build()?));
        }
        let current = env("MEDIA_DISK", "local");
        anyhow::ensure!(all.contains_key(&current), "MEDIA_DISK={current} is not configured");
        Ok(Self { current, all: Arc::new(all) })
    }

    fn disk(&self, name: &str) -> anyhow::Result<&Arc<dyn ObjectStore>> {
        self.all.get(name).ok_or_else(|| anyhow::anyhow!("disk {name} is not configured"))
    }

    pub async fn put(&self, disk: &str, key: &str, bytes: bytes::Bytes) -> anyhow::Result<()> {
        self.disk(disk)?.put(&Path::from(key), bytes.into()).await?;
        Ok(())
    }

    pub async fn get(&self, disk: &str, key: &str) -> anyhow::Result<object_store::GetResult> {
        Ok(self.disk(disk)?.get(&Path::from(key)).await?)
    }

    pub async fn delete(&self, disk: &str, key: &str) -> anyhow::Result<()> {
        match self.disk(disk)?.delete(&Path::from(key)).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}
