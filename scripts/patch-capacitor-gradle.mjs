import fs from 'node:fs';
import path from 'node:path';

/**
 * Patches legacy Capacitor Android plugin build.gradle files that still reference
 * `getDefaultProguardFile('proguard-android.txt')`, which was removed in Android Gradle Plugin 9+.
 */
const rootDir = process.cwd();
const scopes = ['@capacitor-community', '@capacitor'];

let patchedCount = 0;

for (const scope of scopes) {
  const scopeDir = path.join(rootDir, 'node_modules', scope);
  if (!fs.existsSync(scopeDir)) continue;

  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    const gradlePath = path.join(scopeDir, entry.name, 'android', 'build.gradle');
    if (!fs.existsSync(gradlePath)) continue;

    const original = fs.readFileSync(gradlePath, 'utf8');
    const updated = original.replace(
      /getDefaultProguardFile\(\s*(['"])proguard-android\.txt\1\s*\)/g,
      "getDefaultProguardFile('proguard-android-optimize.txt')"
    );

    if (updated !== original) {
      fs.writeFileSync(gradlePath, updated, 'utf8');
      patchedCount += 1;
      console.log(`[patch-capacitor-gradle] Patched ${path.relative(rootDir, gradlePath)}`);
    }
  }
}

if (patchedCount === 0) {
  console.log('[patch-capacitor-gradle] No Capacitor build.gradle files needed patching.');
}
