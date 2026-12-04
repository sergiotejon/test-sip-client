# Ejemplo: línea fija de Movistar (fibra con HGU)

En las instalaciones de fibra de Movistar con router HGU, el router registra la línea fija en la red de voz de Movistar por una interfaz propia. En algunos modelos, esa red también es alcanzable desde la LAN a través del router. Entonces este cliente puede registrarse directamente como la línea, sin centralita.

## Datos

Están en la web del router, en **Voice Basic**:

- **SIP Service:** *User Agent Domain* (dominio) y *Outbound Proxy* / *Active Outbound Proxy* (proxy de salida y puerto).
- **Line Setting:** *Directory Number* (el número de la línea).

```dotenv
SIP_USER=<número de la línea, sin prefijo internacional>
SIP_DOMAIN=<User Agent Domain>
SIP_PROXY=<Active Outbound Proxy>:<puerto del Outbound Proxy>
SIP_NAT=off
```

Para comprobar que el proxy es alcanzable desde tu equipo: `ping <Active Outbound Proxy>`.

## Lo que observamos

- El registro debe usar el número sin prefijo internacional. Con `+34` el servidor respondió `403 Forbidden`.
- El servidor impone registros cortos, de unos 70 s. El cliente los renueva solo.
- El registro del cliente convive con el del router: el servidor mantiene los dos `Contact`.
- Con `SIP_NAT=off` el audio G.711 A-law funcionó en ambos sentidos.

## Antes de usarlo

- Solo funciona desde la LAN del router.
- Revisa qué equipos pueden llegar a la red de voz desde tu LAN: cualquiera de ellos podría registrarse como la línea. Conviene aislar la wifi de invitados.
- Úsalo solo con tu propia línea.
