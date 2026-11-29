//! A workspace file records repository folders. The native picker chooses its location.
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Workspace {
    pub repositories: Vec<PathBuf>,
}

impl Workspace {
    pub fn load(file: &Path) -> io::Result<Self> {
        let saved: Self = serde_json::from_reader(fs::File::open(file)?)?;
        let mut workspace = Self::default();
        for entry in saved.repositories {
            let path = file.parent().unwrap_or(Path::new(".")).join(entry);
            workspace.add(path);
        }
        Ok(workspace)
    }

    pub fn add(&mut self, path: PathBuf) {
        let path = fs::canonicalize(&path).unwrap_or(path);
        if !self.repositories.contains(&path) {
            self.repositories.push(path);
        }
    }

    pub fn save(&self, file: &Path, create: bool) -> io::Result<()> {
        let tmp =
            tempfile::NamedTempFile::new_in(file.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        serde_json::to_writer_pretty(tmp.as_file(), self)?;
        tmp.as_file().sync_all()?;
        if create {
            tmp.persist_noclobber(file)?;
        } else {
            tmp.persist(file)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reopens_relative_members_and_preserves_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Product.solumbe-workspace");
        fs::write(&file, r#"{"repositories":["api","web","api"]}"#).unwrap();
        let mut workspace = Workspace::load(&file).unwrap();
        assert_eq!(
            workspace.repositories,
            [dir.path().join("api"), dir.path().join("web")]
        );
        workspace.add(dir.path().join("docs"));
        assert!(workspace.save(&file, true).is_err());
        assert_eq!(Workspace::load(&file).unwrap().repositories.len(), 2);
        workspace.save(&file, false).unwrap();
        assert_eq!(
            Workspace::load(&file).unwrap().repositories,
            workspace.repositories
        );
    }
}
