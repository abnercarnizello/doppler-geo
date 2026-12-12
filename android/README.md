# Doppler Geo para Android

App de uma tela: toque em **Gravar** quando um avião estiver se aproximando, toque em **Parar**
depois que ele se afastar, e o app mostra no mapa onde o som indica que você está, com o
grau de confiança e o erro em relação ao GPS do celular.

Também aceita um **áudio já gravado**: toque em "Usar um áudio já gravado" (ou use "compartilhar"
no gravador e escolha Doppler Geo), confira a hora e toque em **Localizar**.

- Gravação no app: áudio cru do microfone (`AudioSource.UNPROCESSED` quando o aparelho oferece;
  senão `VOICE_RECOGNITION`), 16 kHz mono. Enquanto está aberto, o app consulta a API pública do
  adsb.lol (`/v2/point`, raio de 25 nm em torno do GPS) a cada ~6 s e guarda 15 min de posições.
- Áudio já gravado: o arquivo é decodificado no aparelho (`MediaCodec`). O início da gravação vem,
  nesta ordem, da data e hora no nome do arquivo (ex.: `Voz_261211_202911.m4a`), do metadado de
  criação (que o Android grava ao *fechar* o arquivo, alguns segundos depois do fim) ou da data
  de modificação. O campo é editável.
- Tráfego para áudio já gravado: fatias de meia hora do histórico público do adsb.fi
  (`globe.adsb.fi/globe_history/AAAA/MM/DD/heatmap/NN.bin.ttf`, ~12 MB cada, o mundo inteiro),
  baixadas só para a janela da gravação e filtradas para a região de busca.
- A busca é feita em volta do GPS atual do celular (8, 15 ou 25 km); toque no mapa para mudar o centro.
- A análise roda no aparelho (`assets/engine.js`): espectrograma em duas faixas (30–600 Hz para
  hélice e rotor; 600–3200 Hz para tons de turbina), detecção das curvas de Doppler, cruzamento
  com as trilhas e busca em grade.

## O que limita o histórico de voos

- **Uma posição a cada 30 s.** O heatmap guarda, por aeronave, o primeiro ponto do rastro depois
  de cada marca de 30 s, de 0 a ~15 s adiantado. O app refaz os tempos com a velocidade de solo
  informada (defasagem residual de ~1 s) e interpola com Hermite cúbico, mas curvas e acelerações
  entre dois pontos se perdem: erro de velocidade de 1–7 m/s (mediana por aeronave), contra ~0,3 m/s
  que a curva de Doppler de um jato permitiria medir.
- **Altitude barométrica**, em passos de 25 ft. A diferença para a altitude geométrica passou de
  75 m na noite do teste. O app só corrige se a gravação tem menos de 3 h e ele próprio registrou
  tráfego ao vivo (que traz as duas altitudes).
- **Publicação com atraso.** A fatia só existe depois que a meia hora termina: uma gravação das
  20h29 só pode ser analisada depois das 21h00. O app avisa a hora.
- **Cobertura.** Só entra quem transmite ADS-B e é captado pelos receptores voluntários do adsb.fi.
  Sem MLAT; aeronave sem transponder ADS-B não aparece.
- **Dependência de um serviço de terceiros.** O adsb.fi serve esses arquivos para o replay do
  mapa dele; não é uma API com garantia. Em dezembro de 2026 havia arquivos desde 2023. O
  histórico do adsb.lol (rastros completos) só sai em pacotes diários de vários GB, e ADS-B
  Exchange, airplanes.live e OpenSky não entregam histórico a um app sem chave.

## Validação de campo

Um áudio real de 50 s (gravador de voz Samsung, Vila Mariana, São Paulo, 2026-12-11 23:29Z, com
conversa ao fundo), busca de 8 km com o centro deslocado do local verdadeiro:

- Um avião no som: um jato decolando de Congonhas, tom de turbina de 2110 → 1525 Hz em 33 s,
  passando a cerca de 1 km. Identificado corretamente nas trilhas.
- Hora: o nome do arquivo deu o início ao segundo; o metadado de criação estava 12 s depois do fim.
- **Erro do melhor ponto: 400 a 430 m** com o histórico de 30 s (o caminho do app). Com trilhas de 5 s
  capturadas ao vivo (`data/vila-mariana-2026-12-11/`) o mesmo avião dá ~550 m e um segundo avião,
  a 8 km, empata com ele.
- O raio de 90% que o app informa nesse caso é de ±1,3 a ±1,7 km e contém o local verdadeiro. O piso de erro de modelo (`SYS` em
  `engine.js`) foi calibrado nesse único áudio; vale como ordem de grandeza.
- O que limita: um avião só fixa a distância até a rota, não o lado nem a posição ao longo dela
  (cada segundo de erro na hora desloca ~80 m); o tom do motor variou ~0,5% durante a subida,
  o que o modelo de tom constante absorve deslocando o ponto; o vento não é modelado.

O áudio e a posição exata não estão no repositório.

## Compilar

Requer JDK 17+ e o Android SDK com `platforms;android-34` e `build-tools;35.0.0`; não usa Gradle.

```bash
ANDROID_HOME=/caminho/do/sdk android/build.sh
# saída: android/build/doppler-geo.apk
```

`debug.jks` é uma chave de depuração pública (senha `android`), mantida no repositório para que
versões novas instalem por cima das antigas. Não serve para publicação em loja.

Dados de aeronaves: adsb.lol e adsb.fi, ODbL 1.0. Mapa: © OpenStreetMap. Leaflet 1.9.4 (BSD-2-Clause).
Método: Argelius Doppler Lab (MIT).
