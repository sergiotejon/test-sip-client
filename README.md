# test-sip-client

Softphone SIP mínimo en TypeScript para Node ≥ 24, sin dependencias en ejecución: se ejecuta directamente con `node`, sin compilar. Registra una cuenta SIP, llama, recibe llamadas y envía DTMF, con el micrófono y el altavoz del sistema.

Es un proyecto de prueba: un MVP para entender SIP de cerca, no un softphone de producción.

## Qué hace

- **Señalización:** SIP sobre UDP (RFC 3261), con registro y renovación automática, una llamada a la vez (saliente o entrante), CANCEL, BYE, re-INVITE, UPDATE y OPTIONS, y retransmisiones UDP.
- **Autenticación:** Digest MD5 en REGISTER, INVITE y BYE, con un usuario de autenticación opcional distinto del usuario de la cuenta.
- **NAT:** opcional. Con `SIP_NAT=auto` anuncia la dirección que ve el servidor (`received`/`rport`) y manda keep-alives.
- **Audio:** G.711 A-law y µ-law en paquetes RTP de 20 ms, y DTMF RFC 4733.
- **Dispositivos de audio:** PipeWire (`pw-cat`) o ALSA (`arecord`/`aplay`).

## Uso

```bash
cp .env.example .env    # rellena SIP_USER, SIP_DOMAIN y lo que pida tu proveedor
npm start
```

```
llamar <número|sip:uri>   contestar   rechazar   colgar   dtmf 1#   estado   traza   salir
```

Un número sin `sip:` se marca como `sip:<número>@<SIP_DOMAIN>`.

Las variables están documentadas en [`.env.example`](.env.example). Hay un ejemplo de configuración para una línea de Movistar con router HGU en [`docs/movistar.md`](docs/movistar.md).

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
| `src/media/audio.ts` | Micrófono y altavoz por procesos externos |
| `src/phone.ts` | Une SIP, RTP y audio |
| `src/cli.ts` | Línea de comandos |

## Límites

- Solo UDP: sin TCP, TLS ni SRTP. La señalización y el audio van sin cifrar.
- Digest solo con MD5, sin SHA-256.
- Sin STUN ni ICE. Con `SIP_NAT=auto` se supone que el router conserva el puerto RTP.
- Sin DNS NAPTR/SRV: el proxy se resuelve por registro A.
- Una llamada a la vez. Sin espera, transferencia ni conferencia.
- Sin jitter buffer ni cancelación de eco: usa auriculares.

## Licencia

[MIT](LICENSE)
