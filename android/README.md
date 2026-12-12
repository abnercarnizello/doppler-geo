# Doppler Geo para Android

App de uma tela: toque em **Gravar** quando um avião estiver se aproximando, toque em **Parar**
depois que ele se afastar, e o app mostra no mapa onde o som indica que você está, com o
grau de confiança e o erro em relação ao GPS do celular.

- Grava áudio cru do microfone (`AudioSource.UNPROCESSED` quando o aparelho oferece; senão
  `VOICE_RECOGNITION`), 16 kHz mono, sem a supressão de ruído dos gravadores de voz.
- Enquanto está aberto, consulta a API pública do adsb.lol (`/v2/point`, raio de 25 nm em torno
  do GPS) a cada ~6 s e guarda até 15 min de posições. Por isso funciona só para gravações
  feitas no próprio app, agora: o histórico do adsb.lol para datas passadas não está ao alcance
  de um app sem chave.
- A análise roda no aparelho (`assets/engine.js`, a mesma do artifact Doppler Geo): espectrograma,
  detecção das curvas de Doppler, cruzamento com as trilhas e busca em 8 km ao redor do GPS.

## Compilar

Requer JDK 17+ e o Android SDK com `platforms;android-34` e `build-tools;35.0.0`; não usa Gradle.

```bash
ANDROID_HOME=/caminho/do/sdk android/build.sh
# saída: android/build/doppler-geo.apk
```

`debug.jks` é uma chave de depuração pública (senha `android`), mantida no repositório para que
versões novas instalem por cima das antigas. Não serve para publicação em loja.

Dados de aeronaves: adsb.lol, ODbL 1.0. Mapa: © OpenStreetMap. Leaflet 1.9.4 (BSD-2-Clause).
Método: Argelius Doppler Lab (MIT).

## Fluxo (v0.3)

1. Enviar o áudio (botão ou Compartilhar → Doppler Geo).
2. Dizer onde foi gravado, mais ou menos: "Aqui perto de mim" ou bairro e cidade.
3. Informar data e hora só se o arquivo não trouxer (nome `Voz_AAMMDD_HHMMSS` / `AAAAMMDD_HHMMSS` ou metadados MP4).
4. Resultado: endereço aproximado (Geocoder do Android), mapa e botão para abrir no Maps.

O tráfego aéreo vem de uma vigia em segundo plano (`CaptureService`): guarda em disco as últimas 48 h do adsb.lol num raio de 25 NM da última posição conhecida do celular, mesmo com o app fechado, e volta a rodar após reiniciar o aparelho. Fora disso: OpenSky com conta gratuita (até 1 h atrás) ou arquivo de trilhas carregado à mão.

Não há fonte gratuita e automática para horários passados arbitrários: o arquivo diário do adsb.lol sai no dia seguinte (~4 GB, mundo todo) e a API do adsb.lol para clientes automáticos exige chave.
