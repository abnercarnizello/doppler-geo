#!/usr/bin/env bash
# Compila o APK sem Gradle, só com o Android SDK (platforms;android-34 e build-tools;35.0.0).
# Uso: ANDROID_HOME=/caminho/do/sdk ./build.sh [keystore.jks]
# Sem keystore, usa a chave de depuração debug.jks (senha android), criada se não existir; mantê-la permite atualizar o app sem desinstalar.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:?defina ANDROID_HOME}"
BT="$ANDROID_HOME/build-tools/${BUILD_TOOLS:-35.0.0}"
JAR="$ANDROID_HOME/platforms/android-34/android.jar"
rm -rf build && mkdir -p build/classes build/dex
"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -I "$JAR" --manifest AndroidManifest.xml -A assets build/res.zip \
  --java build/gen -o build/unaligned.apk
javac -source 8 -target 8 -nowarn -bootclasspath "$JAR" -classpath "$JAR" -d build/classes \
  build/gen/com/dopplergeo/app/R.java src/com/dopplergeo/app/*.java
"$BT/d8" --min-api 26 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -q ../unaligned.apk classes.dex)
"$BT/zipalign" -f 4 build/unaligned.apk build/aligned.apk
KS="${1:-debug.jks}"
if [ ! -f "$KS" ]; then
  keytool -genkeypair -keystore "$KS" -storepass android -keypass android -alias dopplergeo \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Doppler Geo" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
  --out build/doppler-geo.apk build/aligned.apk
"$BT/apksigner" verify build/doppler-geo.apk
echo "APK: $(pwd)/build/doppler-geo.apk"
