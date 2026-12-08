# test-sip-client

Softphone SIP mínimo en TypeScript para Node ≥ 24: se ejecuta directamente con `node`, sin compilar. Registra una cuenta SIP, llama, recibe llamadas y envía DTMF, con el micrófono y el altavoz del sistema. El CLI no tiene dependencias en ejecución; la pasarela WebRTC usa [werift](https://github.com/shinyoshiaki/werift-webrtc).

Es un proyecto de prueba: un MVP para entender SIP de cerca, no un softphone de producción.

## Qué hace

- **Señalización:** SIP sobre UDP (RFC 3261), con registro y renovación automática, una llamada a la vez (saliente o entrante), CANCEL, BYE, re-INVITE, UPDATE y OPTIONS, y retransmisiones UDP.
- **Autenticación:** Digest MD5 en REGISTER, INVITE y BYE, con un usuario de autenticación opcional distinto del usuario de la cuenta.
- **NAT:** opcional. Con `SIP_NAT=auto` anuncia la dirección que ve el servidor (`received`/`rport`) y manda keep-alives.
- **Audio:** G.711 A-law y µ-law en paquetes RTP de 20 ms, y DTMF RFC 4733.
- **Dispositivos de audio:** PipeWire (`pw-cat`) o ALSA (`arecord`/`aplay`). Se puede elegir micrófono y altavoz.
- **Cancelación de eco:** usa el módulo echo-cancel de PipeWire (WebRTC AEC), que además controla la ganancia y reduce el ruido. Se carga al arrancar y se quita al salir.
- **Pasarela WebRTC (prueba):** con `npm run gateway`, el audio va a una página en el navegador en vez de al micro y al altavoz del equipo. Ver [Pasarela WebRTC](#pasarela-webrtc).
- **Grabación y transcripción opcionales:** se activan en cada llamada con `grabar`. Se guarda un WAV por interlocutor y, al colgar, se transcribe en local con [whisper.cpp](https://github.com/ggml-org/whisper.cpp), indicando quién dijo qué.

## Requisitos

El CLI no tiene dependencias de npm en ejecución. La pasarela necesita `npm install` (werift). Lo que sí necesita del sistema:

| Para qué | Qué | Cómo |
|---|---|---|
| Ejecutar | Node ≥ 24 | ejecuta TypeScript sin compilar |
| Audio (PipeWire, por defecto) | `pw-cat`, `pactl` y `stdbuf` | `pipewire`, `pipewire-pulse` o `pulseaudio-utils`, y `coreutils`; ya vienen en casi todas las distribuciones Linux de escritorio |
| Audio (ALSA) | `arecord` y `aplay` | `alsa-utils`; con `AUDIO_BACKEND=alsa` |
| Transcripción (opcional) | `whisper-cli` | `brew install whisper-cpp`, o compílalo desde [whisper.cpp](https://github.com/ggml-org/whisper.cpp) |
| Transcripción (opcional) | un modelo ggml | `npm run whisper:model` |

## Uso

```bash
cp .env.example .env    # rellena SIP_USER, SIP_DOMAIN y lo que pida tu proveedor
npm start
```

```
llamar <número|sip:uri>   contestar   rechazar   colgar   dtmf 1#   grabar   transcribir <carpeta>
dispositivos   estado   traza   salir
```

Un número sin `sip:` se marca como `sip:<número>@<SIP_DOMAIN>`.

### Audio

Si la otra persona te oye «de fondo», «como en una cueva» o con eco, revisa tres cosas:

1. **Qué micrófono usas.** El predeterminado puede ser el de la webcam, lejos de la boca. `dispositivos` lista los micrófonos y altavoces. Pon el que quieras en `AUDIO_SOURCE` y `AUDIO_SINK`. Vale el nombre completo o un trozo del nombre o la descripción (`AUDIO_SOURCE=JBL`).

   Sin ellos se usa el dispositivo predeterminado del sistema, que puede cambiar solo, por ejemplo al conectar unos cascos Bluetooth. Con ellos, el cliente comprueba al arrancar que existen y no arranca si no los encuentra. Si el dispositivo desaparece durante la llamada, el audio se corta en vez de pasar a otro. Si el micrófono es de unos cascos Bluetooth, el cliente los pasa a manos libres (HFP) al arrancar y los devuelve al perfil que tenían al salir. Con cascos Bluetooth, micro y altavoz tienen que ser el mismo dispositivo: basta con poner uno de los dos y el otro se completa solo.
2. **La cancelación de eco** (`AUDIO_AEC=on`, por defecto con PipeWire). Sin ella, el micrófono capta lo que suena por los altavoces y la otra persona se oye a sí misma con retraso.
3. **El nivel del micrófono.** Si satura, bájalo con `wpctl set-volume <id> 0.6`.

Con auriculares desaparecen casi todos estos problemas.

Cuando cuelga la otra persona suena el tono de línea colgada (425 Hz, cuatro pitidos).

Las variables están documentadas en [`.env.example`](.env.example). Hay un ejemplo de configuración para una línea de Movistar con router HGU en [`docs/movistar.md`](docs/movistar.md).

## Grabación y transcripción

Nada se graba por defecto. `grabar` activa la grabación de la llamada en curso, o de la siguiente si no hay ninguna. Se desactiva sola al colgar.

**Avisa a la otra persona de que se graba.** Grabar o transcribir una conversación con terceros puede requerir informarles o tener una base legal, según dónde estés.

Cada grabación crea una carpeta en `recordings/` (no se sube a git) con:

- `local.wav` y `remote.wav`: un canal por interlocutor, PCM mono a 16 kHz, alineados en el tiempo. Tu micrófono se graba en banda ancha (16 kHz) antes de bajarlo a 8 kHz para la línea. La voz de la otra persona llega por teléfono a 8 kHz.
- `meta.json`: datos de la llamada.
- `transcript.md`: la transcripción legible, si Whisper está configurado.
- `transcript.json`: los segmentos (`speaker`, `fromMs`, `toMs`, `text`), el idioma y el modelo.

Cómo se transcribe:

1. **Detección de voz:** en cada canal se buscan los tramos con voz por energía. Whisper no marca los silencios: estira cada frase hasta que empieza la siguiente. Así que no se usan sus tiempos, sino la hora real de cada tramo, y ese es el orden de la conversación.
2. **Eco:** los tramos del canal propio que repiten, más bajo y con poco retraso, lo que dijo la otra persona se descartan.
3. **Una sola ejecución de `whisper-cli` por canal,** con todos los tramos. El modelo se carga una vez.
4. **Alucinaciones:** se descartan las típicas de Whisper con ruido («Gracias.», «Aplausos», «Subtítulos…») y las muletillas sueltas.

```text
[00:00] Tú: Hola, ¿qué tal?
[00:02] Interlocutor: Muy bien, gracias.
```

Todo se procesa en el equipo: el audio no sale a ningún servicio externo. Para activarlo:

```bash
brew install whisper-cpp        # o compílalo desde el repo de whisper.cpp; da el binario whisper-cli
npm run whisper:model           # descarga el modelo recomendado en ~/.local/share/whisper
                                # y dice la línea WHISPER_MODEL=… para .env
```

`npm run whisper:model -- large-v3`, `-- small`, `-- medium` o `-- vad` descargan las otras opciones. `WHISPER_DIR` cambia la carpeta de destino.

Modelos probados con una llamada real en español, en CPU de 4 núcleos y sin GPU (17 s de audio):

| Modelo | Tamaño | Tiempo | Resultado |
|---|---|---|---|
| `ggml-small.bin` | 470 MB | 2 s | Falla nombres propios y frases cortas. |
| `ggml-large-v3-turbo-q5_0.bin` | 575 MB | 2-3 s | **Buen equilibrio**: acierta nombres y frases. Es el que descarga `npm run whisper:model`. |

Con una llamada de 60 s, grabada con un micrófono de webcam y con el canal del móvil a poco volumen:

| Modelo | Tamaño | Tiempo | Resultado |
|---|---|---|---|
| `large-v3-turbo` q5_0 | 575 MB | ~10 s | Más errores en frases cortas y con poco volumen |
| `large-v3` q5_0 | 1,1 GB | ~15 s | **El mejor en español**: menos errores y mejor puntuación. `npm run whisper:model -- large-v3` |

El límite real lo pone el audio: la voz telefónica a 8 kHz del interlocutor, un micrófono lejos de la boca o la otra persona a poco volumen. Unos auriculares con micrófono mejoran la transcripción más que un modelo mayor.

Opciones:

- `WHISPER_PROMPT`: texto de contexto, por ejemplo `Conversación telefónica en español.` o nombres que van a salir. Mejora la puntuación y el vocabulario.
- `WHISPER_VAD_MODEL`: modelo Silero VAD (`ggml-silero-v5.1.2.bin` del repo `ggml-org/whisper-vad`). Quita frases inventadas en los silencios, pero en whisper.cpp 1.9 desplaza las marcas de tiempo y desordena quién habla. No está activado por defecto.

Para volver a transcribir una grabación: `npm run transcribe -- recordings/<carpeta>`.

### Medir la precisión

Para comparar cambios con una cifra y no a oído, leed el texto de [`docs/prueba-lectura.md`](docs/prueba-lectura.md) por turnos en una llamada grabada y después:

```bash
npm run wer -- recordings/<carpeta> docs/prueba-lectura.md
```

Da la tasa de error por palabra (WER) de cada persona, sin contar mayúsculas, tildes ni puntuación. Para comparar modelos, cambia `WHISPER_MODEL`, vuelve a transcribir la misma carpeta y repite.

**Al probar con dos teléfonos en la misma habitación,** cada micrófono capta también la voz de la otra persona, y esa frase sale en los dos canales. Usa auriculares, o pon los teléfonos en sitios distintos.

## Pasarela WebRTC

Primer paso (E0) de la skill de telefonía de CuriaBots ([dev#2676](https://github.com/overmind-swarm/dev/issues/2676)): llamar y contestar desde el navegador, con el mismo troncal.

```bash
npm install
npm run gateway   # usa el mismo .env que el CLI
```

Imprime una URL `http://localhost:8089/#t=…`. Ábrela **en el mismo equipo**:
1. Pulsa «Conectar audio» y permite el micrófono.
2. Llama a un número, o contesta y rechaza las entrantes.

La página permite silenciar, colgar y grabar cada llamada.

- **Códec:** en el lado del navegador solo se negocia G.711 (PCMU/PCMA) con DTLS-SRTP, así que no hace falta Opus ni remuestrear. La cancelación de eco la hace el navegador.
- **Sin STUN de terceros.** Para probar TURN se configuran `TURN_URLS` (p. ej. `turns:turn.example.com:443?transport=tcp`), `TURN_USERNAME` y `TURN_CREDENTIAL`. `TURN_RELAY_ONLY=1` fuerza el relay en los dos lados, para medir el audio por TURN sobre TCP/TLS.
- **Seguridad:**
  - Escucha solo en `127.0.0.1` (`GATEWAY_PORT`, por defecto 8089).
  - Cada arranque genera un token, que va en el fragmento de la URL y la página manda en una cabecera.
  - Solo acepta `Host` local, contra DNS rebinding. No envía CORS y la página lleva una CSP estricta.
- **Si se cae el audio del navegador** en mitad de una llamada, la pasarela cuelga a los 20 s salvo que vuelva.

## Desarrollo

```bash
npm install        # solo TypeScript y tipos, para typecheck
npm test           # node --test
npm run typecheck  # tsc
```

| Fichero | Qué hace |
|---|---|
| `src/sip/message.ts` | Parser y serializador SIP |
| `src/sip/ua.ts` | Agente SIP: registro, llamadas, transacciones, Digest y NAT |
| `src/sip/digest.ts` | Digest MD5 (RFC 2617) |
| `src/media/sdp.ts` | Oferta y respuesta SDP |
| `src/media/rtp.ts` | RTP y DTMF RFC 4733 |
| `src/media/g711.ts` | Códec G.711 |
| `src/media/resample.ts` | Paso de 16 kHz a 8 kHz con filtro paso bajo |
| `src/media/audio.ts` | Micrófono y altavoz por procesos externos |
| `src/record/recorder.ts` | Grabación en dos WAV alineados |
| `src/record/vad.ts` | Detección de voz y de eco por energía |
| `src/record/transcribe.ts` | Transcripción con whisper.cpp por tramos y canal |
| `src/media/aec.ts` | Cancelación de eco de PipeWire y lista de dispositivos |
| `src/phone.ts` | Une SIP, RTP, un origen de audio (`AudioPort`) y grabación |
| `src/media/port.ts` | `AudioPort`: de dónde sale y adónde va el audio de la llamada |
| `src/media/system-audio.ts` | `AudioPort` del micro y el altavoz del sistema, con eco y Bluetooth |
| `src/media/webrtc-audio.ts` | `AudioPort` de un navegador por WebRTC (werift, G.711) |
| `src/gateway/server.ts` | Servidor local de la pasarela: página, órdenes y eventos |
| `src/gateway/page.ts` | Página de prueba de la pasarela |
| `src/gateway-cli.ts` | Arranque de la pasarela (`npm run gateway`) |
| `src/media/clock.ts` | Reloj de 20 ms: envía RTP a ritmo fijo y reproduce con colchón |
| `src/cli.ts` | Línea de comandos |
| `scripts/download-model.ts` | Descarga de modelos de whisper.cpp |
| `scripts/wer.ts` | Tasa de error por palabra frente a un texto de referencia |

## Límites

- Solo UDP: sin TCP, TLS ni SRTP. La señalización y el audio van sin cifrar.
- Digest solo con MD5, sin SHA-256.
- Sin STUN ni ICE. Con `SIP_NAT=auto` se supone que el router conserva el puerto RTP.
- Sin DNS NAPTR/SRV: el proxy se resuelve por registro A.
- Una llamada a la vez. Sin espera, transferencia ni conferencia.
- La pasarela es una prueba local de un solo navegador. Las entrantes solo suenan con la página abierta.
- La cancelación de eco solo funciona con PipeWire. Con ALSA, usa auriculares.
- El colchón de recepción es fijo (120 ms) y no se adapta a la red.
- La transcripción se hace al colgar, no en directo. El audio telefónico (8 kHz) limita la precisión, y Whisper puede inventar frases en los silencios largos.

## Licencia

[MIT](LICENSE)
