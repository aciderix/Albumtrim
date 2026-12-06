//! Bibliothèque de modèles d'intro/outro validés, réutilisables d'un album à l'autre
//! (utile pour les albums ne contenant qu'une seule piste).

use crate::fingerprint::Fp;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: String,
    pub name: String,
    /// "intro" ou "outro"
    pub kind: String,
    pub duration: f64,
    pub fp: Fp,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Library {
    pub templates: Vec<Template>,
}

impl Library {
    pub fn intros(&self) -> Vec<Fp> {
        self.templates.iter().filter(|t| t.kind == "intro").map(|t| t.fp.clone()).collect()
    }
    pub fn outros(&self) -> Vec<Fp> {
        self.templates.iter().filter(|t| t.kind == "outro").map(|t| t.fp.clone()).collect()
    }
    /// Ajoute un modèle à partir d'une empreinte et d'un intervalle [a, b] (s).
    pub fn add(&mut self, name: &str, kind: &str, src: &Fp, a: f64, b: f64) -> Option<String> {
        let (i0, i1) = (src.index(a), src.index(b));
        if i1 <= i0 + 40 {
            return None;
        }
        let mut fp = src.slice(i0, i1);
        fp.peak.clear();
        fp.peak.resize(fp.bits.len(), 0.0);
        let id = uuid::Uuid::new_v4().to_string();
        self.templates.push(Template { id: id.clone(), name: name.to_string(), kind: kind.to_string(), duration: b - a, fp });
        Some(id)
    }
}
