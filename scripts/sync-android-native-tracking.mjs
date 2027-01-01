import fs from 'node:fs';
import path from 'node:path';

/**
 * Sincroniza automaticamente o serviço nativo Android (PersistentLocationService,
 * TrackingBootReceiver e PersistentLocationPlugin), AndroidManifest.xml e MainActivity
 * sempre que a pasta `android/` existir no projeto Capacitor local.
 *
 * Em ambientes servidor/Linux sem pasta `android/` (ex.: Render), encerra sem erro.
 */
const rootDir = process.cwd();
const androidMainDir = path.join(rootDir, 'android', 'app', 'src', 'main');
const templateDir = path.join(rootDir, 'android-native', 'br', 'com', 'gestorpro', 'app');

if (!fs.existsSync(androidMainDir)) {
  console.log('[sync-android-native-tracking] Pasta android/ não encontrada neste ambiente; pulando sincronização nativa.');
  process.exit(0);
}

if (!fs.existsSync(templateDir)) {
  console.warn('[sync-android-native-tracking] Templates android-native/ não encontrados.');
  process.exit(0);
}

function findMainActivity(javaRoot) {
  if (!fs.existsSync(javaRoot)) return null;
  const stack = [javaRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.name === 'MainActivity.java' || entry.name === 'MainActivity.kt') {
        return fullPath;
      }
    }
  }
  return null;
}

const javaRoot = path.join(androidMainDir, 'java');
const mainActivityPath = findMainActivity(javaRoot);

let targetPackage = 'br.com.gestorpro.app';
let targetPackageDir = path.join(javaRoot, 'br', 'com', 'gestorpro', 'app');

if (mainActivityPath) {
  const activitySrc = fs.readFileSync(mainActivityPath, 'utf8');
  const pkgMatch = activitySrc.match(/^\s*package\s+([a-zA-Z0-9_.]+)/m);
  if (pkgMatch && pkgMatch[1]) {
    targetPackage = pkgMatch[1].trim();
  }
  targetPackageDir = path.dirname(mainActivityPath);
}

fs.mkdirSync(targetPackageDir, { recursive: true });

// 1. Copia os 3 arquivos Java nativos ajustando o package se necessário
const nativeFiles = [
  'PersistentLocationService.java',
  'TrackingBootReceiver.java',
  'PersistentLocationPlugin.java',
];

for (const fileName of nativeFiles) {
  const srcPath = path.join(templateDir, fileName);
  const dstPath = path.join(targetPackageDir, fileName);
  let content = fs.readFileSync(srcPath, 'utf8');
  if (targetPackage !== 'br.com.gestorpro.app') {
    content = content
      .replace(/^package\s+br\.com\.gestorpro\.app;/m, `package ${targetPackage};`)
      .replace(/br\.com\.gestorpro\.app\.ACTION_/g, `${targetPackage}.ACTION_`);
  }
  fs.writeFileSync(dstPath, content, 'utf8');
}
console.log(`[sync-android-native-tracking] Arquivos nativos sincronizados em ${path.relative(rootDir, targetPackageDir)} (${targetPackage}).`);

