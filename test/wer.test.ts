import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editDistance, wer, words } from '../scripts/wer.ts';

test('words normaliza mayúsculas, tildes y puntuación', () => {
  assert.deepEqual(words('¿Puedes traer el Presupuesto, señor?'), ['puedes', 'traer', 'el', 'presupuesto', 'senor']);
});

test('WER cuenta sustituciones, borrados e inserciones', () => {
  assert.equal(editDistance(['a', 'b', 'c'], ['a', 'x', 'c', 'd']), 2);
  assert.equal(wer('hola qué tal', 'hola que tal'), 0);
  assert.equal(wer('la reunión del jueves', 'la unión del jueves'), 0.25);
});
