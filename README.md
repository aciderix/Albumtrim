# AlbumTrim

Application **Android et Windows** (Rust + Tauri) pour nettoyer une bibliothèque d'histoires audio :
elle repère dans chaque album **l'intro et l'outro communes** à toutes les pistes, **extrait le titre
parlé** qui suit l'intro, puis exporte des fichiers propres : une histoire par fichier, plus un dossier
`titres/` contenant les titres seuls. C'est le format attendu par les outils de création d'histoires
pour la Lunii, comme story-studio.

Les fichiers d'origine **ne sont jamais modifiés** : tout est écrit dans un dossier d'export séparé,
en écriture atomique (fichier temporaire puis renommage).

## Utilisation

1. **Bibliothèque** (menu ☰) : choisissez le dossier racine, puis **cochez les albums à garder**.
   Chaque sous-dossier contenant des fichiers audio est un album.
2. **Mes albums** : les albums cochés sont listés dans le menu ☰, avec leur avancement. Touchez-en un
   pour l'ouvrir ; l'analyse est automatique (quelques secondes).
3. **Découpage de l'album** : pour chaque partie (intro, titre, jingle/pause, outro), cochez si elle
   doit être retirée ou séparée, puis laissez **Auto** (durée détectée pour chaque piste) ou fixez une
   durée commune avec − / + (maintenir pour répéter) ou en touchant la valeur.
4. **Vérifier les pistes** : une carte par piste. **Glissez la carte vers la gauche ou la droite** pour
   passer d'une piste à l'autre ; avec « auto », l'**aperçu** (le titre seul, puis le début de
   l'histoire) est joué à chaque changement. Le bandeau numéroté montre les pistes validées (vert), à
   vérifier (orange) et exclues. Si besoin, faites glisser un marqueur sur la forme d'onde
   (I : fin de l'intro, T : fin du titre, H : début de l'histoire, O : début de l'outro) ou utilisez
   les boutons ±0,05 s / ±0,5 s, puis **Valider ›** passe à la piste suivante.
5. **Exporter** : un album (bouton sous les pistes) ou **tous les albums cochés** (menu ☰ →
   *Tout exporter*). Chaque album donne un dossier propre : `01 - Titre.mp3`, … et un sous-dossier
   `titres/`. Un nouvel export remplace les fichiers `NN - ….mp3` de l'export précédent.

Raccourcis clavier (Windows) : `←/→` piste précédente ou suivante, `Espace` aperçu, `Entrée` valider,
`1`-`4` choisir le marqueur, `,` / `.` le déplacer de 50 ms (`Maj` : 0,5 s, `Alt` : 10 ms), `T` écouter
le titre.

Le menu ⋮ d'un album permet de renommer le dossier exporté, de relancer l'analyse, ou de **mémoriser
une intro/outro comme modèle** : elle sera ensuite reconnue dans les albums où la comparaison entre
pistes ne suffit pas (album d'une seule piste, par exemple).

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
