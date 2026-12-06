package fr.albumtrim.app

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var asked = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onResume() {
    super.onResume()
    ensureStorageAccess()
  }

  /** AlbumTrim lit des dossiers entiers et écrit les exports : il lui faut l'accès aux fichiers. */
  private fun ensureStorageAccess() {
    if (asked) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      if (Environment.isExternalStorageManager()) return
      asked = true
      AlertDialog.Builder(this)
        .setTitle("Accès aux fichiers")
        .setMessage("AlbumTrim a besoin de l'accès à tous les fichiers pour lire vos albums audio et enregistrer les histoires nettoyées. Les fichiers d'origine ne sont jamais modifiés.")
        .setPositiveButton("Autoriser") { _, _ ->
          try {
            startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")))
          } catch (e: Exception) {
            startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
          }
        }
        .setNegativeButton("Plus tard", null)
        .show()
    } else {
      val perms = arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE)
      if (perms.any { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }) {
        asked = true
        requestPermissions(perms, 1)
      }
    }
  }
}
