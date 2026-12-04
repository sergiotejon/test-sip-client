# Prueba de lectura para medir la transcripción

Texto fijo para comparar cambios (modelo, micrófono, códec) con una cifra y no a oído. Cada persona lee sus turnos en orden, con una pausa breve entre turnos.

- **Tú:** quien usa este cliente.
- **Interlocutor:** quien está al otro lado de la llamada.

Después:

```bash
npm run wer -- recordings/<carpeta> docs/prueba-lectura.md
```

El resultado es la tasa de error por palabra (WER) de cada persona. Cuanto más baja, mejor.

## Turnos

Tú: Buenas tardes, te llamo para confirmar la reunión del jueves por la mañana.
Interlocutor: Perfecto, la tengo apuntada a las diez y media en la oficina de la calle Mayor.
Tú: ¿Puedes traer el presupuesto revisado y los planos de la segunda planta?
Interlocutor: Sí, aunque el arquitecto todavía no me ha enviado la última versión de los planos.
Tú: No pasa nada, lo vemos juntos y decidimos si hace falta cambiar algo.
Interlocutor: De acuerdo, también quería comentarte el problema con la factura de septiembre.
Tú: Claro, mándame un correo con los detalles y lo reviso esta misma semana.
Interlocutor: Muy bien, pues hasta el jueves, que tengas buena tarde.