// 2. Patch idempotente no AndroidManifest.xml
const manifestPath = path.join(androidMainDir, 'AndroidManifest.xml');
if (fs.existsSync(manifestPath)) {
  let manifest = fs.readFileSync(manifestPath, 'utf8');
  let changed = false;

  const requiredPermissions = [
    'android.permission.ACCESS_FINE_LOCATION',
    'android.permission.ACCESS_COARSE_LOCATION',
    'android.permission.ACCESS_BACKGROUND_LOCATION',
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_LOCATION',
    'android.permission.RECEIVE_BOOT_COMPLETED',
    'android.permission.WAKE_LOCK',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
    'android.permission.SCHEDULE_EXACT_ALARM',
  ];

  const missingPerms = requiredPermissions.filter((perm) => !manifest.includes(perm));
  if (missingPerms.length > 0) {
    const permXml = missingPerms
      .map((perm) => `    <uses-permission android:name="${perm}" />`)
      .join('\n');
    manifest = manifest.replace(/<application\b/, `${permXml}\n\n    <application`);
    changed = true;
  }

  if (!manifest.includes('PersistentLocationService')) {
    const serviceXml = `
        <service
            android:name=".PersistentLocationService"
            android:enabled="true"
            android:exported="false"
            android:foregroundServiceType="location"
            android:stopWithTask="false" />`;
    manifest = manifest.replace(/<\/application>/, `${serviceXml}\n    </application>`);
    changed = true;
  }

  if (!manifest.includes('TrackingBootReceiver')) {
    const receiverXml = `
        <receiver
            android:name=".TrackingBootReceiver"
            android:enabled="true"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.LOCKED_BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
                <action android:name="android.intent.action.QUICKBOOT_POWERON" />
                <action android:name="${targetPackage}.ACTION_RESTART_TRACKING" />
                <action android:name="${targetPackage}.ACTION_WATCHDOG_PING" />
            </intent-filter>
        </receiver>`;
    manifest = manifest.replace(/<\/application>/, `${receiverXml}\n    </application>`);
    changed = true;
  } else if (!manifest.includes('ACTION_WATCHDOG_PING')) {
    manifest = manifest.replace(
      `${targetPackage}.ACTION_RESTART_TRACKING" />`,
      `${targetPackage}.ACTION_RESTART_TRACKING" />\n                <action android:name="${targetPackage}.ACTION_WATCHDOG_PING" />`
    );
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(manifestPath, manifest, 'utf8');
    console.log('[sync-android-native-tracking] AndroidManifest.xml atualizado com serviço persistente e permissões.');
  }
}

// 3. Patch idempotente no MainActivity para registrar PersistentLocationPlugin
if (mainActivityPath && fs.existsSync(mainActivityPath)) {
  let activitySrc = fs.readFileSync(mainActivityPath, 'utf8');
  if (!activitySrc.includes('PersistentLocationPlugin')) {
    if (mainActivityPath.endsWith('.java')) {
      if (!activitySrc.includes('import android.os.Bundle;')) {
        activitySrc = activitySrc.replace(
          /(import\s+com\.getcapacitor\.BridgeActivity;)/,
          'import android.os.Bundle;\n$1'
        );
      }

      if (/void\s+onCreate\s*\(\s*Bundle\s+\w+\s*\)/.test(activitySrc)) {
        activitySrc = activitySrc.replace(
          /(super\.onCreate\([^)]*\);)/,
          'registerPlugin(PersistentLocationPlugin.class);\n        $1'
        );
      } else {
        activitySrc = activitySrc.replace(
          /(class\s+MainActivity\s+extends\s+BridgeActivity\s*\{)/,
          `$1\n    @Override\n    public void onCreate(Bundle savedInstanceState) {\n        registerPlugin(PersistentLocationPlugin.class);\n        super.onCreate(savedInstanceState);\n    }\n`
        );
      }
      fs.writeFileSync(mainActivityPath, activitySrc, 'utf8');
      console.log('[sync-android-native-tracking] MainActivity.java atualizado com registerPlugin(PersistentLocationPlugin.class).');
    } else if (mainActivityPath.endsWith('.kt')) {
      if (!activitySrc.includes('import android.os.Bundle')) {
        activitySrc = activitySrc.replace(
          /(import\s+com\.getcapacitor\.BridgeActivity)/,
          'import android.os.Bundle\n$1'
        );
      }

      if (/fun\s+onCreate\s*\(/.test(activitySrc)) {
        activitySrc = activitySrc.replace(
          /(super\.onCreate\([^)]*\))/,
          'registerPlugin(PersistentLocationPlugin::class.java)\n        $1'
        );
      } else {
        activitySrc = activitySrc.replace(
          /(class\s+MainActivity\s*:\s*BridgeActivity\(\)\s*\{)/,
          `$1\n    override fun onCreate(savedInstanceState: Bundle?) {\n        registerPlugin(PersistentLocationPlugin::class.java)\n        super.onCreate(savedInstanceState)\n    }\n`
        );
      }
      fs.writeFileSync(mainActivityPath, activitySrc, 'utf8');
      console.log('[sync-android-native-tracking] MainActivity.kt atualizado com registerPlugin(PersistentLocationPlugin::class.java).');
    }
  }
}
