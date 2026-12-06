# AlbumTrim

Application **Android et Windows** (Rust + Tauri) pour nettoyer une bibliothèque d'histoires audio :
elle repère dans chaque album **l'intro et l'outro communes** à toutes les pistes, **extrait le titre
parlé** qui suit l'intro, puis exporte des fichiers propres : une histoire par fichier, plus un dossier
`titres/` contenant les titres seuls. C'est le format attendu par les outils de création d'histoires
pour la Lunii, comme story-studio.

Les fichiers d'origine **ne sont jamais modifiés** : tout est écrit dans un dossier d'export séparé,
en écriture atomique (fichier temporaire puis renommage).

## Utilisation

1. **Bibliothèque** : choisissez le dossier racine. Chaque sous-dossier contenant des fichiers audio
   est un album.
2. **Album** : l'analyse est automatique (quelques secondes). Pour chaque piste, la forme d'onde du
   début et de la fin s'affiche avec 4 marqueurs :
   - **I** (rouge) : fin de l'intro, qui est aussi le début du titre ;
   - **T** (jaune) : fin du titre ;
   - **H** (bleu) : début de l'histoire (la pause entre titre et histoire est supprimée) ;
   - **O** (orange) : début de l'outro.
3. **Vérifier** : boutons d'écoute (*Raccord intro*, *Titre*, *Début/Fin histoire*, *Raccord outro*),
   ou appui sur la forme d'onde pour écouter à partir de ce point.
4. **Ajuster** : faites glisser un marqueur, ou utilisez les boutons ±0,05 s / ±0,5 s. Zoom par
   pincement, molette ou boutons ; déplacement en faisant glisser le fond.
5. **Valider** chaque piste (*Valider & suivante*), puis **Exporter**.

Raccourcis clavier (Windows) : `Espace` écoute autour du marqueur, `←/→` le déplacent de 50 ms
(`Maj` : 0,5 s, `Alt` : 10 ms), `1`-`4` choisissent le marqueur, `Entrée` valide, `N`/`P` passent à la
piste suivante ou précédente, `T` écoute le titre.

Options par album : retirer l'intro, extraire le titre, retirer l'outro. Le menu ⋮ propose de décaler
un marqueur sur toutes les pistes, d'appliquer une durée d'intro à tout l'album, ou de **mémoriser une
intro/outro comme modèle** : elle sera ensuite reconnue dans les albums où la comparaison entre pistes
ne suffit pas (album d'une seule piste, par exemple).

## Comment fonctionne la détection

- Chaque piste est décodée (MP3, M4A/AAC, FLAC, OGG, WAV ; 120 s au début et 90 s à la fin) puis
  convertie en **empreinte acoustique** : 32 bits toutes les 11,6 ms, avec un masque des bits fiables.
  Cette empreinte résiste aux différences de débit, de codec et de volume.
- Les pistes d'un même album sont comparées deux à deux. On cherche le décalage temporel pour lequel
  elles coïncident, puis la plus longue zone commune. Pour chaque piste, on retient la **médiane** des
  fins d'intro trouvées, ce qui reste robuste quand l'album contient deux variantes d'intro.
- Si la zone commune s'arrête au milieu d'une phrase (par exemple parce que tous les titres commencent
  par « Histoire… »), la coupe recule jusqu'à la pause précédente.
- Le **titre** est la phrase qui suit l'intro. Il se termine à la pause la plus marquée, ou juste
  avant un **jingle de transition** commun s'il y en a un.
- L'album est déclaré « sans titres parlés » si moins de 60 % des pistes en présentent un plausible.

## Export

- **MP3 → MP3 sans perte** par défaut : on copie les trames MP3, sans ré-encodage. C'est instantané
  et sans perte de qualité, avec une précision d'environ 26 ms.
- Les autres formats, ou les options *normaliser* et *mono 44,1 kHz*, passent par un ré-encodage
  MP3 (LAME) avec fondus anti-clic.
- Tags ID3 (titre, album, numéro de piste) et noms de fichiers nettoyés (`01 - Le loup.mp3`).

## Construire

Prérequis : Rust stable, Node 18+, et selon la cible :

```bash
npm install
# Windows (sur Windows)
npx tauri build
# Android (SDK + NDK 27 ; ANDROID_HOME et NDK_HOME définis)
npx tauri android build --apk --target aarch64 armv7
```

Signature Android : placez `keystore.properties` et le keystore dans `src-tauri/gen/android/`
(ces fichiers sont ignorés par git). Le workflow `.github/workflows/build.yml` construit les deux
cibles sur GitHub Actions (lancement manuel ou tag `v*`) ; il utilise les secrets
`ANDROID_KEYSTORE_B64` et `ANDROID_KEYSTORE_PASSWORD` s'ils sont définis.

Moteur seul, en ligne de commande, pour les tests :

```bash
cargo run --release -p albumtrim-core --bin albumtrim-cli -- analyze "chemin/vers/album"
cargo run --release -p albumtrim-core --bin albumtrim-cli -- export "chemin/vers/album" sortie/
```

## Structure

- `core/` : moteur (décodage symphonia, empreintes, détection, découpe MP3, export LAME)
- `src-tauri/` : application (commandes, état, persistance) et projet Android (`gen/android`)
- `ui/` : interface (HTML/CSS/JS sans framework)

Sur Android, l'application demande l'**accès à tous les fichiers** pour pouvoir lire des dossiers
entiers et écrire les exports (par défaut dans `/storage/emulated/0/AlbumTrim`).
