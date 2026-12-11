#!/bin/bash
# Сглобява ekrani.apk без Gradle. Нужни: Android SDK (platforms;android-35, build-tools;34.0.0) и ключ за подпис.
set -e
SDK=${ANDROID_HOME:-/home/user/android-sdk}; BT=$SDK/build-tools/35.0.0; JAR=$SDK/platforms/android-35/android.jar
KS=${KEYSTORE:-$(cd "$(dirname "$0")" && pwd)/ekrani.jks}; : "${KSPASS:?задай KSPASS — паролата е в Railway, променлива APK_KEYSTORE_PASS}"; cd "$(dirname "$0")"; rm -rf out; mkdir -p out/classes out/dex
$BT/aapt2 compile --dir res -o out/res.zip
$BT/aapt2 link -I $JAR --manifest AndroidManifest.xml -o out/base.apk out/res.zip --auto-add-overlay
javac -source 11 -target 11 -nowarn -cp $JAR -d out/classes $(find src -name '*.java') 2>&1 | grep -v warning || true
$BT/d8 --min-api 21 --lib $JAR --output out/dex $(find out/classes -name '*.class')
cp out/base.apk out/u.apk; (cd out/dex && zip -q ../u.apk classes.dex)
$BT/zipalign -f 4 out/u.apk out/a.apk
$BT/apksigner sign --v4-signing-enabled false --ks "$KS" --ks-pass env:KSPASS --out ../public/ekrani.apk out/a.apk
echo "готово: public/ekrani.apk"
